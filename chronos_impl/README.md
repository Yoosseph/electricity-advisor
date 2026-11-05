# Model workflow: Chronos-2 + MLflow

Implements the workflow diagram (`docs/milestone1_workflow.png`) with
[Chronos-2](https://huggingface.co/amazon/chronos-2) as the forecasting model, zero-shot
(no training).

```
data (site API) -> manifest.json contract -> validate -> process -> split by day
    -> forecast (Chronos-2) -> evaluate (MAE, RMSE, R²) -> present (MLflow + plots)
                     test set Feb-Jun 2026: locked, used once for the final report
```

## Setup (once)

From the repo root (`.venv/` is git-ignored):

```bash
python -m venv .venv
.venv\Scripts\activate            # Windows   (macOS/Linux: source .venv/bin/activate)
pip install -r chronos_impl/requirements.txt
```

## Run

```bash
cd chronos_impl
python -m workflow.run                                 # all steps, scored on validation
mlflow ui --backend-store-uri sqlite:///mlflow.db      # open http://127.0.0.1:5000
```

The first run downloads Chronos-2 (about 0.5 GB) into the Hugging Face cache. It runs on
CPU; a GPU is used automatically if there is one (`chronos.device`). The steps can also be
run one at a time: `python -m workflow.data`, `python -m workflow.split`,
`python -m workflow.evaluate`.

All settings are in `workflow.yaml`, which is logged with every run.

## Data and the data contract

The input is the team's hourly SE3 dataset that `pipeline/` builds and the site serves
(`data.source`, the same URL `models/baseline.py` reads). Every run downloads it to
`data/input/SE3.csv` and records its sha256, since the dataset grows every hour. A local CSV
path works too.

`data/manifest.json` is the data contract: sources and their terms, every column's unit,
role (target / past covariate / known future covariate), when its value becomes known,
ranges, allowed missing share and the checks below. The time column and the target come
from the contract, so if the data changes, the contract changes (bump its version) and
the rest of the workflow keeps working.

## What each step does

| Step | Module | Output |
|---|---|---|
| Validate | `workflow/data.py` | input checked against `manifest.json`: all fields present, no gaps or duplicates, 24/23/25 hours (96/92/100 quarters) per local day, local time matches UTC, target complete up to the last published hour, values in range, missing share within limits (blocking for the covariates the run uses) |
| Process | `workflow/data.py` | `data/processed/model_input_SE3.csv` in SEK/kWh, whole local days, plus `.meta.json` with its hash and every check result |
| Split by day | `workflow/split.py` | `data/splits/split_SE3_v2.json`: train 2022-11-01..2025-10-03, val 2025-10-04..2026-02-15, test 2026-02-16..2026-06-28 (the team's periods), with an assignment hash |
| Forecast | `workflow/chronos_model.py` | for each origin day K, Chronos-2 gets the last `context_days` of prices up to the end of K (published 13:00 on K-1) and forecasts days K+1..K+7; day K+h is the horizon-h forecast. A timing check confirms no input reaches past day K |
| Evaluate | `workflow/evaluate.py`, `compare.py`, `metrics.py` | MAE, RMSE (SEK/kWh) and R² per horizon; external forecasts (e.g. XGBoost) scored on the same hours |
| Present | `workflow/plots.py` + MLflow | forecast plot of the last evaluated week per horizon, metrics-by-horizon plot, results table |

`data/input/`, `data/processed/`, `data/splits/`, `reports/`, `mlflow.db` and `mlruns/` are
re-created by the workflow and git-ignored.

## What MLflow records

Stored locally in `chronos_impl/mlflow.db` and `chronos_impl/mlruns/`. One parent run per
evaluation and one child run per model and horizon (h = 1, 2, 7 days beyond the published
prices). Parent metrics such as `chronos2_h1_mae` let **Compare** show every setting in one table.

* **Params**: all of `workflow.yaml`, Hugging Face model id and resolved commit, chronos-forecasting and torch versions, device
* **Tags**: `git_commit`, `git_dirty`, `input_sha256` (downloaded data), `manifest_sha256` + `contract_version`, `data_sha256` (model table), `split_sha256`, `eval_split`
* **Artifacts**: config, data contract, data checks, split file, timing check, `results.csv/.md`, `forecasts.csv.gz` (every forecast with quantiles), plots, limitations

The latest results are also written to `reports/<split>_SE3/` (results table, plots, run id).

## Comparing with other models

Forecasts from other models plug in as a predictions CSV under
`evaluation.external_forecasts` in `workflow.yaml`:

```yaml
external_forecasts:
  xgboost: predictions/xgboost_val.csv
```

Columns: `time_utc` (hour start, UTC), `horizon_days` (rows without it count as h=1) and
`yhat` in SEK/kWh. Every model is scored by the same code, on the same split and, per
horizon, only on hours where every model has a forecast. The workflow cannot check the
information timing of external files, so `feature_timing.csv` marks them as not checked.

## Trying settings

Edit `workflow.yaml` and re-run `python -m workflow.evaluate`; each run lands in the same
experiment. Useful knobs: `chronos.context_days` (e.g. 28/56/112) and
`chronos.past_covariates` (column names from the contract, e.g. `[Temperature, Wind Speed]`).
Pick settings on validation only.

## The locked test set

`python -m workflow.evaluate --split test --final-test` runs once for the final report.
Without `--final-test` it refuses, and a second test run in the same experiment is refused
too. The validation run never sees test days, not even as context.

Known limitations: `docs/limitations_chronos2.md`.
