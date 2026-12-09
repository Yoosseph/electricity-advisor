# Electrosave

[![ingest](https://github.com/Yoosseph/electricity-advisor/actions/workflows/ingest.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/ingest.yml) [![model-baseline](https://github.com/Yoosseph/electricity-advisor/actions/workflows/baseline.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/baseline.yml) [![model-xgboost](https://github.com/Yoosseph/electricity-advisor/actions/workflows/xgboost.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/xgboost.yml) [![model-chronos](https://github.com/Yoosseph/electricity-advisor/actions/workflows/chronos.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/chronos.yml) [![ci](https://github.com/Yoosseph/electricity-advisor/actions/workflows/ci.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/ci.yml) [![load-test](https://github.com/Yoosseph/electricity-advisor/actions/workflows/load.yml/badge.svg)](https://github.com/Yoosseph/electricity-advisor/actions/workflows/load.yml)

Forecasts the hourly electricity spot price in the SE1, SE2, SE3 and SE4 bidding zones (Sweden) and answers household questions such as "when is electricity cheapest tomorrow?". Confirmed prices and model forecasts are served to LLMs through an MCP server and a chat page.

## Screenshots

The chat on `/` in its December look, with sample data.

The welcome screen: the Santa wizard with his tips (what everyday jobs such as charging the car cost on average in the cheapest hours, from the real prices), the quick questions on both sides, and today's price in every zone with an estimate of what a household pays, under how far ahead prices are confirmed and forecast.

![Welcome screen: the Santa wizard with a tip, quick questions, and today's prices with tax and fees](docs/screenshots/welcome.jpg)

An answer, with the tools the model used and its prices coloured from cheap to dear:

![An answer about when to charge the car tonight](docs/screenshots/answer.jpg)

On a phone:

![The welcome screen and an answer on a phone](docs/screenshots/phone.jpg)

## How it works

```
elprisetjustnu.se, ENTSO-E, SMHI
  -> ingest (hourly, GitHub Actions)  -> Cloudflare Worker + D1 (dataset, dashboard, API)
  -> models (daily, GitHub Actions)   -> released forecasts + results on /settings/models
  -> /mcp and the chat on /           -> confirmed prices and forecasts for LLMs and users
```

- **Bidding zones:** `pipeline/bidding_zones.json` lists the covered zones (SE1, SE2, SE3, SE4) with their ENTSO-E area and SMHI stations (SE1: Luleå-Kallax Flygplats, Kiruna Sol; SE2: Umeå Flygplats, Östersund-Frösön Flygplats, Umeå Sol; SE3: Visingsö A, Växjö A, Falsterbo A, Växjö Sol; SE4: Malmö A, Falsterbo A, Lund Sol) and Open-Meteo covariate cities (SE1: Luleå, Kiruna, Piteå; SE2: Sundsvall, Umeå, Östersund; SE3: Stockholm, Göteborg, Örebro; SE4: Malmö, Helsingborg, Kalmar). The pipeline, the models and the Worker all read it. SE3 keeps the original D1 tables; every other zone gets its own copy with the zone as suffix (`hourly_se4`, ...), created on its first request, so adding a zone migrates nothing and a zone can be removed with `DROP TABLE`. Every data endpoint and MCP tool takes `zone` (default SE3); the chat picks the zone from the place in the question. Check a new zone's stations with `python -m pipeline.check_stations --zone SE4`. A zone with full history (from 2022-11-01) takes about 14 MB in D1 (11 MB without the covariates), plus about 5 MB a year of forecasts and summaries.
- **Data sources:** elprisetjustnu.se (day-ahead prices per zone; from 2025-10-01 the four 15-minute prices of each hour are averaged), ENTSO-E (day-ahead load forecast), SMHI (weather) and Open-Meteo (weather forecasts as they were 72 h and 96 h before each hour, the covariates of Chronos-2 V3 and V4; stored apart from the hourly table and served at `/api/covariates`).
- **Ingest:** `pipeline/` (converted from the KNIME workflow `XGboost 1.knwf`) builds one row per UTC hour and uploads it to the Worker. Missing values stay empty instead of dropping the hour, and timestamps carry a UTC offset, so DST days have no duplicates.
- **Models:** `models/` scores each model on the same split and releases forecasts for the 2 Swedish days after the last known price (see [Forecast horizon](#forecast-horizon)).
- **Site:** `worker/` stores everything in D1 and serves the chat `/` and, under Settings, the dashboard `/settings`, the CSV view `/settings/data`, the API docs `/settings/docs`, model results `/settings/models`, the MCP Layer `/settings/forecasts` (released forecasts, day summaries, weather and the stored common answers) and the live comparison `/settings/live`. The old addresses redirect.

## Repository

| Path | Contents |
|---|---|
| `pipeline/` | `bidding_zones.json` the covered zones and their stations, `check_stations.py` checks a zone's sources, `sources.py` fetches the three sources, `build.py` builds the hourly dataset, `upload.py` sends it to the site, `answers.py` answers the common questions in `common_questions.json` |
| `models/` | `baseline.py`, `xgboost_hourly_price.py`, `chronos2.py`, `chronos2_tuned.py` (adapter in `weights/chronos2-weather`), and `report.py` (posts results and forecasts to the site) |
| `worker/` | Cloudflare Worker: `src/index.js` (site and API), `src/mcp.js` (MCP server), `src/zones.js` (zone tables), `src/mascot.js` and `src/sky.js` (the chat's wizard and animated night sky), `src/decor.js` and `src/art/` (the navigation bar art and the December pictures), `schema.sql` (D1 tables) |
| `.github/workflows/` | `ingest`, `answers`, `model-baseline`, `model-xgboost`, `model-chronos`, `model-news`, `deploy`, `ci`, `eval`, `ce-deploy`, `model-workflow` (manual) |
| `ce_space/` | The cross-encoder service for the chat's pre-filter (Google Cloud Run), deployed by the `ce-deploy` workflow. See `ce_space/README.md` |
| `docs/screenshots/` | The pictures in this README |
| `model_workflow/` | One evaluation workflow for the naive baseline, XGBoost forecaster and Chronos-2: data contract (`data/manifest.json`), validation, split by day, forecasts at 1, 2 and 7 days ahead, MAE/RMSE/R² and MLflow tracking. See `model_workflow/README.md` |

## Models and results

| Workflow | Script | Model |
|---|---|---|
| `model-baseline` | `models/baseline.py` | Price at the same hour 24 h earlier |
| `model-xgboost` | `models/xgboost_hourly_price.py` | `XGBoost`: weather, demand, calendar and lagged prices (evaluation only, since same-hour weather is not known in advance). `XGBoost forecaster`: calendar and lagged prices only, retrained on all data for each forecast |
| `model-chronos` | `models/chronos2.py` | Chronos-2 (amazon/chronos-2), pretrained, zero-shot on the price history. The first version (v1), kept running daily so its results and forecasts compare with V4 |
| `model-chronos` | `models/chronos2_tuned.py` | `Chronos-2 V3` (replaced by V4, which uses its code; no longer run daily): Chronos-2 with a LoRA adapter per zone, fine-tuned on the zone's prices and weather forecasts (SE3 and SE4: temperature in the zone's 3 covariate cities and their average 100 m wind; SE1: temperature only; SE2: average wind only; each as forecast 72 h before; day 2: 96 h before). `--train` makes the adapter |
| `model-chronos` | `models/chronos2_tuned_v4.py` | `Chronos-2 V4`, the tuned Chronos-2 run daily for every zone: V3 plus the neighbouring zones' weather forecasts (averages over their covariate cities), with its own adapter, where that helped on validation: SE1 (+ SE2's wind and temperature), SE3 (+ SE2's and SE4's wind), SE4 (+ SE3's wind). SE2 is V3's model (neighbour weather made it worse). SE3 and SE4 have no day 2 until SE3's 96 h old weather is backfilled. `--train` makes the adapter |
| `model-news` | `models/news_sentiment.py` | Proof of concept on the last two days of Swedish energy headlines (Google News). The script groups headlines about the same story, an LLM only picks a letter per story (more or less power, more or less demand in the next two days, or other), and the script turns the letters into a direction and a score from -1 to +1 (stories up minus down, over relevant stories). The Chronos-2 V4 forecast would shift by score × 20 % of each hour's price. Each run is posted to `/api/sentiment`, kept, and shown on `/settings/sentiment`: headlines, prompt, the LLM's reply, scores, the shift, the hourly forecast and any error, for the latest run or any day picked in the calendar, with Chronos-2 V4 shown without and with the news shift next to the real price (the change in error per hour and a better/worse verdict), plus a graph of the shifted forecast against the real price and the other models. Live comparison shows it as `Chronos-2 V4 + news` (`Chronos-2 V3 + news` for the runs before V4). **Run now** starts a run. The score and the shifted forecast don't reach the chat or `/mcp` until they are calibrated; only the story titles and their categories do, in the common answer `news` |

Every model script takes `--zone SE4` (default SE3) and the workflows run every zone (input `zone` for one). Runs carry their zone, and the release gate compares with the baseline of the same zone. Chronos-2 V4 has an adapter and covariates per zone (`NEIGHBOUR_WEATHER` in `models/chronos2_tuned_v4.py`, on top of V3's `ZONE_CHOICES` in `models/chronos2_tuned.py`). Every model uses the same train/validation/test split (defined in `models/baseline.py`). Running a workflow with task `evaluate` scores the model on validation (or on `test`, once, at the end) and posts its parameters, split, runtime and MAE/RMSE/R² to `/settings/models`.

`model-workflow` (manual, `model_workflow/`) scores the naive baseline, XGBoost forecaster and Chronos-2 with the same code at 1, 2 and 7 days ahead, tracked in MLflow (attached to the Action run). It only reads data from the site, uploads nothing and releases no forecast, so `/settings/models`, `/mcp` and the release gate are not affected.

A model other than the baseline is only released if its latest validation MAE is at least as good as the baseline's (`models/report.py`), for each forecast day separately (see below). `/settings/live` compares every released forecast with the real price once it is published.

### Forecast horizon

Each release covers the 2 Swedish days after the last known price: after tomorrow's prices are published (about 13:00), the day after tomorrow (day 1) and the day after that (day 2). Both are forecast from the same prices, so day 2 is forecast two days ahead and is less accurate. Every model scores day 2 on validation as well, as `MAE_day2`, `RMSE_day2` and `R2_day2` (Chronos: also `interval_coverage_day2` and `interval_width_day2`). A day-2 forecast of day D is made from the prices up to the end of D-2, the same as a released one:

- Naive baseline: the same hour 48 h earlier, i.e. the last known day repeated.
- XGBoost forecaster: day 1's predictions stand in for the prices of the day before (recursive).
- Chronos-2: a 48-hour forecast from the same context. Its 80% interval is calibrated on the model's own day-2 errors (the 30 days up to D-2), so it is wider.
- Chronos-2 V4 (and V3): the same, with weather as forecast 96 h before (`*_96h` covariates) for day 2. Its 72 h-old weather (Open-Meteo `_previous_day3`, from runs made on the release day itself, some after the release) would put weather the release didn't have into the validation score. The 96 h-old weather (`_previous_day4`) comes from runs made the day before the release, like day 1's. The adapter was fine-tuned on 72 h-old weather only, so day 2 runs on slightly different inputs; `MAE_day2` shows what that costs. Day 2 is left out of the release (and of the score) if its 96 h-old weather is missing.

The release gate is applied per day: day 1 is released if `MAE` is at least as good as the baseline's, day 2 if `MAE_day2` is. A model without a `MAE_day2` on `/settings/models` (any run from before this change) releases day 1 only until its workflow is run with task `evaluate`. Every forecast hour is stored with `days_ahead` (1 or 2) in `forecasts`.

`forecast_prices` returns `last_forecast_hour`, `days` (per `days_ahead`: date, hours and validation MAE), `days_ahead` per hour, and a `warning` when the forecast includes day 2. A forecast has no hours after `last_forecast_hour`, and a request for more hours says so. The system prompt tells the chat to answer "how far ahead can you forecast?" with `last_forecast_hour` instead of a number of days, and to say day-2 prices are less accurate, with the validation errors. The day-summary tools add `days_ahead` and the same warning for a forecast day, the common answers add it to their source note, and the chat shows it under "We have price forecasts up to ...".

`/settings/live` keeps the newest forecast per model and hour, so once day 1 is released the next day, it replaces that hour's day-2 forecast: the live comparison shows day-1 accuracy. Day-2 accuracy is on `/settings/models` (`MAE_day2`).

## Schedule

GitHub's own schedule skips runs when GitHub is busy, so the Worker's cron (`worker/wrangler.toml`, `SCHEDULE` in `worker/src/index.js`) starts the workflows. Times are UTC:

- `answers` every hour at :00, so the chat's instant answers are for the current hour
- `ingest` every hour at :17; its last step answers the common questions (`answers` does the same after every forecast and news run)
- baseline, XGBoost, Chronos-2 and Chronos-2 V4 forecasts daily at 13:45, after tomorrow's prices are published (2 days each)
- news sentiment daily at 14:30, after the forecasts (also **Run now** on `/settings/sentiment`); shown on that page only

## MCP server and chat

`POST /mcp` is an MCP server (Streamable HTTP) with twelve tools: `get_prices(date)` for confirmed prices, `forecast_prices(hours, model)` for forecasts, `get_weather_forecast(date, hours)` for the SMHI forecast and `get_history(from, to, measures, group)` for past prices, weather and load with the mean, minimum and maximum computed in code.

Six more tools answer questions about one Swedish day from a summary computed once when its prices are released (`worker/src/summaries.js`): `get_average_price`, `get_max_price` and `get_min_price` (the latter two with the hour it occurs), `get_cheapest_window` (cheapest block of 1-8 consecutive hours), `get_cheapest_hours` (cheapest and most expensive hours, and hours below a price) and `compare_to_recent_days` (against the 7 and 30 days before). Confirmed prices are summarized by `/api/ingest` once all hours of a day have a price, forecasts by `/api/forecasts` when a model releases one. They use the confirmed prices when they exist and otherwise the forecast. To fill in the history after deploying, call `POST /api/summaries?from=YYYY-MM-DD&to=YYYY-MM-DD` (same token as ingest, at most 92 days per call).

`get_action_cost(action, date, start, kwh, minutes)` answers what everyday things cost: "how much does toasting bread at 7 cost?", "what does baking bread tomorrow cost?", "when is it cheapest to roast the Christmas ham?". It takes an action from a catalogue of 24 household actions with their typical kWh per use and run time (`worker/src/appliances.js`, stored in the D1 table `appliances` and seeded on first use; `POST /api/appliances` with the `INGEST_TOKEN` adds or changes actions without a deploy), multiplies the hourly prices (confirmed, or the released forecast) by the energy used in each clock hour, adds energy tax, grid fee and VAT, and returns the cost at the requested time, the cheapest and most expensive start that day and the saving. The page `/costs` shows every action for today or tomorrow in any zone, with a calculator and the December Christmas theme, from the same numbers (`GET /api/costs`).

By default it uses the released model with the lowest validation MAE. The chat on `/` answers with the same tools, using the model picked in the chat: NVIDIA Nemotron (`NVIDIA_MODEL` in `worker/wrangler.toml`, Chat Completions API) or one of the OpenAI models in OpenAI's free daily usage (`OPENAI_MODELS` in `worker/src/index.js`, Responses API). The voice button starts a voice session: it shows the words while you speak, sends the question after 1.5 s of silence, reads the answer aloud (speaking over it stops it) and listens again until you click it or say e.g. "end the session"; `POST /api/transcribe` turns it into text with OpenAI's `gpt-transcribe` (Whisper on Workers AI without `OPENAI_API_KEY` or when OpenAI fails); `GET /api/speak?text=` streams the spoken answers with OpenAI's `gpt-4o-mini-tts` voice (the browser's own voice without `OPENAI_API_KEY` or when OpenAI fails).

API keys are created with the `INGEST_TOKEN` and shown once. `-X DELETE` revokes a key, and a plain GET lists them:

```
curl -X POST "<SITE_URL>/api/keys?name=yoseph" -H "Authorization: Bearer <INGEST_TOKEN>"
claude mcp add --transport http electricity-advisor <SITE_URL>/mcp --header "Authorization: Bearer <API key>"
```


### Common questions

`pipeline/common_questions.json` lists the common questions (a question with `skip` is not answered yet). `python -m pipeline.answers` runs as the last step of `ingest` (so every hour) and in the `answers` workflow after every successful forecast and news run: it answers each question from the site's own data (`/api/hourly`, `/api/forecasts`, `/api/weather`, `/api/sentiment`) for the current hour and sends all answers to `POST /api/answers` (same token as ingest), which replaces the stored ones in one transaction in the `common_answers` table. If any step fails nothing is sent, so the previous answers stay. The MCP tool `get_common_answer(question_id)`, whose description lists the questions, returns the stored answer text and the data it was computed from; the chat calls it first when a question matches. `GET /api/answers` lists the stored answers. `python -m pipeline.answers --print` shows the answers without uploading. Choices made: "tonight" is 18:00 (or now) to 07:00, and between 00:00 and 07:00 the rest of that night, "tomorrow" in the charging question is 07:00 to midnight after that night, a car charge is 4 consecutive hours, "most expensive" covers the rest of today and tomorrow, and the "energy forecast" is the price outlook for every day the prices and forecast reach, with the SMHI weather for those days.

### Semantic pre-filter in the chat

Before the chat calls the model, `worker/src/prefilter.js` checks whether the question means the same as one of the common questions, and if so answers at once without the LLM. The question is normalized (lowercase, whitespace collapsed) and looked up in an in-memory exact-match cache (seeded with the example phrasings); otherwise it is embedded with Workers AI `@cf/baai/bge-m3` (the `AI` binding, 300 ms timeout) and compared by cosine similarity with every example vector in `worker/src/intent-vectors.json`, best score per question. It answers only if the best score is at least `SIMILARITY_THRESHOLD` (0.78) and leads the second-best question by `MARGIN` (0.02), both `[vars]` in `wrangler.toml` (also editable in the Cloudflare dashboard), and only if keyword guards agree: cheapest/billigast vs most expensive/dyrast, negations (not, inte, avoid, ...), numbers (another charge length), follow-ups ("and tomorrow?"), "why" questions, and the time references in the question (tonight/ikväll/inatt, tomorrow/imorgon, now/nu, today/idag; anything else such as yesterday or a weekday) must be ones that answer covers. Skipped questions and the `llm_anchors` (look-alike questions) always go to the LLM. Anything else, any error or a timeout goes to the LLM exactly as before; `PREFILTER = "off"` turns it off.

The instant answer is the question's template in `common_questions.json` for the question's language (English or Swedish; a question without a template in that language goes to the LLM). Placeholders are filled at request time: `{price_now}` from the current hour's price in D1, the others (`{cheapest_window}`, `{tonight_mean}`, `{answer}`, ...) from the answer `pipeline/answers.py` stored for the current hour. An answer from an earlier hour is never used; the Worker starts the `answers` workflow at :00 every hour, so only for the first few minutes of each hour do those questions go to the LLM. Under every answer the chat shows the similarity of the question to the closest common question and the threshold: "Used precomputed answer with similarity of question 0.93 (threshold 0.7) ..." when the pre-filter answered, or, when the model answered, the same numbers and why it wasn't answered from a precomputed answer (for example a guard, or an answer from the previous hour). The **Semantic pre-filter** tab of the MCP Layer page (`/settings/forecasts#semantic`, from `GET /api/prefilter?q=`) shows the settings and every common question with its phrasings and guards, and runs any question through the same steps as the chat: a chart of its similarity to each common question against the threshold, each step and guard, and the answer the chat would give. Every request also logs one JSON line (`prefilter`: query, best and second intent and score, path `cache`, `semantic` or `llm`, and why) for tuning and for finding new common questions (`npx wrangler tail`).

**Cross-encoder check.** bge-m3 measures topic, not meaning, so "when should I **not** charge tonight?" scores almost like "when should I charge tonight?". With the Worker secrets `CE_URL` and `CE_KEY` set, a cross-encoder (`joeddav/xlm-roberta-large-xnli`, ONNX, on Google Cloud Run; code in `ce_space/`) reads the question together with the closest common question instead of the threshold and margin deciding: the best common question counts if its similarity is at least 0.70; its precomputed answer is used only if the cross-encoder finds the same meaning (entailment ≥ 0.95) and the keyword guards agree; if it finds the opposite (contradiction ≥ 0.8), the hand-made opposite in `LINKS` (`prefilter.js`) answers, if its time, number, why and follow-up guards agree; anything else goes to the LLM. Exact matches skip the call. The embedding and the call share one budget, `PREFILTER_BUDGET_MS` (800 ms); a timeout or any error of the cross-encoder sends the question to the LLM. Without the two secrets the rules above decide alone, so removing them turns it off. On 654 labelled questions it cut the wrong instant answers from 21 to 2 (dev), 7 to 1 (held-out) and 0 to 0 (fresh), at about +0.2 s per question on average ([docs/cross-encoder-results.md](docs/cross-encoder-results.md)). The `ce-deploy` workflow redeploys it when `ce_space/` changes on `main` (a new version with no traffic, a smoke test, then the switch), and the eval suite covers it with the cross-encoder's recorded scores (category `cross_encoder`). The model is MIT, but its training data (XNLI) is for non-commercial use only; see `ce_space/README.md`.

The example vectors are built by `python -m pipeline.embed_intents` (Cloudflare REST API, needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` with the Workers AI permission). The `deploy` workflow runs it before every deploy, so a change to `common_questions.json` is embedded and deployed; it skips the API calls when the committed file is up to date. The file holds a hash of the examples, and the Worker ignores vectors that don't match its `common_questions.json`. Tests: `cd worker && node --test test/*.test.mjs` (Workers AI and D1 mocked). Calibration with real embeddings: `cd worker && node scripts/calibrate.mjs` on the 69 labelled questions in `worker/test/calibration.json`; it prints the scores per question and recommends the threshold and margin with no wrong instant answers that answers the most questions at once.

### Uncertainty estimation

The Chronos models (`Chronos-2` and `Chronos-2 V3`) give every forecast hour a range, `low` to `high`, that the real price should land inside 8 times out of 10 (an 80% interval). Chronos-2 is trained with a quantile loss, so its 10% and 90% quantiles already are such a range (quantile regression); `forecast_quantiles` in `models/chronos2.py` asks for them next to the median, which stays the point forecast, so MAE and the released prices are unchanged. Quantile regression gives no guarantee that the range is right, and on validation it was too narrow (Chronos-2 V3: the real price was inside only 71% of the hours). So `calibrate` corrects it with conformalized quantile regression (CQR): for each day D, the model also forecasts the `CAL_DAYS` (30) days before D, whose prices are known when D is forecast; every hour's score is how far the real price was outside the raw range (negative when inside); the offset is the score that 80% of those hours stay under (with the finite-sample correction), and D's range becomes [10% − offset, 90% + offset]. The window rolls with the day, so the correction follows changes in how volatile prices are.

On validation (2025-10-03 to 2026-02-15, [run](https://github.com/Yoosseph/electricity-advisor/actions/runs/45211369653)), calibration brings both models to the target at the cost of a slightly wider range:

| Model | Coverage before | Coverage after | Width before (SEK/kWh) | Width after (SEK/kWh) | Mean offset |
|---|---|---|---|---|---|
| Chronos-2 | 76.2% | 79.5% | 0.575 | 0.625 | 0.025 |
| Chronos-2 V3 | 71.0% | 79.6% | 0.452 | 0.512 | 0.030 |

Chronos-2 V3 keeps the narrower range of the two after calibration as well as the lower MAE.

Each evaluation run reports `raw_interval_coverage` and `raw_interval_width` (Chronos' own range), `interval_coverage` and `interval_width` (calibrated) and `interval_offset` (mean offset). Each daily release (`--forecast`) sends `low` and `high` with the forecast to `POST /api/forecasts`; they are stored in the `low` and `high` columns of `forecasts` (added to an existing table on the first such release, NULL for the other models). `forecast_prices` returns them for every hour, with a line saying what they mean, and the chat's system prompt tells the model to give the range with a forecast price ("0.8512 SEK/kWh, likely between 0.6034 and 1.1021", with prices exactly as returned) and to say a difference is uncertain when the ranges of two times overlap. `GET /api/live` includes them for the live check. The **Uncertainty Estimation** tab of the MCP Layer page (`/settings/forecasts#uncertainty`) shows the coverage and width before and after calibration for every run, the served forecast with its range, how often the released ranges held the real price so far, and the raw `forecast_prices` result.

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
npx wrangler secret put OPENAI_API_KEY              # optional, for the OpenAI models in the chat and voice transcription (platform.openai.com)
npx wrangler secret put CE_URL                      # optional, with CE_KEY: the cross-encoder check (ce_space/README.md)
npx wrangler secret put CE_KEY
npx wrangler deploy                                 # prints the site URL
```


In GitHub, add the repository secrets `ENTSOE_API_KEY`, `SITE_URL` (the URL from deploy), `INGEST_TOKEN` (same value as above), `NVIDIA_API_KEY` (for `model-news`), and `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (for `deploy`, see `.github/workflows/deploy.yml`). Then run the `ingest` workflow once manually with start `2022-11-01` to backfill (for a new zone: first `python -m pipeline.check_stations --zone SE4` locally, then the `ingest` workflow with zone `SE4` and start `2022-11-01`, which also stores its price summaries, then each model workflow with task `evaluate` and zone `SE4`). The weather covariates are backfilled with `python -m pipeline.build --covariates-only --start 2022-10-31` (add `--zone SE4` for one zone; with `SITE_URL` and `INGEST_TOKEN` set); after that every ingest run keeps them up to date. The 96 h-old ones (`*_96h`, for day 2 of Chronos-2 V4) start on 2024-02-22; a database from before them needs `--start 2024-02-22` once.

Local test of the site: in `worker/`, put `INGEST_TOKEN=<anything>` in `.dev.vars`, run `npx wrangler d1 execute electricity-advisor --local --file schema.sql` and `npx wrangler dev`, then run the pipeline and models with `SITE_URL=http://localhost:8787` and that token.

Local run without the site: `pip install -r pipeline/requirements.txt`, then `python -m pipeline.build --start 2026-10-01 --csv data.csv` (needs `ENTSOE_API_KEY`).

Training data: `pd.read_csv("<SITE_URL>/api/hourly?from=2022-11-01&format=csv")`.

A non-technical, step-by-step version of this setup is in [businesshandoff.md](businesshandoff.md); notes for developers are in [agentichandoff.md](agentichandoff.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Third-party parts keep their own terms:

- **Chronos-2** ([amazon/chronos-2](https://huggingface.co/amazon/chronos-2)) is Apache 2.0; the LoRA adapters in `models/weights/` are fine-tuned from it.
- **The cross-encoder** ([joeddav/xlm-roberta-large-xnli](https://huggingface.co/joeddav/xlm-roberta-large-xnli)) is MIT, but its training data (XNLI) is for non-commercial use only; see `ce_space/README.md`.
- **Data** comes from [elprisetjustnu.se](https://www.elprisetjustnu.se), [ENTSO-E Transparency](https://transparency.entsoe.eu), [SMHI](https://www.smhi.se/data) and [Open-Meteo](https://open-meteo.com), and the places in `evidence/config/zones.json` from [boio.se](https://boio.se/el/elomrade), Svenska kraftnät and SCB. Check each source's terms before you redistribute their data.
