"""Check a zone's data sources before its first ingest: every SMHI station in bidding_zones.json has the parameter
it is used for, both for the backfill (corrected-archive back to --since) and for the hourly runs (latest-months),
plus the SMHI forecast at the stations, the Open-Meteo covariate cities (SE3 only), the prices and (with ENTSOE_API_KEY) the
ENTSO-E load forecast. Uploads nothing.

    python -m pipeline.check_stations --zone SE4
    python -m pipeline.check_stations --zone SE4 --since 2022-11-01

Exits with an error if any check fails.
"""
import argparse
import os

import pandas as pd

from . import sources

STATION_URL = "https://opendata-download-metobs.smhi.se/api/version/latest/parameter/{p}/station/{s}.json"


def station_info(param, station):
    """Name, position and active flag SMHI gives for this station and parameter (None if SMHI doesn't know it)."""
    r = sources.get(STATION_URL.format(p=param, s=station), waits=(5,))
    if r.status_code == 404:
        return None
    r.raise_for_status()
    d = r.json()
    pos = (d.get("position") or [{}])[-1]
    return {"name": d.get("name") or d.get("title"), "lat": d.get("latitude", pos.get("latitude")),
            "lon": d.get("longitude", pos.get("longitude")), "active": d.get("active")}


def check(zone, since):
    cfg = sources.zone_config(zone)
    since = pd.Timestamp(since, tz="UTC")
    problems = []

    print(f"SMHI observations for {zone} (needed from {since:%Y-%m-%d})")
    for col, (param, _) in sources.SMHI_PARAMETERS.items():
        st = cfg["stations"][col]
        info = station_info(param, st["station"])
        if info is None:
            problems.append(f"{col}: SMHI has no parameter {param} at station {st['station']} ({st['name']})")
            print(f"  {col:15} {st['station']} {st['name']}: NOT FOUND for parameter {param}")
            continue
        series = {}
        for period in ("latest-months", "corrected-archive"):
            r = sources.get(sources.SMHI_URL.format(p=param, s=st["station"], period=period), waits=(5,))
            series[period] = sources.parse_smhi(r.content.decode("utf-8", "replace")) if r.ok else pd.Series(dtype=float)
        latest, archive = series["latest-months"], series["corrected-archive"]
        first = archive.index.min() if len(archive) else None
        last = latest.index.max() if len(latest) else None
        print(f"  {col:15} {st['station']} {st['name']} (SMHI: {info['name']}, {info['lat']}, {info['lon']}, active {info['active']}): "
              f"archive from {first}, latest value {last}")
        if info["name"] and st["name"].split()[0].lower() not in info["name"].lower():
            problems.append(f"{col}: station {st['station']} is called {info['name']!r} by SMHI, not {st['name']!r}")
        if first is None or first > since + pd.Timedelta(days=2):
            problems.append(f"{col}: archive of station {st['station']} starts {first}, after {since:%Y-%m-%d}")
        if last is None or last < pd.Timestamp.now(tz="UTC") - pd.Timedelta(days=2):
            problems.append(f"{col}: station {st['station']} has no value in the last 2 days (latest {last})")
        if "lat" in st and info["lat"] is not None and (abs(st["lat"] - info["lat"]) > 0.02 or abs(st["lon"] - info["lon"]) > 0.02):
            problems.append(f"{col}: position in bidding_zones.json ({st['lat']}, {st['lon']}) differs from SMHI's "
                            f"({info['lat']}, {info['lon']}); the SMHI forecast is taken there")

    print("SMHI forecast at the stations")
    try:
        df, ref = sources.weather_forecast(zone)
        print(f"  made {ref}, {len(df)} times, missing per column: {df.isna().sum().to_dict()}")
    except Exception as e:
        problems.append(f"SMHI forecast: {e}")

    if sources.covariate_columns(zone):  # only SE3 has them (Chronos-2 V3)
        print("Open-Meteo covariates (yesterday)")
        try:
            end = pd.Timestamp.now(tz="UTC").normalize()
            cov = sources.weather_covariates(end - pd.Timedelta(days=1), end, zone)
            print(f"  {len(cov)} hours, columns {list(cov.columns)}, missing {int(cov.isna().sum().sum())}")
        except Exception as e:
            problems.append(f"Open-Meteo: {e}")

    print("Prices (elprisetjustnu.se, yesterday)")
    day = str((pd.Timestamp.now(tz=sources.TZ) - pd.Timedelta(days=1)).date())
    p = sources.prices(day, day, zone)
    print(f"  {len(p)} hours, mean {p.mean():.4f} SEK/kWh" if len(p) else "  none")
    if not len(p):
        problems.append(f"no {zone} prices for {day}")

    if os.environ.get("ENTSOE_API_KEY"):
        print("ENTSO-E load forecast (yesterday)")
        try:
            end = pd.Timestamp.now(tz="UTC").normalize()
            d = sources.demand(end - pd.Timedelta(days=1), end, zone)
            print(f"  {len(d)} hours, mean {d.mean():.0f} MW")
        except (Exception, SystemExit) as e:
            problems.append(f"ENTSO-E: {e}")
    else:
        print("ENTSO-E skipped (no ENTSOE_API_KEY)")

    return problems


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--zone", required=True)
    ap.add_argument("--since", default="2022-11-01", help="first day the backfill needs")
    a = ap.parse_args()
    problems = []
    for zone in sources.parse_zones(a.zone):
        problems += [f"{zone} {p}" for p in check(zone, a.since)]
    if problems:
        raise SystemExit("Problems:\n- " + "\n- ".join(problems))
    print("All checks passed.")


if __name__ == "__main__":
    main()
