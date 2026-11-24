"""Chronos-2 (amazon/chronos-2) with a LoRA adapter fine-tuned on hourly SE3 prices and weather forecasts.

Same data, train/val/test split, day-ahead setup and metrics as chronos2.py (the zero-shot version), so the
results on /models compare directly. Two differences: weights/chronos2-weather is a LoRA adapter fine-tuned (FINE_TUNE)
on the data before VAL_START only, and the model also gets COVARIATES (temperature in Stockholm, Göteborg and Örebro and
their average 100 m wind, each hour as forecast 72 h before, from GET /api/covariates) for the context and for the day it
predicts. The covariates and settings were chosen in the experiments on the branch forecast-improvement-experiments.
Loading the adapter needs `peft`. SE3 only: the adapter was fine-tuned on SE3's prices and covariate cities (--zone other than SE3 exits). Other zones'
covariates are stored too (GET /api/covariates?zone=SE4), for an adapter of their own.

Run from the project root (the first run downloads the base model, about 0.5 GB):
    python models/chronos2_tuned.py              # score on validation
    python models/chronos2_tuned.py --test       # score on the test period (use once, at the end)
    python models/chronos2_tuned.py --forecast   # release a forecast for the day after the last known price (/mcp)
    python models/chronos2_tuned.py --train      # fine-tune and save the adapter (needs a GPU in practice)
"""
import sys
import tempfile
import time
from pathlib import Path

import pandas as pd
from chronos import Chronos2Pipeline
from chronos.chronos2.preprocess import from_list_of_dicts
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score

from baseline import TEST_END, TEST_START, TZ, VAL_END, VAL_START, load, load_covariates
<<<<<<< HEAD
from chronos2 import CONTEXT_DAYS, DEVICE, MODEL_ID, TARGET, forecast_days
from report import DEFAULT_ZONE, ZONE, period, report, upload_forecast, window_metrics

if ZONE != DEFAULT_ZONE:
    raise SystemExit(f"{__file__}: Chronos-2 V3 is fine-tuned on {DEFAULT_ZONE} only, not {ZONE}")
=======
from chronos2 import CONTEXT_DAYS, DEVICE, INTERVAL, INTERVAL_PARAMS, MODEL_ID, TARGET, calibrate, forecast_quantiles, with_calibration_days
from report import interval_metrics, period, report, upload_forecast, window_metrics
>>>>>>> 57ec616ad0935ca6ba0b7d82043b110c988bb208

MODEL = "Chronos-2 V3"  # v1 is "Chronos-2" (chronos2.py, zero-shot), which keeps running for comparison
ADAPTER = Path(__file__).parent / "weights" / "chronos2-weather"  # LoRA adapter on top of MODEL_ID
FINE_TUNE = {"mode": "lora", "lora_rank": 8, "learning_rate": 1e-4, "steps": 750, "batch_size": 16, "seed": 42,
             "trained_on": "prices and weather before VAL_START"}  # batch_size = price windows per step
CITIES = ["sthlm", "gbg", "orebro"]
COVARIATES = [f"temperature_2m_{c}" for c in CITIES] + ["wind_speed_100m_avg"]  # all known for the day predicted


def load_pipeline():
    # Chronos2Pipeline, not BaseChronosPipeline: only it recognises an adapter folder. It downloads MODEL_ID,
    # applies the adapter and merges it into the weights.
    pipeline = Chronos2Pipeline.from_pretrained(ADAPTER, device_map=DEVICE)
    pipeline.model.eval()  # no dropout when predicting
    return pipeline


def load_weather():
    """COVARIATES on a complete hourly UTC index (hours without data are NaN, which Chronos handles)."""
    w = load_covariates()
    w["wind_speed_100m_avg"] = w[[f"wind_speed_100m_{c}" for c in CITIES]].mean(axis=1)
    return w.reindex(pd.date_range(w.index[0], w.index[-1], freq="h"))[COVARIATES]


def prices():
    data = load()
    return data.loc[(data.index < pd.Timestamp.now("UTC")) & data[TARGET].notna(), TARGET]  # the API also returns tomorrow


