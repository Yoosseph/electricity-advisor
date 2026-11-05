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

-- Newest released forecast per model and hour (sent by models/report.py, served by /mcp).
CREATE TABLE IF NOT EXISTS forecasts (
  model         TEXT NOT NULL,
  time_utc      TEXT NOT NULL,
  "SEK_per_kWh" REAL NOT NULL,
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
