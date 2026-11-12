"""Send rows to the site: hourly data to POST /api/ingest (existing hours are updated, never blanked) and the
SMHI weather forecast to POST /api/weather."""
import json
import os

import requests


def _site(path):
    url = os.environ["SITE_URL"].rstrip("/") + path
    return url, {"Authorization": f"Bearer {os.environ['INGEST_TOKEN']}"}


def upload(df, batch=500):
    url, headers = _site("/api/ingest")
    values = df.columns.drop(["time_utc", "Time"])
    df = df.dropna(how="all", subset=values)
    rows = json.loads(df.to_json(orient="records"))  # NaN -> null
    for i in range(0, len(rows), batch):
        r = requests.post(url, json=rows[i:i + batch], headers=headers, timeout=60)
        r.raise_for_status()
    print(f"uploaded {len(rows)} hours")


def upload_weather_forecast(df, reference_time):
    """Replace the stored forecast for the hours in df with this one (rows from build.weather_forecast_rows)."""
    url, headers = _site("/api/weather")
    rows = json.loads(df.to_json(orient="records"))
    r = requests.post(url, json={"reference_time": reference_time, "forecast": rows}, headers=headers, timeout=60)
    r.raise_for_status()
    print(f"uploaded weather forecast: {len(rows)} times, made {reference_time}")
