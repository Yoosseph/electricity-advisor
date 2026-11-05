"""Forecasts made outside this workflow (e.g. XGBoost), scored next to Chronos-2.

Fair-comparison rules applied here and in evaluate.py:
  * same evaluated hours: per horizon, every model is scored only on the hours where ALL
    models have a forecast (the common rows), so nobody gets easier or fewer hours
  * same timing: horizon h = forecast for day T issued at 13:00 on T-h-1, when prices up to
    day T-h are known (checked for Chronos-2; external files are trusted)
  * same split, same unit, same metric code (workflow/metrics.py)
"""
from __future__ import annotations

import sys
from pathlib import Path

import pandas as pd

from .common import ROOT


def external_forecasts(name: str, path: str, eval_df: pd.DataFrame, horizons: list[int],
                       cfg: dict) -> dict[int, pd.DataFrame]:
    """Load a predictions CSV (time_utc, horizon_days, yhat in the target unit) per horizon."""
    p = Path(path)
    p = p if p.is_absolute() else ROOT / p
    if not p.exists():
        sys.exit(f"External forecasts for '{name}' not found: {p}")
    ext = pd.read_csv(p)
    missing = [c for c in ("time_utc", "yhat") if c not in ext.columns]
    if missing:
        sys.exit(f"{p.name} needs the columns time_utc and yhat (missing {missing}).")
    if "horizon_days" not in ext.columns:
        ext["horizon_days"] = 1
    ext["time_start_utc"] = pd.to_datetime(ext["time_utc"], utc=True)
    # Same unit conversion as the target column (e.g. SEK/kWh -> öre/kWh).
    ext["yhat"] = pd.to_numeric(ext["yhat"], errors="coerce") * float(cfg["data"].get("target_scale", 1))
    if ext.duplicated(["time_start_utc", "horizon_days"]).any():
        sys.exit(f"{p.name} has more than one forecast for the same hour and horizon.")
    out = {}
    for h in horizons:
        part = ext.loc[ext["horizon_days"] == h, ["time_start_utc", "yhat"]]
        if len(part):
            out[h] = eval_df.merge(part, on="time_start_utc", how="left")
    if not out:
        sys.exit(f"{p.name} has no rows for horizons {horizons}.")
    return out


def common_rows(frames: dict[str, pd.DataFrame]) -> pd.Index:
    """Hours (time_start_utc) where every model has a forecast."""
    keys = None
    for f in frames.values():
        k = pd.Index(f.loc[f["yhat"].notna(), "time_start_utc"])
        keys = k if keys is None else keys.intersection(k)
    return keys if keys is not None else pd.Index([])
