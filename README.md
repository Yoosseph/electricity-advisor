# Electrosave

[![ingest](https://github.com/Yoosseph/electricity-advisor/actions/workflows/ingest.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/ingest.yml) [![model-baseline](https://github.com/Yoosseph/electricity-advisor/actions/workflows/baseline.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/baseline.yml) [![model-xgboost](https://github.com/Yoosseph/electricity-advisor/actions/workflows/xgboost.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/xgboost.yml) [![model-chronos](https://github.com/Yoosseph/electricity-advisor/actions/workflows/chronos.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/chronos.yml)

Forecasts the hourly electricity spot price in the SE3 zone (Sweden) and answers household questions such as "when is electricity cheapest tomorrow?". Confirmed prices and model forecasts are served to LLMs through an MCP server and a chat page.

## How it works

```
elprisetjustnu.se, ENTSO-E, SMHI
  -> ingest (hourly, GitHub Actions)  -> Cloudflare Worker + D1 (dataset, dashboard, API)
  -> models (daily, GitHub Actions)   -> released forecasts + results on /settings/models
  -> /mcp and the chat on /           -> confirmed prices and forecasts for LLMs and users
```

- **Data sources:** elprisetjustnu.se (SE3 day-ahead prices; from 2025-10-01 the four 15-minute prices of each hour are averaged), ENTSO-E (day-ahead load forecast), SMHI (weather) and Open-Meteo (weather forecasts as they were 72 h before each hour, the covariates of Chronos-2 V3; stored apart from the hourly table and served at `/api/covariates`).
- **Ingest:** `pipeline/` (converted from the KNIME workflow `XGboost 1.knwf`) builds one row per UTC hour and uploads it to the Worker. Missing values stay empty instead of dropping the hour, and timestamps carry a UTC offset, so DST days have no duplicates.
- **Models:** `models/` scores each model on the same split and releases forecasts for the 24 hours after the last known price.
- **Site:** `worker/` stores everything in D1 and serves the chat `/` and, under Settings, the dashboard `/settings`, the CSV view `/settings/data`, the API docs `/settings/docs`, model results `/settings/models`, the MCP Layer `/settings/forecasts` (released forecasts, day summaries, weather and the stored common answers) and the live comparison `/settings/live`. The old addresses redirect.

## Repository

| Path | Contents |
|---|---|
| `pipeline/` | `sources.py` fetches the three sources, `build.py` builds the hourly dataset, `upload.py` sends it to the site, `answers.py` answers the common questions in `common_questions.json` |
| `models/` | `baseline.py`, `xgboost_hourly_price.py`, `chronos2.py`, `chronos2_tuned.py` (adapter in `weights/chronos2-weather`), and `report.py` (posts results and forecasts to the site) |
| `worker/` | Cloudflare Worker: `src/index.js` (site and API), `src/mcp.js` (MCP server), `schema.sql` (D1 tables) |
| `.github/workflows/` | `ingest`, `answers`, `model-baseline`, `model-xgboost`, `model-chronos`, `model-news` |

## Models and results

| Workflow | Script | Model |
|---|---|---|
| `model-baseline` | `models/baseline.py` | Price at the same hour 24 h earlier |
| `model-xgboost` | `models/xgboost_hourly_price.py` | `XGBoost`: weather, demand, calendar and lagged prices (evaluation only, since same-hour weather is not known in advance). `XGBoost forecaster`: calendar and lagged prices only, retrained on all data for each forecast |
| `model-chronos` | `models/chronos2.py` | Chronos-2 (amazon/chronos-2), pretrained, zero-shot on the price history. The first version (v1), kept running daily so its results and forecasts compare with V3 |
| `model-chronos` | `models/chronos2_tuned.py` | `Chronos-2 V3`: Chronos-2 with a LoRA adapter fine-tuned on prices and weather forecasts (temperature in Stockholm, Göteborg, Örebro and their average 100 m wind, each as forecast 72 h before). `--train` makes the adapter |
| `model-news` | `models/news_sentiment.py` | Proof of concept on the last two days of Swedish energy headlines (Google News). The script groups headlines about the same story, an LLM only picks a letter per story (more or less power, more or less demand in the next two days, or other), and the script turns the letters into a direction and a score from -1 to +1 (stories up minus down, over relevant stories). The Chronos-2 V3 forecast would shift by score × 20 % of each hour's price. Each run is posted to `/api/sentiment`, kept, and shown on `/settings/sentiment`: headlines, prompt, the LLM's reply, scores, the shift, the hourly forecast and any error, for the latest run or any day picked in the calendar, with Chronos-2 V3 shown without and with the news shift next to the real price (the change in error per hour and a better/worse verdict), plus a graph of the shifted forecast against the real price and the other models. Live comparison shows it as `Chronos-2 V3 + news`. **Run now** starts a run. The score and the shifted forecast don't reach the chat or `/mcp` until they are calibrated; only the story titles and their categories do, in the common answer `news` |

Every model uses the same train/validation/test split (defined in `models/baseline.py`). Running a workflow with task `evaluate` scores the model on validation (or on `test`, once, at the end) and posts its parameters, split, runtime and MAE/RMSE/R² to `/settings/models`.

A model other than the baseline is only released if its latest validation MAE is at least as good as the baseline's (`models/report.py`). `/settings/live` compares every released forecast with the real price once it is published.

## Schedule

GitHub's own schedule skips runs when GitHub is busy, so the Worker's cron (`worker/wrangler.toml`, `SCHEDULE` in `worker/src/index.js`) starts the workflows. Times are UTC:

- `answers` every hour at :00, so the chat's instant answers are for the current hour
- `ingest` every hour at :17; its last step answers the common questions (`answers` does the same after every forecast and news run)
- baseline, XGBoost, Chronos-2 and Chronos-2 V3 forecasts daily at 13:45, after tomorrow's prices are published
- baseline, XGBoost and Chronos-2 forecasts daily at 13:45, after tomorrow's prices are published
- news sentiment daily at 14:30, after the forecasts (also **Run now** on `/settings/sentiment`); shown on that page only

## MCP server and chat

`POST /mcp` is an MCP server (Streamable HTTP) with eleven tools: `get_prices(date)` for confirmed prices, `forecast_prices(hours, model)` for forecasts, `get_weather_forecast(date, hours)` for the SMHI forecast and `get_history(from, to, measures, group)` for past prices, weather and load with the mean, minimum and maximum computed in code.

Six more tools answer questions about one Swedish day from a summary computed once when its prices are released (`worker/src/summaries.js`): `get_average_price`, `get_max_price` and `get_min_price` (the latter two with the hour it occurs), `get_cheapest_window` (cheapest block of 1-8 consecutive hours), `get_cheapest_hours` (cheapest and most expensive hours, and hours below a price) and `compare_to_recent_days` (against the 7 and 30 days before). Confirmed prices are summarized by `/api/ingest` once all hours of a day have a price, forecasts by `/api/forecasts` when a model releases one. They use the confirmed prices when they exist and otherwise the forecast. To fill in the history after deploying, call `POST /api/summaries?from=YYYY-MM-DD&to=YYYY-MM-DD` (same token as ingest, at most 92 days per call).

By default it uses the released model with the lowest validation MAE. The chat on `/` answers with the same tools, using the model picked in the chat: NVIDIA Nemotron (`NVIDIA_MODEL` in `worker/wrangler.toml`, Chat Completions API) or one of the OpenAI models in OpenAI's free daily usage (`OPENAI_MODELS` in `worker/src/index.js`, Responses API).

API keys are created with the `INGEST_TOKEN` and shown once. `-X DELETE` revokes a key, and a plain GET lists them:

```
curl -X POST "<SITE_URL>/api/keys?name=yoseph" -H "Authorization: Bearer <INGEST_TOKEN>"
claude mcp add --transport http electricity-advisor <SITE_URL>/mcp --header "Authorization: Bearer <API key>"
```


### Common questions

`pipeline/common_questions.json` lists the common questions (a question with `skip` is not answered yet). `python -m pipeline.answers` runs as the last step of `ingest` (so every hour) and in the `answers` workflow after every successful forecast and news run: it answers each question from the site's own data (`/api/hourly`, `/api/forecasts`, `/api/weather`, `/api/sentiment`) for the current hour and sends all answers to `POST /api/answers` (same token as ingest), which replaces the stored ones in one transaction in the `common_answers` table. If any step fails nothing is sent, so the previous answers stay. The MCP tool `get_common_answer(question_id)`, whose description lists the questions, returns the stored answer text and the data it was computed from; the chat calls it first when a question matches. `GET /api/answers` lists the stored answers. `python -m pipeline.answers --print` shows the answers without uploading. Choices made: "tonight" is 18:00 (or now) to 07:00, and between 00:00 and 07:00 the rest of that night, "tomorrow" in the charging question is 07:00 to midnight after that night, a car charge is 4 consecutive hours, "most expensive" covers the rest of today and tomorrow, and the "energy forecast" is the price outlook for every day the prices and forecast reach, with the SMHI weather for those days.

### Semantic pre-filter in the chat

Before the chat calls the model, `worker/src/prefilter.js` checks whether the question means the same as one of the common questions, and if so answers at once without the LLM. The question is normalized (lowercase, whitespace collapsed) and looked up in an in-memory exact-match cache (seeded with the example phrasings); otherwise it is embedded with Workers AI `@cf/baai/bge-m3` (the `AI` binding, 300 ms timeout) and compared by cosine similarity with every example vector in `worker/src/intent-vectors.json`, best score per question. It answers only if the best score is at least `SIMILARITY_THRESHOLD` (0.70) and leads the second-best question by `MARGIN` (0.03), both `[vars]` in `wrangler.toml` (also editable in the Cloudflare dashboard), and only if keyword guards agree: cheapest/billigast vs most expensive/dyrast, negations (not, inte, avoid, ...), numbers (another charge length), follow-ups ("and tomorrow?"), "why" questions, and the time references in the question (tonight/ikväll/inatt, tomorrow/imorgon, now/nu, today/idag; anything else such as yesterday or a weekday) must be ones that answer covers. Skipped questions and the `llm_anchors` (look-alike questions) always go to the LLM. Anything else, any error or a timeout goes to the LLM exactly as before; `PREFILTER = "off"` turns it off.

The instant answer is the question's template in `common_questions.json` for the question's language (English or Swedish; a question without a template in that language goes to the LLM). Placeholders are filled at request time: `{price_now}` from the current hour's price in D1, the others (`{cheapest_window}`, `{tonight_mean}`, `{answer}`, ...) from the answer `pipeline/answers.py` stored for the current hour. An answer from an earlier hour is never used; the Worker starts the `answers` workflow at :00 every hour, so only for the first few minutes of each hour do those questions go to the LLM. Under every answer the chat shows the similarity of the question to the closest common question and the threshold: "Used precomputed answer with similarity of question 0.93 (threshold 0.7) ..." when the pre-filter answered, or, when the model answered, the same numbers and why it wasn't answered from a precomputed answer (for example a guard, or an answer from the previous hour). The **Semantic pre-filter** tab of the MCP Layer page (`/settings/forecasts#semantic`, from `GET /api/prefilter?q=`) shows the settings and every common question with its phrasings and guards, and runs any question through the same steps as the chat: a chart of its similarity to each common question against the threshold, each step and guard, and the answer the chat would give. Every request also logs one JSON line (`prefilter`: query, best and second intent and score, path `cache`, `semantic` or `llm`, and why) for tuning and for finding new common questions (`npx wrangler tail`).

The example vectors are built by `python -m pipeline.embed_intents` (Cloudflare REST API, needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` with the Workers AI permission). The `deploy` workflow runs it before every deploy, so a change to `common_questions.json` is embedded and deployed; it skips the API calls when the committed file is up to date. The file holds a hash of the examples, and the Worker ignores vectors that don't match its `common_questions.json`. Tests: `cd worker && node --test test/*.test.mjs` (Workers AI and D1 mocked). Calibration with real embeddings: `cd worker && node scripts/calibrate.mjs` on the 69 labelled questions in `worker/test/calibration.json`; it prints the scores per question and recommends the threshold and margin with no wrong instant answers that answers the most questions at once.

## Release pipeline (CI/CD)

One commit becomes one checked, verified release, or no release at all.

- **CI** (`.github/workflows/ci.yml`, every pull request, about a minute, no secrets): Worker unit tests (`cd worker && npm test`: pre-filter, `/health` and `/version`, setup checks), the static config check (`node scripts/check-config.mjs`: every binding and var the code reads is declared, crons match `SCHEDULE`, bundled JSON is valid), a Worker bundle build (`wrangler deploy --dry-run`), and on the Python side `compileall` plus the scope gate tests (`python -m unittest discover -s tests`).
- **CD** (`.github/workflows/deploy.yml`, push to `main` or Run workflow): reruns all CI checks, then a preflight that the Worker has the secrets listed in `worker/deploy-requirements.json` (names only), records the Worker version serving now, deploys with the commit as `GIT_SHA`, and verifies the live site (`worker/scripts/verify.mjs`: `/health` is ok, `/version` reports this commit, a smoke question through the pre-filter, the chat page). If verification fails, it runs `wrangler rollback` to the recorded version and the run fails. Any failed check before that stops the run with exit 1 and production is untouched.
- **Blocked release demo**: Actions > deploy > Run workflow with *block_release* ticked. The release gate test fails on purpose, the `checks` job exits 1 and the `deploy` job never starts.
- **Which version is live**: `GET /version` gives the commit, the Cloudflare Worker version id, the bundled config hashes, the newest price hour, the released model versions and the common answers' hour. `GET /health` is 200 when the Worker and D1 answer, 503 otherwise. Every deploy's summary page shows the same.
- **Way back**: automatic on a failed verification; by hand with `cd worker && npx wrangler rollback [version-id]`, or in the Cloudflare dashboard (Workers & Pages > electricity-advisor > Deployments). `npx wrangler deployments list` lists the versions. A rollback restores code and config, not D1 data.
- **Load**: Actions > load-test > Run workflow (`worker/scripts/load.mjs`) reports p50/p95/p99 latency, throughput and error rate per path and fails above the p95 or error limits. It never calls the LLM. Real traffic numbers are in the Cloudflare dashboard (Workers & Pages > electricity-advisor > Metrics and Observability).

## Setup

```bash
cd worker
npx wrangler login
npx wrangler d1 create electricity-advisor          # paste the database_id into wrangler.toml
npx wrangler d1 execute electricity-advisor --remote --file schema.sql
npx wrangler secret put INGEST_TOKEN                # any long random string
npx wrangler secret put GITHUB_TOKEN                # fine-grained token for this repo, Actions: Read and write
npx wrangler secret put NVIDIA_API_KEY              # optional, for the chat: a free key from build.nvidia.com
python -m pipeline.embed_intents                    # from the repository root: example vectors for the chat pre-filter (optional)

npx wrangler secret put OPENAI_API_KEY              # optional, for the OpenAI models in the chat (platform.openai.com)
npx wrangler deploy                                 # prints the site URL


In GitHub, add the repository secrets `ENTSOE_API_KEY`, `SITE_URL` (the URL from deploy) and `INGEST_TOKEN` (same value as above). Then run the `ingest` workflow once manually with start `2022-11-01` to backfill. The weather covariates are backfilled with `python -m pipeline.build --covariates-only --start 2022-10-31` (with `SITE_URL` and `INGEST_TOKEN` set); after that every ingest run keeps them up to date.

Local test of the site: in `worker/`, put `INGEST_TOKEN=<anything>` in `.dev.vars`, run `npx wrangler d1 execute electricity-advisor --local --file schema.sql` and `npx wrangler dev`, then run the pipeline and models with `SITE_URL=http://localhost:8787` and that token.
In GitHub, add the repository secrets `ENTSOE_API_KEY`, `SITE_URL` (the URL from deploy), `INGEST_TOKEN` (same value as above) and `NVIDIA_API_KEY` (for `model-news`). Then run the `ingest` workflow once manually with start `2022-11-01` to backfill.

Local run without the site: `pip install -r pipeline/requirements.txt`, then `python -m pipeline.build --start 2026-10-01 --csv data.csv` (needs `ENTSOE_API_KEY`).

Training data: `pd.read_csv("<SITE_URL>/api/hourly?from=2022-11-01&format=csv")`.
