"""Send rows to the site's POST /api/ingest endpoint. Existing hours are updated, never blanked."""
import json
import os

import requests


def upload(df, batch=500):
    url = os.environ["SITE_URL"].rstrip("/") + "/api/ingest"
    headers = {"Authorization": f"Bearer {os.environ['INGEST_TOKEN']}"}
    values = df.columns.drop(["time_utc", "Time"])
    df = df.dropna(how="all", subset=values)
    rows = json.loads(df.to_json(orient="records"))  # NaN -> null
    for i in range(0, len(rows), batch):
        r = requests.post(url, json=rows[i:i + batch], headers=headers, timeout=60)
        r.raise_for_status()
    print(f"uploaded {len(rows)} hours")
