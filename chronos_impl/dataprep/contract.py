"""Check the processed dataset against the contract in data/manifest.json.

Usage:
    python -m dataprep.contract            # check data/processed/dataset_hourly_SE3.csv

The build runs the same checks automatically and stops on a blocking failure.
"""
from __future__ import annotations

import argparse
import json
import sys

import pandas as pd

from .settings import DATA, PROCESSED, ROOT

# Normally data/manifest.json. When DATAPREP_DATA_DIR points elsewhere (tests), the
# contract is read from the repo copy and the build section is written to that folder.
MANIFEST = DATA / "manifest.json"
REPO_MANIFEST = ROOT / "data" / "manifest.json"


def load_contract(path=None) -> dict:
    path = path or (MANIFEST if MANIFEST.exists() else REPO_MANIFEST)
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_build_section(build: dict, path=MANIFEST) -> None:
    """Update only the generated 'build' part of the manifest; keep everything else as written."""
    m = load_contract()
    m["build"] = build
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps(m, indent=2, ensure_ascii=False, default=str) + "\n")


def check(df: pd.DataFrame, contract: dict | None = None) -> dict:
    c = contract or load_contract()
    fields = c["fields"]
    tz = c["dataset"]["timezone_for_display"]
    blocking = {x["id"]: x["blocking"] for x in c["checks"]}
    results = {}

    def add(cid, ok, detail):
        results[cid] = {"passed": bool(ok), "blocking": blocking.get(cid, True), "detail": detail}

    add("columns_match_contract", list(df.columns) == list(fields),
        {"expected": list(fields), "found": list(df.columns)})
    if list(df.columns) != list(fields):
        return _summary(c, results)

    t = pd.to_datetime(df["time_utc"], utc=True)
    add("primary_key_unique", t.is_unique, {"duplicates": int(t.duplicated().sum())})
    steps = t.diff().dropna()
    add("regular_hourly_grid", bool((steps == pd.Timedelta(hours=1)).all()),
        {"irregular_steps": int((steps != pd.Timedelta(hours=1)).sum())})

    day = t.dt.tz_convert(tz).dt.strftime("%Y-%m-%d")
    counts = day.value_counts()
    inner = counts.drop([day.iloc[0], day.iloc[-1]], errors="ignore")  # edge days may be partial
    def expected(d):
        a = pd.Timestamp(d).tz_localize(tz)
        b = (pd.Timestamp(d) + pd.Timedelta(days=1)).tz_localize(tz)
        return int((b - a) / pd.Timedelta(hours=1))
    bad = {d: int(n) for d, n in inner.items() if n != expected(d)}
    add("hours_per_local_day", not bad, {"bad_days": dict(list(bad.items())[:10])})

    expect_local = [x.isoformat() for x in t.dt.tz_convert(tz)]
    mism = int((df["time_local"].astype(str).to_numpy() != pd.Series(expect_local).to_numpy()).sum())
    add("local_matches_utc", mism == 0, {"mismatches": mism})

    out_of_range, too_many_missing = {}, {}
    for name, spec in fields.items():
        if "range" in spec:
            lo, hi = spec["range"]
            v = pd.to_numeric(df[name], errors="coerce")
            n = int(((v < lo) | (v > hi)).sum())
            if n:
                out_of_range[name] = {"n": n, "min": float(v.min()), "max": float(v.max()), "range": [lo, hi]}
        if "max_missing_share" in spec:
            share = float(df[name].isna().mean())
            if share > spec["max_missing_share"]:
                too_many_missing[name] = {"share": round(share, 5), "limit": spec["max_missing_share"]}
    add("values_in_range", not out_of_range, out_of_range)
    add("missing_within_limits", not too_many_missing,
        too_many_missing or {k: round(float(df[k].isna().mean()), 5) for k in fields if "max_missing_share" in fields[k]})
    target = [k for k, s in fields.items() if s.get("role") == "target"]
    add("target_complete", all(df[k].notna().all() for k in target),
        {k: int(df[k].isna().sum()) for k in target})

    start = pd.Timestamp(str(c["dataset"]["coverage_start_local"])).tz_localize(tz)
    add("coverage_starts_on_time", t.iloc[0] == start.tz_convert("UTC"),
        {"first_hour_utc": str(t.iloc[0]), "expected": str(start.tz_convert("UTC"))})
    return _summary(c, results)


def _summary(c, results):
    return {"contract": c["contract"]["name"], "contract_version": c["contract"]["version"],
            "passed": all(r["passed"] for r in results.values() if r["blocking"]),
            "checks": results}


def print_result(res: dict) -> None:
    print(f"Data contract {res['contract']} v{res['contract_version']}:")
    for cid, r in res["checks"].items():
        mark = "PASS" if r["passed"] else ("FAIL" if r["blocking"] else "WARN")
        extra = "" if r["passed"] else f"  {json.dumps(r['detail'], ensure_ascii=False, default=str)[:300]}"
        print(f"  [{mark}] {cid}{extra}")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", default=str(PROCESSED / "dataset_hourly_SE3.csv"))
    a = ap.parse_args(argv)
    res = check(pd.read_csv(a.file))
    print_result(res)
    sys.exit(0 if res["passed"] else 1)


if __name__ == "__main__":
    main()
