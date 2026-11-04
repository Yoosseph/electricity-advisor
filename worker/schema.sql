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
