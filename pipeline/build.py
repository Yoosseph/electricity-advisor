"""Build the hourly SE3 table (same columns as the KNIME data.csv) and upload it.

    python -m pipeline.build                       # last 3 local days + tomorrow -> site
    python -m pipeline.build --start 2022-11-01    # backfill
    python -m pipeline.build --csv data.csv        # write a file instead of uploading

Every run also fetches the latest SMHI weather forecast (Temperature, Wind Speed, Cloud Coverage) and sends it
to the site's weather table, or with --csv writes it next to the csv as <name>_weather_forecast.csv. It is kept
apart from the hourly table, whose weather columns are observations.

Every run also sends the weather covariates of Chronos-2 V3 (sources.weather_covariates) from --start to two days
after --end, i.e. the two days the price models predict, to the site's covariates table (--csv: <name>_weather_covariates.csv).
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


def build(first_day, last_day):
    """One row per UTC hour of the local days first_day..last_day. Missing values stay empty."""
    start = pd.Timestamp(first_day).tz_localize(sources.TZ).tz_convert("UTC")
    end = (pd.Timestamp(last_day) + pd.Timedelta(days=1)).tz_localize(sources.TZ).tz_convert("UTC")
    grid = pd.date_range(start, end, freq="h", inclusive="left")

    df = pd.DataFrame(index=grid)
    df["SEK_per_kWh"] = sources.prices(first_day, last_day)
    # ENTSO-E is often down (e.g. HTTP 599 for hours), so demand must not stop the rest of the row. The site's
    # upsert never overwrites a stored value with an empty one, so a later run fills these hours in.
    try:
        df["Demand_MW"] = sources.demand(start, end)
    except (Exception, SystemExit) as e:  # SystemExit: ENTSO-E answered with an error document
        print(f"::warning::ENTSO-E demand skipped: {e}")
        df["Demand_MW"] = float("nan")
    df = df.join(sources.weather(start))

    df["time_utc"] = grid.strftime("%Y-%m-%dT%H:%M:%SZ")
    df["Time"] = [t.isoformat(timespec="minutes") for t in grid.tz_convert(sources.TZ)]
    return df[COLUMNS].reset_index(drop=True)


def covariate_rows(first_day, last_day):
    """The weather covariates for every UTC hour of the local days first_day..last_day, as rows with time_utc."""
    start = pd.Timestamp(first_day).tz_localize(sources.TZ).tz_convert("UTC")
    end = (pd.Timestamp(last_day) + pd.Timedelta(days=1)).tz_localize(sources.TZ).tz_convert("UTC")
    df = sources.weather_covariates(start, end)
    df.insert(0, "time_utc", df.index.strftime("%Y-%m-%dT%H:%M:%SZ"))
    return df.reset_index(drop=True)


def weather_forecast_rows():
    """The latest SMHI forecast as rows with time_utc and Swedish Time, plus the forecast's referenceTime."""
    df, ref = sources.weather_forecast()
    df["time_utc"] = df.index.strftime("%Y-%m-%dT%H:%M:%SZ")
    df["Time"] = [t.isoformat(timespec="minutes") for t in df.index.tz_convert(sources.TZ)]
    return df[FORECAST_COLUMNS].reset_index(drop=True), ref


def main():
    ap = argparse.ArgumentParser()
    today = pd.Timestamp.now(tz=sources.TZ).normalize().tz_localize(None)
    ap.add_argument("--start", default=str((today - pd.Timedelta(days=3)).date()))
    ap.add_argument("--end", default=str((today + pd.Timedelta(days=1)).date()), help="last local day (default tomorrow)")
    ap.add_argument("--csv", help="write to this file instead of uploading")
    ap.add_argument("--covariates-only", action="store_true", help="only the weather covariates (for a backfill)")
    a = ap.parse_args()

    if not a.covariates_only:
        df = build(a.start, a.end)
        print(f"{len(df)} hours, missing per column:\n{df.isna().sum().to_string()}")
        if a.csv:
            df.to_csv(a.csv, index=False)
        else:
            upload(df)

        # The forecast must not stop the hourly data, so a failure here is only reported.
        try:
            fc, ref = weather_forecast_rows()
            print(f"weather forecast made {ref}: {len(fc)} times, {fc['Time'].iloc[0]} .. {fc['Time'].iloc[-1]}")
            if a.csv:
                path = Path(a.csv)
                fc.to_csv(path.with_name(path.stem + "_weather_forecast.csv"), index=False)
            else:
                upload_weather_forecast(fc, ref)
        except Exception as e:
            print(f"::warning::SMHI weather forecast skipped: {e}")

    # The covariates must not stop the hourly data either (unless they are all this run is for).
    try:
        last = str((pd.Timestamp(a.end) + pd.Timedelta(days=2)).date())  # the two days the price models predict
        cov = covariate_rows(a.start, last)
        print(f"weather covariates: {len(cov)} hours, {cov['time_utc'].iloc[0]} .. {cov['time_utc'].iloc[-1]}")
        if a.csv:
            path = Path(a.csv)
            cov.to_csv(path.with_name(path.stem + "_weather_covariates.csv"), index=False)
        else:
            upload(cov, "/api/covariates")
    except Exception as e:
        if a.covariates_only:
            raise
        print(f"::warning::weather covariates skipped: {e}")


if __name__ == "__main__":
    main()
