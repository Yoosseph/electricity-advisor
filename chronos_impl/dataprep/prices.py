"""SE3 spot prices from elprisetjustnu.se -> hourly SEK_per_kWh.

API: https://www.elprisetjustnu.se/api/v1/prices/YYYY/MM-DD_SE3.json
One file per local delivery day. Rows are hourly until 2025-09-30 and
15-minute from 2025-10-01. Quarter-hours are averaged into the hour they
start in (simple mean, which equals the price of a flat 1 kWh/h load).
"""
from __future__ import annotations

import json
import time
from datetime import date, timedelta

import pandas as pd

from .http import get
from .settings import RAW

URL = "https://www.elprisetjustnu.se/api/v1/prices/{y}/{md}_{zone}.json"


def _days(cfg):
    d, end = date.fromisoformat(cfg["start_date"]), date.fromisoformat(cfg["end_date"])
    while d <= end:
        yield d
        d += timedelta(days=1)


def download(cfg: dict) -> dict:
    out = RAW / "elprisetjustnu" / cfg["zone"]
    out.mkdir(parents=True, exist_ok=True)
    stats = {"downloaded": 0, "cached": 0, "not_available": []}
    for d in _days(cfg):
        path = out / f"{d.isoformat()}.json"
        if path.exists():
            stats["cached"] += 1
            continue
        r = get(URL.format(y=d.year, md=d.strftime("%m-%d"), zone=cfg["zone"]))
        if r.status_code == 404:
            stats["not_available"].append(d.isoformat())
            continue
        r.raise_for_status()
        path.write_text(json.dumps(r.json()), encoding="utf-8")
        stats["downloaded"] += 1
        time.sleep(0.1)
    print(f"  prices: {stats['downloaded']} days downloaded, {stats['cached']} cached, "
          f"{len(stats['not_available'])} not available")
    return stats


def parse_raw(cfg: dict) -> pd.DataFrame:
    """All raw rows: interval start/end (UTC) and SEK_per_kWh."""
    rows = []
    for d in _days(cfg):
        path = RAW / "elprisetjustnu" / cfg["zone"] / f"{d.isoformat()}.json"
        if path.exists():
            day = json.loads(path.read_text(encoding="utf-8"))
            # Resolution from the number of rows (23-25 hourly, 92-100 quarter-hourly).
            # time_end can't be trusted: on the autumn DST day the source writes one
            # end time with the wrong offset (e.g. 02:00+02:00 -> 03:00+01:00 = 2 h).
            res = 15 if len(day) > 30 else 60
            rows.extend({**r, "res_min": res} for r in day)
    if not rows:
        raise SystemExit("No price files found. Run without --no-download first.")
    df = pd.DataFrame(rows)
    return pd.DataFrame({
        "start": pd.to_datetime(df["time_start"], utc=True),
        "res_min": df["res_min"].astype(int),
        "SEK_per_kWh": df["SEK_per_kWh"].astype(float),
    })


def to_hourly(raw: pd.DataFrame) -> pd.DataFrame:
    raw = raw.drop_duplicates("start").sort_values("start").copy()
    # Start times must sit on the grid of their resolution, with no overlaps.
    off_grid = raw["start"].dt.minute % raw["res_min"].clip(upper=60) != 0
    if off_grid.any():
        raise ValueError(f"Price rows off their time grid, e.g. {raw.loc[off_grid, 'start'].head(3).tolist()}")
    raw["hour"] = raw["start"].dt.floor("h")
    out = raw.groupby("hour").agg(SEK_per_kWh=("SEK_per_kWh", "mean"),
                                  price_resolution_min=("res_min", "min"),
                                  price_intervals=("res_min", "size"))
    expected = 60 // out["price_resolution_min"]
    incomplete = out["price_intervals"] != expected
    if incomplete.any():
        print(f"  prices: {int(incomplete.sum())} hours have missing quarter-hours, averaged over what exists")
    out.index.name = "time_utc"
    return out
