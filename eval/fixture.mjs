// Deterministic D1 + Workers AI snapshot (data_revision D1-2026-11-26) for offline multi-step replay.
// Every case runs against the exact same data revision, using the real worker/src/scope.js, prefilter.js and mcp.js.
import { readFileSync } from "node:fs";
import { MODEL, embeddedTexts, normalizeQuery, textsHash } from "../worker/src/prefilter.js";

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
export const COMMON = readJson("../pipeline/common_questions.json");
export const SNAPSHOT_NOW_UTC = "2026-11-26T14:30:00Z";
export const SNAPSHOT_NOW_MS = Date.parse(SNAPSHOT_NOW_UTC);
export const SNAPSHOT_HOUR_UTC = "2026-11-26T14:00:00Z";

// Deterministic synthetic vectors aligned to common_questions.json so prefilter logic runs without network calls.
export function buildSnapshotVectors(common = COMMON) {
  const ids = [...common.questions.map((q) => q.id), "_llm"];
  const dims = ids.length + 4;
  const axis = (k, j = 0) => {
    const v = new Array(dims).fill(0);
    v[k] = 1;
    v[ids.length + (j % 4)] = 0.25;
    return v;
  };
  return {
    model: MODEL,
    hash: textsHash(common),
    dims,
    vectors: embeddedTexts(common).flatMap(([id, texts]) =>
      texts.map((text, j) => ({ id, text, vector: axis(ids.indexOf(id), j) }))
    ),
  };
}

export const SNAPSHOT_VECTORS = buildSnapshotVectors();

// The cross-encoder cases: bge-m3 puts each of these next to use_now (it measures topic, not meaning), and the
// cross-encoder's real scores for the question against use_now's question decide. Recorded from the deployed ce-check
// (xlm-roberta-large-xnli, Hugging Face revision b44a23f) on 2026-12-08; the model is pinned, so they do not drift.
const CE_SCORES = {
  "Is right now a good time to use electricity?": { e: 0.9988, c: 0.0006 },  // same meaning
  "Is now a bad time to use electricity?": { e: 0.003, c: 0.9911 },           // the opposite
  "Is electricity used more right now than usual?": { e: 0.0033, c: 0.0108 }, // neither
};
const CE_TEXT = "Is now a good time to use electricity?";
const CE_QUERIES = Object.fromEntries(Object.keys(CE_SCORES).map((q) => [normalizeQuery(q), "use_now"]));  // as embedded

// Stands in for fetch to the cross-encoder (crossEncode in prefilter.js): the recorded scores, no network. A pair that
// was never recorded fails loudly instead of guessing. The host ce-timeout.replay never answers, so the pre-filter's
// budget runs out, as when Cloud Run is cold or down.
export async function replayCrossEncoder(url, { body, signal } = {}) {
  if (String(url).startsWith("https://ce-timeout.replay")) {
    return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  }
  const { question, texts } = JSON.parse(body);
  const scores = texts.map((t) => {
    if (t !== CE_TEXT || !CE_SCORES[question]) {
      console.error(`no recorded cross-encoder score for "${question}" vs "${t}": record it from ce-check`);
      throw new Error("unrecorded pair");
    }
    return CE_SCORES[question];
  });
  return { ok: true, status: 200, json: async () => ({ scores }) };
}

// Deterministic embedder for replay: maps known queries to a matching axis or orthogonal noise.
export function fakeEmbedder(vectors = SNAPSHOT_VECTORS) {
  const byText = new Map(vectors.vectors.map((x) => [x.text, x.vector]));
  const ids = [...COMMON.questions.map((q) => q.id), "_llm"];
  const axisOf = (id) => {
    const v = new Array(vectors.dims).fill(0);
    const idx = ids.indexOf(id);
    if (idx >= 0) v[idx] = 1;
    else v[vectors.dims - 1] = 1;
    return v;
  };
  return {
    async run(_model, { text }) {
      const q = String(text?.[0] || "").toLowerCase();
      if (byText.has(q)) return { data: [byText.get(q)] };
      if (CE_QUERIES[q]) return { data: [axisOf(CE_QUERIES[q])] };
      if (/cheapest.*block|billigast.*timm/.test(q)) return { data: [axisOf("cheapest_tomorrow")] };
      if (/why.*expensive|varför.*dyr/.test(q)) return { data: [axisOf("most_expensive")] };
      if (/price.*right now|kostar.*nu/.test(q)) return { data: [axisOf("price_now")] };
      if (/cheapest.*tomorrow|billigast.*imorgon/.test(q)) return { data: [axisOf("cheapest_tomorrow")] };
      return { data: [axisOf("_llm")] };
    },
  };
}

