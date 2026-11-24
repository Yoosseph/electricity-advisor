"""Steps 1 and 2 of the workflow: validate the input against the data contract, then
process it into the hourly model table (SEK/kWh).

Usage:
    python -m workflow.data

Input: `data.source` in workflow.yaml. By default that is the team's hourly SE3 dataset
from the site API (built by pipeline/; the site's address is SITE_URL, as for the model
scripts), downloaded and saved as data/input/<ZONE>.csv so
the run can record exactly which file it used. A local CSV path works too.

Data contract: data/manifest.json names every column, its unit, range, allowed missing
share and role. The time column is the contract's primary key and the target is the field
with role "target", so if the data changes, the contract changes; the steps after this one
only ever see the standard model table below.

Validate (blocking unless noted), the rules in manifest.json -> checks:
  * every contract field is present; time_utc parses, is unique and one hour apart
  * hours per local day: 24, or 23/25 on DST days
  * the local time column matches time_utc
  * the target has no empty values up to the last published hour
  * values within range (non-blocking)
  * missing share of the other columns within limits, over the days used (non-blocking)

Process:
  * cut to complete local delivery days in data.start_date .. data.end_date
  * price_sek_kwh = the target column (SEK/kWh, unchanged)

Output (the standard model table): data/processed/model_input_<ZONE>.csv with columns
time_start_utc, time_start_local, delivery_date, tod, price_sek_kwh, plus a .meta.json
with its sha256 and every check result.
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

USER_AGENT = "electricity-advisor-course-project/0.1"   # the site API rejects Python's default


def hours_in_day(day: str, tz: str) -> int:
    """Hours in a local day: 24, or 23/25 on DST days."""
    d0 = pd.Timestamp(day).tz_localize(tz)
    d1 = (pd.Timestamp(day) + pd.Timedelta(days=1)).tz_localize(tz)
    return int((d1 - d0).total_seconds() // 3600)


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


SITE_PATH = "/api/"   # a source starting with this is on the team's site


def is_url(source: str) -> bool:
    return str(source).startswith(("http://", "https://", SITE_PATH))


def source_url(cfg: dict) -> str:
    """data.source, with a site path (starting with /api/) put after the site's address: SITE_URL
    if set (as in the GitHub Actions), else the same default as models/baseline.py."""
    src = str(cfg["data"]["source"])
    if not src.startswith(SITE_PATH):
        return src
    sys.path.insert(0, str(ROOT.parent / "models"))
    from baseline import SITE_URL  # noqa: E402  (reads SITE_URL from the environment)
    return SITE_URL.rstrip("/") + src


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
        src = source_url(cfg)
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

    fields = list(contract["fields"])
    missing_cols = [c for c in fields if c not in raw.columns]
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

    step = pd.Timedelta(hours=1)
    add("primary_key_unique", ts.is_unique, {"n_duplicates": int(ts.duplicated().sum())})
    diffs = ts.diff().dropna()
    irregular = diffs[diffs != step]
    add("regular_grid", irregular.empty,
        {"step": str(step), "n_irregular_steps": int(len(irregular)),
         "examples": [str(ts.iloc[i]) for i in irregular.index[:5]]})

    day = ts.dt.tz_convert(tz).dt.strftime("%Y-%m-%d")
    counts = day.value_counts().sort_index()
    inner = counts.iloc[1:-1] if len(counts) > 2 else counts.iloc[0:0]   # edge days may be partial
    bad = {k: int(n) for k, n in inner.items() if n != hours_in_day(k, tz)}
    add("hours_per_local_day", not bad,
        {"rule": "24 h per day, 23 on the spring DST day, 25 in autumn",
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
            {"share": round(share, 5), "limit": limit, "over": "data.start_date .. data.end_date"}, blocking=False)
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
    """Validated input -> standard hourly model table, SEK/kWh."""
    d, tz = cfg["data"], cfg["timezone"]
    target = load_contract(cfg)["target_column"]
    local_day = raw["ts"].dt.tz_convert(tz).dt.strftime("%Y-%m-%d")
    # Keep only complete local days inside the configured range.
    counts = local_day.value_counts()
    complete = {k for k, n in counts.items() if n == hours_in_day(k, tz)}
    keep = local_day.isin(complete)
    if d.get("start_date"):
        keep &= local_day >= str(d["start_date"])
    if d.get("end_date"):
        keep &= local_day <= str(d["end_date"])
    src = raw[keep].reset_index(drop=True)
    if src.empty:
        sys.exit("No complete delivery days left after applying data.start_date/end_date.")

    local = src["ts"].dt.tz_convert(tz)
    return pd.DataFrame({
        "time_start_utc": src["ts"].dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "time_start_local": local.map(lambda x: x.isoformat()),
        "delivery_date": local.dt.strftime("%Y-%m-%d"),
        "tod": local.dt.strftime("%H:%M"),
        "price_sek_kwh": pd.to_numeric(src[target]).round(5),
    })


def check_grid(df: pd.DataFrame, cfg: dict) -> dict:
    """The model table must be one regular hourly UTC series of whole local days."""
    tz, step = cfg["timezone"], pd.Timedelta(hours=1)
    t = pd.to_datetime(df["time_start_utc"], utc=True)
    steps = t.diff().dropna()
    counts = df.groupby("delivery_date").size()
    bad = {k: int(n) for k, n in counts.items() if n != hours_in_day(k, tz)}
    checks = {
        "no_missing_prices": {"passed": bool(df["price_sek_kwh"].notna().all()), "blocking": True,
                              "detail": {"n_missing": int(df["price_sek_kwh"].isna().sum())}},
        "no_duplicate_timestamps": {"passed": bool(t.is_unique), "blocking": True,
                                    "detail": {"n_duplicates": int(t.duplicated().sum())}},
        "regular_grid": {"passed": bool((steps == step).all()), "blocking": True,
                         "detail": {"n_irregular_steps": int((steps != step).sum())}},
        "whole_local_days": {"passed": not bad, "blocking": True,
                             "detail": {"n_bad_days": len(bad), "examples": dict(list(bad.items())[:10])}},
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

    print("process to the hourly model table in SEK/kWh")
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
        "range": [df["delivery_date"].min(), df["delivery_date"].max()],
        "n_days": int(df["delivery_date"].nunique()), "n_rows": int(len(df)),
        "checks": {"validate": report, "check_grid": grid_report},
    }
    write_json(processed_meta_path(cfg), meta)
    print(f"processed: {meta['n_rows']} rows, {meta['n_days']} days "
          f"({meta['range'][0]} .. {meta['range'][1]}) -> {path}")


if __name__ == "__main__":
    main()
