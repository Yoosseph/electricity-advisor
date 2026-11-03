"""Synthetic raw files in the exact shapes the three APIs return."""
from __future__ import annotations

import json
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

TZ = "Europe/Stockholm"
NS = "urn:iec62325.351:tc57wg16:451-6:generationloaddocument:3:0"


def price_day(d: date, quarter: bool) -> list[dict]:
    step = 15 if quarter else 60
    a = pd.Timestamp(d).tz_localize(TZ)
    b = pd.Timestamp(d + timedelta(days=1)).tz_localize(TZ)
    times = pd.date_range(a.tz_convert("UTC"), b.tz_convert("UTC"), freq=f"{step}min",
                          inclusive="left").tz_convert(TZ)
    return [{"SEK_per_kWh": round(0.5 + 0.01 * t.hour + 0.001 * t.minute, 5), "EUR_per_kWh": 0.05,
             "EXR": 11.0, "time_start": t.isoformat(),
             "time_end": (t + pd.Timedelta(minutes=step)).isoformat()} for t in times]


def smhi_csv(name: str, times_utc, values) -> str:
    head = ("Stationsnamn;Stationsnummer;Stationsnät;Mäthöjd (meter över marken)\n"
            "Växjö A;64510;SMHIs stationsnät;2.0\n\n"
            "Parameternamn;Beskrivning;Enhet\n"
            f"{name};momentanvärde, 1 gång/tim;x\n\n"
            f"Datum;Tid (UTC);{name};Kvalitet;;Tidsutsnitt:\n")
    rows = [f"{t:%Y-%m-%d};{t:%H:%M:%S};{v};G;;" + ("Kvalitetskontrollerade" if i == 0 else "")
            for i, (t, v) in enumerate(zip(times_utc, values))]
    return head + "\n".join(rows) + "\n"


def entsoe_xml(start_utc: pd.Timestamp, end_utc: pd.Timestamp, minutes=15, value_fn=None) -> str:
    n = int((end_utc - start_utc) / pd.Timedelta(minutes=minutes))
    pts = []
    prev = None
    for i in range(n):
        t = start_utc + pd.Timedelta(minutes=minutes * i)
        v = value_fn(t) if value_fn else 8000 + t.hour
        if v == prev:
            continue  # A03 curve: repeated values are omitted
        pts.append(f"<Point><position>{i + 1}</position><quantity>{v}</quantity></Point>")
        prev = v
    return (f'<?xml version="1.0" encoding="UTF-8"?><GL_MarketDocument xmlns="{NS}"><TimeSeries>'
            f"<curveType>A03</curveType><Period><timeInterval><start>{start_utc:%Y-%m-%dT%H:%MZ}</start>"
            f"<end>{end_utc:%Y-%m-%dT%H:%MZ}</end></timeInterval><resolution>PT{minutes}M</resolution>"
            + "".join(pts) + "</Period></TimeSeries></GL_MarketDocument>")


PARAMS = {1: ("Lufttemperatur", lambda t: round(5 + t.hour * 0.1, 1)),
          4: ("Vindhastighet", lambda t: 3.0),
          16: ("Total molnmängd", lambda t: 113 if t.hour == 3 else 50),
          10: ("Solskenstid", lambda t: 1800 if 10 <= t.hour <= 14 else 0),
          11: ("Global Irradians", lambda t: 300.0 if 10 <= t.hour <= 14 else 0.0)}


def write_all(data_dir: Path, start: date, end: date, gap_hours=()) -> None:
    raw = data_dir / "raw"
    pdir = raw / "elprisetjustnu" / "SE3"
    pdir.mkdir(parents=True, exist_ok=True)
    d = start
    while d <= end:
        (pdir / f"{d}.json").write_text(json.dumps(price_day(d, d >= date(2025, 10, 1))))
        d += timedelta(days=1)
    a = pd.Timestamp(start).tz_localize(TZ).tz_convert("UTC")
    b = (pd.Timestamp(end) + pd.Timedelta(days=1)).tz_localize(TZ).tz_convert("UTC")
    hours = pd.date_range(a - pd.Timedelta(hours=2), b + pd.Timedelta(hours=2), freq="h")
    sdir = raw / "smhi"
    sdir.mkdir(parents=True, exist_ok=True)
    chosen = {}
    cols = {1: "temperature_C", 4: "wind_speed_ms", 16: "cloud_cover_pct", 10: "sunshine_s",
            11: "radiation_Wm2"}
    for p, (name, fn) in PARAMS.items():
        sid = 64565 if p in (10, 11) else 64510
        keep = [t for t in hours if t not in set(gap_hours)]
        (sdir / f"p{p}_s{sid}_corrected-archive.csv").write_text(
            smhi_csv(name, keep, [fn(t) for t in keep]), encoding="utf-8")
        chosen[cols[p]] = {"parameter": p, "station_id": sid, "station_name": "Växjö"}
    (sdir / "chosen_stations.json").write_text(json.dumps(chosen), encoding="utf-8")
    edir = raw / "entsoe" / "A65_A01_10Y1001A1001A46L"
    edir.mkdir(parents=True, exist_ok=True)
    (edir / "all.xml").write_text(entsoe_xml(a, b))