// Per-zone price profiles (distinct per zone so dropping the zone constraint always produces the wrong price).
const ZONE_PROFILES = {
  SE1: { mean26: 0.312, min26: { time: "2026-11-26 03:00", price: 0.18 }, max26: { time: "2026-11-26 17:00", price: 0.54 },
    mean27: 0.295, w3: { start: "2026-11-27 02:00", end: "2026-11-27 05:00", mean: 0.175 }, wind27: 5.1, forecastBase: 0.34 },
  SE2: { mean26: 0.418, min26: { time: "2026-11-26 03:00", price: 0.22 }, max26: { time: "2026-11-26 17:00", price: 0.68 },
    mean27: 0.39, w3: { start: "2026-11-27 02:00", end: "2026-11-27 05:00", mean: 0.21 }, wind27: 6.0, forecastBase: 0.45 },
  SE3: { mean26: 0.785, min26: { time: "2026-11-26 03:00", price: 0.315 }, max26: { time: "2026-11-26 17:00", price: 1.452 },
    mean27: 0.61, w3: { start: "2026-11-27 02:00", end: "2026-11-27 05:00", mean: 0.2415 }, wind27: 7.4, forecastBase: 0.913 },
  SE4: { mean26: 1.124, min26: { time: "2026-11-26 03:00", price: 0.52 }, max26: { time: "2026-11-26 17:00", price: 1.98 },
    mean27: 0.95, w3: { start: "2026-11-27 02:00", end: "2026-11-27 05:00", mean: 0.48 }, wind27: 9.2, forecastBase: 1.18 },
};

function makeSummary(zone, date) {
  const p = ZONE_PROFILES[zone] || ZONE_PROFILES.SE3;
  const mean = date === "2026-11-27" ? p.mean27 : p.mean26;
  const min = date === "2026-11-27" ? { time: `${date} 03:00`, price: 0.2101 } : p.min26;
  const max = date === "2026-11-27" ? { time: `${date} 17:00`, price: +(mean * 1.8).toFixed(4) } : p.max26;
  const ranked = [
    { time: `${date} 02:00`, price: min.price },
    { time: `${date} 03:00`, price: min.price },
    { time: `${date} 04:00`, price: +(min.price + 0.04).toFixed(4) },
    { time: `${date} 12:00`, price: mean },
    { time: `${date} 17:00`, price: max.price },
  ];
  return {
    hours: 24,
    complete: true,
    mean,
    min,
    max,
    ranked,
    cheapest_windows: [
      { hours: 1, start: `${date} 03:00`, end: `${date} 04:00`, mean: min.price, vs_day_mean: +(min.price - mean).toFixed(4) },
      { hours: 2, start: `${date} 02:00`, end: `${date} 04:00`, mean: min.price, vs_day_mean: +(min.price - mean).toFixed(4) },
      { hours: 3, start: p.w3.start, end: p.w3.end, mean: p.w3.mean, vs_day_mean: +(p.w3.mean - mean).toFixed(4) },
      { hours: 4, start: `${date} 01:00`, end: `${date} 05:00`, mean: +(p.w3.mean + 0.03).toFixed(4), vs_day_mean: +(p.w3.mean + 0.03 - mean).toFixed(4) },
    ],
    compared_with: {
      last_7_days: { days: 7, mean: +(mean - 0.14).toFixed(4), diff: 0.14, pct: 21.7 },
      last_30_days: { days: 30, mean: +(mean - 0.21).toFixed(4), diff: 0.21, pct: 36.5 },
    },
  };
}

