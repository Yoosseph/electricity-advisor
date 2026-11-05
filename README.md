# Smart Electricity Price Advisor – Explanation of Every Component

This document explains every section of the architecture diagram, starting at the bottom with the data sources and working up to the user. For each component, it describes what it does, why it is needed, and how it interacts with the others.

## 1. External Data Sources Layer

This layer provides the information the system needs: electricity prices, electricity market information, and weather data.

### elprisetjustnu.se

Provides actual electricity prices in Sweden for the four electricity zones: SE1, SE2, SE3, and SE4.

We use this API to retrieve confirmed quarter-hour electricity prices. This allows us to display published prices and compare our model's predictions against actual prices.

**Example:** The API reports that electricity in SE3 costs 40 öre/kWh at 14:00.

### ENTSO-E Transparency

Provides information about the European electricity market, including electricity prices, electricity demand forecasts, and wind power generation forecasts.

We use this information to help the machine learning model learn relationships between electricity prices, supply, and demand.

**Example:** A forecast of high wind power generation could help the model anticipate lower prices, although this outcome is not guaranteed.

### SMHI / Open-Meteo

Provides weather data and forecasts, such as temperature and wind speed.

Weather influences electricity supply and demand. Cold temperatures can increase heating demand, while stronger winds can increase wind power generation.

**Example:** If the forecast predicts very cold weather tomorrow, the model can use that information when estimating future electricity prices.

**Connection:** All three external sources feed data to the scheduled ingestion pipeline.

---

## 2. Daily Training & Release Pipeline (GitHub Actions)

This layer keeps the data and forecasting model up to date. GitHub Actions can run the steps automatically on a schedule instead of requiring someone to download data and retrain the model manually.

### Fetch

Downloads new electricity prices, weather information, and energy forecasts from the external APIs.

**Example:** A scheduled Python script requests the latest published electricity prices and available demand and wind forecasts.

**Next step:** Sends the downloaded data to validation.

### Validate

Checks that the incoming data is correct and complete before it is used.

A normal day contains 96 quarter-hour intervals; days when daylight saving time changes can have 92 or 100. Validation also checks for missing values, duplicated timestamps, unexpected gaps, and required fields.

If a batch is invalid, it should be rejected or quarantined rather than replacing the working data.

**Next step:** Valid data is stored. It can also be used to build a new training candidate.

### Retrain Candidate

Trains a new version of the machine learning model using an updated historical dataset.

**Example:** If the current model was trained through September, the new candidate can include observations from October.

The model is called a *candidate* because it has not yet been approved to replace the current version.

Retraining does **not** have to happen every day. A weekly schedule may be sufficient even when prices are fetched daily.

**Next step:** The candidate is evaluated by the Gate.

### Gate

Tests whether the candidate performs well enough to be released.

It compares the candidate against the currently deployed model and simple baseline methods, using predefined evaluation data and metrics. If the candidate fails the criteria, the existing approved model stays active.

**Purpose:** Prevents a newly trained but worse model from automatically replacing a better one.

### Release

Publishes an approved model artifact and its metadata so the running application can use it.

The released information can include the model version, training data range, evaluation metrics, and code commit identifier.

If the candidate fails the Gate, no new model is released. Valid incoming electricity data is still kept and remains usable.

### Baselines (note connected to Gate)

Baselines are simple prediction methods used to determine whether the machine learning model adds value.

- **Same quarter yesterday:** Predict that a future quarter-hour will have the same price as the matching quarter-hour on the previous day.
- **Same quarter last week:** Predict that it will have the same price as the matching quarter-hour one week earlier.

If the proposed model cannot outperform these simple methods reliably, its extra complexity may not be justified.

---

## 3. Data Storage Layer

This layer stores the information collected and validated by the pipeline.

### Validated Daily Price Data

Stores confirmed electricity prices that have passed validation.

When a user asks about prices for a period that has already been published, the application retrieves those prices from this storage rather than using machine learning.

**Example:** The user asks for the cheapest period to charge a car tonight. If tonight's prices are published, the system can calculate the answer from confirmed data.

### Historical Price & Feature Store

Stores historical electricity prices and model-related features such as weather, wind forecasts, demand forecasts, and time information.

The training pipeline uses these records to train and evaluate models. The Forecasting Service also retrieves the historical values needed to construct features for new predictions.

**Example:** The model can learn from the historical relationship between weekends, wind generation, demand, and electricity prices.

