"""Steps 1 and 2 of the workflow: validate the input file, then process it into the
model table (regular grid, öre/kWh).

Usage:
    python -m workflow.data

Input: any CSV with one row per time step, described in the `data:` block of
workflow.yaml (file, time column, target column, unit scale, step). By default that is
data/processed/dataset_hourly_SE3.csv from `python -m dataprep.build`. If the data
processing changes, only the `data:` block changes; the steps after this one only
ever see the standard model table below.

Validate (blocking unless noted):
  * the time, target and covariate columns exist
  * timestamps parse, are unique and exactly one step apart (no gaps)
  * steps per local day: 24/23/25 hours or 96/92/100 quarters (DST days)
  * the target has no empty values; covariates within their allowed missing share
  * the file hash matches the data contract's build section (non-blocking, logged)

Process:
  * cut to complete local delivery days in data.start_date .. data.end_date
  * price_ore_kwh = target * target_scale
  * optionally repeat hourly steps into quarters (grid: 15min)

Output (the standard model table): data/processed/model_input_<ZONE>.csv with columns
time_start_utc, time_start_local, delivery_date, tod, price_ore_kwh, is_upsampled and
any past covariates, plus a .meta.json with its sha256 and every check result.
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

from .common import (data_dir, load_config, processed_meta_path, processed_path,
                     read_json, sha256_file, write_json)

BASE_COLUMNS = ["time_start_utc", "time_start_local", "delivery_date", "tod",
                "price_ore_kwh", "is_upsampled"]
STEP_MINUTES = {"1h": 60, "60min": 60, "h": 60, "15min": 15}
MAX_COVARIATE_MISSING = 0.03   # share of empty values allowed in a covariate column


def step_minutes(freq: str) -> int:
    try:
        return STEP_MINUTES[str(freq).lower()]
    except KeyError:
        raise SystemExit(f"Unsupported frequency '{freq}'. Use 1h or 15min.") from None


def grid_minutes(cfg: dict) -> int:
    """Step of the model table."""
    g = str(cfg.get("grid", "same")).lower()
    return step_minutes(cfg["data"]["frequency"]) if g == "same" else step_minutes(g)


def steps_per_day(cfg: dict) -> int:
    return 24 * 60 // grid_minutes(cfg)


def expected_intervals(day: str, tz: str, minutes: int) -> int:
    """Steps in a local day: 24/23/25 hours or 96/92/100 quarters."""
    d0 = pd.Timestamp(day).tz_localize(tz)
    d1 = (pd.Timestamp(day) + pd.Timedelta(days=1)).tz_localize(tz)
    return int((d1 - d0).total_seconds() // (60 * minutes))


def input_path(cfg: dict) -> Path:
    p = Path(cfg["data"]["file"])
    return p if p.is_absolute() else data_dir() / p


def covariate_columns(cfg: dict) -> list[str]:
    return list((cfg.get("chronos") or {}).get("past_covariates") or [])


# ---------------------------------------------------------------- validate
def validate(cfg: dict) -> tuple[dict, pd.DataFrame]:
    """Check the input file. Returns (report, frame with a parsed UTC 'ts' column)."""
    d, tz = cfg["data"], cfg["timezone"]
    path = input_path(cfg)
    if not path.exists():
        sys.exit(f"Input file {path} not found. Run `python -m dataprep.build` or fix data.file.")
    raw = pd.read_csv(path)
    checks: dict[str, dict] = {}

    def add(name, ok, detail, blocking=True):
        checks[name] = {"passed": bool(ok), "blocking": blocking, "detail": detail}

    covs = covariate_columns(cfg)
    need = [d["time_column"], d["target_column"], *covs]
    missing_cols = [c for c in need if c not in raw.columns]
    add("required_columns_present", not missing_cols, {"required": need, "missing": missing_cols})
    if missing_cols:
        return _report(cfg, path, checks), raw

    ts = pd.to_datetime(raw[d["time_column"]], utc=True, errors="coerce")
    add("timestamps_parse", ts.notna().all(), {"n_unparsable": int(ts.isna().sum())})
    raw = raw.assign(ts=ts).dropna(subset=["ts"]).sort_values("ts").reset_index(drop=True)
    ts = raw["ts"]

    step = pd.Timedelta(minutes=step_minutes(d["frequency"]))
    add("no_duplicate_timestamps", ts.is_unique, {"n_duplicates": int(ts.duplicated().sum())})
    diffs = ts.diff().dropna()
    irregular = diffs[diffs != step]
    add("regular_grid_no_gaps", irregular.empty,
        {"step": str(step), "n_irregular_steps": int(len(irregular)),
         "examples": [str(ts.iloc[i]) for i in irregular.index[:5]]})

    day = ts.dt.tz_convert(tz).dt.strftime("%Y-%m-%d")
    counts = day.value_counts().sort_index()
    inner = counts.iloc[1:-1] if len(counts) > 2 else counts.iloc[0:0]   # edge days may be partial
    m = step_minutes(d["frequency"])
    bad = {k: int(n) for k, n in inner.items() if n != expected_intervals(k, tz, m)}
    add("steps_per_local_day", not bad,
        {"rule": "24 h (96 quarters) per day, 23 (92) on the spring DST day, 25 (100) in autumn",
         "n_bad_days": len(bad), "examples": dict(list(bad.items())[:10])})

    y = pd.to_numeric(raw[d["target_column"]], errors="coerce")
    add("target_complete", y.notna().all(), {"n_missing": int(y.isna().sum())})
    ore = y * float(d.get("target_scale", 1))
    add("target_range_plausible", ore.min() >= -200 and ore.max() <= 2000,
        {"min_ore_kwh": float(ore.min()), "max_ore_kwh": float(ore.max()),
         "rule": "-200..2000 öre/kWh"}, blocking=False)
    for c in covs:
        share = float(pd.to_numeric(raw[c], errors="coerce").isna().mean())
        add(f"covariate_{c}_missing_share", share <= MAX_COVARIATE_MISSING,
            {"share": round(share, 5), "limit": MAX_COVARIATE_MISSING})
    return _report(cfg, path, checks), raw


def _report(cfg: dict, path: Path, checks: dict) -> dict:
    file_hash = sha256_file(path)
    contract = {"manifest": None, "manifest_sha256": None, "matches": None}
    mname = (cfg["data"].get("manifest") or "").strip()
    if mname:
        mp = Path(mname) if Path(mname).is_absolute() else data_dir() / mname
        if mp.exists():
            build = (read_json(mp).get("build") or {})
            contract = {"manifest": str(mp), "manifest_sha256": build.get("sha256"),
                        "matches": build.get("sha256") == file_hash,
                        "contract_checks_passed": build.get("contract_checks_passed")}
    checks["file_matches_manifest"] = {
        "passed": bool(contract["matches"]) if mname else True, "blocking": False,
        "detail": {**contract, "file_sha256": file_hash,
                   "note": "the manifest's build section is rewritten by `python -m dataprep.build`"}}
    passed = all(c["passed"] for c in checks.values() if c["blocking"])
    return {"step": "validate", "file": str(path), "sha256": file_hash, "passed": passed,
            "checks": checks}


# ---------------------------------------------------------------- process
def process(raw: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    """Validated input -> standard model table on the model grid, öre/kWh."""
    d, tz = cfg["data"], cfg["timezone"]
    covs = covariate_columns(cfg)
    local_day = raw["ts"].dt.tz_convert(tz).dt.strftime("%Y-%m-%d")
    # Keep only complete local days inside the configured range.
    m_in = step_minutes(d["frequency"])
    counts = local_day.value_counts()
    complete = {k for k, n in counts.items() if n == expected_intervals(k, tz, m_in)}
    keep = local_day.isin(complete)
    if d.get("start_date"):
        keep &= local_day >= str(d["start_date"])
    if d.get("end_date"):
        keep &= local_day <= str(d["end_date"])
    src = raw[keep].reset_index(drop=True)
    if src.empty:
        sys.exit("No complete delivery days left after applying data.start_date/end_date.")

    frame = pd.DataFrame({"ts": src["ts"],
                          "price_ore_kwh": pd.to_numeric(src[d["target_column"]]) * float(d.get("target_scale", 1))})
    for c in covs:
        frame[c] = pd.to_numeric(src[c], errors="coerce")
    frame["is_upsampled"] = False

    m_out = grid_minutes(cfg)
    if m_out < m_in:      # repeat each input step into finer steps
        reps = m_in // m_out
        parts = []
        for k in range(reps):
            p = frame.copy()
            p["ts"] = p["ts"] + pd.Timedelta(minutes=m_out * k)
            p["is_upsampled"] = True
            parts.append(p)
        frame = pd.concat(parts).sort_values("ts").reset_index(drop=True)
    elif m_out > m_in:
        raise SystemExit("grid coarser than the input frequency is not supported; use grid: same.")

    local = frame["ts"].dt.tz_convert(tz)
    out = pd.DataFrame({
        "time_start_utc": frame["ts"].dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "time_start_local": local.map(lambda x: x.isoformat()),
        "delivery_date": local.dt.strftime("%Y-%m-%d"),
        "tod": local.dt.strftime("%H:%M"),
        "price_ore_kwh": frame["price_ore_kwh"].round(4),
        "is_upsampled": frame["is_upsampled"],
    })
    for c in covs:   # covariate gaps: carry the last known value forward (never backward)
        out[c] = frame[c].ffill().to_numpy()
    return out


def check_grid(df: pd.DataFrame, cfg: dict) -> dict:
    """The model table must be one regular UTC series of whole local days."""
    tz, m = cfg["timezone"], grid_minutes(cfg)
    t = pd.to_datetime(df["time_start_utc"], utc=True)
    steps = t.diff().dropna()
    counts = df.groupby("delivery_date").size()
    bad = {k: int(n) for k, n in counts.items() if n != expected_intervals(k, tz, m)}
    checks = {
        "no_missing_prices": {"passed": bool(df["price_ore_kwh"].notna().all()), "blocking": True,
                              "detail": {"n_missing": int(df["price_ore_kwh"].isna().sum())}},
        "no_duplicate_timestamps": {"passed": bool(t.is_unique), "blocking": True,
                                    "detail": {"n_duplicates": int(t.duplicated().sum())}},
        "regular_grid": {"passed": bool((steps == pd.Timedelta(minutes=m)).all()), "blocking": True,
                         "detail": {"step_minutes": m,
                                    "n_irregular_steps": int((steps != pd.Timedelta(minutes=m)).sum())}},
        "whole_local_days": {"passed": not bad, "blocking": True,
                             "detail": {"n_bad_days": len(bad), "examples": dict(list(bad.items())[:10])}},
        "upsampled_share": {"passed": True, "blocking": False,
                            "detail": {"share_rows_upsampled": round(float(df["is_upsampled"].mean()), 4)}},
    }
    return {"step": "check_grid", "passed": all(c["passed"] for c in checks.values() if c["blocking"]),
            "n_rows": int(len(df)), "checks": checks}


# ---------------------------------------------------------------- load for later steps
def load_processed(cfg: dict) -> tuple[pd.DataFrame, dict]:
    """Read the model table and refuse it if it differs from what `process` wrote."""
    path, meta_path = processed_path(cfg), processed_meta_path(cfg)
    if not path.exists() or not meta_path.exists():
        sys.exit(f"{path.name} not found. Run `python -m workflow.data` first.")
    meta = read_json(meta_path)
    if sha256_file(path) != meta["sha256"]:
        sys.exit(f"{path.name} does not match its recorded hash. Re-run `python -m workflow.data`.")
    df = pd.read_csv(path, dtype={"delivery_date": str, "tod": str})
    df["time_start_utc"] = pd.to_datetime(df["time_start_utc"], utc=True)
    df["is_upsampled"] = df["is_upsampled"].astype(str).str.lower() == "true"
    return df, meta


def print_checks(report: dict) -> None:
    for name, c in report["checks"].items():
        mark = "PASS" if c["passed"] else ("FAIL" if c["blocking"] else "WARN")
        extra = "" if c["passed"] else "  " + json.dumps(c["detail"], ensure_ascii=False, default=str)[:300]
        print(f"  [{mark}] {name}{extra}")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    args = ap.parse_args(argv)
    cfg = load_config(args.config)

    print(f"validate {input_path(cfg)}")
    report, raw = validate(cfg)
    print_checks(report)
    if not report["passed"]:
        sys.exit("Input data failed validation; nothing was processed.")

    print(f"process to a {grid_minutes(cfg)}-minute grid in öre/kWh")
    df = process(raw, cfg)
    grid_report = check_grid(df, cfg)
    print_checks(grid_report)
    if not grid_report["passed"]:
        sys.exit("Model table failed its checks; file not written.")

    path = processed_path(cfg)
    path.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(path, index=False)
    meta = {
        "created_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "file": path.name, "sha256": sha256_file(path),
        "input_file": report["file"], "input_sha256": report["sha256"],
        "zone": cfg["zone"], "unit": "öre/kWh, excl. VAT and fees",
        "grid_minutes": grid_minutes(cfg), "covariates": covariate_columns(cfg),
        "range": [df["delivery_date"].min(), df["delivery_date"].max()],
        "n_days": int(df["delivery_date"].nunique()), "n_rows": int(len(df)),
        "checks": {"validate": report, "check_grid": grid_report},
    }
    write_json(processed_meta_path(cfg), meta)
    print(f"processed: {meta['n_rows']} rows, {meta['n_days']} days "
          f"({meta['range'][0]} .. {meta['range'][1]}) -> {path}")


if __name__ == "__main__":
    main()
