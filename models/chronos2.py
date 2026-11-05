"""Chronos-2 (amazon/chronos-2) for hourly SE3 prices, zero-shot, scored on validation.

Uses the same API data and train/val/test split as baseline.py, so the results on /models compare directly.
No training: the pretrained model reads the last CONTEXT_DAYS of prices and forecasts ahead.

Forecast setup (day-ahead, like the naive baseline's "same hour yesterday"): every validation day D is
forecast from prices up to the end of day D-1 only, i.e. what is known when D-1's prices are published.
The weather and demand columns are not used.

Run from the project root (the first run downloads the model, about 0.5 GB):
    python models/chronos2.py              # score on validation
    python models/chronos2.py --test       # score on the test period (use once, at the end)
    python models/chronos2.py --forecast   # release a forecast for the day after the last known price (/mcp)
"""
import sys
import time

import numpy as np
import pandas as pd
import torch
from chronos import BaseChronosPipeline
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score

from baseline import TEST_END, TEST_START, TZ, VAL_END, VAL_START, load
from report import period, report, upload_forecast

TARGET = "SEK_per_kWh"
MODEL_ID = "amazon/chronos-2"
CONTEXT_DAYS = 56  # hours of history per forecast = 24 * CONTEXT_DAYS
BATCH_SIZE = 16
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"


def forecast_days(pipeline, price, days, h=1):
    """Median forecast for every hour of each local day D, from the prices up to the end of day D-h only."""
    contexts, targets, lengths = [], [], []
    for day in days:
        start, end = day.tz_localize(TZ), (day + pd.Timedelta(days=1)).tz_localize(TZ)
        cutoff = (day - pd.Timedelta(days=h - 1)).tz_localize(TZ)
        history = price[price.index < cutoff].tail(24 * CONTEXT_DAYS)  # nothing after day D-h
        contexts.append(history.to_numpy(dtype="float32"))
        targets.append(pd.date_range(start, end, freq="h", inclusive="left").tz_convert("UTC"))
        lengths.append(len(pd.date_range(cutoff, end, freq="h", inclusive="left")))

    horizon = max(lengths)  # hours from the cutoff to the end of day D (DST days differ by one)
    preds = []
    for i in range(0, len(contexts), BATCH_SIZE):
        quantiles, _ = pipeline.predict_quantiles(contexts[i:i + BATCH_SIZE], prediction_length=horizon,
                                                  quantile_levels=[0.5])
        preds += [q[0, :, 0].cpu().numpy() for q in quantiles]
    return pd.concat([pd.Series(p[n - len(t):n], index=t) for p, t, n in zip(preds, targets, lengths)])


def main():
    started = time.perf_counter()
    data = load()
    price = data.loc[(data.index < pd.Timestamp.now("UTC")) & data[TARGET].notna(), TARGET]  # the API also returns tomorrow

    train = price[:VAL_START - pd.Timedelta(hours=1)]
    val = price[VAL_START:VAL_END]
    test = price[TEST_START:TEST_END]  # use once, at the end
    print(f"train {len(train)} hours, val {len(val)} hours, test {len(test)} hours")

    pipeline = BaseChronosPipeline.from_pretrained(MODEL_ID, device_map=DEVICE)
    on = "test" if "--test" in sys.argv[1:] else "val"
    actual = test if on == "test" else val
    days = pd.DatetimeIndex(sorted(set(actual.index.tz_convert(TZ).normalize().tz_localize(None))))
    print(f"forecasting {len(days)} days on {DEVICE}")
    pred = forecast_days(pipeline, price, days).reindex(actual.index)

    metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred)}
    print("Test results" if on == "test" else "Validation results")
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model="Chronos-2",
        params={"model_id": MODEL_ID, "zero_shot": True, "context_days": CONTEXT_DAYS,
                "method": "day D forecast from prices up to the end of day D-1", "point_forecast": "median",
                "device": DEVICE, "target": TARGET},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
    )


def forecast():
    """Release a forecast for the Swedish day after the last known price, served by /mcp."""
    price = load()[TARGET].dropna()  # includes tomorrow's published prices
    day = (price.index[-1].tz_convert(TZ) + pd.Timedelta(hours=1)).normalize().tz_localize(None)
    pipeline = BaseChronosPipeline.from_pretrained(MODEL_ID, device_map=DEVICE)
    pred = forecast_days(pipeline, price, [day])
    upload_forecast("Chronos-2", pred[pred.index > price.index[-1]])


if __name__ == "__main__":
    forecast() if "--forecast" in sys.argv[1:] else main()