**Difference:** Validated Daily Price Data primarily supports confirmed-price lookups; the Historical Price & Feature Store primarily supports training and inference. They can be separate tables in a single SQLite or PostgreSQL database for a course project.

---

## 4. Forecasting Service Layer

This layer estimates electricity prices for periods whose prices have not yet been published.

### Feature Builder

Transforms raw data into the numerical inputs expected by the model.

It can construct calendar features, historical-price lags, wind forecasts, demand forecasts, and weather features. These must use only information that would have been available at prediction time, to avoid data leakage.

**Example:** A future prediction might use the quarter-hour of the day, day of week, previously published prices, and current demand and wind forecasts.

### Model

The machine learning model predicts future electricity prices from the prepared features.

The algorithm is **not finalized**. Possible choices include LightGBM, XGBoost, or another forecasting method. We therefore label the component simply **Model**.

**Example:** The model estimates that electricity will cost 35 öre/kWh tomorrow at 18:00. This is a *forecast*, not a confirmed price.

Ideally, predictions should also include an uncertainty estimate or prediction interval.

### Model Registry + Manifest

Stores approved model artifacts and their metadata: version number, training data range, evaluation results, and associated code version.

The running forecasting service loads the approved model from here, and the Release step publishes new approved versions here.

**Example:** If a new deployed model causes problems, the registry allows the application to return to a previous approved version.

**Important arrow correction:** The running model **loads from** the Model Registry. Predictions do not normally flow from the model *into* the registry.

---

## 5. MCP Tool Layer

MCP (Model Context Protocol) lets the AI assistant call tools that retrieve data or perform calculations. The language model does not invent electricity prices or perform cost calculations from memory; deterministic tools provide the numbers.

### `get_prices(zone, date)`

Retrieves confirmed electricity prices for a given zone and date.

**Example:** The user asks for tomorrow's prices in SE3. If the market has already published them, the tool reads the confirmed prices from storage.

### `forecast_prices(zone, horizon)`

Calls the Forecasting Service to generate price predictions for periods beyond the confirmed-price horizon.

**Example:** The user asks about electricity prices three days from now. This tool returns predictions, ideally with uncertainty intervals and a model version.

### `cheapest_window(zone, duration, deadline, power_kw)`

Finds the least expensive feasible period for a flexible electricity-consuming activity.

**Example:** A user needs four hours of car charging before 07:00. The tool evaluates possible charging periods and chooses the cheapest one using confirmed prices, forecasts, or a clearly identified combination.

For a real charging request, the calculation should account for the required energy, charging power, available time, and whether charging can be interrupted.

### `plan_cost(plan)`

Calculates the cost of a proposed electricity usage plan.

**Example:** Charging 20 kWh at 50 öre/kWh costs 10 SEK in electricity spot charges, before other applicable charges.

The tool can include configurable VAT, electricity tax, and grid charges when relevant. Its calculations should be explicit and reproducible.

### `compare_plans(a, b)`

Compares two usage plans and calculates the difference in cost.

**Example:** Charging at 18:00 costs 35 SEK while charging at 02:00 costs 12 SEK. The second plan saves 23 SEK under the assumed prices and fees.

### Why five tools?

They divide the work into reusable responsibilities:

- `get_prices`: confirmed-price retrieval.
- `forecast_prices`: forecasting.
- `cheapest_window`: schedule optimization.
- `plan_cost`: cost calculation.
- `compare_plans`: comparison of alternatives.

The assistant chooses the tools appropriate to a user's question.

---

## 6. Assistant Application Layer

This layer interprets questions, coordinates MCP tools, and checks responses before showing them to users.

### LLM Orchestrator

The language model interprets the user's request and decides which tools to call and with what arguments.

**Example:** If the user asks, "When should I charge my car tomorrow?", the orchestrator may call `get_prices()` and then `cheapest_window()`. If prices have not yet been published, it may also call `forecast_prices()`.

After receiving tool results, it prepares a plain-language explanation.

**Important:** It should not invent electricity prices, schedules, or costs that contradict the tool outputs.

### Response Checker

Checks that the answer agrees with returned tool results.

**Example:** If a tool finds that the cheapest charging window is 02:00–06:00 and the cost is 15 SEK, the checker should catch an answer that incorrectly says 03:00–07:00 or 10 SEK.

It should also verify that confirmed and predicted prices are labeled correctly and that numerical claims are supported by the tool results.

### Output Labels (note connected to Assistant Application)

