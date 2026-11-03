"""Compare our dataset with the KNIME export to verify (or catch problems in) both.

Usage:
    python -m dataprep.compare_knime [--knime data/data_knime_processed.csv]

Writes data/processed/knime_comparison.md.
"""
from __future__ import annotations

import argparse

import numpy as np
import pandas as pd

from .settings import PROCESSED, ROOT, load_config

MAP = {"SEK_per_kWh": "SEK_per_kWh", "Temperature": "temperature_C", "Wind Speed": "wind_speed_ms",
       "Cloud Coverage": "cloud_cover_pct", "Demand_MW": "Demand_MW", "Radiation": "radiation_Wm2",
       "Sunshine": "sunshine_s"}


def knime_issues(k: pd.DataFrame) -> list[str]:
    t = pd.to_datetime(k["Time"])
    vc = k["Time"].value_counts()
    full = pd.date_range(t.min(), t.max(), freq="h")
    missing = full.difference(t)
    out = [f"{len(k)} rows from {t.min()} to {t.max()} (local time, no UTC offset).",
           f"{int((vc > 1).sum())} timestamps are repeated, {int(vc[vc > 1].sum() - (vc > 1).sum())} extra rows "
           f"(worst: {vc.index[0]} x{int(vc.iloc[0])}).",
           f"{len(missing)} hours missing from the hourly grid (first: "
           f"{', '.join(str(x) for x in missing[:5])}).",
           ]
    if "Cloud Coverage" in k:
        out.append(f"{int((k['Cloud Coverage'] > 100).sum())} rows with Cloud Coverage > 100 "
                   "(SMHI code 113 = sky not visible).")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--knime", default=str(ROOT / "data" / "data_knime_processed.csv"))
    ap.add_argument("--config", default=None)
    a = ap.parse_args(argv)
    cfg = load_config(a.config)
    ours = pd.read_csv(PROCESSED / f"dataset_hourly_{cfg['zone']}.csv")
    k = pd.read_csv(a.knime)

    ours["local_naive"] = pd.to_datetime(ours["time_local"].str[:16])
    ours = ours.drop_duplicates("local_naive", keep=False)  # drop the ambiguous October hour
    kk = k.drop_duplicates("Time", keep=False).copy()
    kk["local_naive"] = pd.to_datetime(kk["Time"])
    kk = kk.rename(columns={c: f"knime::{c}" for c in MAP})
    m = kk.merge(ours, on="local_naive", how="inner")

    lines = ["# Our dataset vs the KNIME export", "",
             f"Matched {len(m)} hours on local time (the repeated October hour is left out).", "",
             "## Problems found in the KNIME file", ""]
    lines += [f"- {x}" for x in knime_issues(k)]
    lines += ["", "## Column by column", "",
              "| KNIME column | ours | hours compared | mean abs diff | max abs diff | "
              "identical (±1%) | correlation | best shift (h) |", "|---|---|---|---|---|---|---|---|"]
    for kc, oc in MAP.items():
        kcol = f"knime::{kc}"
        if kcol not in m or oc not in m:
            continue
        x, y = m[kcol].astype(float), m[oc].astype(float)
        ok = x.notna() & y.notna()
        if ok.sum() == 0:
            lines.append(f"| {kc} | {oc} | 0 | | | | | |")
            continue
        d = (x[ok] - y[ok]).abs()
        tol = 0.01 * np.maximum(x[ok].abs(), y[ok].abs()) + 1e-9
        corr = float(np.corrcoef(x[ok], y[ok])[0, 1]) if x[ok].std() and y[ok].std() else float("nan")
        # Which shift of our series lines up best with KNIME? Non-zero = time alignment differs.
        s = ours.set_index("local_naive")[oc]
        best = max(range(-3, 4), key=lambda h: x.corr(
            m["local_naive"].map(s.shift(h, freq="h")).astype(float)))
        lines.append(f"| {kc} | {oc} | {int(ok.sum())} | {d.mean():.4g} | {d.max():.4g} | "
                     f"{(d <= tol).mean():.1%} | {corr:.4f} | {best:+d} |")
    lines += ["", "Best shift +1 means KNIME puts a value one hour later than we do (for example "
              "SMHI's end-of-hour timestamp used as the label), -1 one hour earlier. "
              "0 means the hours line up."]
    path = PROCESSED / "knime_comparison.md"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))
    print(f"\n-> {path}")


if __name__ == "__main__":
    main()