def train():
    """Fine-tune on the prices and weather before VAL_START with FINE_TUNE, and save the adapter to ADAPTER."""
    train = prices()[:VAL_START - pd.Timedelta(hours=1)]
    weather = load_weather()
    inputs = from_list_of_dicts([{"target": train.to_numpy(dtype="float32"),
                                  "past_covariates": {c: weather.loc[train.index, c].to_numpy(dtype="float32") for c in COVARIATES}}],
                                prediction_length=24, known_covariates_names=COVARIATES)
    base = Chronos2Pipeline.from_pretrained(MODEL_ID, device_map=DEVICE)
    with tempfile.TemporaryDirectory() as checkpoints:
        tuned = base.fit(inputs, prediction_length=24, context_length=24 * CONTEXT_DAYS, finetune_mode=FINE_TUNE["mode"],
                         learning_rate=FINE_TUNE["learning_rate"], num_steps=FINE_TUNE["steps"],
                         batch_size=FINE_TUNE["batch_size"] * (1 + len(COVARIATES)),  # Chronos counts every covariate as a series
                         output_dir=checkpoints, seed=FINE_TUNE["seed"], report_to="none")  # LoRA rank 8 is Chronos' default
    tuned.save_pretrained(ADAPTER)
    print("saved", ADAPTER)


def main():
    started = time.perf_counter()
    price = prices()

    train = price[:VAL_START - pd.Timedelta(hours=1)]
    val = price[VAL_START:VAL_END]
    test = price[TEST_START:TEST_END]  # use once, at the end
    print(f"train {len(train)} hours, val {len(val)} hours, test {len(test)} hours")

    pipeline = load_pipeline()
    on = "test" if "--test" in sys.argv[1:] else "val"
    actual = test if on == "test" else val
    days = pd.DatetimeIndex(sorted(set(actual.index.tz_convert(TZ).normalize().tz_localize(None))))
    print(f"forecasting {len(days)} days on {DEVICE}")
    q = forecast_quantiles(pipeline, price, with_calibration_days(days), load_weather(), COVARIATES, levels=INTERVAL)
    band = calibrate(q, price, days).reindex(actual.index)
    q = q.reindex(actual.index)
    pred = q[0.5]

    metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred),
               **window_metrics(actual, pred), **interval_metrics(actual, q[INTERVAL[0]], q[INTERVAL[-1]], "raw_interval"),
               **interval_metrics(actual, band["low"], band["high"]), "interval_offset": band["offset"].mean()}
    print("Test results" if on == "test" else "Validation results")
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model=MODEL,
        params={"model_id": MODEL_ID, "zero_shot": False, "fine_tune": FINE_TUNE, "context_days": CONTEXT_DAYS,
                "covariates": COVARIATES, "weather": "Open-Meteo gfs_seamless, each hour as forecast 72 h before",
                "method": "day D forecast from prices up to the end of day D-1 and weather forecasts for D",
                "point_forecast": "median", "interval": INTERVAL_PARAMS, "device": DEVICE, "target": TARGET},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
    )


def forecast():
    """Release a forecast for the Swedish day after the last known price, served by /mcp."""
    price = load()[TARGET].dropna()  # includes tomorrow's published prices
    day = (price.index[-1].tz_convert(TZ) + pd.Timedelta(hours=1)).normalize().tz_localize(None)
    weather = load_weather()
    hours = pd.date_range(day.tz_localize(TZ), (day + pd.Timedelta(days=1)).tz_localize(TZ), freq="h", inclusive="left")
    if weather.reindex(hours.tz_convert("UTC")).isna().any().any():  # never release a forecast without its weather
        raise SystemExit(f"weather covariates missing for {day:%Y-%m-%d}; nothing released")
    q = forecast_quantiles(load_pipeline(), price, with_calibration_days([day]), weather, COVARIATES, levels=INTERVAL)
    band = calibrate(q, price, [day])
    new = band.index > price.index[-1]
    upload_forecast(MODEL, q.loc[band.index[new], 0.5], band[new])


if __name__ == "__main__":
    if "--train" in sys.argv[1:]:
        train()
    elif "--forecast" in sys.argv[1:]:
        forecast()
    else:
        main()
