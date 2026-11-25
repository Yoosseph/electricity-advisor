// Unit tests of the price tools (src/mcp.js) with a mocked D1. Run with: cd worker && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// mcp.js imports JSON files the Worker bundler handles; Node needs the json import attribute for them.
register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s, c, next) { const r = await next(s, c); return r.url.endsWith('.json') ? { ...r, importAttributes: { type: 'json' } } : r; }"));
const { callTool } = await import("../src/mcp.js");

// A tiny D1 stand-in: each SQL statement is matched by a substring and answered with rows, or a function of the bound values.
function fakeDb(answers) {
  return {
    prepare(sql) {
      const key = Object.keys(answers).find((k) => sql.includes(k));
      let args = [];
      const rows = () => (typeof answers[key] === "function" ? answers[key](...args) : answers[key] ?? []);
      const statement = {
        bind: (...values) => { args = values; return statement; },
        first: async (column) => { const row = rows()[0] ?? null; return column ? row?.[column] ?? null : row; },
        all: async () => ({ results: rows() }),
      };
      return statement;
    },
  };
}

// Prices are published up to 2026-11-26 23:00 Swedish time; the forecast covers 2026-11-27.
const hours = Array.from({ length: 24 }, (_, i) => new Date(Date.parse("2026-11-26T23:00:00Z") + i * 36e5).toISOString().slice(0, 19) + "Z");
const forecast = (model, ranged) => hours.map((time_utc) => ({ model, time_utc, SEK_per_kWh: 2.123, days_ahead: 1, version: "x",
  created_at: "2026-11-25T14:00:00Z", ...(ranged ? { low: 1.8, high: 2.5 } : { low: null, high: null }) }));
const runs = (mae) => Object.entries(mae).map(([model, MAE]) => ({ run: JSON.stringify({ model, evaluated_on: "val", metrics: { MAE } }) }));
const db = (models, mae) => fakeDb({
  'SELECT "Time", "SEK_per_kWh"': [],  // get_prices: nothing published for 2026-11-27
  "ORDER BY time_utc DESC LIMIT 1": [{ time_utc: "2026-11-26T22:00:00Z" }],
  "GROUP BY model": models.map((m) => ({ model: m, version: "x", created_at: "2026-11-25T14:00:00Z", until: hours.at(-1) })),
  "low IS NOT NULL": models.filter((m) => m.startsWith("Chronos")).map((model) => ({ model })),
  "WHERE model = ?1": (model) => forecast(model, model.startsWith("Chronos")),
  model_runs: runs(mae),
});

test("get_prices for a day without published prices gives the forecast, labelled, with low and high", async () => {
  const r = await callTool({ DB: db(["Chronos-2"], { "Chronos-2": 0.2 }) }, "get_prices", { date: "2026-11-27" });
  assert.equal(r.kind, "forecast");
  assert.match(r.label, /not confirmed/);
  assert.equal(r.last_confirmed_hour, "2026-11-26 23:00");
  assert.equal(r.prices.length, 24);
  assert.ok(r.prices.every((p) => p.time.startsWith("2026-11-27") && p.low <= p.price && p.price <= p.high));
});

test("forecast_prices prefers a model with a calibrated range over a lower MAE without one", async () => {
  const r = await callTool({ DB: db(["XGBoost forecaster", "Chronos-2"], { "XGBoost forecaster": 0.1, "Chronos-2": 0.2 }) }, "forecast_prices", {});
  assert.equal(r.kind, "forecast");
  assert.match(r.label, /not confirmed/);
  assert.equal(r.model, "Chronos-2");
  assert.ok(r.forecast.every((p) => p.low != null && p.high != null));
});
