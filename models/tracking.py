"""MLflow tracking for every model script in models/ (used by report.py, so every run on /models is also an MLflow run).

One MLflow run per evaluation (python models/<model>.py --zone SE4 [--test]) and per fine-tune (--train), in the
experiment EXPERIMENT. Every run carries the same tags, so runs of different models and zones compare directly:

    tags     model, zone, evaluated_on (val/test, or "train"), kind (evaluate/train), script, commit, run_url
    params   the model's settings (nested dicts flattened to fine_tune.steps etc.) and the split (split.val.from ...)
    metrics  everything shown on /models (MAE, RMSE, R2, *_day2, cheapest_*h_*, interval_*), runtime_s, and curves
             logged per step (XGBoost validation RMSE per tree, the fine-tune's training loss)
    artifacts  run.json (exactly what was posted to /models), predictions.csv and forecast_vs_actual.png (the
               last 14 days scored), and the LoRA adapter of a fine-tune

Where it is stored: MLFLOW_TRACKING_URI if set (e.g. a shared MLflow server), else mlruns/mlflow.db in the project root
with artifacts in mlruns/artifacts/ (both ignored by git). Open it with
    mlflow ui --backend-store-uri sqlite:///mlruns/mlflow.db          # http://127.0.0.1:5000

MLflow is optional: without it installed, or with EA_MLFLOW=0, nothing is tracked and the scripts run as before. A
tracking error is printed and never fails a model run or a release.
"""
import json
import os
import sys
import tempfile
import warnings
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STORE = ROOT / "mlruns"
EXPERIMENT = os.environ.get("MLFLOW_EXPERIMENT_NAME") or "electricity-advisor-zones"
PLOT_DAYS = 14  # days of predictions shown in forecast_vs_actual.png


def enabled():
    return os.environ.get("EA_MLFLOW", "1").lower() not in ("0", "false", "off", "no")


def _mlflow():
    """The mlflow module pointed at the store and experiment, or None when tracking is off or mlflow is missing."""
    if not enabled():
        return None
    os.environ.setdefault("MLFLOW_DISABLE_AGENT_HINT", "1")
    warnings.filterwarnings("ignore", category=UserWarning, module=r"mlflow\..*")
    try:
        import mlflow
    except ImportError:
        print("mlflow not installed: run not tracked (pip install mlflow)")
        return None
    uri = os.environ.get("MLFLOW_TRACKING_URI")
    if not uri:
        STORE.mkdir(exist_ok=True)
        uri = "sqlite:///" + (STORE / "mlflow.db").as_posix()
    mlflow.set_tracking_uri(uri)
    if mlflow.get_experiment_by_name(EXPERIMENT) is None:
        local = uri.startswith("sqlite:") and not os.environ.get("MLFLOW_TRACKING_URI")
        mlflow.create_experiment(EXPERIMENT, artifact_location=(STORE / "artifacts").as_uri() if local else None,
                                 tags={"project": "electricity-advisor",
                                       "about": "every model script in models/, one run per model, zone and split"})
    mlflow.set_experiment(EXPERIMENT)
    return mlflow


def flatten(d, prefix=""):
    """{"fine_tune": {"steps": 750}} -> {"fine_tune.steps": 750}; lists become comma-separated strings."""
    out = {}
    for k, v in d.items():
        key = f"{prefix}{k}"
        if isinstance(v, dict):
            out.update(flatten(v, key + "."))
        else:
            out[key] = ", ".join(map(str, v)) if isinstance(v, (list, tuple)) else v
    return out


def _tags(run):
    env = os.environ
    return {k: str(v) for k, v in {
        "model": run["model"], "zone": run.get("zone", ""), "evaluated_on": run.get("evaluated_on", ""),
        "kind": run.get("kind", "evaluate"), "script": run.get("script") or Path(sys.argv[0]).name, "commit": run.get("commit", ""),
        "run_url": run.get("run_url", ""), "source": run.get("source", "script"),
        "status": run.get("status", ""),
        "mlflow.source.git.commit": env.get("GITHUB_SHA", ""),
    }.items() if v not in (None, "")}


