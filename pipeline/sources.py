"""Fetch and parse the three sources used in the KNIME workflow (XGboost 1.knwf).

Every function returns hourly values on a UTC index, where each timestamp is the
start of the hour the value describes. Every source is fetched for one bidding zone (zone="SE3" by default); the
ENTSO-E area, SMHI stations and Open-Meteo cities of each zone are in bidding_zones.json.
"""
import io
import json
import os
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import pandas as pd
import requests

TZ = "Europe/Stockholm"
BIDDING_ZONES = json.loads((Path(__file__).parent / "bidding_zones.json").read_text(encoding="utf-8"))
ZONES = list(BIDDING_ZONES["zones"])  # the zones the site covers
ZONE = BIDDING_ZONES["default"]       # SE3, the zone of the original tables


def zone_config(zone):
    if zone not in BIDDING_ZONES["zones"]:
        raise SystemExit(f"unknown bidding zone {zone!r}; covered: {', '.join(ZONES)}")
    return BIDDING_ZONES["zones"][zone]


def parse_zones(text):
    """'all', 'SE3' or 'SE3,SE4' -> list of covered zones."""
    zones = ZONES if text in (None, "", "all") else [z.strip().upper() for z in text.split(",") if z.strip()]
    for z in zones:
        zone_config(z)
    return zones

PRICE_URL = "https://www.elprisetjustnu.se/api/v1/prices/{y}/{md}_{zone}.json"

ENTSOE_URL = "https://web-api.tp.entsoe.eu/api"

SMHI_URL = "https://opendata-download-metobs.smhi.se/api/version/latest/parameter/{p}/station/{s}/period/{period}/data.csv"
# column: (SMHI parameter, value covers the hour ending at the timestamp). The station per zone is in bidding_zones.json.
SMHI_PARAMETERS = {
    "Temperature":    (1, False),
    "Wind Speed":     (4, False),
    "Cloud Coverage": (16, False),
    "Sunshine":       (10, True),
    "Radiation":      (11, True),
}

# SMHI point forecast (snow1g). Only these three training features have a forecast; each one is taken at the
# position of the station its training observations come from (stations in bidding_zones.json), so the values match
# the model inputs. column: snow1g parameter (°C at 2 m, m/s at 10 m, octas -> %)
SMHI_FORECAST_URL = "https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/{lon}/lat/{lat}/data.json"
SMHI_FORECAST = {
    "Temperature":    "air_temperature",
    "Wind Speed":     "wind_speed",
    "Cloud Coverage": "cloud_area_fraction",
}

# Weather covariates for Chronos-2 V3, from Open-Meteo, no key (chosen in the experiments on the branch
# forecast-improvement-experiments).
# Each hour is the forecast made 72 h before it (_previous_day3): the price forecast runs at 13:45 UTC two days before
# the day it predicts, and a 72 h old forecast exists then for every hour of that day. That archive starts on
# PREVIOUS_RUNS_START; earlier hours (only needed for training) come from short-lead forecasts.
# _previous_dayN is the forecast of the model runs made N days before the hour's (UTC) date. The price forecast also
# covers the day after (day 2): its _previous_day3 comes from runs of the release day itself, partly made after the
# release, so in the archive it would hold weather the release didn't have. Day 2 uses _previous_day4 instead, from the
# runs of the day before the release like day 1's _previous_day3, stored as the same columns with "_96h" appended.
OPEN_METEO_MODEL = "gfs_seamless"  # pinned: Open-Meteo's default "best match" switches models over time
# The cities per zone are covariate_cities in bidding_zones.json (SE3: sthlm, gbg, orebro).
COVARIATE_VARIABLES = ["temperature_2m", "wind_speed_100m"]  # stored per city, e.g. wind_speed_100m_gbg
PREVIOUS_RUNS_URL = "https://previous-runs-api.open-meteo.com/v1/forecast"
HISTORICAL_FORECAST_URL = "https://historical-forecast-api.open-meteo.com/v1/forecast"
PREVIOUS_RUNS_START = pd.Timestamp("2024-02-22", tz="UTC")
PREVIOUS_RUNS = {"_previous_day3": "", "_previous_day4": "_96h"}  # Open-Meteo suffix: suffix of the stored column

session = requests.Session()
session.headers["User-Agent"] = "electricity-advisor (course project)"


def retryable(status):
    """429 (rate limited) and every 5xx, including the non-standard 599 ENTSO-E answers with when it is overloaded.
    Other 4xx (bad key, bad request, 404 not published yet) are returned at once, a retry would not change them."""
    return status == 429 or status >= 500


def get(url, waits=(5, 15, 30, 60, 120), **params):
    """GET with retries on transient errors: retryable status codes, timeouts and dropped connections.
    Waits the seconds in `waits` between attempts (like the Google News fetch in models/news_sentiment.py),
    then returns the last response, or raises the last network error."""
    for wait in (*waits, None):
        try:
            r = session.get(url, params=params, timeout=120)
            if not retryable(r.status_code) or wait is None:
                return r
            problem = f"HTTP {r.status_code}"
        except (requests.ConnectionError, requests.Timeout, requests.exceptions.ChunkedEncodingError) as e:
            if wait is None:
                raise
            problem = type(e).__name__
        print(f"{url.split('?')[0]} failed ({problem}), retrying in {wait} s")
        time.sleep(wait)


def prices(first_day, last_day, zone=ZONE):
    """SEK_per_kWh for the local days first_day..last_day. Quarter-hours are averaged per hour."""
    zone_config(zone)
    rows = []
    for day in pd.date_range(first_day, last_day, freq="D"):
        r = get(PRICE_URL.format(y=day.year, md=day.strftime("%m-%d"), zone=zone))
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


