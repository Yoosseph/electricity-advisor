// Bidding zones the site covers (pipeline/bidding_zones.json, shared with the pipeline and the models).
// SE3, the default, keeps the original tables (hourly, forecasts, ...). Every other zone has its own copy of the
// per-zone tables with the zone as suffix (hourly_se4, forecasts_se4, ...), so adding a zone never migrates SE3's data,
// and a zone can be removed with DROP TABLE. Those tables are created on the zone's first request (ensureZone).
// Per zone: hourly, forecasts, weather_forecast and price_summaries. Shared by all zones: model_runs
// (each run's JSON has a zone; runs without one are SE3), api_keys and sentiment_runs. weather_covariates(_se4) is per
// zone too, but created on the zone's first covariate upload, since its columns are the zone's covariate cities.
import BZ from "../../pipeline/bidding_zones.json";

export const DEFAULT_ZONE = BZ.default;
export const ZONE_IDS = Object.keys(BZ.zones);
export const ZONE_INFO = BZ.zones;

// "SE4" from a query parameter or tool argument (any case); empty means the default. Anything else is a 400.
export function zoneOf(value) {
  const zone = String(value || DEFAULT_ZONE).trim().toUpperCase();
  if (!ZONE_IDS.includes(zone)) {
    const e = new Error(`zone must be one of ${ZONE_IDS.join(", ")}`);
    e.status = 400;
    throw e;
  }
  return zone;
}

// The table of `name` for a zone. Only zones from ZONE_IDS reach this (zoneOf), so the name is safe to put in SQL.
export const table = (name, zone = DEFAULT_ZONE) => (zone === DEFAULT_ZONE ? name : `${name}_${zone.toLowerCase()}`);

// The zone of a model run (stored before zones existed: SE3).
export const runZone = (run) => run?.zone || DEFAULT_ZONE;

// Same columns as the SE3 tables in schema.sql.
const SCHEMA = (z) => [
  `CREATE TABLE IF NOT EXISTS ${table("hourly", z)} (time_utc TEXT PRIMARY KEY, "Time" TEXT NOT NULL, "SEK_per_kWh" REAL, ` +
    `"Temperature" REAL, "Wind Speed" REAL, "Cloud Coverage" REAL, "Demand_MW" REAL, "Radiation" REAL, "Sunshine" REAL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${table("forecasts", z)} (model TEXT NOT NULL, time_utc TEXT NOT NULL, "SEK_per_kWh" REAL NOT NULL, ` +
    `low REAL, high REAL, days_ahead INTEGER, version TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (model, time_utc))`,
  `CREATE TABLE IF NOT EXISTS ${table("weather_forecast", z)} (time_utc TEXT PRIMARY KEY, "Time" TEXT NOT NULL, "Temperature" REAL, ` +
    `"Wind Speed" REAL, "Cloud Coverage" REAL, reference_time TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${table("price_summaries", z)} (kind TEXT NOT NULL, model TEXT NOT NULL, date TEXT NOT NULL, ` +
    `summary TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (kind, model, date))`,
];

// Creates a zone's tables once per Worker instance (SE3's come from schema.sql and the existing upload paths).
const ready = new Set();
export async function ensureZone(env, zone) {
  if (zone === DEFAULT_ZONE || ready.has(zone)) return;
  await env.DB.batch(SCHEMA(zone).map((sql) => env.DB.prepare(sql)));
  ready.add(zone);
}

// Where each weather value of a zone comes from, for the tools and pages.
export function stationName(zone, column) {
  const s = ZONE_INFO[zone].stations[column];
  return `${s.name} (SMHI station ${s.station})`;
}
