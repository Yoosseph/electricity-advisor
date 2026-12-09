# MLflow: how the models are tracked

## Audit (before this change)

| Where | Tracked in MLflow? |
|---|---|
| `model_workflow/` (manual `model-workflow`: naive, XGBoost, Chronos-2 at 1, 2 and 7 days ahead, SE3 only) | Yes: config, data contract hash, split, MAE/RMSE/R² per model and horizon, plots |
| `models/baseline.py`, `xgboost_hourly_price.py`, `xgboost_tuned.py`, `chronos2.py`, `chronos2_tuned.py`, `chronos2_tuned_v4.py`, `linear_regression.py` (the models that are run daily for SE1–SE4 and released through `/mcp`) | **No.** Runs were only posted to `/settings/models` |
| Fine-tuning the Chronos-2 LoRA adapters (`--train`) | **No.** No record of settings, loss or which adapter came from which run |
| `model-baseline`, `model-xgboost`, `model-chronos` workflows | **No** MLflow output |

So the models that are actually served had no experiment tracking, and runs in different zones could only be compared on the site.

## Now

`models/report.py` is called by every model script, so tracking was added there (`models/tracking.py`). Every evaluation and every fine-tune is an MLflow run in the experiment `electricity-advisor-zones`:

| | Logged |
|---|---|
| Tags | `model`, `zone` (SE1–SE4), `evaluated_on` (val, test or train), `kind` (evaluate or train), `script`, `commit`, `run_url` (the GitHub Actions run), `source` (script, or site for imported runs) |
| Params | every setting the script reports, nested ones flattened (`fine_tune.learning_rate`, `interval.calibration_days`, `features`...), and the split (`split.train.from`, `split.val.hours`...) |
| Metrics | MAE, RMSE, R², the day-2 scores, the decision metrics (`cheapest_Nh_window`, `cheapest_Nh_extra_cost`), interval coverage and width, `runtime_s` |
| Curves (per step) | XGBoost: validation RMSE per tree (`val_rmse_per_tree`). Fine-tune: training loss (`train_loss`) when the trainer writes it |
| Artifacts | `run.json` (exactly what `/settings/models` shows), `predictions.csv` (actual, forecast, interval on every hour scored), `forecast_vs_actual.png` (last 14 days), the LoRA adapter for a fine-tune |

Every earlier run on `/settings/models` can be copied in with `python models/mlflow_compare.py --import-site`, with its original date, so the whole project history is in one MLflow experiment.

The store is `mlruns/mlflow.db` (ignored by git). `MLFLOW_TRACKING_URI` points it at a shared MLflow server instead, which is also the first step toward training in the cloud: a cloud job only needs that variable to log to the same place. `EA_MLFLOW=0` turns tracking off; without mlflow installed, the scripts run as before.

## For the presentation

1. Run `python models/mlflow_compare.py --import-site` (or the `mlflow-compare` workflow and download its artifact).
2. `results/mlflow/comparison.md` is the table for the slide: day-1 MAE per model and zone, with the improvement over the naive baseline. `mae_by_zone.png` and `improvement.png` are the charts.
3. `mlflow ui --backend-store-uri sqlite:///mlruns/mlflow.db`, then in the experiment:
   - filter `tags.zone = 'SE3' and tags.evaluated_on = 'val'`, select the runs and click **Compare** for parallel coordinates of params against MAE;
   - group the table by `zone` to show every model per zone;
   - open a Chronos-2 V4 run and show `forecast_vs_actual.png` (forecast, 80 % interval and real price);
   - open an XGBoost run and plot `val_rmse_per_tree` (early stopping, visible).

Talking points: one split and one set of metrics for every model (defined in `models/baseline.py` and `models/report.py`); the test period is kept for one final run per model; a model is only released when its validation MAE beats the baseline in the same zone, and MLflow now holds the evidence for each of those decisions.