def demand(start_utc, end_utc, zone=ZONE):
    """Demand_MW: ENTSO-E day-ahead total load forecast for the zone, fetched in 100-day chunks."""
    area = zone_config(zone)["entsoe"]
    key = os.environ["ENTSOE_API_KEY"]
    parts = []
    for a in pd.date_range(start_utc, end_utc, freq="100D"):
        b = min(a + pd.Timedelta(days=100), end_utc)
        r = get(ENTSOE_URL, securityToken=key, documentType="A65", processType="A01",
                outBiddingZone_Domain=area,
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


def weather(start_utc, zone=ZONE):
    """SMHI observations at the zone's stations. corrected-archive (checked history) is only fetched when start_utc
    is older than ~3 months; latest-months covers the rest. The archive wins on overlap."""
    periods = ["latest-months"]
    if start_utc < pd.Timestamp.now(tz="UTC") - pd.Timedelta(days=90):
        periods.append("corrected-archive")
    stations = zone_config(zone)["stations"]
    cols = {}
    for col, (param, ends_hour) in SMHI_PARAMETERS.items():
        station = stations[col]["station"]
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


def parse_smhi_forecast(data, parameter):
    """snow1g point json -> Series on the UTC valid time. Steps are hourly for about 2.5 days, then 3, 6 and 12 h."""
    points = {pd.Timestamp(t["time"]): t["data"].get(parameter) for t in data["timeSeries"]}
    return pd.Series(points, dtype=float).sort_index()


def weather_forecast(zone=ZONE):
    """Latest SMHI forecast at the zone's stations of Temperature, Wind Speed and Cloud Coverage (in the training units: °C, m/s, %).
    Returns (DataFrame on a UTC index, the forecast's referenceTime). The whole parameter set is fetched and the
    three values picked here, because a comma-separated ?parameters= filter can come back with only the first one."""
    stations = zone_config(zone)["stations"]
    cols, ref = {}, None
    for col, parameter in SMHI_FORECAST.items():
        lat, lon = stations[col]["lat"], stations[col]["lon"]
        r = get(SMHI_FORECAST_URL.format(lat=f"{lat:.4f}", lon=f"{lon:.4f}"))
        r.raise_for_status()
        data = r.json()
        ref = max(ref or data["referenceTime"], data["referenceTime"])
        cols[col] = parse_smhi_forecast(data, parameter)
    df = pd.DataFrame(cols)
    df["Cloud Coverage"] = df["Cloud Coverage"] * 100 / 8  # octas -> % like the observations
    return df, ref


def covariate_columns(zone=ZONE):
    """The covariate columns of a zone, e.g. temperature_2m_sthlm and temperature_2m_sthlm_96h (the order of the table)."""
    cities = zone_config(zone).get("covariate_cities", {})
    return [f"{v}_{c}{age}" for v in COVARIATE_VARIABLES for c in cities for age in PREVIOUS_RUNS.values()]


def _open_meteo(url, suffixes, first_day, last_day, zone):
    """One column per variable, city of the zone and Open-Meteo suffix, hourly UTC, for the UTC days first_day..last_day
    (YYYY-MM-DD). suffixes: {Open-Meteo suffix of the variables: suffix of the column}."""
    frames = []
    for city, point in zone_config(zone).get("covariate_cities", {}).items():
        lat, lon = point["lat"], point["lon"]
        for _ in range(5):
            r = get(url, latitude=lat, longitude=lon, timezone="GMT", models=OPEN_METEO_MODEL, start_date=first_day,
                    end_date=last_day, hourly=",".join(v + s for s in suffixes for v in COVARIATE_VARIABLES))
            if r.status_code != 429:
                break
            time.sleep(65)  # a multi-year request counts as many calls in the free per-minute limit
        r.raise_for_status()
        hourly = r.json()["hourly"]
        index = pd.to_datetime(hourly["time"], utc=True)
        frames.append(pd.DataFrame({f"{v}_{city}{col}": hourly[v + s] for s, col in suffixes.items()
                                    for v in COVARIATE_VARIABLES}, index=index))
    return pd.concat(frames, axis=1)


def weather_covariates(start_utc, end_utc, zone=ZONE):
    """Temperature and 100 m wind per city of the zone for the hours start_utc <= t < end_utc, each as forecast 72 h before
    (short-lead forecasts before PREVIOUS_RUNS_START), and as forecast 96 h before (*_96h, empty before
    PREVIOUS_RUNS_START). Hours a forecast doesn't exist for yet are empty. Only zones with covariate_cities in
    bidding_zones.json have them."""
    if not zone_config(zone).get("covariate_cities"):
        raise ValueError(f"{zone} has no covariate cities")
    parts = []
    if start_utc < PREVIOUS_RUNS_START:
        parts.append(_open_meteo(HISTORICAL_FORECAST_URL, {"": ""}, f"{start_utc:%Y-%m-%d}",
                                 f"{min(end_utc, PREVIOUS_RUNS_START) - pd.Timedelta(hours=1):%Y-%m-%d}", zone))
    if end_utc > PREVIOUS_RUNS_START:
        parts.append(_open_meteo(PREVIOUS_RUNS_URL, PREVIOUS_RUNS, f"{max(start_utc, PREVIOUS_RUNS_START):%Y-%m-%d}",
                                 f"{end_utc - pd.Timedelta(hours=1):%Y-%m-%d}", zone))
    df = pd.concat(parts)
    return df[(df.index >= start_utc) & (df.index < end_utc) & ~df.index.duplicated()]
