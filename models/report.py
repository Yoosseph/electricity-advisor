"""Send model runs (shown on /models) and forecasts (served by /mcp) to the site. Used by every model script.

Needs SITE_URL and INGEST_TOKEN to upload; without them the run is only printed. Every run is also logged to MLflow
(tracking.py), with or without an upload.

Every model script runs for one bidding zone: --zone SE4 (or ZONE=SE4), default SE3. Its data, runs and forecasts are
that zone's, and the release gate compares with that zone's baseline. The zones are in pipeline/bidding_zones.json.
"""
import json
import os
import sys
from pathlib import Path

import pandas as pd
import requests
from sklearn.metrics import mean_absolute_error, r2_score, root_mean_squared_error

import tracking

BIDDING_ZONES = json.loads((Path(__file__).resolve().parents[1] / "pipeline" / "bidding_zones.json").read_text(encoding="utf-8"))
DEFAULT_ZONE = BIDDING_ZONES["default"]


def _zone():
    """--zone SE4 / --zone=SE4 on the command line, else the ZONE environment variable, else SE3."""
    args = sys.argv[1:]
    zone = next((a.split("=", 1)[1] for a in args if a.startswith("--zone=")), None)
    if zone is None and "--zone" in args and args.index("--zone") + 1 < len(args):
        zone = args[args.index("--zone") + 1]
    zone = (zone or os.environ.get("ZONE") or DEFAULT_ZONE).upper()
    if zone not in BIDDING_ZONES["zones"]:
        raise SystemExit(f"unknown bidding zone {zone}; covered: {', '.join(BIDDING_ZONES['zones'])}")
    return zone


ZONE = _zone()


def zone_param(sep="&", zone=None):
    """The ?zone= part of a site URL for zone (default ZONE; "" for SE3, whose tables are the original ones)."""
    zone = zone or ZONE
    return "" if zone == DEFAULT_ZONE else f"{sep}zone={zone}"


def raise_for_site(r):
    """r.raise_for_status() with the site's error message, which the Worker sends as {"error": ...} with a 500."""
    if not r.ok:
        raise requests.HTTPError(f"{r.status_code} from {r.request.path_url}: {r.text[:500]}", response=r)


def period(series):
    """First and last hour (Swedish time) and number of hours of a time-indexed series."""
    t = series.index.tz_convert("Europe/Stockholm")
    return {"from": t[0].isoformat(timespec="minutes"), "to": t[-1].isoformat(timespec="minutes"), "hours": len(series)}


def report(model, params, split, evaluated_on, metrics, seconds, predictions=None, curves=None):
    """Post a scored run to /models and log it to MLflow.

    predictions: optional DataFrame of the hours scored (columns actual, pred, optionally low and high; see
    predictions_frame), attached to the MLflow run as predictions.csv and a forecast-vs-actual plot.
    curves: optional {"metric": [value per step]} logged as MLflow step metrics (e.g. validation RMSE per tree).
    """
    env = os.environ
    run = {
        "model": model,
        "zone": ZONE,
        "params": params,
        "split": split,
        "evaluated_on": evaluated_on,
        "metrics": {k: round(float(v), 4) for k, v in metrics.items()},
        "runtime_s": round(seconds, 1),
        "commit": env.get("GITHUB_SHA", "")[:7],
        "run_url": f"{env['GITHUB_SERVER_URL']}/{env['GITHUB_REPOSITORY']}/actions/runs/{env['GITHUB_RUN_ID']}"
                   if "GITHUB_RUN_ID" in env else "",
    }
    print(json.dumps(run, indent=2))
    tracking.log_run(run, predictions=predictions, curves=curves)
    if env.get("SITE_URL") and env.get("INGEST_TOKEN"):
        r = requests.post(env["SITE_URL"].rstrip("/") + "/api/results", json=run,
                          headers={"Authorization": f"Bearer {env['INGEST_TOKEN']}"}, timeout=30)
        raise_for_site(r)
        print("uploaded to", env["SITE_URL"].rstrip("/") + "/models")


def predictions_frame(actual, pred, low=None, high=None):
    """The hours scored as one DataFrame (actual, pred[, low, high]) for report(predictions=...)."""
    df = pd.DataFrame({"actual": actual, "pred": pd.Series(pred, index=actual.index) if not isinstance(pred, pd.Series)
                       else pred.reindex(actual.index)})
    if low is not None:
        df["low"], df["high"] = low.reindex(actual.index), high.reindex(actual.index)
    return df


def window_metrics(actual, pred, windows=(1, 2, 3, 4)):
    """Decision metrics for "when are the cheapest N hours in a row on day D?", over every full Swedish day.

    cheapest_Nh_window      share of days where the forecast picks the same N-hour stretch as the actual prices
    cheapest_Nh_extra_cost  average actual price of the picked stretch minus the truly cheapest one (SEK/kWh, 0 = optimal)
    """
    df = pd.DataFrame({"actual": actual, "pred": pred}, index=actual.index).dropna()
    days = [d for _, d in df.groupby(df.index.tz_convert("Europe/Stockholm").date) if len(d) >= 23]  # 23/25 h on DST days
    metrics = {}
    for n in windows:
        hits = extra = 0
        for d in days:
            a, p = d["actual"].rolling(n).mean(), d["pred"].rolling(n).mean()  # average of the n hours ending at each hour
            hits += p.idxmin() == a.idxmin()
            extra += a[p.idxmin()] - a.min()
        metrics[f"cheapest_{n}h_window"] = hits / len(days)
        metrics[f"cheapest_{n}h_extra_cost"] = extra / len(days)
    return metrics


