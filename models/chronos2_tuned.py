"""Chronos-2 (amazon/chronos-2) with a LoRA adapter fine-tuned on hourly SE3 prices, scored on validation.

Same data, train/val/test split, day-ahead setup and metrics as chronos2.py (the zero-shot version), so the
results on /models compare directly. Only the weights differ: weights/chronos2-lora is a LoRA adapter
(rank 8, lr 1e-4, 500 steps, batch size 16) fine-tuned on the prices before VAL_START only.
Loading the adapter needs `peft`.

Run from the project root (the first run downloads the base model, about 0.5 GB):
    python models/chronos2_tuned.py              # score on validation
    python models/chronos2_tuned.py --test       # score on the test period (use once, at the end)
    python models/chronos2_tuned.py --forecast   # release a forecast for the day after the last known price (/mcp)
"""
import sys
import time
from pathlib import Path

import pandas as pd
from chronos import Chronos2Pipeline
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score

from baseline import TEST_END, TEST_START, TZ, VAL_END, VAL_START, load
from chronos2 import CONTEXT_DAYS, DEVICE, MODEL_ID, TARGET, forecast_days
from report import period, report, upload_forecast, window_metrics

MODEL = "Chronos-2 fine-tuned"
ADAPTER = Path(__file__).parent / "weights" / "chronos2-lora"  # LoRA adapter on top of MODEL_ID
FINE_TUNE = {"mode": "lora", "lora_rank": 8, "learning_rate": 1e-4, "steps": 500, "batch_size": 16,
             "trained_on": "prices before VAL_START"}


def load_pipeline():
    # Chronos2Pipeline, not BaseChronosPipeline: only it recognises an adapter folder. It downloads MODEL_ID,
    # applies the adapter and merges it into the weights.
    pipeline = Chronos2Pipeline.from_pretrained(ADAPTER, device_map=DEVICE)
    pipeline.model.eval()  # no dropout when predicting
    return pipeline


def main():
    started = time.perf_counter()
    data = load()
    price = data.loc[(data.index < pd.Timestamp.now("UTC")) & data[TARGET].notna(), TARGET]  # the API also returns tomorrow

    train = price[:VAL_START - pd.Timedelta(hours=1)]
    val = price[VAL_START:VAL_END]
    test = price[TEST_START:TEST_END]  # use once, at the end
    print(f"train {len(train)} hours, val {len(val)} hours, test {len(test)} hours")

    pipeline = load_pipeline()
    on = "test" if "--test" in sys.argv[1:] else "val"
    actual = test if on == "test" else val
    days = pd.DatetimeIndex(sorted(set(actual.index.tz_convert(TZ).normalize().tz_localize(None))))
    print(f"forecasting {len(days)} days on {DEVICE}")
    pred = forecast_days(pipeline, price, days).reindex(actual.index)

    metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred),
               **window_metrics(actual, pred)}
    print("Test results" if on == "test" else "Validation results")
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model=MODEL,
        params={"model_id": MODEL_ID, "zero_shot": False, "fine_tune": FINE_TUNE, "context_days": CONTEXT_DAYS,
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
    pred = forecast_days(load_pipeline(), price, [day])
    upload_forecast(MODEL, pred[pred.index > price.index[-1]])


if __name__ == "__main__":
    forecast() if "--forecast" in sys.argv[1:] else main()
