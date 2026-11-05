"""Fetch and parse the three sources used in the KNIME workflow (XGboost 1.knwf).

Every function returns hourly values on a UTC index, where each timestamp is the
start of the hour the value describes.
"""
import io
import os
import time
import xml.etree.ElementTree as ET

import pandas as pd
import requests

TZ = "Europe/Stockholm"
ZONE = "SE3"

PRICE_URL = "https://www.elprisetjustnu.se/api/v1/prices/{y}/{md}_{zone}.json"

ENTSOE_URL = "https://web-api.tp.entsoe.eu/api"
ENTSOE_SE3 = "10Y1001A1001A46L"

SMHI_URL = "https://opendata-download-metobs.smhi.se/api/version/latest/parameter/{p}/station/{s}/period/{period}/data.csv"
# column: (SMHI parameter, station, value covers the hour ending at the timestamp)
SMHI = {
    "Temperature":    (1, 84050, False),
    "Wind Speed":     (4, 64510, False),
    "Cloud Coverage": (16, 52240, False),
    "Sunshine":       (10, 64565, True),
    "Radiation":      (11, 64565, True),
}

session = requests.Session()
session.headers["User-Agent"] = "electricity-advisor (course project)"


def get(url, **params):
    for attempt in range(4):
        try:
            r = session.get(url, params=params, timeout=120)
            if r.status_code not in (429, 500, 502, 503, 504):
                return r
        except requests.RequestException:
            if attempt == 3:
                raise
        time.sleep(2 ** attempt)
    return r


def prices(first_day, last_day):
    """SEK_per_kWh for the local days first_day..last_day. Quarter-hours are averaged per hour."""
    rows = []
    for day in pd.date_range(first_day, last_day, freq="D"):
        r = get(PRICE_URL.format(y=day.year, md=day.strftime("%m-%d"), zone=ZONE))
        if r.status_code == 404:  # not published yet
            continue
        r.raise_for_status()
        rows += r.json()
    if not rows:
        return pd.Series(dtype=float, name="SEK_per_kWh")
    df = pd.DataFrame(rows)
    hour = pd.to_datetime(df["time_start"], utc=True).dt.floor("h")
    return df.groupby(hour)["SEK_per_kWh"].mean()


def parse_entsoe(xml_text):
    """A65 GL_MarketDocument -> MW per hour. Handles 15/60 min resolution and curve type A03."""
    root = ET.fromstring(xml_text)
    ns = root.tag.split("}")[0] + "}"
    points = {}
    for ts in root.iter(ns + "TimeSeries"):
        a03 = ts.findtext(ns + "curveType") == "A03"  # repeated values are left out
        for period in ts.iter(ns + "Period"):
            start = pd.Timestamp(period.findtext(f"{ns}timeInterval/{ns}start"))
            end = pd.Timestamp(period.findtext(f"{ns}timeInterval/{ns}end"))
            step = pd.Timedelta(period.findtext(ns + "resolution"))
            given = {int(p.findtext(ns + "position")): float(p.findtext(ns + "quantity"))
                     for p in period.iter(ns + "Point")}
            value = None
            for pos in range(1, int((end - start) / step) + 1):
                value = given.get(pos, value if a03 else None)
                if value is not None:
                    t = start + (pos - 1) * step
                    for k in range(0, int(step / pd.Timedelta("15min"))):
                        points[t + k * pd.Timedelta("15min")] = value
    s = pd.Series(points, dtype=float)
    return s.groupby(s.index.floor("h")).mean() if len(s) else s


def demand(start_utc, end_utc):
    """Demand_MW: ENTSO-E day-ahead total load forecast for SE3, fetched in 100-day chunks."""
    key = os.environ["ENTSOE_API_KEY"]
    parts = []
    for a in pd.date_range(start_utc, end_utc, freq="100D"):
        b = min(a + pd.Timedelta(days=100), end_utc)
        r = get(ENTSOE_URL, securityToken=key, documentType="A65", processType="A01",
                outBiddingZone_Domain=ENTSOE_SE3,
                periodStart=a.strftime("%Y%m%d%H%M"), periodEnd=b.strftime("%Y%m%d%H%M"))
        if "Acknowledgement_MarketDocument" in r.text[:300]:
            reason = " ".join(e.text for e in ET.fromstring(r.text).iter() if e.tag.endswith("text") and e.text)
            if "No matching data" in reason:
                continue
            raise SystemExit(f"ENTSO-E error (HTTP {r.status_code}): {reason}")
        r.raise_for_status()
        parts.append(parse_entsoe(r.text))
    s = pd.concat(parts) if parts else pd.Series(dtype=float)
    return s[~s.index.duplicated(keep="last")].rename("Demand_MW")


def parse_smhi(text):
    """SMHI csv: metadata lines, then 'Datum;Tid (UTC);value;Kvalitet;...'."""
    lines = text.splitlines()
    start = next((i for i, l in enumerate(lines) if l.startswith("Datum;Tid (UTC)")), len(lines))
    rows = [l.split(";")[:3] for l in lines[start + 1:] if l[:4].isdigit()]
    df = pd.DataFrame(rows, columns=["date", "time", "value"])
    t = pd.to_datetime(df["date"] + " " + df["time"], utc=True)
    return pd.Series(pd.to_numeric(df["value"], errors="coerce").to_numpy(), index=t)


def weather(start_utc):
    """SMHI observations. corrected-archive (checked history) is only fetched when start_utc
    is older than ~3 months; latest-months covers the rest. The archive wins on overlap."""
    periods = ["latest-months"]
    if start_utc < pd.Timestamp.now(tz="UTC") - pd.Timedelta(days=90):
        periods.append("corrected-archive")
    cols = {}
    for col, (param, station, ends_hour) in SMHI.items():
        s = pd.Series(dtype=float, index=pd.DatetimeIndex([], tz="UTC"))
        for period in periods:
            r = get(SMHI_URL.format(p=param, s=station, period=period))
            if r.status_code == 404:
                print(f"SMHI: no {period} data for {col} (station {station})")
                continue
            r.raise_for_status()
            s = parse_smhi(r.content.decode("utf-8", "replace")).combine_first(s)
        s = s[s.index >= start_utc - pd.Timedelta(hours=1)]
        if ends_hour:  # label sums/means with the hour they cover
            s.index = s.index - pd.Timedelta(hours=1)
        s = s[s.index.minute == 0]
        cols[col] = s[~s.index.duplicated()]
    df = pd.DataFrame(cols)
    df["Cloud Coverage"] = df["Cloud Coverage"].where(df["Cloud Coverage"] != 113, 100)  # 113 = sky not visible
    return df
