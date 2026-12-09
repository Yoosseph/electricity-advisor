"""XGBoost for hourly prices (SE3, or --zone SE4) (from Deividas' Xgboost_hourly_price.py), in two variants.

    XGBoost             Deividas' inputs (same-hour weather and demand, calendar) plus lagged prices.
                        Weather of the same hour is not known in advance, so this one is evaluated only.
    XGBoost forecaster  Only inputs known in advance: calendar and the price 1 day, 2 days and 1 week earlier.
                        This one also forecasts the 2 Swedish days after the last known price, served by /mcp.
                        Day 2's price 1 day earlier is not known yet, so it gets the forecaster's own day-1 prediction
                        instead (recursive), and is scored that way on validation too (MAE_day2 etc.).

Both use the same API data and train/val/test split as baseline.py, so the results on /models compare directly.
Each trains RUNS seeds with early stopping on validation and keeps the one with the lowest validation RMSE.

Run from the project root:
    python models/xgboost_hourly_price.py              # score both variants on validation
    python models/xgboost_hourly_price.py --test       # score on the test period (use once, at the end)
    python models/xgboost_hourly_price.py --forecast   # retrain the forecaster on all data and release a forecast
"""
import sys
import time

import numpy as np
import pandas as pd
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score
from xgboost import XGBRegressor

from baseline import TEST_END, TEST_START, TZ, VAL_END, VAL_START, load
from report import DAYS, day2_metrics, days_ahead, period, predictions_frame, report, upload_forecast, window_metrics

TARGET = "SEK_per_kWh"
RAW_FEATURES = ["Temperature", "Wind Speed", "Cloud Coverage", "Demand_MW", "Radiation", "Sunshine"]
VARIANTS = {"XGBoost": RAW_FEATURES, "XGBoost forecaster": []}
FORECASTER = "XGBoost forecaster"
PARAMS = dict(
    n_estimators=1000, learning_rate=0.035, max_depth=5, min_child_weight=5, subsample=0.85,
    colsample_bytree=0.85, reg_alpha=0.1, reg_lambda=3, early_stopping_rounds=50,
)
RUNS = 3
LAGS = [24, 48, 168]  # hours back: same hour yesterday, two days ago and last week


def features(data, raw):
    """The given raw columns, calendar features in Swedish time and lagged prices. XGBoost handles missing values."""
    t = data.index.tz_convert(TZ)
    X = data[raw].copy()
    X["Hour"], X["DayOfWeek"], X["Month"] = t.hour, t.dayofweek, t.month
    X["IsWeekend"] = (t.dayofweek >= 5).astype(int)
    for name, value, cycle in [("Hour", t.hour, 24), ("Weekday", t.dayofweek, 7), ("YearDay", t.dayofyear - 1, 365.25)]:
        X[name + "Sin"] = np.sin(2 * np.pi * value / cycle)
        X[name + "Cos"] = np.cos(2 * np.pi * value / cycle)
    for h in LAGS:
        X[f"lag{h}"] = data[TARGET].shift(freq=f"{h}h").reindex(data.index)
    return X


def model(seed, params=PARAMS, **override):
    return XGBRegressor(objective="reg:squarederror", eval_metric="rmse", tree_method="hist", n_jobs=4,
                        random_state=seed, **{**params, **override})


def fit(X, y, params=PARAMS):
    """Train RUNS seeds on the train period with early stopping on validation; return the best (run, model)."""
    train_end = VAL_START - pd.Timedelta(hours=1)
    best = None
    for run in range(1, RUNS + 1):
        m = model(41 + run, params)
        m.fit(X[:train_end], y[:train_end], eval_set=[(X[VAL_START:VAL_END], y[VAL_START:VAL_END])], verbose=False)
        rmse = root_mean_squared_error(y[VAL_START:VAL_END], m.predict(X[VAL_START:VAL_END]))
        print(f"  run {run}: validation RMSE {rmse:.4f}, trees {m.best_iteration + 1}")
        if best is None or rmse < best[0]:
            best = (rmse, run, m)
    return best[1], best[2]


def known(data, raw):
    """Features and target for the hours that already have a price."""
    X = features(data, raw)  # before filtering, so the lags can look back across every hour
    keep = (data.index < pd.Timestamp.now("UTC")) & data[TARGET].notna()  # the API also returns tomorrow
    return X[keep], data.loc[keep, TARGET]


def evaluate(name, raw, data, on, params=PARAMS):
    started = time.perf_counter()
    X, y = known(data, raw)
    train, val, test = y[:VAL_START - pd.Timedelta(hours=1)], y[VAL_START:VAL_END], y[TEST_START:TEST_END]
    print(f"{name}: train {len(train)} hours, val {len(val)} hours, test {len(test)} hours")
    run, m = fit(X, y, params)

    start, end = (TEST_START, TEST_END) if on == "test" else (VAL_START, VAL_END)
    actual, pred = y[start:end], m.predict(X[start:end])
    metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred),
               **window_metrics(actual, pred)}
    if not raw:  # only inputs known in advance, so it can forecast day 2: yesterday's price is its own day-1 prediction
        X2 = X.copy()
        X2["lag24"] = pd.Series(m.predict(X), index=X.index).shift(freq="24h").reindex(X.index)
        metrics.update(day2_metrics(actual, pd.Series(m.predict(X2[start:end]), index=actual.index)))
    print(f"{'Test' if on == 'test' else 'Validation'} results (run {run})")
    for metric, value in metrics.items():
        print(f"{metric + ':':6}{value:.4f}")

    report(
        model=name,
        params={**params, "seed": 41 + run, "trees_used": m.best_iteration + 1, "runs": RUNS,
                "features": ", ".join(X.columns), "target": TARGET},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
        predictions=predictions_frame(actual, pred),
        curves={"val_rmse_per_tree": m.evals_result().get("validation_0", {}).get("rmse", [])},  # learning curve
    )


def forecast(data, name=FORECASTER, params=PARAMS):
    """Pick the number of trees on validation, retrain on every known hour and predict the DAYS Swedish days after the
    last known price. Day 2 gets day 1's predictions as its prices of the day before."""
    last = data[TARGET].dropna().index[-1]  # includes tomorrow's published prices
    future = pd.date_range(last + pd.Timedelta(hours=1), periods=24 * DAYS + 2, freq="h")  # +2: a 25-hour DST day
    ahead = days_ahead(future, last)
    future, ahead = future[ahead <= DAYS], ahead[ahead <= DAYS]
    frame = data.reindex(data.index.union(future))
    X, y = known(frame, [])
    run, m = fit(X, y, params)
    final = model(41 + run, params, n_estimators=m.best_iteration + 1, early_stopping_rounds=None)
    final.fit(X, y, verbose=False)
    pred = pd.Series(index=future, dtype=float)
    for day in range(1, DAYS + 1):  # each day sees the days before it, predicted
        hours = future[ahead == day]
        pred[hours] = final.predict(features(frame, []).loc[hours])
        frame.loc[hours, TARGET] = pred[hours]
    upload_forecast(name, pred, ahead=ahead)


def main():
    data = load()
    if "--forecast" in sys.argv[1:]:
        forecast(data)
        return
    on = "test" if "--test" in sys.argv[1:] else "val"
    for name, raw in VARIANTS.items():
        evaluate(name, raw, data, on)


if __name__ == "__main__":
    main()
