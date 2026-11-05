"""Run the whole workflow: validate -> process -> split -> forecast -> evaluate -> present.

Usage:
    python -m workflow.run                       # validation set, logged to MLflow
    python -m workflow.run --config my.yaml      # another settings file

The locked test set is never touched here. For the final report only:
    python -m workflow.evaluate --split test --final-test
"""
from __future__ import annotations

import argparse

from . import data, evaluate, split


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    a = ap.parse_args(argv)
    base = ["--config", a.config] if a.config else []
    print("== 1-2/4 data: validate against the contract + process"); data.main(base)
    print("== 3/4 split by day");         split.main(base)
    print("== 4/4 forecast with Chronos-2, evaluate on validation, log to MLflow")
    evaluate.main(base)


if __name__ == "__main__":
    main()
