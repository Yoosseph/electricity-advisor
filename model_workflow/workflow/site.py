"""Connects the workflow to the team's site, so its results show next to the other model
runs on /models. Uses models/report.py, like every model script.

Needs SITE_URL and INGEST_TOKEN (the GitHub Action has them as secrets); without them the
runs are only printed. Only h=1 is posted, one row per model as "<model> (workflow)", so
these runs never mix with, or change the release gate of, the scripts' own runs. The other
horizons are in MLflow and the reports.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "models"))
from report import report  # noqa: E402


def site_name(name: str) -> str:
    return f"{name} (workflow)"


def tested_on_site(names: list[str]) -> list[str]:
    """Site runs already evaluated on test, for these posted names (the lock in CI, where
    the local MLflow store starts empty every time)."""
    site = os.environ.get("SITE_URL", "").rstrip("/")
    if not site:
        return []
    import requests
    runs = requests.get(site + "/api/results", timeout=30).json()
    return sorted({r["model"] for r in runs if r.get("evaluated_on") == "test" and r["model"] in names})


def _period(df: pd.DataFrame, days: list[str], tz: str) -> dict:
    t = df.loc[df["delivery_date"].isin(set(days)), "time_start_utc"].dt.tz_convert(tz)
    return {"from": t.iloc[0].isoformat(timespec="minutes"), "to": t.iloc[-1].isoformat(timespec="minutes"),
            "hours": int(len(t))}


def post(table: pd.DataFrame, names: dict[str, str], params: dict[str, dict], df: pd.DataFrame,
         split: dict, split_name: str, seconds: dict[str, float], tags: dict, cfg: dict) -> None:
    periods = {k: _period(df, split["days"][k], cfg["timezone"]) for k in ("train", "val", "test")
               if df["delivery_date"].isin(set(split["days"][k])).any()}
    for r in table[table["horizon_days"] == 1].itertuples():
        report(model=site_name(names[r.model]),
               params={**params[r.model], "horizon_days": int(r.horizon_days), "n_eval_hours": int(r.n_eval_rows),
                       "scored_on": "hours every model has a forecast for",
                       "input_sha256": tags["input_sha256"][:12], "split_sha256": tags["split_sha256"][:12]},
               split=periods, evaluated_on=split_name,
               metrics={"MAE": r.mae, "RMSE": r.rmse, "R2": r.r2}, seconds=seconds.get(r.model, 0.0))
