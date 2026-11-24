"""Send rows to the site: hourly data to POST /api/ingest (existing hours are updated, never blanked), the weather
covariates to POST /api/covariates and the SMHI weather forecast to POST /api/weather."""
import json
import os

import requests


def raise_for_site(r):
    """r.raise_for_status() with the site's error message, which the Worker sends as {"error": ...} with a 500."""
    if not r.ok:
        raise requests.HTTPError(f"{r.status_code} from {r.request.path_url}: {r.text[:500]}", response=r)


def _site(path):
    url = os.environ["SITE_URL"].rstrip("/") + path
    return url, {"Authorization": f"Bearer {os.environ['INGEST_TOKEN']}"}


def upload(df, path="/api/ingest", batch=500):
    url, headers = _site(path)
    values = df.columns.drop(["time_utc", "Time"], errors="ignore")
    df = df.dropna(how="all", subset=values)
    rows = json.loads(df.to_json(orient="records"))  # NaN -> null
    for i in range(0, len(rows), batch):
        r = requests.post(url, json=rows[i:i + batch], headers=headers, timeout=60)
        raise_for_site(r)
    print(f"uploaded {len(rows)} hours to {path}")


def upload_weather_forecast(df, reference_time):
    """Replace the stored forecast for the hours in df with this one (rows from build.weather_forecast_rows)."""
    url, headers = _site("/api/weather")
    rows = json.loads(df.to_json(orient="records"))
    r = requests.post(url, json={"reference_time": reference_time, "forecast": rows}, headers=headers, timeout=60)
    raise_for_site(r)
    print(f"uploaded weather forecast: {len(rows)} times, made {reference_time}")