def interval_metrics(actual, low, high, name="interval"):
    """How well a forecast interval [low, high] holds the actual prices.

    <name>_coverage  share of hours where the actual price is inside the interval (0.8 is right for an 80% interval)
    <name>_width     average width of the interval (SEK/kWh, narrower is better at the same coverage)
    """
    inside = (actual >= low) & (actual <= high)
    return {f"{name}_coverage": inside.mean(), f"{name}_width": (high - low).mean()}


BASELINE = "Naive baseline"
TZ = "Europe/Stockholm"


DAYS = 2  # Swedish days released after the last known price: day 1 (the day after it) and day 2


def days_ahead(index, last_known):
    """For each UTC hour of index: how many Swedish days after the day of last_known (the last known price) it is.
    1 is the day after the last known price, 2 the day after that."""
    day = lambda t: t.tz_convert(TZ).normalize().tz_localize(None)
    return pd.Series((day(index) - day(pd.DatetimeIndex([last_known]))[0]).days, index=index)


def day2_metrics(actual, pred, low=None, high=None):
    """The point metrics (and the interval's, if given) of a day-2 forecast, named <metric>_day2 on /models.

    A day-2 forecast of day D is made when the prices up to the end of D-2 are known, like the day-2 hours released."""
    keep = pred.notna()
    actual, pred = actual[keep], pred[keep]
    metrics = {"MAE_day2": mean_absolute_error(actual, pred), "RMSE_day2": root_mean_squared_error(actual, pred),
               "R2_day2": r2_score(actual, pred)}
    if low is not None:
        metrics.update({k + "_day2": v for k, v in interval_metrics(actual, low[keep], high[keep]).items()})
    return metrics


def upload_forecast(model, forecast, interval=None, ahead=None):
    """Release a forecast (SEK/kWh series indexed by UTC hour) of ZONE to the site, where /mcp serves it.

    interval: optional DataFrame with columns low and high on the same hours (the calibrated 80% interval).
    ahead: days_ahead of every hour (1 or 2); without it every hour counts as day 1.

    Gate: any model other than the baseline is only released if its latest validation MAE on /models is at least as
    good as the baseline's in the same zone, for each day separately: day 1 by MAE, day 2 by MAE_day2. A day the latest
    validation run has no score for is not released, and neither is any day after a day that isn't.
    """
    env = os.environ
    ahead = pd.Series(1, index=forecast.index) if ahead is None else ahead.reindex(forecast.index)
    rows = [{"time_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "SEK_per_kWh": round(float(v), 5), "days_ahead": int(ahead[t])}
            for t, v in forecast.items()]
    if interval is not None:
        for row, (low, high) in zip(rows, interval[["low", "high"]].itertuples(index=False)):
            row.update(low=round(float(low), 5), high=round(float(high), 5))
    if not rows or not (env.get("SITE_URL") and env.get("INGEST_TOKEN")):
        print(f"{model} {ZONE} forecast: {len(rows)} hours" + (f", {rows[0]['time_utc']} to {rows[-1]['time_utc']}" if rows else ""))
        return
    site = env["SITE_URL"].rstrip("/")
    if model != BASELINE:
        latest = {}
        for run in requests.get(site + "/api/results" + zone_param("?"), timeout=30).json():  # newest first; validation only
            if run.get("evaluated_on") == "val" and run.get("zone", DEFAULT_ZONE) == ZONE:
                latest.setdefault(run["model"], run["metrics"])
        mine, base = latest.get(model, {}), latest.get(BASELINE, {})
        for day in sorted({r["days_ahead"] for r in rows}):
            metric = "MAE" if day == 1 else f"MAE_day{day}"
            if metric in mine and mine[metric] <= base.get(metric, float("inf")):
                continue
            print(f"gate: day {day} and later not released (validation {metric} {mine.get(metric)} vs baseline "
                  f"{base.get(metric)} in {ZONE})")
            rows = [r for r in rows if r["days_ahead"] < day]  # never a later day without the one before it
            break
        if not rows:
            return
    print(f"{model} {ZONE} forecast: {len(rows)} hours, {rows[0]['time_utc']} to {rows[-1]['time_utc']}, "
          f"days ahead {sorted({r['days_ahead'] for r in rows})}")
    r = requests.post(site + "/api/forecasts" + zone_param("?"), json={"model": model, "version": env.get("GITHUB_SHA", "")[:7], "forecast": rows},
                      headers={"Authorization": f"Bearer {env['INGEST_TOKEN']}"}, timeout=30)
    raise_for_site(r)
    print("released, served through", site + "/mcp")
