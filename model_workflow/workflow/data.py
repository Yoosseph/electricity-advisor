"""Steps 1 and 2 of the workflow: validate the input against the data contract, then
process it into the model table (regular grid, SEK/kWh).

Usage:
    python -m workflow.data

Input: `data.source` in workflow.yaml. By default that is the team's hourly SE3 dataset
from the site API (built by pipeline/), downloaded and saved as data/input/<ZONE>.csv so
the run can record exactly which file it used. A local CSV path works too.

Data contract: data/manifest.json names every column, its unit, range, allowed missing
share and role. The time column is the contract's primary key and the target is the field
with role "target", so if the data changes, the contract changes; the steps after this one
only ever see the standard model table below.

Validate (blocking unless noted), the rules in manifest.json -> checks:
  * every contract field is present; time_utc parses, is unique and one step apart
  * steps per local day: 24/23/25 hours or 96/92/100 quarters (DST days)
  * the local time column matches time_utc
  * the target has no empty values up to the last published hour
  * values within range (non-blocking)
  * missing share within limits, over the days used: blocking for the covariates the run
    uses, a warning for the other columns

Process:
  * cut to complete local delivery days in data.start_date .. data.end_date
  * price_sek_kwh = the target column (SEK/kWh, unchanged)
  * optionally repeat hourly steps into quarters (grid: 15min)

Output (the standard model table): data/processed/model_input_<ZONE>.csv with columns
time_start_utc, time_start_local, delivery_date, tod, price_sek_kwh, is_upsampled and
any past covariates, plus a .meta.json with its sha256 and every check result.
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

from .common import (ROOT, data_dir, load_config, processed_meta_path, processed_path,
                     read_json, sha256_file, write_json)

BASE_COLUMNS = ["time_start_utc", "time_start_local", "delivery_date", "tod",
                "price_sek_kwh", "is_upsampled"]
STEP_MINUTES = {"1h": 60, "60min": 60, "h": 60, "15min": 15}
USER_AGENT = "electricity-advisor-course-project/0.1"   # the site API rejects Python's default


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


def covariate_columns(cfg: dict) -> list[str]:
    return list((cfg.get("chronos2") or {}).get("past_covariates") or [])


# ---------------------------------------------------------------- contract + input
def manifest_path(cfg: dict) -> Path:
    p = Path(cfg["data"].get("manifest") or "data/manifest.json")
    return p if p.is_absolute() else ROOT / p


def load_contract(cfg: dict) -> dict:
    """manifest.json plus the roles the workflow needs: time, target and local-time column."""
    path = manifest_path(cfg)
    if not path.exists():
        sys.exit(f"Data contract {path} not found (data.manifest in workflow.yaml).")
    m = read_json(path)
    fields = m["fields"]
    targets = [k for k, f in fields.items() if f.get("role") == "target"]
    if len(targets) != 1:
        sys.exit(f"{path.name} must have exactly one field with role 'target' (found {targets}).")
    time_col = m["dataset"]["primary_key"]
    local = [k for k, f in fields.items() if k != time_col and "local time" in f.get("type", "")]
    return {"path": path, "sha256": sha256_file(path), "version": m["contract"]["version"],
            "fields": fields, "time_column": time_col, "target_column": targets[0],
            "local_column": local[0] if local else None}


def is_url(source: str) -> bool:
    return str(source).startswith(("http://", "https://"))


def input_path(cfg: dict) -> Path:
    """The file that is validated: the saved download for a URL source, else the CSV itself."""
    src = str(cfg["data"]["source"])
    if is_url(src):
        return data_dir() / "input" / f"{cfg['zone']}.csv"
    p = Path(src)
    return p if p.is_absolute() else ROOT / p


def fetch_input(cfg: dict) -> Path:
    """Download a URL source to data/input/ (a fresh copy every run); return the file to read."""
    src, path = str(cfg["data"]["source"]), input_path(cfg)
    if is_url(src):
        print(f"download {src}")
        df = pd.read_csv(src, dtype=str, keep_default_na=False,
                         storage_options={"User-Agent": USER_AGENT})
        path.parent.mkdir(parents=True, exist_ok=True)
        df.to_csv(path, index=False)
    if not path.exists():
        sys.exit(f"Input file {path} not found. Fix data.source in workflow.yaml.")
    return path


# ---------------------------------------------------------------- validate
def validate(cfg: dict, path: Path | None = None) -> tuple[dict, pd.DataFrame]:
    """Check the input file against the contract. Returns (report, frame with a UTC 'ts' column)."""
    d, tz = cfg["data"], cfg["timezone"]
    path = path or input_path(cfg)
    contract = load_contract(cfg)
    time_col, target = contract["time_column"], contract["target_column"]
    raw = pd.read_csv(path)
    checks: dict[str, dict] = {}

    def add(name, ok, detail, blocking=True):
        checks[name] = {"passed": bool(ok), "blocking": blocking, "detail": detail}

    covs = covariate_columns(cfg)
    fields = list(contract["fields"])
    missing_cols = [c for c in dict.fromkeys(fields + covs) if c not in raw.columns]
    add("columns_match_contract", not missing_cols,
        {"missing": missing_cols, "extra": [c for c in raw.columns if c not in fields]})
    if missing_cols:
        return _report(cfg, path, contract, checks), raw

    ts = pd.to_datetime(raw[time_col], utc=True, errors="coerce")
    add("timestamps_parse", ts.notna().all(), {"n_unparsable": int(ts.isna().sum())})
    raw = raw.assign(ts=ts).dropna(subset=["ts"]).sort_values("ts").reset_index(drop=True)

    # The source may already hold hours whose price is not published yet (empty target at
    # the end). They are not data yet: drop them before checking.
    y = pd.to_numeric(raw[target], errors="coerce")
    n_future = int(len(raw) - (y.notna()[::-1].cummax()[::-1]).sum())
    if n_future:
        raw, y = raw.iloc[:-n_future].reset_index(drop=True), y.iloc[:-n_future]
    ts = raw["ts"]

    step = pd.Timedelta(minutes=step_minutes(d["frequency"]))
    add("primary_key_unique", ts.is_unique, {"n_duplicates": int(ts.duplicated().sum())})
    diffs = ts.diff().dropna()
    irregular = diffs[diffs != step]
    add("regular_grid", irregular.empty,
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

    if contract["local_column"]:
        local = pd.to_datetime(raw[contract["local_column"]], utc=True, errors="coerce")
        n_bad = int((local != ts).sum())
        add("local_matches_utc", n_bad == 0, {"column": contract["local_column"], "n_mismatch": n_bad})

    add("target_complete", y.notna().all(),
        {"n_missing": int(y.isna().sum()), "n_unpublished_hours_dropped": n_future})

    out_of_range, used = {}, day.between(str(d.get("start_date") or "0000"), str(d.get("end_date") or "9999"))
    for c, f in contract["fields"].items():
        if "range" not in f or c not in raw.columns:
            continue
        v = pd.to_numeric(raw[c], errors="coerce")
        lo, hi = f["range"]
        n = int(((v < lo) | (v > hi)).sum())
        if n:
            out_of_range[c] = {"n": n, "range": [lo, hi], "min": float(v.min()), "max": float(v.max())}
        if c == target:
            continue
        share = float(v[used].isna().mean()) if used.any() else 0.0
        limit = float(f.get("max_missing_share", 1.0))
        add(f"missing_share_{c}", share <= limit,
            {"share": round(share, 5), "limit": limit, "over": "data.start_date .. data.end_date",
             "used_by_run": c in covs}, blocking=c in covs)
    add("values_in_range", not out_of_range, out_of_range, blocking=False)
    return _report(cfg, path, contract, checks), raw


def _report(cfg: dict, path: Path, contract: dict, checks: dict) -> dict:
    passed = all(c["passed"] for c in checks.values() if c["blocking"])
    return {"step": "validate", "file": str(path), "source": str(cfg["data"]["source"]),
            "sha256": sha256_file(path), "passed": passed,
            "contract": {"file": str(contract["path"]), "version": contract["version"],
                         "sha256": contract["sha256"], "time_column": contract["time_column"],
                         "target_column": contract["target_column"]},
            "checks": checks}


# ---------------------------------------------------------------- process
def process(raw: pd.DataFrame, cfg: dict) -> pd.DataFrame:
    """Validated input -> standard model table on the model grid, SEK/kWh."""
    d, tz = cfg["data"], cfg["timezone"]
    target = load_contract(cfg)["target_column"]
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
                          "price_sek_kwh": pd.to_numeric(src[target])})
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
        "price_sek_kwh": frame["price_sek_kwh"].round(5),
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
        "no_missing_prices": {"passed": bool(df["price_sek_kwh"].notna().all()), "blocking": True,
                              "detail": {"n_missing": int(df["price_sek_kwh"].isna().sum())}},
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

    path = fetch_input(cfg)
    print(f"validate {path} against {manifest_path(cfg).name}")
    report, raw = validate(cfg, path)
    print_checks(report)
    if not report["passed"]:
        sys.exit("Input data failed validation; nothing was processed.")

    print(f"process to a {grid_minutes(cfg)}-minute grid in SEK/kWh")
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
        "input_file": report["file"], "input_source": report["source"],
        "input_sha256": report["sha256"], "contract": report["contract"],
        "zone": cfg["zone"], "unit": "SEK/kWh, excl. VAT and fees",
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
