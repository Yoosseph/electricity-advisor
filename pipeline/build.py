"""Build the hourly table of each bidding zone (same columns as the KNIME data.csv) and upload it.

    python -m pipeline.build                       # every zone: last 3 local days + tomorrow -> site
    python -m pipeline.build --zone SE4            # one zone (or --zone SE3,SE4); default all zones in bidding_zones.json
    python -m pipeline.build --zone SE4 --start 2022-11-01    # backfill one zone (one zone per day on D1's free plan)
    python -m pipeline.build --csv data.csv        # write a file instead of uploading (zone other than SE3: data_se4.csv)

Every run also fetches the latest SMHI weather forecast (Temperature, Wind Speed, Cloud Coverage) and sends it
to the site's weather table, or with --csv writes it next to the csv as <name>_weather_forecast.csv. It is kept
apart from the hourly table, whose weather columns are observations.

Every run also sends the zone's weather covariates (Open-Meteo, sources.weather_covariates; used by Chronos-2 V3 for SE3) from
--start to two days after --end, i.e. the two days the price models predict, to the site's covariates table
(--csv: <name>_weather_covariates.csv).
    python -m pipeline.build --covariates-only --start 2022-10-31   # backfill only the covariates

Needs ENTSOE_API_KEY, and SITE_URL + INGEST_TOKEN when uploading.
"""
import argparse
from pathlib import Path

import pandas as pd

from . import sources
from .upload import upload, upload_weather_forecast

FORECAST_COLUMNS = ["time_utc", "Time", "Temperature", "Wind Speed", "Cloud Coverage"]
COLUMNS = ["time_utc", "Time", "SEK_per_kWh", "Temperature", "Wind Speed",
           "Cloud Coverage", "Demand_MW", "Radiation", "Sunshine"]


def build(first_day, last_day, zone=sources.ZONE):
    """One row per UTC hour of the local days first_day..last_day in the zone. Missing values stay empty."""
    start = pd.Timestamp(first_day).tz_localize(sources.TZ).tz_convert("UTC")
    end = (pd.Timestamp(last_day) + pd.Timedelta(days=1)).tz_localize(sources.TZ).tz_convert("UTC")
    grid = pd.date_range(start, end, freq="h", inclusive="left")

    df = pd.DataFrame(index=grid)
    df["SEK_per_kWh"] = sources.prices(first_day, last_day, zone)
    # ENTSO-E is often down (e.g. HTTP 599 for hours), so demand must not stop the rest of the row. The site's
    # upsert never overwrites a stored value with an empty one, so a later run fills these hours in.
    try:
        df["Demand_MW"] = sources.demand(start, end, zone)
    except (Exception, SystemExit) as e:  # SystemExit: ENTSO-E answered with an error document
        print(f"::warning::ENTSO-E demand skipped: {e}")
        df["Demand_MW"] = float("nan")
    df = df.join(sources.weather(start, zone))

    df["time_utc"] = grid.strftime("%Y-%m-%dT%H:%M:%SZ")
    df["Time"] = [t.isoformat(timespec="minutes") for t in grid.tz_convert(sources.TZ)]
    return df[COLUMNS].reset_index(drop=True)


def covariate_rows(first_day, last_day, zone=sources.ZONE):
    """The weather covariates for every UTC hour of the local days first_day..last_day, as rows with time_utc."""
    start = pd.Timestamp(first_day).tz_localize(sources.TZ).tz_convert("UTC")
    end = (pd.Timestamp(last_day) + pd.Timedelta(days=1)).tz_localize(sources.TZ).tz_convert("UTC")
    df = sources.weather_covariates(start, end, zone)
    df.insert(0, "time_utc", df.index.strftime("%Y-%m-%dT%H:%M:%SZ"))
    return df.reset_index(drop=True)


def weather_forecast_rows(zone=sources.ZONE):
    """The latest SMHI forecast as rows with time_utc and Swedish Time, plus the forecast's referenceTime."""
    df, ref = sources.weather_forecast(zone)
    df["time_utc"] = df.index.strftime("%Y-%m-%dT%H:%M:%SZ")
    df["Time"] = [t.isoformat(timespec="minutes") for t in df.index.tz_convert(sources.TZ)]
    return df[FORECAST_COLUMNS].reset_index(drop=True), ref


def csv_path(path, zone, suffix=""):
    """data.csv -> data.csv (SE3) or data_se4.csv, plus an optional suffix such as _weather_forecast."""
    path = Path(path)
    tag = "" if zone == sources.ZONE else "_" + zone.lower()
    return path.with_name(path.stem + tag + suffix + path.suffix)


def run_zone(a, zone):
    """Everything one run does for one zone (see the module docstring)."""
    print(f"--- {zone} ---")
    if not a.covariates_only:
        df = build(a.start, a.end, zone)
        print(f"{zone}: {len(df)} hours, missing per column:\n{df.isna().sum().to_string()}")
        if a.csv:
            df.to_csv(csv_path(a.csv, zone), index=False)
        else:
            upload(df, zone=zone)

        # The forecast must not stop the hourly data, so a failure here is only reported.
        try:
            fc, ref = weather_forecast_rows(zone)
            print(f"{zone} weather forecast made {ref}: {len(fc)} times, {fc['Time'].iloc[0]} .. {fc['Time'].iloc[-1]}")
            if a.csv:
                fc.to_csv(csv_path(a.csv, zone, "_weather_forecast"), index=False)
            else:
                upload_weather_forecast(fc, ref, zone=zone)
        except Exception as e:
            print(f"::warning::{zone} SMHI weather forecast skipped: {e}")

    # The covariates must not stop the hourly data either (unless they are all this run is for).
    # Only zones with covariate_cities in bidding_zones.json have them.
    if not sources.covariate_columns(zone):
        if a.covariates_only:
            print(f"{zone} has no covariate cities in bidding_zones.json")
        return
    try:
        last = str((pd.Timestamp(a.end) + pd.Timedelta(days=2)).date())  # the two days the price models predict
        cov = covariate_rows(a.start, last, zone)
        print(f"{zone} weather covariates: {len(cov)} hours, {cov['time_utc'].iloc[0]} .. {cov['time_utc'].iloc[-1]}")
        if a.csv:
            cov.to_csv(csv_path(a.csv, zone, "_weather_covariates"), index=False)
        else:
            upload(cov, "/api/covariates", zone=zone)
    except Exception as e:
        if a.covariates_only:
            raise
        print(f"::warning::{zone} weather covariates skipped: {e}")


def main():
    ap = argparse.ArgumentParser()
    today = pd.Timestamp.now(tz=sources.TZ).normalize().tz_localize(None)
    ap.add_argument("--zone", default="all", help="all (default), one zone such as SE4, or a list such as SE3,SE4")
    ap.add_argument("--start", default=str((today - pd.Timedelta(days=3)).date()))
    ap.add_argument("--end", default=str((today + pd.Timedelta(days=1)).date()), help="last local day (default tomorrow)")
    ap.add_argument("--csv", help="write to this file instead of uploading")
    ap.add_argument("--covariates-only", action="store_true", help="only the weather covariates (for a backfill)")
    a = ap.parse_args()

    # A failing zone must not stop the others: each zone runs on its own and the run fails at the end if any did.
    failed = []
    for zone in sources.parse_zones(a.zone):
        try:
            run_zone(a, zone)
        except (Exception, SystemExit) as e:
            print(f"::error::{zone} failed: {e}")
            failed.append(zone)
    if failed:
        raise SystemExit(f"failed zones: {', '.join(failed)}")


if __name__ == "__main__":
    main()
