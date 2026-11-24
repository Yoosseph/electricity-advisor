"""Compare the tuned XGBoost forecaster (xgboost_tuned.py) with the hand-picked one (xgboost_hourly_price.py).

A single seed can be lucky or unlucky, so each setting is trained RUNS times with seeds 0, 1, 2, ... and the
validation metrics are averaged. Both settings get the same seeds, inputs (the "XGBoost forecaster" variant),
data split and early stopping on validation as the real models; only the hyperparameters differ.
Also counts how often the tuned settings beat the hand-picked ones on the same seed.
The summary is also saved to results_after_finetune/ as a timestamped .txt file.

Run from the project root:
    python models/xgboost_compare.py               # 500 runs each, on validation
    python models/xgboost_compare.py --runs 50     # quicker
    python models/xgboost_compare.py --test        # on the test period (use once, at the end)
"""
import argparse
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import mean_absolute_error, r2_score, root_mean_squared_error

from baseline import TEST_END, TEST_START, VAL_END, VAL_START, load
from report import period
from xgboost_hourly_price import FORECASTER, PARAMS as HAND_PICKED, VARIANTS, known, model
from xgboost_tuned import PARAMS as TUNED

SETTINGS = {"hand-picked": HAND_PICKED, "tuned": TUNED}
METRICS = {"MAE": mean_absolute_error, "RMSE": root_mean_squared_error, "R2": r2_score}
OUT_DIR = Path(__file__).parent.parent / "results_after_finetune"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--runs", type=int, default=500)
    parser.add_argument("--test", action="store_true", help="score on the test period instead of validation")
    args = parser.parse_args()

    X, y = known(load(), VARIANTS[FORECASTER])
    train_end = VAL_START - pd.Timedelta(hours=1)
    X_fit, y_fit = X[:train_end], y[:train_end]
    X_val, y_val = X[VAL_START:VAL_END], y[VAL_START:VAL_END]
    start, end = (TEST_START, TEST_END) if args.test else (VAL_START, VAL_END)
    X_eval, y_eval = X[start:end], y[start:end]
    print(f"{args.runs} runs per setting, scored on {'test' if args.test else 'validation'} ({len(y_eval)} hours)")

    results = {name: {m: [] for m in [*METRICS, "trees"]} for name in SETTINGS}
    started = time.perf_counter()
    for seed in range(args.runs):
        for name, params in SETTINGS.items():
            m = model(seed, params)
            m.fit(X_fit, y_fit, eval_set=[(X_val, y_val)], verbose=False)
            pred = m.predict(X_eval)
            for metric, score in METRICS.items():
                results[name][metric].append(score(y_eval, pred))
            results[name]["trees"].append(m.best_iteration + 1)
        if (seed + 1) % 25 == 0 or seed + 1 == args.runs:
            elapsed = time.perf_counter() - started
            print(f"  {seed + 1}/{args.runs} runs, {elapsed:.0f} s, ~{elapsed / (seed + 1) * (args.runs - seed - 1):.0f} s left")

    on = "test" if args.test else "validation"
    hand, tuned = (np.array(results[n]["RMSE"]) for n in SETTINGS)
    lines = [
        f"XGBoost forecaster: tuned vs hand-picked settings, {args.runs} seeds each, scored on {on} "
        f"({period(y_eval)['from']} to {period(y_eval)['to']}, {len(y_eval)} hours)",
        f"Finished {datetime.now():%Y-%m-%d %H:%M} after {time.perf_counter() - started:.0f} s",
        "",
        f"{'':12}" + "".join(f"{m:>22}" for m in [*METRICS, "trees"]),
        *(f"{name:12}" + "".join(f"{np.mean(v):>11.4f} +/- {np.std(v):<7.4f}" for v in r.values())
          for name, r in results.items()),
        "",
        f"Tuned mean RMSE {(tuned.mean() - hand.mean()) / hand.mean():+.1%} vs hand-picked; "
        f"tuned has the lower RMSE on {(tuned < hand).sum()} of {args.runs} seeds",
        f"Best single run: hand-picked {hand.min():.4f}, tuned {tuned.min():.4f}",
    ]
    print("\n" + "\n".join(lines))
    OUT_DIR.mkdir(exist_ok=True)
    out = OUT_DIR / f"xgboost_compare_{on}_{args.runs}runs_{datetime.now():%Y%m%d_%H%M%S}.txt"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\nwrote", out)


if __name__ == "__main__":
    main()
