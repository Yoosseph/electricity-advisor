"""Chronos-2 V4: Chronos-2 V3 plus the neighbouring zones' weather forecasts, the tuned Chronos-2 for every zone.

Same data, train/val/test split, day-ahead setup, metrics and release as chronos2_tuned.py (V3), whose code it uses.
Two differences: ADAPTER is a LoRA adapter fine-tuned (V3's FINE_TUNE of the zone, on the data before VAL_START only)
with COVARIATES, which are the zone's own V3 columns followed by its neighbours' averages over their covariate cities
(GET /api/covariates?zone=..., each hour as forecast 72 h before; day 2: 96 h). Chosen on validation in the experiments
on the branch zone-experiments (experiments/zone_experiments_log.md):
    SE1: own temperatures + SE2's average wind and average temperature   (validation MAE 0.1447, V3 0.1548)
    SE2: V3's columns and adapter, no neighbours (they made it worse)    (validation MAE 0.1501, as V3)
    SE3: V3's columns + SE2's and SE4's average wind                     (validation MAE 0.1562, V3 0.1679)
    SE4: V3's columns + SE3's average wind                               (validation MAE 0.1886, V3 0.1977)
SE3 and SE4 use SE3's weather, whose 96 h old forecasts are missing for the validation period, so they have no day 2
score (and no day 2 release, see the gate in report.py) until that backfill.

Run from the project root (default SE3; --zone SE1, SE2 or SE4 for the others):
    python models/chronos2_tuned_v4.py              # score on validation
    python models/chronos2_tuned_v4.py --test       # score on the test period (use once, at the end)
    python models/chronos2_tuned_v4.py --forecast   # release a forecast for the 2 days after the last known price (/mcp)
    python models/chronos2_tuned_v4.py --train      # fine-tune and save the adapter (needs a GPU in practice)
"""
import sys
import time
from pathlib import Path

import pandas as pd
from chronos import Chronos2Pipeline

import chronos2_tuned as v3
from baseline import TEST_END, TEST_START, TZ, VAL_END, VAL_START, load, load_covariates
from chronos2 import (CONTEXT_DAYS, DEVICE, INTERVAL_PARAMS, MODEL_ID, TARGET, forecast_interval, interval_predictions,
                      local_start, release, scores, scores_day2, with_calibration_days)
from report import BIDDING_ZONES, DAYS, DEFAULT_ZONE, ZONE, period, report

MODEL = "Chronos-2 V4"
WIND, TEMP_AVG = "wind_speed_100m_avg", "temperature_2m_avg"
# Per zone: its own columns (as V3 names them) and, per neighbouring zone, the averages taken from it
NEIGHBOUR_WEATHER = {"SE1": (v3.TEMPERATURES, {"SE2": [WIND, TEMP_AVG]}),
                     "SE2": (v3.COVARIATES, {}),
                     "SE3": (v3.TEMPERATURES + [WIND], {"SE2": [WIND], "SE4": [WIND]}),
                     "SE4": (v3.TEMPERATURES + [WIND], {"SE3": [WIND]})}
OWN, NEIGHBOURS = NEIGHBOUR_WEATHER[ZONE]
# The order of the columns is the one the adapter was trained with: the zone's own, then each neighbour's (zone suffix)
COVARIATES = OWN + [f"{c}_{z.lower()}" for z, cols in NEIGHBOURS.items() for c in cols]
# A zone without neighbours is V3's model, so it uses V3's adapter
ADAPTER = (v3.ADAPTER if not NEIGHBOURS else
           Path(__file__).parent / "weights" / ("chronos2-weather-v4" if ZONE == DEFAULT_ZONE else f"chronos2-weather-v4-{ZONE.lower()}"))


def load_pipeline():
    # Chronos2Pipeline, not BaseChronosPipeline: only it recognises an adapter folder (see chronos2_tuned.py).
    if not ADAPTER.exists():
        raise SystemExit(f"no {MODEL} adapter for {ZONE} ({ADAPTER}); make one with --train --zone {ZONE}")
    pipeline = Chronos2Pipeline.from_pretrained(ADAPTER, device_map=DEVICE)
    pipeline.model.eval()  # no dropout when predicting
    return pipeline


def load_weather(day=1, raw=None):
    """COVARIATES on a complete hourly UTC index, as forecast for day `day` ahead (see chronos2_tuned.load_weather): the
    zone's own columns from raw (load_covariates(), to read it only once), then each neighbour's averages."""
    parts = [v3.load_weather(day, raw, OWN)]
    for z, cols in NEIGHBOURS.items():
        cities = list(BIDDING_ZONES["zones"][z]["covariate_cities"])
        parts.append(v3.load_weather(day, load_covariates(z), cols, cities).add_suffix(f"_{z.lower()}"))
    return pd.concat(parts, axis=1, sort=True)[COVARIATES]  # the zones' tables can cover slightly different hours


def train():
    """Fine-tune like V3 (chronos2_tuned.train with the zone's FINE_TUNE) with COVARIATES, and save the adapter to ADAPTER."""
    v3.train(COVARIATES, weather=load_weather(1), model=MODEL, adapter=ADAPTER)  # also an MLflow run (tracking.py)


def main():
    started = time.perf_counter()
    price = v3.prices()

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
    q, band = forecast_interval(pipeline, price, days, 1, near, COVARIATES)
    metrics = scores(actual, q, band)
    # Day 2 only with 96 h old weather for every hour scored and calibrated on, or the score would not be what is released.
    scored = pd.DatetimeIndex([h for d in with_calibration_days(days, 2) for h in
                               pd.date_range(local_start(d), local_start(d + pd.Timedelta(days=1)), freq="h", inclusive="left")])
    if (gap := v3.missing(far, scored)) > 0:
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
        params={"model_id": MODEL_ID, "zero_shot": False, "fine_tune": v3.FINE_TUNE, "context_days": CONTEXT_DAYS,
                "covariates": COVARIATES, "neighbour_zones": list(NEIGHBOURS),
                "weather": "Open-Meteo gfs_seamless, each hour as forecast 72 h before (day 2: 96 h); neighbours: averages of their covariate cities",
                "method": "day D forecast from prices up to the end of day D-1 (day 2: D-2) and weather forecasts for D",
                "point_forecast": "median", "interval": INTERVAL_PARAMS, "device": DEVICE, "target": TARGET},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
        predictions=interval_predictions(actual, q, band),
    )


def forecast():
    """Release a forecast for the 2 Swedish days after the last known price, served by /mcp. Day 2 is left out when
    its 96 h old weather is missing; nothing is released without day 1's weather (the neighbours' included)."""
    price = load()[TARGET].dropna()  # includes tomorrow's published prices
    first = (price.index[-1].tz_convert(TZ) + pd.Timedelta(hours=1)).normalize().tz_localize(None)
    day = lambda n: pd.date_range(local_start(first + pd.Timedelta(days=n - 1)), local_start(first + pd.Timedelta(days=n)),
                                  freq="h", inclusive="left")
    raw = load_covariates()
    near, far = load_weather(1, raw), load_weather(2, raw)
    if v3.missing(near, day(1)):  # never release a forecast without its weather
        raise SystemExit(f"weather covariates missing for {first:%Y-%m-%d}; nothing released")
    days = DAYS
    if v3.missing(far, day(2)):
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
