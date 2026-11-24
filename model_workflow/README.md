# Model workflow (all models) + MLflow

Implements the workflow diagram (`docs/workflow.png`) once, for every model:
the naive baseline, the XGBoost forecaster and [Chronos-2](https://huggingface.co/amazon/chronos-2)
(zero-shot). Each model gets the same data, split, days and horizons and is scored by the
same code on the same hours, so the numbers compare directly.

```
data (site API) -> manifest.json contract -> validate -> process -> split by day
    -> forecast (every model) -> evaluate (MAE, RMSE, R²) -> present (MLflow + plots)
                     test set Feb-Jun 2026: locked, used once per model for the final report
```

## Setup (once)

From the repo root (`.venv/` is git-ignored):

```bash
python -m venv .venv
.venv\Scripts\activate            # Windows   (macOS/Linux: source .venv/bin/activate)
pip install -r model_workflow/requirements.txt
```

## Run

```bash
cd model_workflow
python -m workflow.run                                 # all models, scored on validation
python -m workflow.run --models naive,xgboost          # only some models (no torch needed)
mlflow ui --backend-store-uri sqlite:///mlflow.db      # open http://127.0.0.1:5000
```

The first Chronos-2 run downloads the model (about 0.5 GB) into the Hugging Face cache. It
runs on CPU; a GPU is used automatically if there is one. The steps can
also be run one at a time: `python -m workflow.data`, `python -m workflow.split`,
`python -m workflow.evaluate`.

All settings are in `workflow.yaml`, which is logged with every run.

## The models

| Key | Model | Module | How it forecasts day T at horizon h |
|---|---|---|---|
| `naive` | Naive baseline | `workflow/models/naive.py` | same hour on day T-h, the last published day (h=1 = same hour yesterday, as `models/baseline.py`) |
| `xgboost` | XGBoost forecaster | `workflow/models/xgb.py` | one model per horizon, with the parameters, seeds and calendar features imported from `models/xgboost_hourly_price.py`; lagged prices counted from day T-h. Trained on train days, early stopping on validation |
| `chronos2` | Chronos-2 | `workflow/models/chronos2.py` | zero-shot, with the model id, context and batch size imported from `models/chronos2.py` (the multi-day horizon is handled in the workflow, so that script is unchanged); the last 56 days of prices up to the end of day T-h |

The XGBoost script's other variant (same-hour weather and demand) is left out: those values
are not known when the forecast is made.

### Adding a model

Add a module to `workflow/models/` with a `NAME` and a `forecast(df, split, eval_days, cfg)`
function, and a line in `MODELS` in `workflow/models/__init__.py`. The contract (inputs,
return value and the timing rule) is written at the top of that file. Evaluation, metrics,
plots, MLflow and posting to the site come for free.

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
| Validate | `workflow/data.py` | input checked against `manifest.json`: all fields present, no gaps or duplicates, 24/23/25 hours per local day, local time matches UTC, target complete up to the last published hour, values in range, missing share within limits |
| Process | `workflow/data.py` | `data/processed/model_input_SE3.csv` in SEK/kWh, whole local days, plus `.meta.json` with its hash and every check result |
| Split by day | `workflow/split.py` | `data/splits/split_SE3_v2.json`: train 2022-11-01..2025-10-03, val 2025-10-04..2026-02-15, test 2026-02-16..2026-06-28 (the team's periods), with an assignment hash |
| Forecast | `workflow/models/` | every chosen model forecasts every evaluated day at h = 1, 2, 7 days beyond the published prices |
| Evaluate | `workflow/evaluate.py`, `metrics.py` | MAE, RMSE (SEK/kWh) and R² per model and horizon, each horizon on the hours every model has a forecast for |
| Present | `workflow/plots.py`, MLflow, `workflow/site.py` | forecast plot of the last evaluated week per horizon, metrics-by-horizon plot, results table; posted to `/models` only with `--post` and `INGEST_TOKEN` |

`data/input/`, `data/processed/`, `data/splits/`, `reports/`, `mlflow.db` and `mlruns/` are
re-created by the workflow and git-ignored.

## What MLflow records

Stored locally in `model_workflow/mlflow.db` and `model_workflow/mlruns/`, experiment
`electricity-advisor-models`. One parent run per evaluation and one child run per model and
horizon. Parent metrics such as `xgboost_h1_mae` or `chronos2_h7_rmse` let **Compare** show
every model and setting in one table.

* **Params**: all of `workflow.yaml`; per model its settings, chosen seeds/trees (XGBoost) or model id, context and device (Chronos-2)
* **Tags**: `git_commit`, `git_dirty`, `input_sha256` (downloaded data), `manifest_sha256` + `contract_version`, `data_sha256` (model table), `split_sha256`, `eval_split`, `model`
* **Artifacts**: config, data contract, data checks, split file, timing per model, `results.csv/.md`, `forecasts.csv.gz` (every forecast), plots, limitations

The latest results are also written to `reports/<split>_SE3/` (results table, plots, run id).

## In GitHub Actions

`.github/workflows/model-workflow.yml` (Actions -> model-workflow -> Run workflow) runs the
workflow for the chosen models and attaches the MLflow store, plots and results to the run.
It runs only when started by hand (nothing schedules it) and only reads the hourly data from
the site: it has no `INGEST_TOKEN` and does not pass `--post`, so nothing is uploaded to the
site or Cloudflare. The scripts in `models/` and their forecast releases (`/mcp`) are not
changed by this.

Locally, `python -m workflow.run --post` posts the h=1 result of each model to the site's
`/models` page as `<model> (workflow)`, but only when `SITE_URL` and `INGEST_TOKEN` are both
set (otherwise the runs are only printed).

## The locked test set

`python -m workflow.run --split test --final-test` runs once per model for the final report.
Without `--final-test` it refuses, and a model that already has a test run (in this MLflow
store, or on the site when posting) is refused too. In GitHub Actions the MLflow store starts
empty every run and nothing is posted, so there only `--final-test` guards the test set: use
`split = test` once per model. The validation run never sees test days, not even as context.

Known limitations: `docs/limitations.md`.
