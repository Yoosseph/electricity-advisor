"""Naive baseline: the price at the same hour on the last published day (T-h).

For h=1 this is "same hour yesterday", as in models/baseline.py.
"""
from __future__ import annotations

import pandas as pd

from .lags import same_hour

NAME = "Naive baseline"


def forecast(df: pd.DataFrame, split: dict, eval_days: list[str], cfg: dict) -> dict:
    rows = df["delivery_date"].isin(set(eval_days))
    out = {}
    for h in sorted(int(x) for x in cfg["horizons_days"]):
        out[h] = pd.DataFrame({"time_start_utc": df.loc[rows, "time_start_utc"],
                               "yhat": same_hour(df, h)[rows]}).reset_index(drop=True)
    return {"forecasts": out,
            "params": {"method": "same hour on day T-h (the last published day)"},
            "timing": {"passed": True, "checked": "by construction (lag of h local days)",
                       "inputs": "price of day T-h"}}