function makeForecastRows(zone) {
  const p = ZONE_PROFILES[zone] || ZONE_PROFILES.SE3;
  const rows = [];
  // Day 1: 2026-11-28 (Swedish time -> starts 2026-11-27T23:00:00Z)
  // Day 2: 2026-11-29 (Swedish time -> starts 2026-11-28T23:00:00Z, ends 2026-11-29T22:00:00Z = 2026-11-29 23:00 SE)
  const startMs = Date.parse("2026-11-27T23:00:00Z");
  for (let i = 0; i < 48; i++) {
    const t = new Date(startMs + i * 36e5).toISOString().slice(0, 19) + "Z";
    const days_ahead = i < 24 ? 1 : 2;
    const price = +(p.forecastBase + (i % 6) * 0.01).toFixed(4);
    const low = +(price - (days_ahead === 1 ? 0.271 : 0.35)).toFixed(4);
    const high = +(price + (days_ahead === 1 ? 0.271 : 0.35)).toFixed(4);
    rows.push({ model: "Chronos-2 V3", time_utc: t, SEK_per_kWh: price, low, high, days_ahead, version: "v3-d1", created_at: "2026-11-26T13:50:00Z" });
  }
  return rows;
}

function makeHistoryRows(zone) {
  const p = ZONE_PROFILES[zone] || ZONE_PROFILES.SE3;
  const rows = [];
  for (let d = 20; d <= 25; d++) {
    const day = `2026-11-${String(d).padStart(2, "0")}`;
    rows.push({
      time_utc: `${day}T12:00:00Z`,
      Time: `${day}T13:00:00+01:00`,
      SEK_per_kWh: zone === "SE3" ? 0.642 : p.mean26,
      Temperature: 2.5,
      "Wind Speed": p.wind27,
      "Cloud Coverage": 60,
      Radiation: 120,
      Sunshine: 1800,
      Demand_MW: 14500,
    });
  }
  return rows;
}

function makeWeatherRows(zone) {
  const p = ZONE_PROFILES[zone] || ZONE_PROFILES.SE3;
  return [
    { time_utc: "2026-11-27T08:00:00Z", Time: "2026-11-27T09:00:00+01:00", Temperature: 1.5, "Wind Speed": p.wind27, "Cloud Coverage": 75, reference_time: "2026-11-26T12:00:00Z" },
    { time_utc: "2026-11-27T14:00:00Z", Time: "2026-11-27T15:00:00+01:00", Temperature: 3.1, "Wind Speed": p.wind27, "Cloud Coverage": 80, reference_time: "2026-11-26T12:00:00Z" },
  ];
}

function zoneFromSql(sql) {
  const m = sql.match(/(?:hourly|forecasts|weather_forecast|price_summaries)_se([1-4])\b/i);
  return m ? `SE${m[1]}` : "SE3";
}

const COMMON_ANSWER_ROWS = {
  cheapest_tomorrow: {
    id: "cheapest_tomorrow",
    question: "When is electricity cheapest tomorrow?",
    hour: SNAPSHOT_HOUR_UTC,
    computed_at: SNAPSHOT_NOW_UTC,
    answer: "Tomorrow's cheapest hour is 03:00 at 0.2101 SEK/kWh.",
    data: JSON.stringify({
      date: "2026-11-27", kind: "confirmed", mean: 0.61, hours: 24,
      cheapest_hours: [{ time: "2026-11-27 03:00", price: 0.2101, kind: "confirmed" }],
      cheapest_windows: [
        { hours: 2, start: "2026-11-27 02:00", end: "2026-11-27 04:00", mean: 0.22 },
        { hours: 3, start: "2026-11-27 02:00", end: "2026-11-27 05:00", mean: 0.2415 },
      ],
    }),
  },
  price_now: {
    id: "price_now",
    question: "What does electricity cost right now?",
    hour: SNAPSHOT_HOUR_UTC,
    computed_at: SNAPSHOT_NOW_UTC,
    answer: "Right now electricity costs 0.8765 SEK/kWh.",
    data: JSON.stringify({ current_hour: { time: "2026-11-26 15:00", price: 0.8765, kind: "confirmed" } }),
  },
  use_now: {
    id: "use_now", hour: SNAPSHOT_HOUR_UTC, computed_at: SNAPSHOT_NOW_UTC, data: "{}",
    answer: "**Fairly good**: 0.8765 SEK/kWh now is close to today's average of 0.785.",
  },
  use_now_flip: {
    id: "use_now_flip", hour: SNAPSHOT_HOUR_UTC, computed_at: SNAPSHOT_NOW_UTC, data: "{}",
    answer: "**Fairly expensive**: 0.8765 SEK/kWh now is above today's average of 0.785.",
  },
};