- **Confirmed prices:** Prices already published by the electricity market.
- **Forecast prices:** Estimates generated by the model.
- **Uncertainty shown:** Information about how uncertain forecasts are, such as a prediction interval.

**Purpose:** Prevent the user from confusing a model estimate with a known market price.

---

## 7. Web / Chat UI Layer

### Web / Chat UI

This is the website or chat interface the user sees.

It lets users type questions such as "When is electricity cheapest tomorrow?" or "How much could I save by charging at night?"

The UI sends questions to the Assistant Application, receives checked responses, and displays the recommendations. It could also display a price chart with highlighted charging windows.

---

## 8. User Layer

### User (Swedish Household)

The target user is a household in Sweden that wants to reduce electricity costs, possibly by scheduling flexible loads such as EV charging or household appliances.

The user does not need to understand machine learning or electricity markets. They simply ask the assistant practical questions.

### User Questions (note connected to Web / Chat UI)

- **"When should I charge 30 kWh before 07:00?"** Requires prices, feasibility constraints, and optimization.
- **"How much did shifting laundry save?"** Requires historical prices and a comparison of two plans.
- **"Is this weekend likely to be cheap?"** Requires confirmed prices where available and predictions for unpublished periods.

---

## 9. End-to-End Example: Charging an Electric Car

A user asks:

> "When should I charge my electric car tomorrow? I need 30 kWh before 07:00."

1. **Web / Chat UI:** Receives the question and forwards it to the Assistant Application.
2. **LLM Orchestrator:** Identifies the requested energy, deadline, and electricity zone. The charging power must also be known to determine a feasible schedule.
3. **Price retrieval:** Calls `get_prices()` for confirmed prices. If some required periods are unpublished, it can also call `forecast_prices()`.
4. **Forecasting Service:** The Feature Builder prepares inputs, and the approved Model predicts missing prices.
5. **Optimization:** `cheapest_window()` evaluates feasible charging periods using confirmed and/or predicted prices.
6. **Cost calculation:** `plan_cost()` calculates the selected plan's estimated cost. `compare_plans()` can calculate savings relative to a different schedule.
7. **LLM Orchestrator:** Writes an explanation using the calculated results.
8. **Response Checker:** Verifies stated times, prices, costs, and whether prices are confirmed or forecast.
9. **Web / Chat UI:** Displays the recommendation to the user.

**Illustrative response:**

> "Based on current forecasts, charging between 02:00 and 06:00 is estimated to cost 18 SEK, compared with 42 SEK if you start at 18:00."

*All prices, times, and savings in this example are hypothetical.*

---

## 10. Corrections Recommended for the Architecture Diagram

The diagram communicates the overall idea, but several arrows or omissions should be fixed before presenting it as a precise technical design.

| Issue in the diagram | Recommended correction |
|---|---|
| The arrow to the Forecasting Service seems to originate from `compare_plans()`. | Draw the call from `forecast_prices()` to the Forecasting Service. |
| The Model points toward the Model Registry as if the running model populates it. | Show the Model loading the approved artifact **from** the registry; Release updates the registry. |
| The Gate appears responsible for writing historical data. | Validated data should be stored after Validate, independently of whether the new model passes the Gate. |
| Some MCP tools are connected to storage without clear semantics. | `get_prices()` reads confirmed prices; `forecast_prices()` requests model predictions; optimization/cost tools consume price curves and configuration. |
| All automatic work appears in one pipeline. | Add a **separate code pipeline** for tests, building, deployment, and verification. |

### Final distinction

There are two separate processes:

1. **Data and model maintenance:** Automated jobs fetch new information, validate it, store it, train candidates, evaluate them, and release approved model versions.
2. **User-facing inference and planning:** The assistant receives questions, calls MCP tools, retrieves confirmed prices or forecasts, calculates recommendations, checks the result, and answers the user.

The GitHub Actions data pipeline does **not** need to run every time someone asks a question. The running application uses the latest validated data and approved model.

---

## Live data pipeline and dashboard

The KNIME workflow `XGboost 1.knwf` is converted to Python in `pipeline/`. A GitHub Actions job (`.github/workflows/ingest.yml`), started every hour by the Worker's cron, runs it and uploads the result to a Cloudflare Worker (`worker/`) that stores it in D1 and serves a dashboard and an API.

