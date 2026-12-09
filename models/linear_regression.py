"""Linear regression for hourly SE3 prices, one model per feature set, scored on validation.

Uses the same API data and train/val/test split as baseline.py, so the results on /models compare directly.
Every model trains and scores on the same hours. All features are prices at least 24 hours old, so they
are known when forecasting the next day.

Run from the project root:
    python models/linear_regression.py          # score on validation
    python models/linear_regression.py --test   # score on the test period (use once, at the end)
"""
import sys
import time

import pandas as pd
from sklearn.linear_model import LinearRegression
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score

from baseline import TEST_END, TEST_START, VAL_END, VAL_START, load
from report import period, predictions_frame, report

TARGET = "SEK_per_kWh"
LAGS = ["lag_24", "lag_168"]
ROLLING = ["mean_168", "std_24", "same_hour_4wk"]
FEATURE_SETS = {
    "Linear regression: lag 24": ["lag_24"],
    "Linear regression: lag 24 + 168": LAGS,
    "Linear regression: lags + rolling": LAGS + ROLLING,
}


def features(price):
    """Lag and rolling features for each hour. Rolling windows end 24 hours before that hour."""
    hours = price.index
    X = pd.DataFrame(index=hours)
    X["lag_24"] = price.shift(freq="24h").reindex(hours)
    X["lag_168"] = price.shift(freq="168h").reindex(hours)
    X["mean_168"] = price.rolling("168h", min_periods=168).mean().shift(freq="24h").reindex(hours)
    X["std_24"] = price.rolling("24h", min_periods=24).std().shift(freq="24h").reindex(hours)
    X["same_hour_4wk"] = sum(price.shift(freq=f"{168 * weeks}h").reindex(hours) for weeks in range(1, 5)) / 4
    return X


def main():
    data = load()
    data = data[(data.index < pd.Timestamp.now("UTC")) & data[TARGET].notna()]  # the API also returns tomorrow
    X = features(data[TARGET]).dropna()  # the same rows for every model; the first four weeks have no full history
    y = data.loc[X.index, TARGET]

    train_end = VAL_START - pd.Timedelta(hours=1)
    X_train, y_train = X[:train_end], y[:train_end]
    y_val = y[VAL_START:VAL_END]
    test = y[TEST_START:TEST_END]  # use once, at the end
    print(f"train {len(y_train)} hours, val {len(y_val)} hours, test {len(test)} hours")

    on = "test" if "--test" in sys.argv[1:] else "val"
    start, end = (TEST_START, TEST_END) if on == "test" else (VAL_START, VAL_END)
    X_eval, actual = X[start:end], y[start:end]

    for name, feature_set in FEATURE_SETS.items():
        started = time.perf_counter()
        model = LinearRegression().fit(X_train[feature_set], y_train)
        pred = model.predict(X_eval[feature_set])

        metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred)}
        print(f"{'Test' if on == 'test' else 'Validation'} results: {name}")
        for metric, value in metrics.items():
            print(f"{metric + ':':6}{value:.4f}")

        report(
            model=name,
            params={"features": feature_set, "target": TARGET},
            split={"train": period(y_train), "val": period(y_val), "test": period(test)},
            evaluated_on=on,
            metrics=metrics,
            seconds=time.perf_counter() - started,
            predictions=predictions_frame(actual, pred),
        )


if __name__ == "__main__":
    main()
