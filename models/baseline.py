"""Naive baseline for hourly prices: same hour yesterday, scored on validation.

Day 2 (two days after the last known price) can't use yesterday, which is not known yet: it is the same hour two days
before, i.e. the last known day repeated. Scored on validation too, as MAE_day2 etc.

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

from report import (DAYS, DEFAULT_ZONE, ZONE, day2_metrics, days_ahead, period, predictions_frame, report, upload_forecast,
                    window_metrics, zone_param)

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


def load_covariates(zone=None):
    """Weather covariates (GET /api/covariates, see weather_covariates in pipeline/sources.py) on an hourly UTC index.
    Of zone (default ZONE): the columns are its covariate cities (pipeline/bidding_zones.json), e.g. temperature_2m_sthlm for SE3."""
    df = pd.read_json(SITE_URL.rstrip("/") + "/api/covariates?from=2022-10-30" + zone_param(zone=zone), storage_options=HEADERS)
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
    pred2 = price.shift(freq="48h").reindex(actual.index)  # day 2: the same hour two days before

    metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred),
               **window_metrics(actual, pred), **day2_metrics(actual, pred2)}
    print('Test results' if on == "test" else 'Validation results')
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model="Naive baseline",
        params={"method": "same hour yesterday", "lag_hours": 24, "day2_lag_hours": 48, "target": "SEK_per_kWh"},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
        predictions=predictions_frame(actual, pred),
    )


def forecast():
    """Release the DAYS Swedish days after the last known price: day 1 from 24 h before, day 2 from 48 h before."""
    known = load()["SEK_per_kWh"].dropna()  # includes tomorrow's published prices
    last = known.index[-1]
    hours = pd.date_range(last + pd.Timedelta(hours=1), periods=24 * DAYS + 2, freq="h")  # +2: a 25-hour DST day
    ahead = days_ahead(hours, last)
    hours, ahead = hours[ahead <= DAYS], ahead[ahead <= DAYS]
    pred = known.shift(freq="24h").reindex(hours).where(ahead == 1, known.shift(freq="48h").reindex(hours))
    upload_forecast("Naive baseline", pred.dropna(), ahead=ahead)


if __name__ == "__main__":
    forecast() if "--forecast" in sys.argv[1:] else main()
