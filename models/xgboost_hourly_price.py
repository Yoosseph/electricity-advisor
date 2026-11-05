"""XGBoost for hourly SE3 prices (from Deividas' Xgboost_hourly_price.py), scored on validation.

Uses the same API data and train/val/test split as baseline.py, so the results on /models compare directly.
Trains RUNS seeds with early stopping on validation and keeps the one with the lowest validation RMSE.
Inputs: weather, demand and calendar (as in the original) plus the price at the same hour 1 day, 2 days and
1 week earlier, so the model knows the current price level.

NOTE: the weather features are observations of the same hour, so this estimates the price from that hour's
weather; it is not yet a forecast. It needs features known in advance before it can be released through /mcp.

Run from the project root:
    python models/xgboost_hourly_price.py          # result on validation
    python models/xgboost_hourly_price.py --test   # result on the test period (seed still chosen on validation)
"""
import sys
import time

import numpy as np
import pandas as pd
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score
from xgboost import XGBRegressor

from baseline import TEST_END, TEST_START, TZ, VAL_END, VAL_START, load
from report import period, report

TARGET = "SEK_per_kWh"
RAW_FEATURES = ["Temperature", "Wind Speed", "Cloud Coverage", "Demand_MW", "Radiation", "Sunshine"]
PARAMS = dict(
    n_estimators=1000, learning_rate=0.035, max_depth=5, min_child_weight=5, subsample=0.85,
    colsample_bytree=0.85, reg_alpha=0.1, reg_lambda=3, early_stopping_rounds=50,
)
RUNS = 3
LAGS = [24, 48, 168]  # hours back: same hour yesterday, two days ago and last week


def features(data):
    """Raw columns, calendar features in Swedish time and lagged prices. XGBoost handles missing values itself."""
    t = data.index.tz_convert(TZ)
    X = data[RAW_FEATURES].copy()
    X["Hour"], X["DayOfWeek"], X["Month"] = t.hour, t.dayofweek, t.month
    X["IsWeekend"] = (t.dayofweek >= 5).astype(int)
    for name, value, cycle in [("Hour", t.hour, 24), ("Weekday", t.dayofweek, 7), ("YearDay", t.dayofyear - 1, 365.25)]:
        X[name + "Sin"] = np.sin(2 * np.pi * value / cycle)
        X[name + "Cos"] = np.cos(2 * np.pi * value / cycle)
    for h in LAGS:
        X[f"lag{h}"] = data[TARGET].shift(freq=f"{h}h").reindex(data.index)
    return X


def main():
    started = time.perf_counter()
    data = load()
    X = features(data)  # before filtering, so the lags can look back across every hour
    keep = (data.index < pd.Timestamp.now("UTC")) & data[TARGET].notna()  # the API also returns tomorrow
    X, y = X[keep], data.loc[keep, TARGET]

    train_end = VAL_START - pd.Timedelta(hours=1)
    X_train, y_train = X[:train_end], y[:train_end]
    X_val, y_val = X[VAL_START:VAL_END], y[VAL_START:VAL_END]
    X_test, test = X[TEST_START:TEST_END], y[TEST_START:TEST_END]  # use once, at the end
    print(f"train {len(y_train)} hours, val {len(y_val)} hours, test {len(test)} hours")

    best = None
    for run in range(1, RUNS + 1):
        model = XGBRegressor(objective="reg:squarederror", eval_metric="rmse", tree_method="hist", n_jobs=4,
                             random_state=41 + run, **PARAMS)
        model.fit(X_train, y_train, eval_set=[(X_val, y_val)], verbose=False)
        rmse = root_mean_squared_error(y_val, model.predict(X_val))
        print(f"run {run}: validation RMSE {rmse:.4f}, trees {model.best_iteration + 1}")
        if best is None or rmse < best[0]:
            best = (rmse, run, model)
    _, run, model = best

    on = "test" if "--test" in sys.argv[1:] else "val"
    X_eval, y_eval = (X_test, test) if on == "test" else (X_val, y_val)
    pred = model.predict(X_eval)
    metrics = {"MAE": mean_absolute_error(y_eval, pred), "RMSE": root_mean_squared_error(y_eval, pred), "R2": r2_score(y_eval, pred)}
    print(f"{'Test' if on == 'test' else 'Validation'} results (run {run})")
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model="XGBoost",
        params={**PARAMS, "seed": 41 + run, "trees_used": model.best_iteration + 1, "runs": RUNS,
                "features": ", ".join(X.columns), "target": TARGET},
        split={"train": period(y_train), "val": period(y_val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
    )


if __name__ == "__main__":
    main()
