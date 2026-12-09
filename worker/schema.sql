-- Bidding zones (pipeline/bidding_zones.json): these tables are SE3's, the default zone. Every other covered zone has its
-- own copy of hourly, forecasts, weather_forecast and price_summaries with the zone as suffix
-- (hourly_se4, forecasts_se4, ...), created by the Worker on the zone's first request (worker/src/zones.js), so they need
-- no migration. model_runs, api_keys and sentiment_runs are shared (each model run's JSON has its zone; none = SE3).
-- weather_covariates_se4 too, with SE4's covariate cities as columns, created on its first upload.

-- One row per hour. time_utc is the start of the hour; Time is the same hour in Swedish time.
CREATE TABLE IF NOT EXISTS hourly (
  time_utc         TEXT PRIMARY KEY,
  "Time"           TEXT NOT NULL,
  "SEK_per_kWh"    REAL,
  "Temperature"    REAL,
  "Wind Speed"     REAL,
  "Cloud Coverage" REAL,
  "Demand_MW"      REAL,
  "Radiation"      REAL,
  "Sunshine"       REAL,
  updated_at       TEXT NOT NULL
);

-- One row per model evaluation run (sent by models/report.py). run holds the JSON:
-- model, params, split, evaluated_on, metrics, runtime_s, commit, run_url.
CREATE TABLE IF NOT EXISTS model_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  run        TEXT NOT NULL
);

-- Newest released forecast per model and hour (sent by models/report.py, served by /mcp). low and high: the calibrated
-- 80% interval (Chronos models only, NULL otherwise). days_ahead: 1 for the day after the last known price when it was
-- released, 2 for the day after that (less accurate). The worker adds these to an older table on the next release.
CREATE TABLE IF NOT EXISTS forecasts (
  model         TEXT NOT NULL,
  time_utc      TEXT NOT NULL,
  "SEK_per_kWh" REAL NOT NULL,
  low           REAL,
  high          REAL,
  days_ahead    INTEGER,
  version       TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (model, time_utc)
);

-- API keys for /mcp. Only the SHA-256 hash of each key is stored.
CREATE TABLE IF NOT EXISTS api_keys (
  name       TEXT PRIMARY KEY,
  key_hash   TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

-- Latest SMHI weather forecast (sent by pipeline/build.py every hour, served by /api/weather, /forecasts and /mcp).
-- Kept apart from hourly, whose weather columns are observations. Hours from the newest forecast's first hour on are
-- replaced by each upload; past hours keep the last forecast made for them, for 30 days. The worker also creates
-- this table on the first upload, so an existing database needs no migration.
CREATE TABLE IF NOT EXISTS weather_forecast (
  time_utc         TEXT PRIMARY KEY,
  "Time"           TEXT NOT NULL,
  "Temperature"    REAL,
  "Wind Speed"     REAL,
  "Cloud Coverage" REAL,
  reference_time   TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

-- Weather covariates of Chronos-2 V3 (sent by pipeline/build.py every hour, served by /api/covariates and read
-- by models/chronos2_tuned.py). Each hour as forecast 72 h before (Open-Meteo), and as forecast 96 h before (*_96h,
-- for day 2 of the price forecast), so stored values never change; kept forever for training. The worker also creates
-- this table on the first upload and adds the *_96h columns to an older one, so an existing database needs no migration.
CREATE TABLE IF NOT EXISTS weather_covariates (
  time_utc                     TEXT PRIMARY KEY,
  "temperature_2m_sthlm"       REAL,
  "temperature_2m_sthlm_96h"   REAL,
  "temperature_2m_gbg"         REAL,
  "temperature_2m_gbg_96h"     REAL,
  "temperature_2m_orebro"      REAL,
  "temperature_2m_orebro_96h"  REAL,
  "wind_speed_100m_sthlm"      REAL,
  "wind_speed_100m_sthlm_96h"  REAL,
  "wind_speed_100m_gbg"        REAL,
  "wind_speed_100m_gbg_96h"    REAL,
  "wind_speed_100m_orebro"     REAL,
  "wind_speed_100m_orebro_96h" REAL,
  updated_at                   TEXT NOT NULL
);

-- Price summaries per Swedish day, computed once when prices are released (worker/src/summaries.js) and served by the
-- get_average_price, get_max_price, get_min_price, get_cheapest_window, get_cheapest_hours and compare_to_recent_days
-- MCP tools. kind is "confirmed"
-- (model "") or "forecast" (one row per model). summary holds the JSON: hours, mean, min, max, every hour ranked by
-- price, the cheapest windows of 1-8 hours and the comparison with the 7 and 30 days before. The worker also creates
-- this table on first use, so an existing database needs no migration.
CREATE TABLE IF NOT EXISTS price_summaries (
  kind       TEXT NOT NULL,
  model      TEXT NOT NULL,
  date       TEXT NOT NULL,
  summary    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, model, date)
);

-- One row per news sentiment run, all kept (sent by models/news_sentiment.py, shown on /settings/sentiment; not used by the chat
-- or /mcp). run holds the JSON: query, headlines with their scores, prompt, reply,
-- score, shift, base_model. The worker also creates this table on the first upload, so an existing database needs no migration.
CREATE TABLE IF NOT EXISTS sentiment_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  run        TEXT NOT NULL
);

-- Answers to the common questions in pipeline/common_questions.json (sent by pipeline/answers.py every hour, served by the
-- get_common_answer MCP tool and GET /api/answers). One row per question; every upload replaces all of them in one
-- transaction, so a failed run keeps the previous answers. answer is the text, data the JSON it was computed from, hour the
-- UTC hour "now" referred to. The worker also creates this table on the first upload, so an existing database needs no migration.
CREATE TABLE IF NOT EXISTS common_answers (
  id          TEXT PRIMARY KEY,
  question    TEXT NOT NULL,
  answer      TEXT NOT NULL,
  data        TEXT,
  hour        TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- What everyday actions at home use (worker/src/appliances.js): toasting bread, baking bread, the sauna, charging the car,
-- the Christmas ham, ... One row per action: kwh for one use, minutes it draws power, and the hours of the day it may
-- run in (earliest-latest, or any hour when flexible, also across midnight). Served by the get_action_cost MCP tool, the
-- chat, GET /api/costs and the /costs page. The worker creates this table and adds the built-in actions on first use
-- (INSERT OR IGNORE, so changed rows are kept); POST /api/appliances adds or replaces actions without a deploy.
CREATE TABLE IF NOT EXISTS appliances (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  name_sv    TEXT,
  kwh        REAL NOT NULL,
  minutes    INTEGER NOT NULL,
  earliest   INTEGER,
  latest     INTEGER,
  flexible   INTEGER NOT NULL DEFAULT 0,
  category   TEXT NOT NULL,
  christmas  INTEGER NOT NULL DEFAULT 0,
  note       TEXT,
  updated_at TEXT NOT NULL
);
