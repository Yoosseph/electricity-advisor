"""SMHI meteorological observations (open data, no key) for the Växjö station.

API docs: https://opendata.smhi.se/apidocs/metobs/
  station list: /api/version/1.0/parameter/{p}.json
  data:         /api/version/1.0/parameter/{p}/station/{id}/period/{period}/data.csv
Two periods are combined: "corrected-archive" (quality-controlled history, ends
about 3 months back) and "latest-months" (the last ~4 months, not yet fully
checked). Where both have a value, the archive wins. All SMHI times are UTC.
"""
from __future__ import annotations

import io
import json
import math

import pandas as pd

from .http import get
from .settings import RAW

BASE = "https://opendata-download-metobs.smhi.se/api/version/1.0"
PERIODS = ["corrected-archive", "latest-months"]


def _dist_km(lat1, lon1, lat2, lon2):
    p = math.pi / 180
    a = (math.sin((lat2 - lat1) * p / 2) ** 2
         + math.cos(lat1 * p) * math.cos(lat2 * p) * math.sin((lon2 - lon1) * p / 2) ** 2)
    return 12742 * math.asin(math.sqrt(a))


def choose_station(stations: list[dict], cfg_smhi: dict, start_ms: int, end_ms: int) -> dict:
    """Pick the station named like cfg 'station_name' with the most overlap with our
    date range; if none matches the name, take the nearest station with data."""
    name = cfg_smhi["station_name"].lower()

    def overlap(s):
        return max(0, min(s.get("to", end_ms), end_ms) - max(s.get("from", start_ms), start_ms))

    named = [s for s in stations if name in s["name"].lower() and overlap(s) > 0]
    if named:
        return max(named, key=lambda s: (overlap(s), s.get("active", False)))
    usable = [s for s in stations if overlap(s) > 0]
    lat, lon = cfg_smhi["station_lat"], cfg_smhi["station_lon"]
    best = min(usable, key=lambda s: _dist_km(lat, lon, s["latitude"], s["longitude"]))
    print(f"  WARNING: no station named '{cfg_smhi['station_name']}', using nearest: {best['name']}")
    return best


def parse_csv(text: str) -> pd.DataFrame:
    """SMHI CSV: metadata block, then 'Datum;Tid (UTC);<value>;Kvalitet;...' rows."""
    lines = text.splitlines()
    try:
        i = next(k for k, l in enumerate(lines) if l.startswith("Datum;Tid (UTC)"))
    except StopIteration:
        return pd.DataFrame(columns=["time_utc", "value", "quality"])
    rows = []
    for line in lines[i + 1:]:
        parts = line.split(";")
        if len(parts) < 4 or not parts[0][:4].isdigit():
            continue
        rows.append((f"{parts[0]} {parts[1]}", parts[2], parts[3]))
    df = pd.DataFrame(rows, columns=["time_utc", "value", "quality"])
    df["time_utc"] = pd.to_datetime(df["time_utc"], utc=True)
    df["value"] = pd.to_numeric(df["value"], errors="coerce")
    return df


def download(cfg: dict, start_utc: pd.Timestamp, end_utc: pd.Timestamp, refresh_latest=True) -> dict:
    out = RAW / "smhi"
    out.mkdir(parents=True, exist_ok=True)
    cs = cfg["smhi"]
    chosen = {}
    for col, (param, _) in cs["parameters"].items():
        meta_path = out / f"parameter_{param}.json"
        if not meta_path.exists():
            r = get(f"{BASE}/parameter/{param}.json")
            r.raise_for_status()
            meta_path.write_text(r.text, encoding="utf-8")
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if col in (cs.get("station_ids") or {}):
            sid = int(cs["station_ids"][col])
            st = next((s for s in meta["station"] if int(s["key"]) == sid), {"key": sid, "name": "?"})
        else:
            st = choose_station(meta["station"], cs, int(start_utc.value // 1e6), int(end_utc.value // 1e6))
        sid = int(st["key"])
        chosen[col] = {"parameter": param, "unit": meta.get("unit"), "parameter_title": meta.get("title"),
                       "station_id": sid, "station_name": st.get("name")}
        for period in PERIODS:
            path = out / f"p{param}_s{sid}_{period}.csv"
            if path.exists() and not (period == "latest-months" and refresh_latest):
                continue
            r = get(f"{BASE}/parameter/{param}/station/{sid}/period/{period}/data.csv")
            if r.status_code == 404:
                print(f"  smhi: {col} station {sid} has no '{period}' data")
                continue
            r.raise_for_status()
            path.write_bytes(r.content)
        print(f"  smhi: {col:16s} param {param:>2} station {sid} ({st.get('name')})")
    (out / "chosen_stations.json").write_text(json.dumps(chosen, indent=2, ensure_ascii=False),
                                              encoding="utf-8")
    return chosen


def load_parameter(param: int, sid: int) -> pd.DataFrame:
    frames = []
    for rank, period in enumerate(PERIODS):
        path = RAW / "smhi" / f"p{param}_s{sid}_{period}.csv"
        if path.exists():
            df = parse_csv(path.read_bytes().decode("utf-8", errors="replace"))
            df["rank"] = rank
            frames.append(df)
    if not frames:
        return pd.DataFrame(columns=["time_utc", "value", "quality"])
    df = pd.concat(frames).sort_values(["time_utc", "rank"])
    return df.drop_duplicates("time_utc", keep="first").drop(columns="rank")


def to_hourly(cfg: dict) -> tuple[pd.DataFrame, dict]:
    """One column per weather variable on an hourly UTC index (hour start)."""
    chosen = json.loads((RAW / "smhi" / "chosen_stations.json").read_text(encoding="utf-8"))
    cols, notes = {}, {}
    for col, (param, timing) in cfg["smhi"]["parameters"].items():
        info = chosen[col]
        df = load_parameter(info["parameter"], info["station_id"])
        t = df["time_utc"]
        if timing == "period_end":
            t = t - pd.Timedelta(hours=1)
        elif timing != "instant":
            raise ValueError(f"Unknown timing '{timing}' for {col}")
        # Only keep observations on the whole hour (some stations add extra readings).
        s = pd.Series(df["value"].to_numpy(), index=t)
        s = s[s.index.minute == 0]
        s = s[~s.index.duplicated()]
        note = {**info, "timing": timing, "n_obs": int(s.notna().sum()),
                "quality_counts": df["quality"].value_counts().to_dict()}
        if col == "cloud_cover_pct":
            # SMHI uses 113 for "sky not visible" (fog, heavy snowfall). Treat as overcast.
            note["n_code_113_set_to_100"] = int((s == 113).sum())
            s = s.where(s != 113, 100.0)
        cols[col] = s
        notes[col] = note
    return pd.DataFrame(cols).rename_axis("time_utc"), notes
