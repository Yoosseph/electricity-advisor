"""XGBoost forecaster of xgboost_hourly_price.py with the best hyperparameters found by xgboost_tuner.py.

Same inputs (calendar and the price 1 day, 2 days and 1 week earlier), data, train/val/test split, seeds and
early stopping as "XGBoost forecaster"; only the hyperparameters differ. PARAMS is the best of a 500-trial
Optuna search with rolling cross-validation on the train period (folds: 3 Oct-15 Feb one and two years before
validation, and the last 12 weeks before it), so the validation and test periods stayed unseen.

Validation (3 Oct 2025-15 Feb 2026) against the hand-picked settings:
    MAE 0.2646 vs 0.2729 (-3.0%), RMSE 0.3769 vs 0.3903 (-3.4%), R2 0.5253 vs 0.4911

The parameters are fixed here, so re-running the tuner doesn't change this model; copy new ones in by hand.

Run from the project root:
    python models/xgboost_tuned.py              # score on validation
    python models/xgboost_tuned.py --test       # score on the test period (use once, at the end)
    python models/xgboost_tuned.py --forecast   # retrain on all data and release a forecast (served by /mcp)
"""
import sys

from baseline import load
from xgboost_hourly_price import FORECASTER, VARIANTS, evaluate, forecast

MODEL = "XGBoost forecaster tuned"
PARAMS = dict(
    n_estimators=3000, learning_rate=0.11302922142978156, max_depth=3, min_child_weight=8.878988045373411,
    subsample=0.5877322655685325, colsample_bytree=0.8838846330406287, gamma=0.262832571669091,
    reg_alpha=0.0014523608555806237, reg_lambda=56.14369048601115, early_stopping_rounds=100,
)


def main():
    data = load()
    if "--forecast" in sys.argv[1:]:
        forecast(data, MODEL, PARAMS)
        return
    evaluate(MODEL, VARIANTS[FORECASTER], data, "test" if "--test" in sys.argv[1:] else "val", PARAMS)


if __name__ == "__main__":
    main()
