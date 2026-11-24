"""Chronos-2 (amazon/chronos-2) with a LoRA adapter fine-tuned on hourly SE3 prices and weather forecasts.

Same data, train/val/test split, day-ahead setup and metrics as chronos2.py (the zero-shot version), so the
results on /models compare directly. Two differences: weights/chronos2-weather is a LoRA adapter fine-tuned (FINE_TUNE)
on the data before VAL_START only, and the model also gets COVARIATES (temperature in Stockholm, Göteborg and Örebro and
their average 100 m wind, each hour as forecast 72 h before, from GET /api/covariates) for the context and for the day it
predicts. The covariates and settings were chosen in the experiments on the branch forecast-improvement-experiments.
Loading the adapter needs `peft`. SE3 only: the adapter was fine-tuned on SE3's prices and covariate cities (--zone other than SE3 exits). Other zones'
covariates are stored too (GET /api/covariates?zone=SE4), for an adapter of their own.

Day 2 (the day after that, forecast at lead 2 like chronos2.py) needs the weather of day 2 too. Its 72 h old weather
comes from forecast runs of the release day itself, partly made after the release (13:45 UTC), so scoring with it would
use weather the release didn't have. Day 2 therefore gets the same covariates as forecast 96 h before (the *_96h columns
of /api/covariates), from the runs of the day before the release, like day 1's weather. The adapter was
fine-tuned on 72 h old weather only, so day 2 is scored on validation on its own (MAE_day2 etc.), and is only released
once that score is on /models (gate in report.py). Without 96 h old weather for every hour scored, day 2 is not scored.

Run from the project root (the first run downloads the base model, about 0.5 GB):
    python models/chronos2_tuned.py              # score on validation
    python models/chronos2_tuned.py --test       # score on the test period (use once, at the end)
    python models/chronos2_tuned.py --forecast   # release a forecast for the 2 days after the last known price (/mcp)
    python models/chronos2_tuned.py --train      # fine-tune and save the adapter (needs a GPU in practice)
"""
import sys
import tempfile
import time
from pathlib import Path

import pandas as pd
from chronos import Chronos2Pipeline
from chronos.chronos2.preprocess import from_list_of_dicts

from baseline import TEST_END, TEST_START, TZ, VAL_END, VAL_START, load, load_covariates
from chronos2 import (CONTEXT_DAYS, DEVICE, INTERVAL_PARAMS, MODEL_ID, TARGET, forecast_interval, local_start, release, scores,
                      scores_day2, with_calibration_days)
from report import DAYS, DEFAULT_ZONE, ZONE, period, report

if ZONE != DEFAULT_ZONE:
    raise SystemExit(f"{__file__}: Chronos-2 V3 is fine-tuned on {DEFAULT_ZONE} only, not {ZONE}")

MODEL = "Chronos-2 V3"  # v1 is "Chronos-2" (chronos2.py, zero-shot), which keeps running for comparison
ADAPTER = Path(__file__).parent / "weights" / "chronos2-weather"  # LoRA adapter on top of MODEL_ID
FINE_TUNE = {"mode": "lora", "lora_rank": 8, "learning_rate": 1e-4, "steps": 750, "batch_size": 16, "seed": 42,
             "trained_on": "prices and weather before VAL_START"}  # batch_size = price windows per step
CITIES = ["sthlm", "gbg", "orebro"]
COVARIATES = [f"temperature_2m_{c}" for c in CITIES] + ["wind_speed_100m_avg"]  # all known for the day predicted
WEATHER_AGE = {1: "", 2: "_96h"}  # suffix of the /api/covariates columns per day ahead: 72 h old weather, 96 h old


def load_pipeline():
    # Chronos2Pipeline, not BaseChronosPipeline: only it recognises an adapter folder. It downloads MODEL_ID,
    # applies the adapter and merges it into the weights.
    pipeline = Chronos2Pipeline.from_pretrained(ADAPTER, device_map=DEVICE)
    pipeline.model.eval()  # no dropout when predicting
    return pipeline


