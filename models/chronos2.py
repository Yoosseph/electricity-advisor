"""Chronos-2 (amazon/chronos-2) for hourly prices (SE3, or --zone SE4), zero-shot, scored on validation.

Uses the same API data and train/val/test split as baseline.py, so the results on /models compare directly.
No training: the pretrained model reads the last CONTEXT_DAYS of prices and forecasts ahead.

Forecast setup (day-ahead, like the naive baseline's "same hour yesterday"): every validation day D is
forecast from prices up to the end of day D-1 only, i.e. what is known when D-1's prices are published.
The weather and demand columns are not used.

Day 2: the release also covers the day after that (lead 2), forecast from the same prices, i.e. every day D from the
prices up to the end of D-2. Scored separately on validation (MAE_day2 etc.), and its interval is calibrated on day-2
errors, so it is as wide as day 2 needs.

Uncertainty: besides the median, the 10% and 90% quantiles give an 80% interval, calibrated per day on the errors of
the CAL_DAYS days before it (calibrate, conformal prediction). Scored as interval_coverage and interval_width.

Run from the project root (the first run downloads the model, about 0.5 GB):
    python models/chronos2.py              # score on validation
    python models/chronos2.py --test       # score on the test period (use once, at the end)
    python models/chronos2.py --forecast   # release a forecast for the 2 days after the last known price (/mcp)
"""
import sys
import time

import numpy as np
import pandas as pd
import torch
from chronos import BaseChronosPipeline
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score

from baseline import TEST_END, TEST_START, TZ, VAL_END, VAL_START, load
from report import DAYS, day2_metrics, interval_metrics, period, predictions_frame, report, upload_forecast, window_metrics

TARGET = "SEK_per_kWh"
MODEL_ID = "amazon/chronos-2"
CONTEXT_DAYS = 56  # hours of history per forecast = 24 * CONTEXT_DAYS
BATCH_SIZE = 16
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
INTERVAL = (0.1, 0.5, 0.9)  # Chronos quantiles: the median and an 80% interval around it
CAL_DAYS = 30  # days of past errors used to calibrate the interval (conformal prediction)
ALPHA = 0.2  # share of hours allowed outside the calibrated interval (80% interval)
INTERVAL_PARAMS = {"quantiles": [INTERVAL[0], INTERVAL[-1]], "calibration": "CQR, rolling", "calibration_days": CAL_DAYS, "target_coverage": 1 - ALPHA}


def forecast_days(pipeline, price, days, covariates=None, future=(), lead=1, far=None):
    """Median forecast for every hour of each local day (see forecast_quantiles)."""
    return forecast_quantiles(pipeline, price, days, covariates, future, lead=lead, far=far)[0.5]


def local_start(day):
    """00:00 of a local day (naive date) as a UTC timestamp."""
    return day.tz_localize(TZ).tz_convert("UTC")


def forecast_quantiles(pipeline, price, days, covariates=None, future=(), levels=(0.5,), lead=1, far=None):
    """Forecast of the given quantiles (one column each) for every hour of each local day D, from the prices before
    day D-(lead-1) only: lead 1 is the day after the last known price, lead 2 the day after that.

    covariates: optional DataFrame on the price's UTC index. Every column is given for the context hours;
    the columns named in `future` are also given for the hours forecast (known in advance).
    far: optional DataFrame with the `future` columns, used instead of covariates for the forecast hours from the second
    day on (lead 2: day D itself). Chronos-2 V3 uses it for weather forecast longer ahead (see chronos2_tuned.py).
    """
    targets, aheads = [], []
    for day in days:
        targets.append(pd.date_range(local_start(day), local_start(day + pd.Timedelta(days=1)), freq="h", inclusive="left"))
        # Every hour from the first unknown one to the end of day D; only day D's hours are kept.
        aheads.append(pd.date_range(local_start(day - pd.Timedelta(days=lead - 1)), targets[-1][-1], freq="h"))
    horizon = max(len(a) for a in aheads)  # 23, 24 or 25 hours per day (DST)
    contexts = []
    for day, ahead in zip(days, aheads):
        history = price[price.index < ahead[0]].tail(24 * CONTEXT_DAYS)  # nothing from the hours forecast
        if covariates is None:
            contexts.append(history.to_numpy(dtype="float32"))
            continue
        context = {"target": history.to_numpy(dtype="float32"),
                   "past_covariates": {c: covariates.loc[history.index, c].to_numpy(dtype="float32") for c in covariates}}
        if future:
            hours = pd.date_range(ahead[0], periods=horizon, freq="h")
            second = hours >= local_start(day - pd.Timedelta(days=lead - 2))  # from the second day forecast on
            context["future_covariates"] = {
                c: np.where(second, far.reindex(hours)[c], covariates.reindex(hours)[c]).astype("float32")
                if far is not None else covariates.loc[hours, c].to_numpy(dtype="float32") for c in future}
        contexts.append(context)

    preds = []
    for i in range(0, len(contexts), BATCH_SIZE):
        quantiles, _ = pipeline.predict_quantiles(contexts[i:i + BATCH_SIZE], prediction_length=horizon,
                                                  quantile_levels=list(levels))
        preds += [q[0].cpu().numpy() for q in quantiles]  # hours x levels
    return pd.concat([pd.DataFrame(p[len(a) - len(t):len(a)], index=t, columns=list(levels))
                      for p, t, a in zip(preds, targets, aheads)])


