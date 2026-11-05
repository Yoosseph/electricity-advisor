"""Send one model run to the site, where it is shown on /models. Used by every model script.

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
