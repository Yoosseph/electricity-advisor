"""Build the hourly SE3 dataset for Chronos.

Usage (from the chronos_impl folder):
    python -m dataprep.build                 # download what's missing, then combine
    python -m dataprep.build --no-download   # only rebuild from data/raw
    python -m dataprep.build --skip-entsoe   # no API key yet: Demand_MW stays empty

Output:
    data/processed/dataset_hourly_SE3.csv   one row per UTC hour
    data/processed/dataset_hourly_SE3.report.json   sources, stations, gaps, checks
"""
from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone

import pandas as pd

import sys

from . import combine, contract, entsoe, prices, smhi
from .settings import PROCESSED, RAW, load_config, utc_range


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    ap.add_argument("--no-download", action="store_true")
    ap.add_argument("--skip-entsoe", action="store_true")
    a = ap.parse_args(argv)
    cfg = load_config(a.config)
    start, end = utc_range(cfg)
    print(f"Range: {cfg['start_date']} .. {cfg['end_date']} (local days), zone {cfg['zone']}")

    dl = {}
    if not a.no_download:
        print("Downloading")
        dl["prices"] = prices.download(cfg)
        dl["smhi"] = smhi.download(cfg, start, end)
        if not a.skip_entsoe:
            dl["entsoe"] = entsoe.download(cfg, start, end)

    print("Processing")
    p = prices.to_hourly(prices.parse_raw(cfg))
    if a.skip_entsoe or not any((RAW / "entsoe").glob("*/*.xml")):
        print("  entsoe: skipped, Demand_MW will be empty")
        d = pd.DataFrame(columns=["Demand_MW"], index=pd.DatetimeIndex([], tz="UTC", name="time_utc"))
    else:
        d = entsoe.to_hourly(cfg)
    w, station_notes = smhi.to_hourly(cfg)
    out, fill = combine.combine(p, d, w, start, end, cfg["timezone"], cfg["smhi"]["max_interpolate_hours"])
    chk = combine.checks(out, cfg["timezone"])

    contract_result = contract.check(out)
    PROCESSED.mkdir(parents=True, exist_ok=True)
    path = PROCESSED / f"dataset_hourly_{cfg['zone']}.csv"
    out.to_csv(path, index=False)
    report = {
        "created_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "file": path.name,
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "zone": cfg["zone"], "timezone": cfg["timezone"],
        "local_days": [cfg["start_date"], cfg["end_date"]],
        "row": "one row per UTC hour; time_local is the same hour in Swedish time (with offset)",
        "sources": {
            "SEK_per_kWh": "elprisetjustnu.se, SE3 spot price excl. VAT/fees. Hourly mean of "
                           "15-min prices from 2025-10-01, native hourly before.",
            "Demand_MW": "ENTSO-E A65/A01 day-ahead total load forecast, SE3 (10Y1001A1001A46L), "
                         "hourly mean.",
            "weather": station_notes,
        },
        "checks": chk,
        "data_contract": contract_result,
        **fill,
        "download": dl,
    }
    rpath = PROCESSED / f"dataset_hourly_{cfg['zone']}.report.json"
    rpath.write_text(json.dumps(report, indent=2, ensure_ascii=False, default=str), encoding="utf-8")

    print(f"\nWrote {path} ({chk['n_rows']} hours, {chk['first_hour_utc']} .. {chk['last_hour_utc']})")
    print(f"  unique hours: {chk['unique_timestamps']}, regular steps: {chk['regular_hourly_steps']}, "
          f"hours per day incl. DST ok: {chk['hours_per_local_day_ok']}")
    print("  missing hours per column after filling:")
    for c, n in fill["missing_after_fill"].items():
        print(f"    {c:16s} {n:6d}  (longest gap {fill['longest_gap_hours'][c]} h)")
    print(f"Report: {rpath}")
    contract.write_build_section({
        "created_utc": report["created_utc"], "file": f"data/processed/{path.name}",
        "sha256": report["sha256"], "rows": chk["n_rows"],
        "first_hour_utc": chk["first_hour_utc"], "last_hour_utc": chk["last_hour_utc"],
        "weather_stations": {k: f"{v['station_id']} {v['station_name']}" for k, v in station_notes.items()},
        "missing_hours": fill["missing_after_fill"],
        "contract_checks_passed": contract_result["passed"],
        "report": f"data/processed/{rpath.name}",
    })
    print("Manifest updated: data/manifest.json")
    contract.print_result(contract_result)
    if not contract_result["passed"]:
        sys.exit("Dataset violates the data contract (see FAIL lines above).")


if __name__ == "__main__":
    main()
