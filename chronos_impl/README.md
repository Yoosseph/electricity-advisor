# Chronos data pipeline (SE3, Växjö weather)

Builds one hourly table from three sources, for training and evaluating Chronos-2.

| Column | Source | Notes |
|---|---|---|
| `time_utc` | | Start of the hour in UTC. Regular 1-hour steps, use this as the time index |
| `time_local` | | Same hour in Swedish time with offset, e.g. `2025-10-26T02:00:00+01:00` |
| `SEK_per_kWh` | elprisetjustnu.se | **Target.** SE3 spot price excl. VAT/fees. Mean of the four 15-min prices from 2025-10-01 |
| `Demand_MW` | ENTSO-E | Day-ahead total load **forecast** for SE3, hourly mean |
| `temperature_C` | SMHI Växjö | Air temperature at the hour |
| `wind_speed_ms` | SMHI Växjö | 10-min mean wind speed at the hour |
| `cloud_cover_pct` | SMHI Växjö | Total cloud cover, 0-100 (SMHI code 113 "sky not visible" -> 100) |
| `radiation_Wm2` | SMHI Växjö | Global irradiance, mean over the hour |
| `sunshine_s` | SMHI Växjö | Seconds of sunshine in the hour (0-3600) |

## Data contract

`data/manifest.json` is the agreement on this dataset: sources and their terms, every
column's unit, role (target / past covariate / known future covariate), when its value
becomes known, ranges, allowed missing share and fill rules. The build checks the output
against it, writes the file hash, row count, date range and stations into its `build`
section, and stops if a blocking rule fails; `python -m dataprep.contract` runs the check alone.

## Setup

```bash
cd chronos_impl
pip install -r requirements.txt
copy .env.example .env        # Windows (macOS/Linux: cp .env.example .env)
# open .env and paste your ENTSO-E token into ENTSOE_API_KEY
```

`.env` is git-ignored (see the root `.gitignore`); only `.env.example` is committed.

## Run

```bash
python -m dataprep.build              # downloads what's missing, then builds the table
python -m dataprep.compare_knime      # compares with data/data_knime_processed.csv
python -m pytest -q tests             # offline tests on synthetic API responses
```

Outputs in `data/processed/`:
`dataset_hourly_SE3.csv`, `dataset_hourly_SE3.report.json` (stations used, gaps, checks, file hash)
and `knime_comparison.md`. Raw API responses are cached in `data/raw/` (git-ignored), so
re-runs only fetch new days. `--no-download` rebuilds offline, `--skip-entsoe` works without a key.

Settings (date range, station name, SMHI parameter ids) are in `config.yaml`.

## Decisions worth knowing

* **One row per UTC hour.** Local time jumps on DST days, UTC doesn't. The autumn day has
  25 rows and the spring day 23, each with a distinct `time_local` offset, so nothing is
  duplicated or dropped.
* **Hour labels = hour start.** SMHI stamps sunshine and radiation at the *end* of the hour
  they cover; we move them back one hour so every column describes the same hour as the price.
  Temperature, wind and cloud are point readings at the hour and are not moved.
* **Station by name.** SMHI measures radiation/sunshine at a different station id than
  temperature/wind/cloud. Each parameter looks up the station named "Växjö" with data in our
  range; the chosen ids are in the report. Override them in `config.yaml` if needed.
* **Gaps.** Weather gaps up to 3 hours are interpolated; longer gaps stay empty and are listed
  in the report. Prices and demand are never filled.
* **Leakage warning for Chronos.** The SMHI columns are *observations*. When forecasting
  tomorrow, tomorrow's observed weather isn't known yet. Use them as past covariates only,
  or replace them with weather forecasts for future covariates. `Demand_MW` is already a
  day-ahead forecast, so it is fine as a known future covariate up to the published horizon.

---

# Model workflow: Chronos-2 + MLflow

