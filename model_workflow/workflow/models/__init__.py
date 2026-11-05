"""The models the workflow can run. Pick them in workflow.yaml -> models, or with
`python -m workflow.run --models naive,chronos2`.

Adding a model = one module in this folder plus a line in MODELS. The module has
    NAME = "Display name"
    def forecast(df, split, eval_days, cfg) -> dict

  df         the model table up to the last evaluated day (time_start_utc, delivery_date,
             tod, price_sek_kwh, covariates), one regular series of whole local days
  split      the split file: split["days"]["train" | "val" | "test"]
  eval_days  the delivery days to forecast (validation, or test with --final-test)
  cfg        workflow.yaml; a model reads its own section (cfg["xgboost"], ...)

and returns
  forecasts  {h: DataFrame[time_start_utc, yhat, optional q_<level> columns]} for every h
             in cfg["horizons_days"]. yhat in SEK/kWh for the hours of eval_days.
  params     settings and versions to log with the model's MLflow run
  metrics    optional extra numbers (e.g. inference time)
  timing     {"passed": bool, "checked": how, "inputs": what the model reads}

The rule every model must follow: a forecast for day T at horizon h may only use prices
(and covariates) up to the end of day T-h, i.e. what is known at 13:00 on T-h-1; training
may use train days only (validation days only for early stopping).
Evaluation, metrics, plots and MLflow logging are the same for every model.
"""
from __future__ import annotations

import importlib

MODELS = {
    "naive": "naive",          # same hour on the last published day
    "xgboost": "xgb",          # Deividas' XGBoost forecaster, one model per horizon
    "chronos2": "chronos2",    # amazon/chronos-2 zero-shot
}


def get(key: str):
    """Import a model module only when it is used (Chronos-2 needs torch, XGBoost xgboost)."""
    if key not in MODELS:
        raise SystemExit(f"Unknown model '{key}'. Choose from {', '.join(MODELS)}.")
    return importlib.import_module(f"{__name__}.{MODELS[key]}")
