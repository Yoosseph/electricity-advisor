"""Steps 4-6: forecast with Chronos-2, evaluate, present in MLflow.

Usage:
    python -m workflow.evaluate                              # validation set (default)
    python -m workflow.evaluate --split test --final-test    # ONE-TIME final evaluation

Browse results:
    mlflow ui --backend-store-uri sqlite:///mlflow.db        # http://127.0.0.1:5000

Chronos-2 and any external forecasts (e.g. XGBoost) are scored by the same code, in the
same unit, on the same hours (see workflow/compare.py). One parent run
per evaluation, one child run per model x horizon.
Recorded:
  * params     the whole workflow.yaml, horizon, model id, resolved Hugging Face commit,
               chronos-forecasting and torch versions, device
  * metrics    MAE, RMSE (evaluation.unit, default SEK/kWh) and R² per model and horizon
  * tags       git commit + dirty flag, input-file / model-table / split hashes, eval split
  * inputs     the evaluated data (MLflow dataset tracking, with its digest)
  * artifacts  config, data checks, split file, timing check, results table, forecast plots,
               metric-by-horizon plot, all forecasts (csv), limitations
"""
from __future__ import annotations

import argparse
import os
import sys
import tempfile
import warnings
from datetime import datetime, timezone
from pathlib import Path

os.environ.setdefault("MLFLOW_DISABLE_AGENT_HINT", "1")
warnings.filterwarnings("ignore", category=UserWarning, module=r"mlflow\..*")

import mlflow
import pandas as pd

from . import chronos_model as C
from . import compare
from . import metrics as M
from . import plots
from .common import (LIMITATIONS, flatten, git_info, load_config, processed_meta_path,
                     reports_dir, split_path, work_dir, write_json)
from .data import load_processed
from .split import load_split


# ---------------------------------------------------------------- test-set lock
def guard_test_set(cfg: dict, split_name: str, final_test: bool, allow_repeat: bool) -> None:
    if split_name != "test":
        return
    if not final_test:
        sys.exit("The test set is locked. Pass --final-test only for the final, reported evaluation.")
    exp = mlflow.get_experiment_by_name(cfg["mlflow"]["experiment"])
    if exp is None:
        return
    prev = mlflow.search_runs([exp.experiment_id], filter_string="tags.eval_split = 'test'")
    if len(prev) and not allow_repeat:
        sys.exit(f"The test set was already evaluated in {len(prev)} run(s). Re-using it for "
                 "model selection would leak. Use --allow-repeat-test only if you understand why.")


# ---------------------------------------------------------------- scoring
METRICS = ["mae", "rmse", "r2"]
CHRONOS = "chronos2"
UNITS = {"sek/kwh": ("SEK/kWh", 0.01), "öre/kwh": ("öre/kWh", 1.0), "ore/kwh": ("öre/kWh", 1.0)}


def unit_of(cfg: dict) -> tuple[str, float]:
    """(label, factor from öre/kWh) for metrics and plots."""
    u = str((cfg.get("evaluation") or {}).get("unit", "SEK/kWh")).lower()
    if u not in UNITS:
        sys.exit(f"evaluation.unit must be SEK/kWh or öre/kWh, not {u!r}.")
    return UNITS[u]


def score(frame: pd.DataFrame, factor: float = 1.0) -> dict:
    """MAE, RMSE (in the report unit) and R² of the point forecast (median for Chronos-2)."""
    y = frame["price_ore_kwh"].to_numpy() * factor
    yhat = frame["yhat"].to_numpy() * factor
    return {"mae": M.mae(y, yhat), "rmse": M.rmse(y, yhat), "r2": M.r2(y, yhat)}


