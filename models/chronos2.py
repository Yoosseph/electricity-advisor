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
from report import interval_metrics, period, report, upload_forecast, window_metrics

TARGET = "SEK_per_kWh"
MODEL_ID = "amazon/chronos-2"
CONTEXT_DAYS = 56  # hours of history per forecast = 24 * CONTEXT_DAYS
BATCH_SIZE = 16
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
INTERVAL = (0.1, 0.5, 0.9)  # quantiles scored: an 80% interval around the median


def forecast_days(pipeline, price, days, covariates=None, future=()):
    """Median forecast for every hour of each local day (see forecast_quantiles)."""
    return forecast_quantiles(pipeline, price, days, covariates, future)[0.5]


def forecast_quantiles(pipeline, price, days, covariates=None, future=(), levels=(0.5,)):
    """Forecast of the given quantiles (one column each) for every hour of each local day, from the prices before that day only.

    covariates: optional DataFrame on the price's UTC index. Every column is given for the context hours;
    the columns named in `future` are also given for the forecast day (known in advance).
    """
    targets = [pd.date_range(day.tz_localize(TZ), (day + pd.Timedelta(days=1)).tz_localize(TZ), freq="h",
                             inclusive="left").tz_convert("UTC") for day in days]
    horizon = max(len(t) for t in targets)  # 23, 24 or 25 hours (DST)
    contexts = []
    for hours in targets:
        history = price[price.index < hours[0]].tail(24 * CONTEXT_DAYS)  # nothing from day D itself
        if covariates is None:
            contexts.append(history.to_numpy(dtype="float32"))
            continue
        context = {"target": history.to_numpy(dtype="float32"),
                   "past_covariates": {c: covariates.loc[history.index, c].to_numpy(dtype="float32") for c in covariates}}
        if future:
            ahead = pd.date_range(hours[0], periods=horizon, freq="h")
            context["future_covariates"] = {c: covariates.loc[ahead, c].to_numpy(dtype="float32") for c in future}
        contexts.append(context)

    preds = []
    for i in range(0, len(contexts), BATCH_SIZE):
        quantiles, _ = pipeline.predict_quantiles(contexts[i:i + BATCH_SIZE], prediction_length=horizon,
                                                  quantile_levels=list(levels))
        preds += [q[0].cpu().numpy() for q in quantiles]  # hours x levels
    return pd.concat([pd.DataFrame(p[:len(t)], index=t, columns=list(levels)) for p, t in zip(preds, targets)])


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
    q = forecast_quantiles(pipeline, price, days, levels=INTERVAL).reindex(actual.index)
    pred = q[0.5]

    metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred),
               **window_metrics(actual, pred), **interval_metrics(actual, q[INTERVAL[0]], q[INTERVAL[-1]])}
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
