"""Naive baseline for hourly SE3 prices: same hour yesterday, scored on validation.

Run from the project root:
    python models/baseline.py
"""
import time

import pandas as pd
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score

from report import period, report

URL = "https://electricity-advisor.electricityadvisor.workers.dev/api/hourly"
HEADERS = {"User-Agent": "electricity-advisor-course-project/0.1"}  # the API rejects Python's default

# Time-based split in Swedish local time, both ends included
TZ = "Europe/Stockholm"
VAL_START = pd.Timestamp("2025-10-03 22:00", tz=TZ)
VAL_END = pd.Timestamp("2026-02-15 16:00", tz=TZ)
TEST_START = pd.Timestamp("2026-02-15 17:00", tz=TZ)
TEST_END = pd.Timestamp("2026-06-28 11:00", tz=TZ)


def main():
    started = time.perf_counter()
    # from is in UTC, and the first Swedish hour is 2022-10-31 23:00 UTC
    data = pd.read_csv(
        f"{URL}?format=csv&from=2022-10-31",
        parse_dates=["time_utc"],
        index_col="time_utc",
        storage_options=HEADERS,
    )
    price = data.loc[data.index < pd.Timestamp.now("UTC"), "SEK_per_kWh"]  # the API also returns tomorrow

    train = price[:VAL_START - pd.Timedelta(hours=1)]
    val = price[VAL_START:VAL_END]
    test = price[TEST_START:TEST_END]  # use once, at the end
    print(f"train {len(train)} hours, val {len(val)} hours, test {len(test)} hours")

    pred = price.shift(freq="24h").reindex(val.index)

    metrics = {"MAE": mean_absolute_error(val, pred), "RMSE": root_mean_squared_error(val, pred), "R2": r2_score(val, pred)}
    print('Validation results')
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model="Naive baseline",
        params={"method": "same hour yesterday", "lag_hours": 24, "target": "SEK_per_kWh"},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on="val",
        metrics=metrics,
        seconds=time.perf_counter() - started,
    )


if __name__ == "__main__":
    main()