# ---------------------------------------------------------------- main
def main(argv=None, pipeline=None):
    """`pipeline` lets tests pass a stand-in model; normally Chronos-2 is loaded from the hub."""
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    ap.add_argument("--split", choices=["val", "test"], default="val")
    ap.add_argument("--final-test", action="store_true")
    ap.add_argument("--allow-repeat-test", action="store_true")
    args = ap.parse_args(argv)
    cfg = load_config(args.config)
    ecfg = cfg.get("evaluation") or {}
    unit, factor = unit_of(cfg)

    os.chdir(work_dir())  # keep sqlite:///mlflow.db and artifacts inside the project
    mlflow.set_tracking_uri(cfg["mlflow"]["tracking_uri"])
    guard_test_set(cfg, args.split, args.final_test, args.allow_repeat_test)

    df_all, meta = load_processed(cfg)
    split = load_split(cfg)
    if split.get("data_sha256") != meta["sha256"]:
        sys.exit("The split was made from a different model table. Re-run `python -m workflow.split`.")

    missing = [c for c in (cfg["chronos"].get("past_covariates") or []) if c not in df_all.columns]
    if missing:
        sys.exit(f"Covariates {missing} are not in the model table. Re-run `python -m workflow.data` "
                 "(and `workflow.split`) after changing chronos.past_covariates.")

    eval_days = sorted(split["days"][args.split])
    eval_df = df_all[df_all["delivery_date"].isin(set(eval_days))].copy()
    # Nothing after the evaluated period is visible to any model. For validation this keeps
    # the locked test days out of every model input.
    df_hist = df_all[df_all["delivery_date"] <= eval_days[-1]].reset_index(drop=True)
    horizons = sorted(int(h) for h in cfg["horizons_days"])

    # ---- forecast: Chronos-2
    print(f"loading {cfg['chronos']['model_id']} (the first run downloads it from Hugging Face)")
    pipeline = pipeline or C.load_pipeline(cfg["chronos"])
    info = C.model_info(cfg["chronos"], pipeline)
    print(f"forecasting {len(eval_days)} {args.split} days x horizons {horizons} on {info['resolved.device']}")
    by_h, run_info = C.forecast(pipeline, df_hist, eval_days, cfg)
    if not run_info["context_check"]["passed"]:
        raise RuntimeError(f"Timing check failed: {run_info['context_check']}")
    # frames[h][model] = eval rows with a yhat column (öre/kWh internally)
    frames = {h: {CHRONOS: eval_df.merge(p, on="time_start_utc", how="left")} for h, p in by_h.items()}
    timing_rows = [{"model": CHRONOS, "horizon_days": h,
                    "inputs": "prices" + ("".join(f" + {c}" for c in cfg["chronos"].get("past_covariates") or [])),
                    "context": f"{cfg['chronos']['context_days']} days ending with day T-{h}",
                    "issue_time": f"{cfg['publication_hour_local']}:00 local on T-{h + 1}",
                    "timing_checked": run_info["context_check"]["passed"]} for h in horizons]

    # ---- external forecasts (e.g. XGBoost), scored on the same rows
    for name, path in (ecfg.get("external_forecasts") or {}).items():
        for h, frame in compare.external_forecasts(name, path, eval_df, horizons, cfg).items():
            frames[h][name] = frame
            timing_rows.append({"model": name, "horizon_days": h, "inputs": f"external file {path}",
                                "context": "", "issue_time": "not checked: must be 13:00 on T-h-1 or earlier",
                                "timing_checked": False})
    models = list(dict.fromkeys(m for h in horizons for m in frames[h]))

    git = git_info()
    tags = {**git, "eval_split": args.split, "zone": cfg["zone"], "unit": unit,
            "models": ",".join(models),
            "input_file": Path(meta["input_file"]).name, "input_sha256": meta["input_sha256"],
            "data_sha256": meta["sha256"], "split_version": split.get("version", ""),
            "split_sha256": split["assignment_sha256"]}
    contract = meta["checks"]["validate"]["checks"].get("file_matches_manifest", {}).get("detail", {})
    if contract.get("manifest_sha256"):
        tags["manifest_sha256"] = contract["manifest_sha256"]
        tags["input_matches_manifest"] = str(bool(contract.get("matches"))).lower()

    # ---- evaluate + record
    mlflow.set_experiment(cfg["mlflow"]["experiment"])
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    covs = cfg["chronos"].get("past_covariates") or []
    run_name = f"chronos2-{args.split}-ctx{cfg['chronos']['context_days']}d" + \
               ("-cov" if covs else "") + f"-{stamp}"
    rows = []
    with mlflow.start_run(run_name=run_name) as parent, tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        mlflow.set_tags(tags)
        mlflow.log_params(flatten(cfg))
        mlflow.log_params(info)
        mlflow.log_params({f"split.{k}_range": f"{v[0]}..{v[1]}" for k, v in split["ranges"].items()})
        mlflow.log_input(mlflow.data.from_pandas(
            eval_df.assign(time_start_utc=eval_df["time_start_utc"].astype(str)),
            source=meta["input_file"], name=f"model_input_{cfg['zone']}_{args.split}",
            targets="price_ore_kwh"), context=args.split)
        mlflow.log_metrics({"chronos2_inference_seconds": run_info["inference_seconds"],
                            "chronos2_seconds_per_forecast": run_info["seconds_per_forecast"],
                            "timing_check_passed": float(run_info["context_check"]["passed"])})

        for h in horizons:
            common = compare.common_rows(frames[h])
            for name, frame in frames[h].items():
                f = frame[frame["time_start_utc"].isin(common)]
                res = {**score(f, factor), "n_eval_rows": len(f),
                       "n_rows_dropped": int(len(frame) - len(f))}
                with mlflow.start_run(run_name=f"{name}-h{h}", nested=True):
                    mlflow.set_tags({**tags, "model": name, "horizon_days": str(h)})
                    params = {"model": name, "horizon_days": h}
                    if name == CHRONOS:
                        params.update({**flatten(cfg["chronos"], "chronos."), **info})
                    mlflow.log_params(params)
                    mlflow.log_metrics({k: float(v) for k, v in res.items()})
                # Headline numbers on the parent too, so one row in Compare holds everything.
                mlflow.log_metrics({f"{name}_h{h}_{k}": res[k] for k in METRICS})
                rows.append({"model": name, "horizon_days": h, **res})

        # ---- present
        table = pd.DataFrame(rows)
        for h in horizons:
            plots.forecast_last_week(frames[h], tmp / f"forecast_last_week_h{h}.png", h,
                                     cfg["timezone"], unit, factor)
        plots.metrics_by_horizon(table, tmp / "metrics_by_horizon.png", unit)
        table.to_csv(tmp / "results.csv", index=False)
        (tmp / "results.md").write_text(_markdown(table), encoding="utf-8")
        pd.DataFrame(timing_rows).to_csv(tmp / "feature_timing.csv", index=False)
        write_json(tmp / "timing_check.json", run_info["context_check"])
        write_json(tmp / "data_checks.json", meta["checks"])
        all_fc = pd.concat([fr.assign(model=n, horizon_days=h) for h in horizons
                            for n, fr in frames[h].items()], ignore_index=True)
        keep = ["model", "horizon_days", "time_start_utc", "delivery_date", "tod", "price_ore_kwh", "yhat"] + \
               sorted(c for c in all_fc.columns if c.startswith("q_"))
        all_fc[keep].to_csv(tmp / "forecasts.csv.gz", index=False)
        mlflow.log_artifacts(str(tmp), artifact_path="report")
        mlflow.log_artifact(cfg["_config_path"], artifact_path="inputs")
        mlflow.log_artifact(str(processed_meta_path(cfg)), artifact_path="inputs")
        mlflow.log_artifact(str(split_path(cfg)), artifact_path="inputs")
        if LIMITATIONS.exists():
            mlflow.log_artifact(str(LIMITATIONS), artifact_path="docs")

        out_dir = reports_dir() / f"{args.split}_{cfg['zone']}"
        out_dir.mkdir(parents=True, exist_ok=True)
        table.to_csv(out_dir / "results.csv", index=False)
        for png in tmp.glob("*.png"):
            (out_dir / png.name).write_bytes(png.read_bytes())
        write_json(out_dir / "run.json", {"mlflow_run_id": parent.info.run_id,
                                          "experiment": cfg["mlflow"]["experiment"],
                                          "created_utc": stamp, **tags, **info})

    print(f"Metrics in {unit}, each horizon scored on the hours every model has a forecast for:")
    print(table.sort_values(["horizon_days", "mae"])[["horizon_days", "model", *METRICS, "n_eval_rows"]]
          .round(4).to_string(index=False))
    print(f"\nMLflow run {parent.info.run_id} in experiment '{cfg['mlflow']['experiment']}'.")
    print("Open the UI with:  mlflow ui --backend-store-uri sqlite:///mlflow.db")
    return table


def _markdown(table: pd.DataFrame) -> str:
    try:
        return table.round(3).to_markdown(index=False)
    except ImportError:
        return table.round(3).to_string(index=False)


if __name__ == "__main__":
    main()
