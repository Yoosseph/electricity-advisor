"""Steps 4-6: forecast with every chosen model, evaluate, present in MLflow.

Usage:
    python -m workflow.evaluate                              # validation set (default)
    python -m workflow.evaluate --models naive,chronos2      # only these models
    python -m workflow.evaluate --post                       # also post the results to /models
    python -m workflow.evaluate --split test --final-test    # ONE-TIME final evaluation

Browse results:
    mlflow ui --backend-store-uri sqlite:///mlflow.db        # http://127.0.0.1:5000

Every model (workflow/models/) is scored by the same code, in SEK/kWh, on the same split
and, per horizon, on the same hours: only hours where every model has a forecast count.
One parent run per evaluation, one child run per model x horizon.
Recorded:
  * params     the whole workflow.yaml; per model its settings and versions
  * metrics    MAE, RMSE (SEK/kWh) and R² per model and horizon
  * tags       git commit + dirty flag, input-file / data-contract / model-table / split
               hashes, contract version, eval split, model
  * inputs     the evaluated data (MLflow dataset tracking, with its digest)
  * artifacts  config, data contract, data checks, split file, timing per model, results
               table, forecast plots, metric-by-horizon plot, all forecasts (csv), limitations
"""
from __future__ import annotations

import argparse
import os
import sys
import tempfile
import time
import warnings
from datetime import datetime, timezone
from pathlib import Path

os.environ.setdefault("MLFLOW_DISABLE_AGENT_HINT", "1")
warnings.filterwarnings("ignore", category=UserWarning, module=r"mlflow\..*")

import mlflow
import pandas as pd

from . import metrics as M
from . import models as registry
from . import plots
from .common import (LIMITATIONS, flatten, git_info, load_config, processed_meta_path,
                     reports_dir, split_path, work_dir, write_json)
from .data import load_processed
from .split import load_split

METRICS = ["mae", "rmse", "r2"]
UNIT = "SEK/kWh"


# ---------------------------------------------------------------- test-set lock
def guard_test_set(cfg: dict, split_name: str, keys: list[str], names: dict[str, str],
                   final_test: bool, allow_repeat: bool, post: bool) -> None:
    """The test set is evaluated once per model: refused without --final-test, and refused
    for a model that already has a test run (in this MLflow store, or on the site)."""
    if split_name != "test":
        return
    if not final_test:
        sys.exit("The test set is locked. Pass --final-test only for the final, reported evaluation.")
    if allow_repeat:
        return
    done = set()
    exp = mlflow.get_experiment_by_name(cfg["mlflow"]["experiment"])
    if exp is not None:
        prev = mlflow.search_runs([exp.experiment_id], filter_string="tags.eval_split = 'test'")
        if "tags.model" in prev:
            done |= set(prev["tags.model"].dropna()) & set(keys)
    if post:
        from .site import site_name, tested_on_site
        posted = {site_name(names[k], h): k for k in keys for h in cfg["horizons_days"]}
        done |= {posted[n] for n in tested_on_site(list(posted))}
    if done:
        sys.exit(f"The test set was already evaluated for {sorted(done)}. Re-using it for model "
                 "selection would leak. Leave those models out, or pass --allow-repeat-test "
                 "only if you understand why.")


def score(frame: pd.DataFrame) -> dict:
    y, yhat = frame["price_sek_kwh"].to_numpy(), frame["yhat"].to_numpy()
    return {"mae": M.mae(y, yhat), "rmse": M.rmse(y, yhat), "r2": M.r2(y, yhat)}


def common_rows(frames: dict[str, pd.DataFrame]) -> pd.Index:
    """Hours (time_start_utc) where every model has a forecast."""
    keys = None
    for f in frames.values():
        k = pd.Index(f.loc[f["yhat"].notna(), "time_start_utc"])
        keys = k if keys is None else keys.intersection(k)
    return keys if keys is not None else pd.Index([])


