"""XGBoost forecaster from models/xgboost_hourly_price.py, one model per horizon.

Uses the same parameters, seeds and calendar features as that script (imported from it, so
changes there apply here too). Its lags of 1 day, 2 days and 1 week only hold for h=1; here
they are taken relative to the last published day, so for horizon h the lags are the same
hour on days T-h-o for o in xgboost.lag_days (default 0, 1, 6 = the script's 24/48/168 h at
h=1). Trained on the train days, early stopping and seed choice on validation (as in the script).

The script's other variant (same-hour weather and demand) is not run here: those values are
not known when the forecast is made.
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd

from .lags import same_hour

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "models"))
from xgboost_hourly_price import PARAMS, RUNS, features, model  # noqa: E402

NAME = "XGBoost forecaster"


def _features(df: pd.DataFrame, h: int, lag_days: list[int]) -> pd.DataFrame:
    data = df.set_index("time_start_utc")[["price_sek_kwh"]].rename(columns={"price_sek_kwh": "SEK_per_kWh"})
    X = features(data, [])                                   # the script's calendar features
    X = X.drop(columns=[c for c in X.columns if c.startswith("lag")]).reset_index(drop=True)
    for o in lag_days:
        X[f"price_day_T-{h + o}"] = same_hour(df, h + o).to_numpy()
    return X


def forecast(df: pd.DataFrame, split: dict, eval_days: list[str], cfg: dict) -> dict:
    lag_days = [int(o) for o in (cfg.get("xgboost") or {}).get("lag_days", [0, 1, 6])]
    day = df["delivery_date"]
    train, val = day.isin(set(split["days"]["train"])), day.isin(set(split["days"]["val"]))
    rows = day.isin(set(eval_days))
    y = df["price_sek_kwh"].to_numpy()
    out, params = {}, {**PARAMS, "runs": RUNS, "lag_days": lag_days}
    for h in sorted(int(x) for x in cfg["horizons_days"]):
        X = _features(df, h, lag_days)
        best = None
        for run in range(1, RUNS + 1):
            m = model(41 + run)
            m.fit(X[train], y[train], eval_set=[(X[val], y[val])], verbose=False)
            rmse = float(np.sqrt(np.mean((m.predict(X[val]) - y[val]) ** 2)))
            if best is None or rmse < best[0]:
                best = (rmse, run, m)
        _, run, m = best
        print(f"  h={h}: seed {41 + run}, {m.best_iteration + 1} trees")
        params.update({f"h{h}.seed": 41 + run, f"h{h}.trees_used": m.best_iteration + 1})
        out[h] = pd.DataFrame({"time_start_utc": df.loc[rows, "time_start_utc"].to_numpy(),
                               "yhat": m.predict(X[rows])})
    params["features"] = ", ".join(X.columns)
    return {"forecasts": out, "params": params,
            "timing": {"passed": True, "checked": "by construction (lags of h local days or more)",
                       "inputs": f"calendar + price of days T-h-o, o in {lag_days}"}}