def _plot(predictions, title, path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import pandas as pd
    p = predictions.dropna(subset=["actual", "pred"])
    p = p[p.index >= p.index.max() - pd.Timedelta(days=PLOT_DAYS)]
    fig, ax = plt.subplots(figsize=(11, 4))
    if {"low", "high"} <= set(p.columns) and p["low"].notna().any():
        ax.fill_between(p.index, p["low"], p["high"], color="#9ecae1", alpha=0.5, label="80% interval")
    ax.plot(p.index, p["actual"], color="#222", lw=1.2, label="actual")
    ax.plot(p.index, p["pred"], color="#d62728", lw=1.2, label="forecast (day 1)")
    ax.set_title(title)
    ax.set_ylabel("SEK/kWh")
    ax.legend(loc="upper left")
    fig.autofmt_xdate()
    fig.tight_layout()
    fig.savefig(path, dpi=120)
    plt.close(fig)


def log_run(run, predictions=None, curves=None, artifacts=(), start_time=None, extra_tags=None):
    """Log one model run (the dict report.py posts to /models) to MLflow. Returns the MLflow run id, or None.

    predictions  DataFrame on the hours scored with columns actual and pred (optionally low and high)
    curves       {"metric_name": [value per step]}, e.g. XGBoost's validation RMSE per tree
    artifacts    extra files or folders to attach (e.g. a fine-tuned adapter)
    start_time   when the run happened (pandas Timestamp), for runs imported from /models (mlflow_compare.py)
    extra_tags   more tags, e.g. the /models id of an imported run
    """
    try:
        mlflow = _mlflow()
        if mlflow is None:
            return None
        name = f"{run['model']} {run.get('zone', '')} {run.get('evaluated_on', '')}".strip()
        run_id = None
        if start_time is not None:
            client = mlflow.MlflowClient()
            exp = mlflow.get_experiment_by_name(EXPERIMENT)
            run_id = client.create_run(exp.experiment_id, start_time=int(start_time.timestamp() * 1000), run_name=name).info.run_id
        with mlflow.start_run(run_id=run_id, run_name=None if run_id else name) as active:
            mlflow.set_tags({**_tags(run), **(extra_tags or {})})
            params = flatten(run.get("params", {}))
            params.update(flatten(run.get("split", {}), "split."))
            mlflow.log_params({k: str(v)[:6000] for k, v in params.items()})
            metrics = {k: float(v) for k, v in run.get("metrics", {}).items() if v is not None}
            if run.get("runtime_s") is not None:
                metrics["runtime_s"] = float(run["runtime_s"])
            mlflow.log_metrics(metrics)
            for metric, values in (curves or {}).items():
                for step, value in enumerate(values):
                    mlflow.log_metric(metric, float(value), step=step)
            mlflow.log_dict(run, "run.json")
            if predictions is not None and len(predictions):
                with tempfile.TemporaryDirectory() as tmp:
                    predictions.to_csv(Path(tmp) / "predictions.csv", index_label="time_utc")
                    try:
                        _plot(predictions, f"{run['model']} · {run.get('zone', '')} · {run.get('evaluated_on', '')}",
                              Path(tmp) / "forecast_vs_actual.png")
                    except ImportError:
                        pass  # no matplotlib: the CSV is enough
                    mlflow.log_artifacts(tmp)
            for path in artifacts:
                path = Path(path)
                if path.is_dir():
                    mlflow.log_artifacts(str(path), artifact_path=path.name)
                elif path.exists():
                    mlflow.log_artifact(str(path))
            print(f"MLflow: run {active.info.run_id} ({name}) in experiment '{EXPERIMENT}'")
            return active.info.run_id
    except Exception as e:  # tracking must never fail a model run
        print(f"::warning::MLflow tracking failed: {e!r}")
        return None


@contextmanager
def training_run(model, zone, params):
    """Track a fine-tune: `with training_run(...) as t: ...; t["artifacts"].append(adapter_dir); t["curves"]["loss"] = [...]`.
    Logged when the block ends (also when it fails, tagged status=failed), with its runtime."""
    import time
    record = {"curves": {}, "artifacts": [], "metrics": {}}
    started = time.perf_counter()
    status = "failed"
    try:
        yield record
        status = "finished"
    finally:
        env = os.environ
        run = {"model": model, "zone": zone, "kind": "train", "evaluated_on": "train", "params": params,
               "metrics": record["metrics"], "runtime_s": round(time.perf_counter() - started, 1),
               "commit": env.get("GITHUB_SHA", "")[:7], "status": status}
        log_run(run, curves=record["curves"], artifacts=record["artifacts"])


def trainer_losses(folder):
    """The training loss per logging step from a Hugging Face trainer_state.json under folder (newest), or []."""
    states = sorted(Path(folder).rglob("trainer_state.json"), key=lambda p: p.stat().st_mtime)
    if not states:
        return []
    history = json.loads(states[-1].read_text(encoding="utf-8")).get("log_history", [])
    return [h["loss"] for h in history if "loss" in h]
