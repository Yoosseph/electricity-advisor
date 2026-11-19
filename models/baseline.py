"""Naive baseline for hourly prices: same hour yesterday, scored on validation.

Run from the project root (every model script takes --zone SE4 for another bidding zone; default SE3):
    python models/baseline.py              # evaluate on validation, result shown on /models
    python models/baseline.py --test       # evaluate on the test period instead (use once, at the end)
    python models/baseline.py --forecast   # release a forecast for the hours after the last known price (/mcp)
"""
import os
import sys
import time

import pandas as pd
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score

from report import DEFAULT_ZONE, ZONE, period, report, upload_forecast, window_metrics, zone_param

# The site the pipeline uploads to. SITE_URL (set in the workflows) wins, so moving the site only needs that secret changed.
SITE_URL = os.environ.get("SITE_URL") or "https://electricity-advisor.electroadvisor.workers.dev"
URL = SITE_URL.rstrip("/") + "/api/hourly"
HEADERS = {"User-Agent": "electricity-advisor-course-project/0.1"}  # the API rejects Python's default

# Time-based split in Swedish local time, both ends included (the same for every zone)
TZ = "Europe/Stockholm"
VAL_START = pd.Timestamp("2025-10-03 22:00", tz=TZ)
VAL_END = pd.Timestamp("2026-02-15 16:00", tz=TZ)
TEST_START = pd.Timestamp("2026-02-15 17:00", tz=TZ)
TEST_END = pd.Timestamp("2026-06-28 11:00", tz=TZ)


def load():
    # from is in UTC, and the first Swedish hour is 2022-10-31 23:00 UTC
    return pd.read_csv(
        f"{URL}?format=csv&from=2022-10-31" + zone_param(),
        parse_dates=["time_utc"],
        index_col="time_utc",
        storage_options=HEADERS,
    )


def load_covariates():
    """Weather covariates (GET /api/covariates, see weather_covariates in pipeline/sources.py) on an hourly UTC index.
    Only SE3 has them (Chronos-2 V3)."""
    if ZONE != DEFAULT_ZONE:
        raise SystemExit(f"weather covariates are only stored for {DEFAULT_ZONE}, not {ZONE}")
    df = pd.read_json(SITE_URL.rstrip("/") + "/api/covariates?from=2022-10-30", storage_options=HEADERS)
    return df.set_index(pd.to_datetime(df.pop("time_utc"), utc=True))


def main():
    started = time.perf_counter()
    data = load()
    price = data.loc[data.index < pd.Timestamp.now("UTC"), "SEK_per_kWh"]  # the API also returns tomorrow

    train = price[:VAL_START - pd.Timedelta(hours=1)]
    val = price[VAL_START:VAL_END]
    test = price[TEST_START:TEST_END]  # use once, at the end
    print(f"train {len(train)} hours, val {len(val)} hours, test {len(test)} hours")

    on = "test" if "--test" in sys.argv[1:] else "val"
    actual = test if on == "test" else val
    pred = price.shift(freq="24h").reindex(actual.index)

    metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred),
               **window_metrics(actual, pred)}
    print('Test results' if on == "test" else 'Validation results')
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model="Naive baseline",
        params={"method": "same hour yesterday", "lag_hours": 24, "target": "SEK_per_kWh"},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
    )


def forecast():
    known = load()["SEK_per_kWh"].dropna()  # includes tomorrow's published prices
    pred = known.shift(freq="24h")
    upload_forecast("Naive baseline", pred[pred.index > known.index[-1]])


if __name__ == "__main__":
    forecast() if "--forecast" in sys.argv[1:] else main()
