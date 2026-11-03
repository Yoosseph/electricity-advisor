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
