# Electrosave

[![ingest](https://github.com/Yoosseph/electricity-advisor/actions/workflows/ingest.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/ingest.yml) [![model-baseline](https://github.com/Yoosseph/electricity-advisor/actions/workflows/baseline.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/baseline.yml) [![model-xgboost](https://github.com/Yoosseph/electricity-advisor/actions/workflows/xgboost.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/xgboost.yml) [![model-chronos](https://github.com/Yoosseph/electricity-advisor/actions/workflows/chronos.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/chronos.yml)

Forecasts the hourly electricity spot price in the SE1, SE2, SE3 and SE4 bidding zones (Sweden) and answers household questions such as "when is electricity cheapest tomorrow?". Confirmed prices and model forecasts are served to LLMs through an MCP server and a chat page.

## How it works

```
elprisetjustnu.se, ENTSO-E, SMHI
  -> ingest (hourly, GitHub Actions)  -> Cloudflare Worker + D1 (dataset, dashboard, API)
  -> models (daily, GitHub Actions)   -> released forecasts + results on /settings/models
  -> /mcp and the chat on /           -> confirmed prices and forecasts for LLMs and users
```

- **Bidding zones:** `pipeline/bidding_zones.json` lists the covered zones (SE1, SE2, SE3, SE4) with their ENTSO-E area and SMHI stations (SE1: Luleå-Kallax Flygplats, Kiruna Sol; SE2: Umeå Flygplats, Östersund-Frösön Flygplats, Umeå Sol; SE3: Visingsö A, Växjö A, Falsterbo A, Växjö Sol; SE4: Malmö A, Falsterbo A, Lund Sol) and Open-Meteo covariate cities (SE1: Luleå, Kiruna, Piteå; SE2: Sundsvall, Umeå, Östersund; SE3: Stockholm, Göteborg, Örebro; SE4: Malmö, Helsingborg, Kalmar). The pipeline, the models and the Worker all read it. SE3 keeps the original D1 tables; every other zone gets its own copy with the zone as suffix (`hourly_se4`, ...), created on its first request, so adding a zone migrates nothing and a zone can be removed with `DROP TABLE`. Every data endpoint and MCP tool takes `zone` (default SE3); the chat picks the zone from the place in the question. Check a new zone's stations with `python -m pipeline.check_stations --zone SE4`. A zone with full history (from 2022-11-01) takes about 14 MB in D1 (11 MB without the covariates), plus about 5 MB a year of forecasts and summaries.
- **Data sources:** elprisetjustnu.se (day-ahead prices per zone; from 2025-10-01 the four 15-minute prices of each hour are averaged), ENTSO-E (day-ahead load forecast), SMHI (weather) and Open-Meteo (weather forecasts as they were 72 h before each hour, the covariates of Chronos-2 V3; stored apart from the hourly table and served at `/api/covariates`).
- **Ingest:** `pipeline/` (converted from the KNIME workflow `XGboost 1.knwf`) builds one row per UTC hour and uploads it to the Worker. Missing values stay empty instead of dropping the hour, and timestamps carry a UTC offset, so DST days have no duplicates.
- **Models:** `models/` scores each model on the same split and releases forecasts for the 24 hours after the last known price.
- **Site:** `worker/` stores everything in D1 and serves the chat `/` and, under Settings, the dashboard `/settings`, the CSV view `/settings/data`, the API docs `/settings/docs`, model results `/settings/models`, released forecasts `/settings/forecasts` and the live comparison `/settings/live`. The old addresses redirect.

## Repository

| Path | Contents |
|---|---|
| `pipeline/` | `bidding_zones.json` the covered zones and their stations, `check_stations.py` checks a zone's sources, `sources.py` fetches the three sources, `build.py` builds the hourly dataset, `upload.py` sends it to the site, `answers.py` answers the common questions in `common_questions.json` |
| `models/` | `baseline.py`, `xgboost_hourly_price.py`, `chronos2.py`, `chronos2_tuned.py` (adapter in `weights/chronos2-weather`), and `report.py` (posts results and forecasts to the site) |
| `worker/` | Cloudflare Worker: `src/index.js` (site and API), `src/mcp.js` (MCP server), `src/zones.js` (zone tables), `schema.sql` (D1 tables) |
| `.github/workflows/` | `ingest`, `model-baseline`, `model-xgboost`, `model-chronos`, `model-news` |

## Models and results

| Workflow | Script | Model |
|---|---|---|
| `model-baseline` | `models/baseline.py` | Price at the same hour 24 h earlier |
| `model-xgboost` | `models/xgboost_hourly_price.py` | `XGBoost`: weather, demand, calendar and lagged prices (evaluation only, since same-hour weather is not known in advance). `XGBoost forecaster`: calendar and lagged prices only, retrained on all data for each forecast |
| `model-chronos` | `models/chronos2.py` | Chronos-2 (amazon/chronos-2), pretrained, zero-shot on the price history. The first version (v1), kept running daily so its results and forecasts compare with V3 |
| `model-chronos` | `models/chronos2_tuned.py` | `Chronos-2 V3`: Chronos-2 with a LoRA adapter fine-tuned on prices and weather forecasts (temperature in Stockholm, Göteborg, Örebro and their average 100 m wind, each as forecast 72 h before). `--train` makes the adapter |
| `model-news` | `models/news_sentiment.py` | Proof of concept on the last two days of Swedish energy headlines (Google News). The script groups headlines about the same story, an LLM only picks a letter per story (more or less power, more or less demand in the next two days, or other), and the script turns the letters into a direction and a score from -1 to +1 (stories up minus down, over relevant stories). The Chronos-2 V3 forecast would shift by score × 20 % of each hour's price. Each run is posted to `/api/sentiment`, kept, and shown on `/settings/sentiment`: headlines, prompt, the LLM's reply, scores, the shift, the hourly forecast and any error, for the latest run or any day picked in the calendar, plus a graph of the shifted forecast against the real price and the other models. Live comparison shows it as `Chronos-2 V3 + news`. **Run now** starts a run. Nothing reaches the chat or `/mcp`: the shifted forecast is not released until it is calibrated |

Every model script takes `--zone SE4` (default SE3) and the workflows run every zone (input `zone` for one). Runs carry their zone, and the release gate compares with the baseline of the same zone. Chronos-2 V3 runs for SE3 only: its adapter and covariates are SE3's. Every model uses the same train/validation/test split (defined in `models/baseline.py`). Running a workflow with task `evaluate` scores the model on validation (or on `test`, once, at the end) and posts its parameters, split, runtime and MAE/RMSE/R² to `/settings/models`.

A model other than the baseline is only released if its latest validation MAE is at least as good as the baseline's (`models/report.py`). `/settings/live` compares every released forecast with the real price once it is published.

## Schedule

GitHub's own schedule skips runs when GitHub is busy, so the Worker's cron (`worker/wrangler.toml`, `SCHEDULE` in `worker/src/index.js`) starts the workflows. Times are UTC:

- `ingest` every hour at :17
- baseline, XGBoost, Chronos-2 and Chronos-2 V3 forecasts daily at 13:45, after tomorrow's prices are published
- baseline, XGBoost and Chronos-2 forecasts daily at 13:45, after tomorrow's prices are published
- news sentiment daily at 14:30, after the forecasts (also **Run now** on `/settings/sentiment`); shown on that page only

## MCP server and chat

`POST /mcp` is an MCP server (Streamable HTTP) with ten tools: `get_prices(date)` for confirmed prices, `forecast_prices(hours, model)` for forecasts, `get_weather_forecast(date, hours)` for the SMHI forecast and `get_history(from, to, measures, group)` for past prices, weather and load with the mean, minimum and maximum computed in code.

Six more tools answer questions about one Swedish day from a summary computed once when its prices are released (`worker/src/summaries.js`): `get_average_price`, `get_max_price` and `get_min_price` (the latter two with the hour it occurs), `get_cheapest_window` (cheapest block of 1-8 consecutive hours), `get_cheapest_hours` (cheapest and most expensive hours, and hours below a price) and `compare_to_recent_days` (against the 7 and 30 days before). Confirmed prices are summarized by `/api/ingest` once all hours of a day have a price, forecasts by `/api/forecasts` when a model releases one. They use the confirmed prices when they exist and otherwise the forecast. To fill in the history after deploying, call `POST /api/summaries?from=YYYY-MM-DD&to=YYYY-MM-DD` (same token as ingest, at most 92 days per call).

By default it uses the released model with the lowest validation MAE. The chat on `/` answers with the same tools using an NVIDIA Nemotron model (`NVIDIA_MODEL` in `worker/wrangler.toml`).

API keys are created with the `INGEST_TOKEN` and shown once. `-X DELETE` revokes a key, and a plain GET lists them:

```
curl -X POST "<SITE_URL>/api/keys?name=yoseph" -H "Authorization: Bearer <INGEST_TOKEN>"
claude mcp add --transport http electricity-advisor <SITE_URL>/mcp --header "Authorization: Bearer <API key>"
```

## Setup

```bash
cd worker
npx wrangler login
npx wrangler d1 create electricity-advisor          # paste the database_id into wrangler.toml
npx wrangler d1 execute electricity-advisor --remote --file schema.sql
npx wrangler secret put INGEST_TOKEN                # any long random string
npx wrangler secret put GITHUB_TOKEN                # fine-grained token for this repo, Actions: Read and write
npx wrangler secret put NVIDIA_API_KEY              # optional, for the chat: a free key from build.nvidia.com
npx wrangler deploy                                 # prints the site URL
```

In GitHub, add the repository secrets `ENTSOE_API_KEY`, `SITE_URL` (the URL from deploy) and `INGEST_TOKEN` (same value as above). Then run the `ingest` workflow once manually with start `2022-11-01` to backfill (for a new zone: first `python -m pipeline.check_stations --zone SE4` locally, then the `ingest` workflow with zone `SE4` and start `2022-11-01`, which also stores its price summaries, then each model workflow with task `evaluate` and zone `SE4`). The weather covariates are backfilled with `python -m pipeline.build --covariates-only --start 2022-10-31` (add `--zone SE4` for one zone; with `SITE_URL` and `INGEST_TOKEN` set); after that every ingest run keeps them up to date.

Local test of the site: in `worker/`, put `INGEST_TOKEN=<anything>` in `.dev.vars`, run `npx wrangler d1 execute electricity-advisor --local --file schema.sql` and `npx wrangler dev`, then run the pipeline and models with `SITE_URL=http://localhost:8787` and that token.
In GitHub, add the repository secrets `ENTSOE_API_KEY`, `SITE_URL` (the URL from deploy), `INGEST_TOKEN` (same value as above) and `NVIDIA_API_KEY` (for `model-news`). Then run the `ingest` workflow once manually with start `2022-11-01` to backfill.

Local run without the site: `pip install -r pipeline/requirements.txt`, then `python -m pipeline.build --start 2026-10-01 --csv data.csv` (needs `ENTSOE_API_KEY`).

Training data: `pd.read_csv("<SITE_URL>/api/hourly?from=2022-11-01&format=csv")`.