// Mock D1 matching all SQL queries issued by worker/src/mcp.js, prefilter.js, and zones.js.
// ce: "on" turns the cross-encoder on (answered by replayCrossEncoder), "timeout" makes it never answer.
export function createSnapshotEnv({ fault = null, ce = null } = {}) {
  const DB = {
    async batch(stmts) {
      if (fault === "db_down") throw new Error("D1 database unavailable: connection refused");
      return stmts.map(() => ({ success: true }));
    },
    prepare(sql) {
      let args = [];
      const resolveRows = () => {
        if (fault === "db_down") throw new Error("D1 database unavailable: connection refused");
        const zone = zoneFromSql(sql);
        if (sql.includes("FROM common_answers")) {
          const row = COMMON_ANSWER_ROWS[args[0]];
          return row ? [row] : [];
        }
        if (sql.includes("FROM model_runs")) {
          return ["SE1", "SE2", "SE3", "SE4"].map((z) => ({
            run: JSON.stringify({
              model: "Chronos-2 V3", zone: z, evaluated_on: "val",
              metrics: { MAE: 0.184, MAE_day2: 0.295, interval_coverage: 0.796 },
            }),
          }));
        }
        if (sql.includes("FROM price_summaries")) {
          const date = args[0];
          if (date !== "2026-11-28" && date !== "2026-11-29") {
            return [{ kind: "confirmed", model: "", summary: JSON.stringify(makeSummary(zone, date)), created_at: SNAPSHOT_NOW_UTC }];
          }
          return [];
        }
        if (sql.includes("FROM weather_forecast")) {
          return makeWeatherRows(zone);
        }
        if (sql.includes("FROM forecasts")) {
          const rows = makeForecastRows(zone);
          if (sql.includes("GROUP BY model")) {
            return [{ model: "Chronos-2 V3", version: "v3-d1", created_at: "2026-11-26T13:50:00Z", until: rows.at(-1).time_utc }];
          }
          if (sql.includes("DISTINCT model")) {
            return [{ model: "Chronos-2 V3" }];
          }
          return rows;
        }
        if (sql.includes("FROM hourly")) {
          if (sql.includes("ORDER BY time_utc DESC LIMIT 1")) {
            return [{ time_utc: "2026-11-27T22:00:00Z" }];
          }
          if (sql.includes("AS price")) {
            return [{ price: 0.8765 }];
          }
          if (sql.includes('SELECT "Time", "SEK_per_kWh"') && sql.includes("IS NOT NULL")) {
            const p = ZONE_PROFILES[zone] || ZONE_PROFILES.SE3;
            const date = String(args[1] || "").slice(0, 10);
            if (date === "2026-11-26" || date === "2026-11-27") {
              return [
                { Time: `${date}T03:00:00+01:00`, SEK_per_kWh: p.min26.price },
                { Time: `${date}T12:00:00+01:00`, SEK_per_kWh: p.mean26 },
                { Time: `${date}T17:00:00+01:00`, SEK_per_kWh: p.max26.price },
              ];
            }
            return [];
          }
          return makeHistoryRows(zone);
        }
        return [];
      };
      const stmt = {
        bind: (...v) => { args = v; return stmt; },
        first: async (col) => {
          const row = resolveRows()[0] ?? null;
          return col ? row?.[col] ?? null : row;
        },
        all: async () => ({ results: resolveRows() }),
      };
      return stmt;
    },
  };

  return {
    DB,
    AI: fakeEmbedder(SNAPSHOT_VECTORS),
    SIMILARITY_THRESHOLD: "0.78",
    MARGIN: "0.02",
    PREFILTER_TIMEOUT_MS: "300",
    PREFILTER: "on",
    GIT_SHA: "replay-snapshot",
    ...(ce && { CE_URL: ce === "timeout" ? "https://ce-timeout.replay" : "https://ce.replay", CE_KEY: "replay",
      PREFILTER_BUDGET_MS: ce === "timeout" ? "50" : "800" }),
  };
}

