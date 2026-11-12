"""Hyperparameter search for both XGBoost variants of xgboost_hourly_price.py; xgboost_tuned.py uses the result.

Optuna (TPE) with rolling (expanding-window) cross-validation on the train period only. For each fold in FOLDS
a trial trains on every hour before the fold, is early-stopped and scored on the fold, and the trial's score is
the mean RMSE over the folds. The folds are the validation season (3 Oct to 15 Feb) one and two years earlier,
plus the last 12 weeks before VAL_START, so the settings have to work in winter as well as recently.
The validation and test periods stay unseen, so the validation score of xgboost_tuned.py compares fairly with
the other models on /models. The first trial is the hand-picked PARAMS, so the search can only match or beat it.

Run from the project root (needs `optuna`):
    python models/xgboost_tuner.py                 # 100 trials per variant
    python models/xgboost_tuner.py --trials 30
    python models/xgboost_tuner.py --variant "XGBoost forecaster"
Writes models/weights/xgboost_tuned.json; commit it so the workflow and xgboost_tuned.py pick it up.
"""
import argparse
import json
import time
from pathlib import Path

import optuna
import pandas as pd
from sklearn.metrics import root_mean_squared_error

from baseline import VAL_END, VAL_START, load
from report import period
from xgboost_hourly_price import PARAMS, VARIANTS, known, model

OUT = Path(__file__).parent / "weights" / "xgboost_tuned.json"
FOLDS = [  # (first, last) hour of each fold, Swedish time; all before VAL_START
    (VAL_START - pd.DateOffset(years=2), VAL_END - pd.DateOffset(years=2)),
    (VAL_START - pd.DateOffset(years=1), VAL_END - pd.DateOffset(years=1)),
    (VAL_START - pd.Timedelta(weeks=12), VAL_START - pd.Timedelta(hours=1)),
]
SEED = 42
FIXED = dict(n_estimators=3000, early_stopping_rounds=100)  # trees are picked by early stopping, not searched


def space(trial):
    return dict(
        learning_rate=trial.suggest_float("learning_rate", 0.01, 0.2, log=True),
        max_depth=trial.suggest_int("max_depth", 3, 10),
        min_child_weight=trial.suggest_float("min_child_weight", 1, 50, log=True),
        subsample=trial.suggest_float("subsample", 0.5, 1.0),
        colsample_bytree=trial.suggest_float("colsample_bytree", 0.4, 1.0),
        gamma=trial.suggest_float("gamma", 1e-8, 1.0, log=True),
        reg_alpha=trial.suggest_float("reg_alpha", 1e-8, 10, log=True),
        reg_lambda=trial.suggest_float("reg_lambda", 1e-3, 100, log=True),
    )


def tune(name, raw, data, trials):
    X, y = known(data, raw)
    X, y = X[:VAL_START - pd.Timedelta(hours=1)], y[:VAL_START - pd.Timedelta(hours=1)]  # train period only
    folds = [(X[:start - pd.Timedelta(hours=1)], y[:start - pd.Timedelta(hours=1)], X[start:end], y[start:end])
             for start, end in FOLDS]
    print(f"{name}: {trials} trials, folds " + ", ".join(f"{len(yf)} fit / {len(yv)} scored" for _, yf, _, yv in folds))

    def objective(trial):
        params = {**space(trial), **FIXED}
        rmses, trees = [], []
        for X_fit, y_fit, X_val, y_val in folds:
            m = model(SEED, params)
            m.fit(X_fit, y_fit, eval_set=[(X_val, y_val)], verbose=False)
            rmses.append(root_mean_squared_error(y_val, m.predict(X_val)))
            trees.append(m.best_iteration + 1)
        trial.set_user_attr("fold_rmse", [round(r, 4) for r in rmses])
        trial.set_user_attr("trees", trees)
        return sum(rmses) / len(rmses)

    study = optuna.create_study(direction="minimize", sampler=optuna.samplers.TPESampler(seed=SEED))
    study.enqueue_trial({**{k: PARAMS[k] for k in PARAMS if k not in FIXED}, "gamma": 1e-8})  # the hand-picked start
    study.optimize(objective, n_trials=trials, show_progress_bar=False)

    hand = study.trials[0].value
    best = study.best_trial
    print(f"  hand-picked PARAMS mean RMSE {hand:.4f} {study.trials[0].user_attrs['fold_rmse']} -> best "
          f"{best.value:.4f} {best.user_attrs['fold_rmse']} (trial {best.number}, trees {best.user_attrs['trees']})")
    print("  " + ", ".join(f"{k}={v:.4g}" if isinstance(v, float) else f"{k}={v}" for k, v in best.params.items()))
    return {
        "params": {**best.params, **FIXED},
        "cv_rmse": round(best.value, 4),
        "cv_fold_rmse": best.user_attrs["fold_rmse"],
        "hand_picked_cv_rmse": round(hand, 4),
        "hand_picked_cv_fold_rmse": study.trials[0].user_attrs["fold_rmse"],
        "cv_trees": best.user_attrs["trees"],
        "trials": trials,
        "folds": [period(yv) for _, _, _, yv in folds],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--trials", type=int, default=100)
    parser.add_argument("--variant", choices=list(VARIANTS), help="tune only this variant (default: both)")
    args = parser.parse_args()
    optuna.logging.set_verbosity(optuna.logging.WARNING)

    data = load()
    result = json.loads(OUT.read_text()) if OUT.exists() else {}  # keep the other variant when tuning only one
    for name, raw in VARIANTS.items():
        if args.variant in (None, name):
            started = time.perf_counter()
            result[name] = tune(name, raw, data, args.trials)
            print(f"  {time.perf_counter() - started:.0f} s")
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(json.dumps(result, indent=2) + "\n")
    print("wrote", OUT)


if __name__ == "__main__":
    main()