Implements the workflow diagram (`electricity-advisor/docs/diagrams/milestone1_workflow.png`)
with [Chronos-2](https://huggingface.co/amazon/chronos-2) as the forecasting model.

```
validate -> process -> split by day -> forecast (Chronos-2) -> evaluate -> present (MLflow)
                            |                                     ^
                            +--> test set Feb-Jun 2026, locked ---+ (once, final report only)
```

## Set up the virtual environment (once)

From the repo root (`.venv/` is git-ignored):

```bash
python -m venv .venv
.venv\Scripts\activate            # Windows   (macOS/Linux: source .venv/bin/activate)
pip install -r chronos_impl/requirements.txt
```

`requirements.txt` pins the exact versions the workflow was tested with.

## Run

```bash
cd chronos_impl
python -m dataprep.build --no-download     # if data/processed/dataset_hourly_SE3.csv is missing
python -m workflow.run                     # validate, process, split, forecast + evaluate on validation
mlflow ui --backend-store-uri sqlite:///mlflow.db      # open http://127.0.0.1:5000
python -m pytest -q tests                  # offline, uses a tiny random Chronos-2
```

The first run downloads Chronos-2 (about 0.5 GB) into the Hugging Face cache. It runs on
CPU; a GPU is used automatically if there is one (`chronos.device`).

The steps can also be run one at a time: `python -m workflow.data`, `python -m workflow.split`,
`python -m workflow.evaluate`.

## Changing the data

`workflow.yaml` -> `data:` is the only place that knows what the input file looks like:
file name, time column, target column (SEK/kWh) and step (1h or 15min). If the
data processing changes, update those lines; the split, model and evaluation code only see the
standard table that `workflow.data` writes (`data/processed/model_input_SE3.csv`). Covariates
are picked by column name in `chronos.past_covariates`.

## What each step does

| Step | Module | Output |
|---|---|---|
| Validate | `workflow/data.py` | columns present, no gaps or duplicates, 24/23/25 hours (96/92/100 quarters) per local day, target complete, file hash vs `data/manifest.json` |
| Process | `workflow/data.py` | `data/processed/model_input_SE3.csv` in SEK/kWh, whole local days, plus `.meta.json` with its hash and all check results |
| Split by day | `workflow/split.py` | `data/splits/split_SE3_v2.json`: train 2022-11-01..2025-10-03, val 2025-10-04..2026-02-15, test 2026-02-16..2026-06-28 (same periods as the team's XGBoost/naive split), with an assignment hash |
| Forecast | `workflow/chronos_model.py` | For each origin day K, Chronos-2 gets the last `context_days` of prices up to the end of K (published 13:00 on K-1) and forecasts days K+1..K+7. Day K+h is the horizon-h forecast. A timing check confirms no input reaches past day K |
| Evaluate | `workflow/evaluate.py`, `workflow/compare.py`, `workflow/metrics.py` | MAE, RMSE (SEK/kWh) and R² per horizon. External forecasts (e.g. XGBoost) are scored on the same hours |
| Present | `workflow/plots.py` + MLflow | forecast plot of the last validation week per horizon, metrics-by-horizon plot, results table |

## What MLflow records

One parent run per evaluation, one child run per horizon (h = 1, 2, 7 days beyond the published
prices). Parent metrics `chronos2_h1_mae`, `chronos2_h1_r2`, ... make the **Compare** view show every
setting you tried in one table.

* **Params**: all of `workflow.yaml`, Hugging Face model id and resolved commit, chronos-forecasting and torch versions, device
* **Tags**: `git_commit`, `git_dirty`, `input_sha256` (your CSV), `data_sha256` (model table), `split_sha256`, `manifest_sha256`, `input_matches_manifest`, `eval_split`
* **Artifacts**: config, data checks, split file, timing check, `results.csv/.md`, `forecasts.csv.gz` (every forecast with quantiles), plots, limitations

## Comparing with other models

Settings in `workflow.yaml` -> `evaluation:`. Every model is scored by the same code
(`workflow/metrics.py`), in SEK/kWh, on the same split and,
per horizon, on the same hours: only hours where **every** model has a forecast count.

* **Other models** (e.g. XGBoost or the naive baseline) plug in as a predictions CSV under `external_forecasts`:

  ```yaml
  external_forecasts:
    xgboost: predictions/xgboost_val.csv
  ```

  Columns: `time_utc` (hour start, UTC, as in `dataset_hourly_SE3.csv`), `horizon_days`
  (1, 2, 7; rows without it count as h=1) and `yhat` in SEK/kWh. For a fair comparison the
  model must be trained on train days only (<= 2025-10-03), predict the validation days
  (2025-10-04..2026-02-15), and a forecast for day T at horizon h may only use data up to
  the end of day T-h (what is known at 13:00 on T-h-1). The workflow cannot check that for
  external files, so `feature_timing.csv` marks them as not checked.

## Trying settings

Edit `workflow.yaml` and re-run `python -m workflow.evaluate`; each run lands in the same
experiment. Useful knobs: `chronos.context_days` (e.g. 28/56/112), `chronos.past_covariates`
(e.g. `[Demand_MW, temperature_C, wind_speed_ms]`). Pick settings on validation only.

## The locked test set

`python -m workflow.evaluate --split test --final-test` runs once for the final report. Without
`--final-test` it refuses, and a second test run in the same experiment is refused too. The
validation run never sees test days, not even as context.