- `pipeline/sources.py`: fetches elprisetjustnu.se (SE3 prices), ENTSO-E (day-ahead load forecast) and SMHI (weather).
- `pipeline/build.py`: one row per UTC hour, same columns as the KNIME `data.csv` plus `time_utc`. Missing values stay empty instead of dropping the hour.
- `worker/src/index.js`: dashboard at `/`, CSV view at `/data`, API docs at `/docs`, `GET /api/hourly?from=YYYY-MM-DD&to=YYYY-MM-DD&format=csv|json&resolution=day` (`resolution=day` gives daily averages), `GET /api/latest`, and `POST /api/ingest` for the pipeline.

Fixes compared with the KNIME output: no hours lost in joins, timestamps carry a UTC offset (no duplicates on DST days), SMHI `latest-months` is included so recent weather is present, cloud code 113 is set to 100, and sunshine/radiation are labelled with the hour they cover.

### Setup

```bash
cd worker
npx wrangler login
npx wrangler d1 create electricity-advisor          # paste the database_id into wrangler.toml
npx wrangler d1 execute electricity-advisor --remote --file schema.sql
npx wrangler secret put INGEST_TOKEN                # any long random string
npx wrangler secret put GITHUB_TOKEN                # lets the Worker's cron start the GitHub workflows, see below
npx wrangler secret put NVIDIA_API_KEY              # optional, for /chat: a free key from build.nvidia.com
npx wrangler deploy                                 # prints the site URL
```

In GitHub, add the repository secrets `ENTSOE_API_KEY`, `SITE_URL` (the URL from deploy) and `INGEST_TOKEN` (same value as above). Then run the `ingest` workflow manually with start `2022-11-01` once to backfill. After that it runs every hour.

GitHub's own schedule skips runs when GitHub is busy, so the Worker's Cron Triggers (`worker/wrangler.toml`, `SCHEDULE` in `worker/src/index.js`) start the workflows instead: `ingest` every hour, the baseline forecast every 3 hours, and the XGBoost and Chronos forecasts daily after tomorrow's prices are published. `GITHUB_TOKEN` is a fine-grained GitHub token for this repository only, with the permission Actions: Read and write.

Local run without the site: `pip install -r pipeline/requirements.txt` and `python -m pipeline.build --start 2026-10-01 --csv data.csv` (needs `ENTSOE_API_KEY`).

Training data: `pd.read_csv("<SITE_URL>/api/hourly?from=2022-11-01&format=csv")`.

### Models and results

| Workflow | Script | Model | Forecast |
|---|---|---|---|
| `model-baseline` | `models/baseline.py` | price at the same hour 24 h earlier | every 3 hours |
| `model-xgboost` | `models/xgboost_hourly_price.py` | `XGBoost`: weather, demand, calendar and lagged prices (evaluation only, same-hour weather is not known in advance); `XGBoost forecaster`: calendar and lagged prices only | daily, retrained on all data |
| `model-chronos` | `models/chronos2.py` | Chronos-2 (Zakariya), pretrained, zero-shot on the price history | daily |

Run a workflow from the Actions tab with Run workflow: task `evaluate` scores the model on the same validation period for every model (or `test` with the split option, once, at the end) and posts the parameters, split, runtime and MAE/RMSE/R² to `/models` through `models/report.py`. The Live comparison page (`/live`) puts every released forecast next to the real price once it is published, and scores the models by error, closest hours and best days. After pulling this, run `npx wrangler d1 execute electricity-advisor --remote --file schema.sql` in `worker/` once to create the `model_runs` table.

### MCP server and forecasts

`POST /mcp` on the site is an MCP server (Streamable HTTP) for LLMs with the tools `get_prices(date)` and `forecast_prices(hours, model)`. Each model's workflow releases a forecast for the 24 hours after the last known price. A model other than the baseline is only released if its latest validation MAE is at least as good as the baseline's (`models/report.py`), and `forecast_prices` defaults to the released model with the lowest validation MAE.

`/chat` is a chat page where an NVIDIA Nemotron model (`NVIDIA_MODEL` in `worker/wrangler.toml`) answers with the same tools.

Keys are made with the INGEST_TOKEN and shown once; `-X DELETE` revokes one and a plain GET lists them:

```
curl -X POST "<SITE_URL>/api/keys?name=yoseph" -H "Authorization: Bearer <INGEST_TOKEN>"
claude mcp add --transport http electricity-advisor <SITE_URL>/mcp --header "Authorization: Bearer <API key>"
```

After pulling this, run `npx wrangler d1 execute electricity-advisor --remote --file schema.sql` in `worker/` once more to create the `forecasts` and `api_keys` tables.