def calibrate(q, price, days, lead=1):
    """Calibrated 80% interval for every hour of each local day (conformalized quantile regression, CQR).

    q holds the 10% and 90% quantiles for the days and the CAL_DAYS days before them, all at the same lead. For each day
    D, the score of every past hour is how far the real price was outside the raw interval (negative if inside); the
    offset is the score that 80% of the past hours stay under, and the interval of D becomes [10% - offset, 90% + offset].
    Only days whose prices are known when D is forecast are used: the CAL_DAYS days up to D-lead (with lead 2, D-1 is
    still unknown). A negative offset (the model was too careful) narrows the interval, so it is kept around the median:
    low is never above it and high never below it. If none of the CAL_DAYS days has a known price, the interval is left
    as Chronos gives it (offset 0). Returns a DataFrame (low, high, offset) on the hours of the days.
    """
    low, high, median = q[INTERVAL[0]], q[INTERVAL[-1]], q[0.5]
    score = np.maximum(low - price.reindex(q.index), price.reindex(q.index) - high)
    local_day = q.index.tz_convert(TZ).normalize().tz_localize(None)
    out = []
    for day in days:
        last = day - pd.Timedelta(days=lead)  # the last day whose prices are known when D is forecast
        past = score[(local_day > last - pd.Timedelta(days=CAL_DAYS)) & (local_day <= last)].dropna()
        if past.empty:
            print(f"no known prices in the {CAL_DAYS} days before {day:%Y-%m-%d}: interval not calibrated")
            offset = 0.0
        else:
            level = min(1.0, np.ceil((len(past) + 1) * (1 - ALPHA)) / len(past))  # finite-sample correction
            offset = float(np.quantile(past, level, method="higher"))
        hours = local_day == day
        out.append(pd.DataFrame({"low": np.minimum(low[hours] - offset, median[hours]),
                                 "high": np.maximum(high[hours] + offset, median[hours]), "offset": offset}))
    return pd.concat(out)


def with_calibration_days(days, lead=1):
    """days, preceded by the CAL_DAYS days calibrate uses for the first one (forecast too, at the same lead)."""
    first = days[0] - pd.Timedelta(days=CAL_DAYS + lead - 1)
    return pd.date_range(first, periods=CAL_DAYS).append(pd.DatetimeIndex(days))


def forecast_interval(pipeline, price, days, lead=1, covariates=None, future=(), far=None):
    """The quantiles of each day at this lead (forecast_quantiles), and its calibrated 80% interval (calibrate).
    Returns (q, band) on the hours of the days."""
    q = forecast_quantiles(pipeline, price, with_calibration_days(days, lead), covariates, future, INTERVAL, lead, far)
    band = calibrate(q, price, days, lead)
    return q.reindex(band.index), band


def scores(actual, q, band):
    """The day-1 metrics on /models of a quantile forecast and its calibrated interval, on the hours of actual."""
    q, band = q.reindex(actual.index), band.reindex(actual.index)
    pred = q[0.5]
    return {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred),
            **window_metrics(actual, pred), **interval_metrics(actual, q[INTERVAL[0]], q[INTERVAL[-1]], "raw_interval"),
            **interval_metrics(actual, band["low"], band["high"]), "interval_offset": band["offset"].mean()}


def scores_day2(actual, q2, band2):
    """The day-2 metrics (MAE_day2 etc.) of a lead-2 forecast and its interval, on the hours of actual."""
    q2, band2 = q2.reindex(actual.index), band2.reindex(actual.index)
    return {**day2_metrics(actual, q2[0.5], band2["low"], band2["high"]), "interval_offset_day2": band2["offset"].mean()}


def interval_predictions(actual, q, band):
    """The day-1 median and calibrated interval on the hours of actual, for report(predictions=...)."""
    return predictions_frame(actual, q[0.5], band["low"], band["high"])


def release(model, pipeline, price, covariates=None, future=(), far=None, days=DAYS):
    """Release the `days` Swedish days after the last known price, served by /mcp: day 1 forecast at lead 1, day 2
    at lead 2 (each with its own calibrated interval), from the same prices."""
    first = (price.index[-1].tz_convert(TZ) + pd.Timedelta(hours=1)).normalize().tz_localize(None)
    median, bands, ahead = [], [], []
    for lead in range(1, days + 1):
        q, band = forecast_interval(pipeline, price, [first + pd.Timedelta(days=lead - 1)], lead, covariates, future, far)
        new = band.index > price.index[-1]
        median.append(q.loc[new, 0.5])
        bands.append(band[new])
        ahead.append(pd.Series(lead, index=band.index[new]))
    upload_forecast(model, pd.concat(median), pd.concat(bands), pd.concat(ahead))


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
    print(f"forecasting {len(days)} days on {DEVICE}, day 1 and day 2")
    q, band = forecast_interval(pipeline, price, days)
    metrics = {**scores(actual, q, band), **scores_day2(actual, *forecast_interval(pipeline, price, days, lead=2))}
    print("Test results" if on == "test" else "Validation results")
    for name, value in metrics.items():
        print(f"{name + ':':6}{value:.4f}")

    report(
        model="Chronos-2",
        params={"model_id": MODEL_ID, "zero_shot": True, "context_days": CONTEXT_DAYS,
                "method": "day D forecast from prices up to the end of day D-1 (day 2: D-2)", "point_forecast": "median",
                "interval": INTERVAL_PARAMS, "device": DEVICE, "target": TARGET},
        split={"train": period(train), "val": period(val), "test": period(test)},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
        predictions=interval_predictions(actual, q, band),
    )


def forecast():
    """Release a forecast for the 2 Swedish days after the last known price, served by /mcp."""
    price = load()[TARGET].dropna()  # includes tomorrow's published prices
    release("Chronos-2", BaseChronosPipeline.from_pretrained(MODEL_ID, device_map=DEVICE), price)


if __name__ == "__main__":
    forecast() if "--forecast" in sys.argv[1:] else main()
