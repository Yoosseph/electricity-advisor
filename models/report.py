"""Send model runs (shown on /models) and forecasts (served by /mcp) to the site. Used by every model script.

Needs SITE_URL and INGEST_TOKEN to upload; without them the run is only printed.
"""
import json
import os

import pandas as pd
import requests


def raise_for_site(r):
    """r.raise_for_status() with the site's error message, which the Worker sends as {"error": ...} with a 500."""
    if not r.ok:
        raise requests.HTTPError(f"{r.status_code} from {r.request.path_url}: {r.text[:500]}", response=r)


def period(series):
    """First and last hour (Swedish time) and number of hours of a time-indexed series."""
    t = series.index.tz_convert("Europe/Stockholm")
    return {"from": t[0].isoformat(timespec="minutes"), "to": t[-1].isoformat(timespec="minutes"), "hours": len(series)}


def report(model, params, split, evaluated_on, metrics, seconds):
    env = os.environ
    run = {
        "model": model,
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
    if env.get("SITE_URL") and env.get("INGEST_TOKEN"):
        r = requests.post(env["SITE_URL"].rstrip("/") + "/api/results", json=run,
                          headers={"Authorization": f"Bearer {env['INGEST_TOKEN']}"}, timeout=30)
        raise_for_site(r)
        print("uploaded to", env["SITE_URL"].rstrip("/") + "/models")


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


def upload_forecast(model, forecast, interval=None):
    """Release a forecast (SEK/kWh series indexed by UTC hour) to the site, where /mcp serves it.

    interval: optional DataFrame with columns low and high on the same hours (the calibrated 80% interval).

    Gate: any model other than the baseline is only released if its latest validation MAE on
    /models is at least as good as the baseline's.
    """
    env = os.environ
    rows = [{"time_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "SEK_per_kWh": round(float(v), 5)} for t, v in forecast.items()]
    if interval is not None:
        for row, (low, high) in zip(rows, interval[["low", "high"]].itertuples(index=False)):
            row.update(low=round(float(low), 5), high=round(float(high), 5))
    print(f"{model} forecast: {len(rows)} hours" + (f", {rows[0]['time_utc']} to {rows[-1]['time_utc']}" if rows else ""))
    if not rows or not (env.get("SITE_URL") and env.get("INGEST_TOKEN")):
        return
    site = env["SITE_URL"].rstrip("/")
    if model != BASELINE:
        mae = {}
        for run in requests.get(site + "/api/results", timeout=30).json():  # newest first; the gate uses validation only
            if run.get("evaluated_on") == "val":
                mae.setdefault(run["model"], run["metrics"]["MAE"])
        if model not in mae or mae[model] > mae.get(BASELINE, float("inf")):
            print(f"gate: not released (validation MAE {mae.get(model)} vs baseline {mae.get(BASELINE)})")
            return
    r = requests.post(site + "/api/forecasts", json={"model": model, "version": env.get("GITHUB_SHA", "")[:7], "forecast": rows},
                      headers={"Authorization": f"Bearer {env['INGEST_TOKEN']}"}, timeout=30)
    raise_for_site(r)
    print("released, served through", site + "/mcp")
