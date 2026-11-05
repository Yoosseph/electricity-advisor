"""Send model runs (shown on /models) and forecasts (served by /mcp) to the site. Used by every model script.

Needs SITE_URL and INGEST_TOKEN to upload; without them the run is only printed.
"""
import json
import os

import requests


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
        r.raise_for_status()
        print("uploaded to", env["SITE_URL"].rstrip("/") + "/models")


BASELINE = "Naive baseline"


def upload_forecast(model, forecast):
    """Release a forecast (SEK/kWh series indexed by UTC hour) to the site, where /mcp serves it.

    Gate: any model other than the baseline is only released if its latest validation MAE on
    /models is at least as good as the baseline's.
    """
    env = os.environ
    rows = [{"time_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "SEK_per_kWh": round(float(v), 5)} for t, v in forecast.items()]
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
    r.raise_for_status()
    print("released, served through", site + "/mcp")