# ---------------------------------------------------------------- main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    ap.add_argument("--models", default=None, help="comma separated, default: models in workflow.yaml")
    ap.add_argument("--split", choices=["val", "test"], default="val")
    ap.add_argument("--final-test", action="store_true")
    ap.add_argument("--allow-repeat-test", action="store_true")
    ap.add_argument("--post", action="store_true", help="post the results to the site's /models page")
    args = ap.parse_args(argv)
    cfg = load_config(args.config)
    keys = [k.strip() for k in (args.models.split(",") if args.models else cfg["models"]) if k.strip()]
    mods = {k: registry.get(k) for k in keys}
    names = {k: m.NAME for k, m in mods.items()}

    os.chdir(work_dir())  # keep sqlite:///mlflow.db and artifacts inside the project
    mlflow.set_tracking_uri(cfg["mlflow"]["tracking_uri"])
    guard_test_set(cfg, args.split, keys, names, args.final_test, args.allow_repeat_test, args.post)

    df_all, meta = load_processed(cfg)
    split = load_split(cfg)
    if split.get("data_sha256") != meta["sha256"]:
        sys.exit("The split was made from a different model table. Re-run `python -m workflow.split`.")
    missing = [c for c in (cfg["chronos2"].get("past_covariates") or []) if c not in df_all.columns]
    if missing:
        sys.exit(f"Covariates {missing} are not in the model table. Re-run `python -m workflow.data` "
                 "(and `workflow.split`) after changing chronos2.past_covariates.")

    eval_days = sorted(split["days"][args.split])
    eval_df = df_all[df_all["delivery_date"].isin(set(eval_days))].copy()
    # Nothing after the evaluated period is visible to any model. For validation this keeps
    # the locked test days out of every model input.
    df_hist = df_all[df_all["delivery_date"] <= eval_days[-1]].reset_index(drop=True)
    horizons = sorted(int(h) for h in cfg["horizons_days"])

    # ---- forecast: every model gets the same data, split and days
    results, seconds = {}, {}
    for k, mod in mods.items():
        print(f"forecast: {mod.NAME}, {len(eval_days)} {args.split} days x horizons {horizons}")
        t0 = time.perf_counter()
        res = mod.forecast(df_hist, split, eval_days, cfg)
        seconds[k] = time.perf_counter() - t0
        if not res["timing"]["passed"]:
            raise RuntimeError(f"{mod.NAME}: timing check failed: {res['timing']}")
        if set(res["forecasts"]) != set(horizons):
            raise RuntimeError(f"{mod.NAME} returned horizons {sorted(res['forecasts'])}, expected {horizons}")
        results[k] = res
    # frames[h][model] = eval rows with a yhat column (SEK/kWh)
    frames = {h: {k: eval_df.merge(results[k]["forecasts"][h], on="time_start_utc", how="left")
                  for k in keys} for h in horizons}

    tags = {**git_info(), "eval_split": args.split, "zone": cfg["zone"], "unit": UNIT,
            "models": ",".join(keys),
            "input_file": Path(meta["input_file"]).name, "input_source": meta["input_source"],
            "input_sha256": meta["input_sha256"], "data_sha256": meta["sha256"],
            "manifest_sha256": meta["contract"]["sha256"], "contract_version": meta["contract"]["version"],
            "split_version": split.get("version", ""), "split_sha256": split["assignment_sha256"]}

    # ---- evaluate + record
    mlflow.set_experiment(cfg["mlflow"]["experiment"])
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    rows = []
    with mlflow.start_run(run_name=f"{args.split}-{'+'.join(keys)}-{stamp}") as parent, \
            tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        mlflow.set_tags(tags)
        mlflow.log_params(flatten(cfg))
        mlflow.log_params({f"split.{k}_range": f"{v[0]}..{v[1]}" for k, v in split["ranges"].items()})
        mlflow.log_input(mlflow.data.from_pandas(
            eval_df.assign(time_start_utc=eval_df["time_start_utc"].astype(str)),
            source=meta["input_file"], name=f"model_input_{cfg['zone']}_{args.split}",
            targets="price_sek_kwh"), context=args.split)
        mlflow.log_metrics({f"{k}_seconds": round(s, 2) for k, s in seconds.items()})

        for h in horizons:
            common = common_rows(frames[h])
            for k, frame in frames[h].items():
                f = frame[frame["time_start_utc"].isin(common)]
                res = {**score(f), "n_eval_rows": len(f), "n_rows_dropped": int(len(frame) - len(f))}
                with mlflow.start_run(run_name=f"{k}-h{h}", nested=True):
                    mlflow.set_tags({**tags, "model": k, "model_name": names[k], "horizon_days": str(h)})
                    mlflow.log_params({"model": k, "horizon_days": h, **results[k]["params"]})
                    mlflow.log_metrics({m: float(v) for m, v in {**res, **results[k].get("metrics", {})}.items()})
                # Headline numbers on the parent too, so one row in Compare holds everything.
                mlflow.log_metrics({f"{k}_h{h}_{m}": res[m] for m in METRICS})
                rows.append({"model": k, "horizon_days": h, **res})

        # ---- present
        table = pd.DataFrame(rows)
        for h in horizons:
            plots.forecast_last_week(frames[h], tmp / f"forecast_last_week_h{h}.png", h,
                                     cfg["timezone"], UNIT, names)
        plots.metrics_by_horizon(table, tmp / "metrics_by_horizon.png", UNIT)
        table.to_csv(tmp / "results.csv", index=False)
        (tmp / "results.md").write_text(_markdown(table), encoding="utf-8")
        pd.DataFrame([{"model": k, "horizon_days": h, "issue_time": f"{cfg['publication_hour_local']}:00 local on T-{h + 1}",
                       "inputs": results[k]["timing"].get("inputs", ""),
                       "timing_checked": results[k]["timing"].get("checked", "")}
                      for k in keys for h in horizons]).to_csv(tmp / "feature_timing.csv", index=False)
        write_json(tmp / "timing_checks.json", {k: r["timing"] for k, r in results.items()})
        write_json(tmp / "data_checks.json", meta["checks"])
        all_fc = pd.concat([fr.assign(model=k, horizon_days=h) for h in horizons
                            for k, fr in frames[h].items()], ignore_index=True)
        keep = ["model", "horizon_days", "time_start_utc", "delivery_date", "tod", "price_sek_kwh", "yhat"] + \
               sorted(c for c in all_fc.columns if c.startswith("q_"))
        all_fc[keep].to_csv(tmp / "forecasts.csv.gz", index=False)
        mlflow.log_artifacts(str(tmp), artifact_path="report")
        mlflow.log_artifact(cfg["_config_path"], artifact_path="inputs")
        mlflow.log_artifact(str(processed_meta_path(cfg)), artifact_path="inputs")
        mlflow.log_artifact(str(split_path(cfg)), artifact_path="inputs")
        mlflow.log_artifact(meta["contract"]["file"], artifact_path="inputs")
        if LIMITATIONS.exists():
            mlflow.log_artifact(str(LIMITATIONS), artifact_path="docs")

        out_dir = reports_dir() / f"{args.split}_{cfg['zone']}"
        out_dir.mkdir(parents=True, exist_ok=True)
        table.to_csv(out_dir / "results.csv", index=False)
        for png in tmp.glob("*.png"):
            (out_dir / png.name).write_bytes(png.read_bytes())
        write_json(out_dir / "run.json", {"mlflow_run_id": parent.info.run_id,
                                          "experiment": cfg["mlflow"]["experiment"],
                                          "created_utc": stamp, **tags})

    print(f"\nMetrics in {UNIT}, each horizon scored on the hours every model has a forecast for:")
    print(table.sort_values(["horizon_days", "mae"])[["horizon_days", "model", *METRICS, "n_eval_rows"]]
          .round(4).to_string(index=False))
    print(f"\nMLflow run {parent.info.run_id} in experiment '{cfg['mlflow']['experiment']}'.")
    print("Open the UI with:  mlflow ui --backend-store-uri sqlite:///mlflow.db")
    if args.post:
        from .site import post
        post(table, names, {k: r["params"] for k, r in results.items()}, df_hist, split,
             args.split, seconds, tags, cfg)
    return table


def _markdown(table: pd.DataFrame) -> str:
    try:
        return table.round(3).to_markdown(index=False)
    except ImportError:
        return table.round(3).to_string(index=False)


if __name__ == "__main__":
    main()