def load_weather(day=1, raw=None):
    """COVARIATES on a complete hourly UTC index (hours without data are NaN, which Chronos handles), as forecast for
    day `day` ahead: 72 h before each hour for day 1 (what the adapter was trained on), 96 h before for day 2.
    raw: load_covariates(), to read it only once."""
    raw = load_covariates() if raw is None else raw
    names = lambda v: [f"{v}_{c}" for c in CITIES]
    column = lambda v: raw.reindex(columns=[n + WEATHER_AGE[day] for n in names(v)]).set_axis(names(v), axis=1)
    w = column("temperature_2m")
    w["wind_speed_100m_avg"] = column("wind_speed_100m").mean(axis=1)
    return w.reindex(pd.date_range(raw.index[0], raw.index[-1], freq="h"))[COVARIATES]


def missing(weather, hours):
    """Share of the hours without every covariate in weather."""
    return float(weather.reindex(hours).isna().any(axis=1).mean())


def prices():
    data = load()
    return data.loc[(data.index < pd.Timestamp.now("UTC")) & data[TARGET].notna(), TARGET]  # the API also returns tomorrow


def train():
    """Fine-tune on the prices and weather before VAL_START with FINE_TUNE, and save the adapter to ADAPTER."""
    train = prices()[:VAL_START - pd.Timedelta(hours=1)]
    weather = load_weather(1)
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
    raw = load_covariates()
    near, far = load_weather(1, raw), load_weather(2, raw)
    print(f"forecasting {len(days)} days on {DEVICE}")
    metrics = scores(actual, *forecast_interval(pipeline, price, days, 1, near, COVARIATES))
    # Day 2 only with 96 h old weather for every hour scored and calibrated on, or the score would not be what is released.
    scored = pd.DatetimeIndex([h for d in with_calibration_days(days, 2) for h in
                               pd.date_range(local_start(d), local_start(d + pd.Timedelta(days=1)), freq="h", inclusive="left")])
    if (gap := missing(far, scored)) > 0:
        print(f"::warning::day 2 not scored: {gap:.1%} of its hours have no 96 h old weather "
              "(backfill: python -m pipeline.build --covariates-only --start <date>)")
    else:
        print("forecasting day 2")
        metrics.update(scores_day2(actual, *forecast_interval(pipeline, price, days, 2, near, COVARIATES, far)))
    print("Test results" if on == "test" else "Validation results")
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model=MODEL,
        params={"model_id": MODEL_ID, "zero_shot": False, "fine_tune": FINE_TUNE, "context_days": CONTEXT_DAYS,
                "covariates": COVARIATES, "weather": "Open-Meteo gfs_seamless, each hour as forecast 72 h before (day 2: 96 h)",
                "method": "day D forecast from prices up to the end of day D-1 (day 2: D-2) and weather forecasts for D",
                "point_forecast": "median", "interval": INTERVAL_PARAMS, "device": DEVICE, "target": TARGET},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
    )


def forecast():
    """Release a forecast for the 2 Swedish days after the last known price, served by /mcp. Day 2 is left out when
    its 96 h old weather is missing; nothing is released without day 1's weather."""
    price = load()[TARGET].dropna()  # includes tomorrow's published prices
    first = (price.index[-1].tz_convert(TZ) + pd.Timedelta(hours=1)).normalize().tz_localize(None)
    day = lambda n: pd.date_range(local_start(first + pd.Timedelta(days=n - 1)), local_start(first + pd.Timedelta(days=n)),
                                  freq="h", inclusive="left")
    raw = load_covariates()
    near, far = load_weather(1, raw), load_weather(2, raw)
    if missing(near, day(1)):  # never release a forecast without its weather
        raise SystemExit(f"weather covariates missing for {first:%Y-%m-%d}; nothing released")
    days = DAYS
    if missing(far, day(2)):
        print(f"::warning::96 h old weather missing for day 2 ({day(2)[0].tz_convert(TZ):%Y-%m-%d}); only day 1 released")
        days = 1
    release(MODEL, load_pipeline(), price, near, COVARIATES, far, days)


if __name__ == "__main__":
    if "--train" in sys.argv[1:]:
        train()
    elif "--forecast" in sys.argv[1:]:
        forecast()
    else:
        main()
