"""Refresh the local evidence snapshot in evidence/data/.

Run from the project root:
    python evidence/refresh.py

Fetches SE3 prices and released forecasts from the site, splits docs/*.md into chunks and checks the data.
Only if every check passes are the files in evidence/data/ replaced and manifest.json written.
"""
import hashlib
import io
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import requests

SITE = "https://electricity-advisor.electricityadvisor.workers.dev"
HEADERS = {"User-Agent": "electricity-advisor-course-project/0.1"}  # the API rejects Python's default
TZ = "Europe/Stockholm"
ROOT = Path(__file__).parent
DATA = ROOT / "data"


def fetch_prices():
    """Confirmed SE3 prices since 2022-11-01: time_utc, Time (Swedish time), SEK_per_kWh."""
    r = requests.get(f"{SITE}/api/hourly", params={"format": "csv", "from": "2022-10-31"}, headers=HEADERS, timeout=60)
    r.raise_for_status()
    df = pd.read_csv(io.StringIO(r.text), usecols=["time_utc", "Time", "SEK_per_kWh"])
    return df.dropna().reset_index(drop=True)  # later hours only have the load forecast, no price


def fetch_forecasts():
    """Released forecasts, one row per model and hour. The first model is the one /chat serves (lowest MAE)."""
    r = requests.get(f"{SITE}/api/forecasts", headers=HEADERS, timeout=60)
    r.raise_for_status()
    rows = [{"time_utc": None, "Time": p["time"], "model": f["model"], "version": f["model_version"],
             "created": f["created"], "validation_MAE": f["validation_MAE"], "SEK_per_kWh": p["price"]}
            for f in r.json()["forecasts"] for p in f["forecast"]]
    df = pd.DataFrame(rows, columns=["time_utc", "Time", "model", "version", "created", "validation_MAE", "SEK_per_kWh"])
    # Time is Swedish time without offset. On the October DST night 02:00 occurs twice; "infer" uses the order.
    for _, times in df.groupby("model")["Time"]:
        utc = pd.to_datetime(times).dt.tz_localize(TZ, ambiguous="infer").dt.tz_convert("UTC")
        df.loc[times.index, "time_utc"] = utc.dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    return df


def check_prices(df):
    """Problems in the prices; an empty list means they are fine."""
    if df.empty:
        return ["no prices"]
    t = pd.to_datetime(df["time_utc"], utc=True)
    problems = []
    if t.duplicated().any():
        problems.append("duplicate hours")
    missing = pd.date_range(t.min(), t.max(), freq="h").difference(t)
    if len(missing):
        problems.append(f"{len(missing)} missing hours, first {missing[0]}")
    if (pd.to_datetime(df["Time"], utc=True) != t).any():
        problems.append("Swedish time does not match UTC for some hours (DST error)")
    if not df["SEK_per_kWh"].between(-2, 20).all():
        problems.append("prices outside -2..20 SEK/kWh (wrong unit?)")
    return problems


def check_forecasts(df, last_price_utc):
    """Each model must start the hour after the last confirmed price and have no gaps or duplicates.
    No forecasts at all is fine: that is normal from ~13:00 (tomorrow's prices) until the daily forecast run."""
    start = pd.Timestamp(last_price_utc) + pd.Timedelta(hours=1)
    problems = []
    for model, f in df.groupby("model"):
        t = pd.to_datetime(f["time_utc"], utc=True)
        if t.min() != start:
            problems.append(f"{model}: starts {t.min()}, expected {start}")
        if t.duplicated().any() or len(t) != (t.max() - t.min()) / pd.Timedelta(hours=1) + 1:
            problems.append(f"{model}: gaps or duplicate hours")
    if not df["SEK_per_kWh"].between(-2, 20).all():
        problems.append("forecast prices outside -2..20 SEK/kWh (wrong unit?)")
    return problems


def chunk_docs():
    """Split each docs/*.md at its ## headings. Each chunk gets an id, the source_id the questions refer to,
    the revision of its file, its section heading and a checksum."""
    chunks = []
    for path in sorted((ROOT / "docs").glob("*.md")):
        doc = path.read_text(encoding="utf-8")
        revision = checksum(doc)[:19]  # short fingerprint of the whole file: changes whenever the file is edited
        parts = [p.strip() for p in re.split(r"^(?=## )", doc, flags=re.M) if p.strip()]
        for i, text in enumerate(parts, 1):
            chunks.append({"id": f"doc_{path.stem}#{i}", "source_id": f"doc_{path.stem}", "revision": revision,
                           "section": text.splitlines()[0].lstrip("# "), "checksum": checksum(text), "text": text})
    return chunks


def checksum(text):
    """Fingerprint of a text: the same text always gives the same value, any change gives a different one."""
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def main():
    prices, forecasts, chunks = fetch_prices(), fetch_forecasts(), chunk_docs()
    last_price = prices["time_utc"].iloc[-1] if len(prices) else None
    checks = {
        "prices_se3": check_prices(prices),
        "forecasts_se3": check_forecasts(forecasts, last_price) if last_price else [],
        "docs": [] if chunks else ["no chunks (is evidence/docs/ empty?)"],
    }
    print(f"prices_se3     {len(prices)} hours, last {prices['Time'].iloc[-1] if len(prices) else '-'}")
    print(f"forecasts_se3  {forecasts['model'].nunique()} models, {len(forecasts)} rows")
    print(f"docs           {len(chunks)} chunks")
    for name, problems in checks.items():
        print(f"check {name:14} {'ok' if not problems else 'FAILED: ' + '; '.join(problems)}")
    if any(checks.values()):
        sys.exit("not released: evidence/data/ is unchanged")

    DATA.mkdir(exist_ok=True)
    files = {
        "prices_se3.csv": prices.to_csv(index=False, lineterminator="\n"),
        "forecasts_se3.csv": forecasts.to_csv(index=False, lineterminator="\n"),
        "chunks.jsonl": "".join(json.dumps(c, ensure_ascii=False) + "\n" for c in chunks),
    }
    for name, text in files.items():
        (DATA / name).write_text(text, encoding="utf-8", newline="\n")

    models = forecasts.drop_duplicates("model")
    manifest = {
        "created_at": datetime.now(ZoneInfo(TZ)).isoformat(timespec="seconds"),
        "site": SITE,
        "sources": {
            "prices_se3": {"rows": len(prices), "from": prices["Time"].iloc[0], "to": prices["Time"].iloc[-1],
                           "revision": last_price},
            "forecasts_se3": {"rows": len(forecasts),
                              "revision": {m: f"{v}, created {c}" for m, v, c in zip(models.model, models.version, models.created)}},
            "docs": {"chunks": len(chunks), "files": sorted(p.name for p in (ROOT / "docs").glob("*.md"))},
        },
        "checksums": {name: checksum(text) for name, text in files.items()},
        "checks": "all passed",
    }
    (DATA / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print("released -> evidence/data/")


if __name__ == "__main__":
    main()
