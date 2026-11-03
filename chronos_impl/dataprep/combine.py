"""Join prices, load forecast and weather on one hourly UTC grid, then check it."""
from __future__ import annotations

import pandas as pd

WEATHER = ["temperature_C", "wind_speed_ms", "cloud_cover_pct", "radiation_Wm2", "sunshine_s"]
COLUMNS = ["time_utc", "time_local", "SEK_per_kWh", "Demand_MW", *WEATHER]
BOUNDS = {"cloud_cover_pct": (0, 100), "sunshine_s": (0, 3600), "radiation_Wm2": (0, None),
          "wind_speed_ms": (0, None)}


def longest_gap(s: pd.Series) -> int:
    isna = s.isna().to_numpy()
    best = run = 0
    for v in isna:
        run = run + 1 if v else 0
        best = max(best, run)
    return int(best)


def combine(prices: pd.DataFrame, demand: pd.DataFrame, weather: pd.DataFrame,
            start_utc, end_utc, tz: str, max_interp: int) -> tuple[pd.DataFrame, dict]:
    grid = pd.date_range(start_utc, end_utc, freq="h", inclusive="left", name="time_utc")
    df = pd.DataFrame(index=grid)
    df = df.join(prices[["SEK_per_kWh"]]).join(demand[["Demand_MW"]]).join(weather.reindex(grid))
    report = {"missing_before_fill": {c: int(df[c].isna().sum()) for c in df.columns}}

    filled = {}
    for c in WEATHER:
        before = df[c].isna()
        df[c] = df[c].interpolate(method="time", limit=max_interp, limit_area="inside")
        filled[c] = int((before & df[c].notna()).sum())
        lo, hi = BOUNDS.get(c, (None, None))
        df[c] = df[c].clip(lower=lo, upper=hi)
    report["weather_hours_interpolated"] = filled
    report["missing_after_fill"] = {c: int(df[c].isna().sum()) for c in df.columns}
    report["longest_gap_hours"] = {c: longest_gap(df[c]) for c in df.columns}

    local = df.index.tz_convert(tz)
    out = df.reset_index()
    out["time_local"] = [t.isoformat() for t in local]
    out["time_utc"] = out["time_utc"].dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    out = out[COLUMNS]
    for c in ["SEK_per_kWh"]:
        out[c] = out[c].round(5)
    for c in ["Demand_MW", *WEATHER]:
        out[c] = out[c].round(2)
    return out, report


def checks(out: pd.DataFrame, tz: str) -> dict:
    t = pd.to_datetime(out["time_utc"], utc=True)
    local_day = t.dt.tz_convert(tz).dt.strftime("%Y-%m-%d")
    per_day = local_day.value_counts()
    expected = {d: int(((pd.Timestamp(d) + pd.Timedelta(days=1)).tz_localize(tz)
                        - pd.Timestamp(d).tz_localize(tz)) / pd.Timedelta(hours=1))
                for d in per_day.index}
    bad_days = {d: int(n) for d, n in per_day.items() if n != expected[d]}
    dst_days = {d: n for d, n in expected.items() if n != 24}
    steps = t.diff().dropna()
    return {
        "n_rows": int(len(out)),
        "first_hour_utc": out["time_utc"].iloc[0], "last_hour_utc": out["time_utc"].iloc[-1],
        "unique_timestamps": bool(t.is_unique),
        "regular_hourly_steps": bool((steps == pd.Timedelta(hours=1)).all()),
        "hours_per_local_day_ok": not bad_days,
        "bad_days": dict(list(bad_days.items())[:10]),
        "dst_days_in_range": dst_days,
        "target_missing_hours": int(out["SEK_per_kWh"].isna().sum()),
    }
