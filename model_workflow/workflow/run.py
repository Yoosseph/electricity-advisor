"""Run the whole workflow: data contract -> validate -> process -> split -> forecast ->
evaluate -> present, for every model in workflow.yaml -> models.

Usage:
    python -m workflow.run                         # all models, validation set, logged to MLflow
    python -m workflow.run --models naive,xgboost  # only these models
    python -m workflow.run --post                  # also post the results to the site's /models
    python -m workflow.run --config my.yaml        # another settings file

Every other option goes to workflow.evaluate. The locked test set, for the final report only:
    python -m workflow.run --split test --final-test
"""
from __future__ import annotations

import argparse

from . import data, evaluate, split


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    a, rest = ap.parse_known_args(argv)
    base = ["--config", a.config] if a.config else []
    print("== 1-2/4 data: validate against the contract + process"); data.main(base)
    print("== 3/4 split by day");                                   split.main(base)
    print("== 4/4 forecast, evaluate, log to MLflow");              evaluate.main(base + rest)


if __name__ == "__main__":
    main()
