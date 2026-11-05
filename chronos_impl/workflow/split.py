"""Step 3: time-based split grouped by delivery day.

Usage:
    python -m workflow.split

Writes data/splits/split_<ZONE>_<version>.json listing every delivery day per set and a
hash of the assignment, so every run can prove which split it used. With the default
config: train <= 2025-10-03 < validation <= 2026-02-15 < test (to 2026-06-28, locked).
`make_split` is the Milestone 1 function (electricity-advisor/eladvisor/split.py).
"""
from __future__ import annotations

import argparse
import json
import sys

from .common import load_config, read_json, sha256_text, split_path, write_json
from .data import load_processed


def make_split(days: list[str], train_end: str, val_end: str) -> dict:
    days = sorted(set(days))
    sets = {
        "train": [d for d in days if d <= train_end],
        "val": [d for d in days if train_end < d <= val_end],
        "test": [d for d in days if d > val_end],
    }
    for name, ds in sets.items():
        if not ds:
            raise ValueError(f"Split '{name}' is empty. Check split dates against the data range.")
    assert sets["train"][-1] < sets["val"][0] <= sets["val"][-1] < sets["test"][0]
    assignment = json.dumps(sets, sort_keys=True)
    return {
        "group": "delivery_date",
        "rule": f"train <= {train_end} < val <= {val_end} < test",
        "ranges": {k: [v[0], v[-1]] for k, v in sets.items()},
        "n_days": {k: len(v) for k, v in sets.items()},
        "assignment_sha256": sha256_text(assignment),
        "days": sets,
    }


def load_split(cfg: dict) -> dict:
    path = split_path(cfg)
    if not path.exists():
        sys.exit(f"{path.name} not found. Run `python -m workflow.split` first.")
    s = read_json(path)
    if sha256_text(json.dumps(s["days"], sort_keys=True)) != s["assignment_sha256"]:
        sys.exit("Split file was modified by hand (hash mismatch). Re-run `python -m workflow.split`.")
    return s


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    args = ap.parse_args(argv)
    cfg = load_config(args.config)
    df, meta = load_processed(cfg)
    s = make_split(df["delivery_date"].tolist(), str(cfg["split"]["train_end"]),
                   str(cfg["split"]["val_end"]))
    s["version"] = cfg["split"]["version"]
    s["data_sha256"] = meta["sha256"]
    write_json(split_path(cfg), s)
    for k in ("train", "val", "test"):
        print(f"  {k:5s} {s['ranges'][k][0]} .. {s['ranges'][k][1]}  ({s['n_days'][k]} days)")
    print(f"split -> {split_path(cfg)}")


if __name__ == "__main__":
    main()