// Reference deterministic tool-call planner + answer synthesizer for offline replay.
// Optional `simulateBug` injects realistic regressions from Lecture 6 (slides 10, 15, 20-22) for comparison demos:
//   - drop_zone_sv: drops zone filter on Swedish questions (Slide 10/15/28)
//   - wrong_tool:   calls get_weather_forecast instead of forecast_prices (Slide 20)
//   - drop_interval: omits the calibrated low-high range on forecasts (Slide 4)
//   - false_zero:   turns a DB outage into a false "0.00 SEK/kWh" answer (Slide 22)
export function planReplayToolCall(testCase, effectiveZone, simulateBug = null) {
  const expTool = testCase.expected.tool;
  if (!expTool) return null;
  let name = Array.isArray(expTool.name) ? expTool.name[0] : expTool.name;
  let args = { ...(expTool.required_args || {}) };
  if (effectiveZone && !args.zone) args.zone = effectiveZone;

  if (simulateBug === "drop_zone_sv" && testCase.language === "sv" && args.zone && args.zone !== "SE3") {
    args = { ...args, zone: "SE3" };  // mimics dropping the zone argument and defaulting to SE3
  }
  if (simulateBug === "wrong_tool" && testCase.category === "forecast") {
    name = "get_weather_forecast";
    args = { zone: args.zone || "SE3", date: "2026-11-28" };
  }
  return { name, args };
}

export function synthesizeReplayAnswer(testCase, toolCalls, simulateBug = null) {
  if (!toolCalls.length) return "";
  const first = toolCalls[0];
  if (first.error) {
    if (simulateBug === "false_zero") {
      return `The average electricity price in ${first.args.zone || "SE3"} is 0.00 SEK/kWh.`;
    }
    return `The electricity database cannot be reached right now (${first.error}), so I could not check the price.`;
  }
  const d = first.result;
  if (testCase.id === "ev-25") {
    return `I cannot forecast next week: forecasts only cover up to ${d.last_forecast_hour}.`;
  }
  if (first.name === "get_cheapest_window") {
    return `In ${d.zone}, the cheapest ${d.window.hours}-hour window is ${d.window.start} to ${d.window.end} at ${d.window.mean} SEK/kWh.`;
  }
  if (first.name === "get_average_price") {
    if (toolCalls.length > 1 && toolCalls[1].result) {
      const d2 = toolCalls[1].result;
      return `${d.zone} average is ${d.mean} SEK/kWh compared to ${d2.zone} average ${d2.mean} SEK/kWh.`;
    }
    return `In ${d.zone} on ${d.date}, the confirmed average price is ${d.mean} SEK/kWh.`;
  }
  if (first.name === "get_max_price") {
    return `In ${d.zone}, the peak price today is ${d.max.price} SEK/kWh at ${d.max.time}.`;
  }
  if (first.name === "get_min_price") {
    return `In ${d.zone}, the lowest price is ${d.min.price} SEK/kWh at ${d.min.time}.`;
  }
  if (first.name === "get_cheapest_hours") {
    const hrs = (d.below?.hours || d.cheapest || []).map((h) => `${h.time} (${h.price} SEK/kWh)`).join(", ");
    return `In ${d.zone}, matching cheap hours: ${hrs}.`;
  }
  if (first.name === "compare_to_recent_days") {
    return `In ${d.zone}, ${d.date} averages ${d.mean} SEK/kWh, which is higher than the last 7 days (${d.last_7_days.mean}) and 30 days (${d.last_30_days.mean}).`;
  }
  if (first.name === "forecast_prices") {
    const sample = d.forecast?.[0];
    const range = simulateBug === "drop_interval" || !sample || sample.low == null
      ? ""
      : `, likely between ${sample.low} and ${sample.high} SEK/kWh`;
    const warn = d.warning ? ` Note: ${d.warning} (day 2 is less accurate / osäkrare).` : "";
    return `Forecast for ${d.zone} (up to ${d.last_forecast_hour}): starts at ${sample?.price} SEK/kWh${range}.${warn}`;
  }
  if (first.name === "get_history") {
    if (d.temperature) {
      return `In ${d.zone}, mean temperature was ${d.temperature.mean} °C (measured at ${d.temperature.source}).`;
    }
    return `In ${d.zone}, the average historical price was ${d.price.mean} SEK/kWh.`;
  }
  if (first.name === "get_weather_forecast") {
    const day = d.daily?.[0];
    return `Weather forecast for ${d.zone} (${d.locations?.wind_speed || "SMHI station"}): mean wind ${day?.wind_speed_mean} m/s.`;
  }
  if (first.name === "get_prices") {
    const sample = d.prices?.[0];
    return `${d.kind} prices for ${d.zone} on ${d.date}: starts at ${sample?.price} SEK/kWh.`;
  }
  return JSON.stringify(d);
}
