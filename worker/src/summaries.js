// Price summaries per Swedish day, computed once when prices are released and stored in D1 (price_summaries).
// The MCP tools get_average_price, get_max_price, get_min_price, get_cheapest_window, get_cheapest_hours and
// compare_to_recent_days serve them (mcp.js).
//   Confirmed prices: POST /api/ingest summarizes every day in the upload that has prices; a day with missing hours
//                     is marked incomplete (tomorrow's appear with the ingest after ~13:00).
//   Forecasts:        POST /api/forecasts summarizes every day the released forecast covers, per model.
//   POST /api/summaries?from=&to= recomputes stored days, e.g. once for the history after deploying.
// A summary is only rewritten when its numbers change, so created_at stays the time its release arrived.
// Every function works on one bidding zone (zones.js); SE3's summaries are in price_summaries, SE4's in price_summaries_se4.
import { DEFAULT_ZONE, table } from "./zones.js";

const TZ = "Europe/Stockholm";
const HOUR = 36e5;
export const MAX_WINDOW = 8;  // cheapest windows are stored for 1..MAX_WINDOW consecutive hours

// "YYYY-MM-DD HH:MM" in Swedish time. One formatter, reused: it is much faster than toLocaleString per call.
const FORMAT = new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const localTime = (t) => FORMAT.format(new Date(t));
const localDay = (t) => localTime(t).slice(0, 10);
const r4 = (v) => Math.round(v * 1e4) / 1e4;
const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
export const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
// A Swedish day starts 1-2 hours before UTC midnight: read this wider UTC window, then keep that day (as in mcp.js).
const utcFrom = (day) => new Date(Date.parse(day + "T00:00:00Z") - 3 * HOUR).toISOString().slice(0, 19) + "Z";
const utcTo = (day) => day + "T23:00:00Z";

// 23 on the spring DST day, 25 on the autumn one, otherwise 24.
function hoursInDay(day) {
  let n = 0;
  for (let t = Date.parse(utcFrom(day)); t <= Date.parse(utcTo(day)); t += HOUR) if (localDay(t) === day) n++;
  return n;
}

// One day's summary. points: the day's hours in time order, [{t, time, price}] (a forecast's with low and high). before: confirmed points per
// Swedish day, for the comparison with the 7 and 30 days before.
function summarize(day, points, before) {
  const prices = points.map((p) => p.price);
  const avg = mean(prices);
  const ranked = [...points].sort((a, b) => a.price - b.price || a.t - b.t).map(({ t, ...p }) => p);

  const windows = [];
  for (let h = 1; h <= MAX_WINDOW; h++) {
    let best = null;
    for (let i = 0; i + h <= points.length; i++) {
      if (points[i + h - 1].t - points[i].t !== (h - 1) * HOUR) continue;  // only consecutive hours
      const m = mean(prices.slice(i, i + h));
      if (!best || m < best.m) best = { i, m };
    }
    if (best) windows.push({ hours: h, start: points[best.i].time, end: localTime(points[best.i + h - 1].t + HOUR),
      mean: r4(best.m), below_day_mean: r4(avg - best.m) });
  }

  const compare = (n) => {
    const days = [...Array(n)].map((_, k) => before[addDays(day, -k - 1)]).filter(Boolean);
    if (!days.length) return { days: 0, note: "No confirmed prices for these days." };
    const m = mean(days.flat().map((p) => p.price));
    return { days: days.length, mean: r4(m), difference: r4(avg - m), percent: m ? Math.round(((avg - m) / Math.abs(m)) * 1000) / 10 : null };
  };

  return {
    hours: points.length, complete: points.length === hoursInDay(day), mean: r4(avg), min: ranked[0], max: ranked.at(-1),
    range: r4(ranked.at(-1).price - ranked[0].price), ranked, cheapest_windows: windows,
    compared_with: { last_7_days: compare(7), last_30_days: compare(30) },
  };
}

// Confirmed prices of the Swedish days from..to, as points per day.
async function confirmedByDay(env, from, to, zone) {
  const { results } = await env.DB.prepare(
    `SELECT time_utc, "Time", "SEK_per_kWh" AS price FROM ${table("hourly", zone)} WHERE time_utc >= ?1 AND time_utc <= ?2 AND "SEK_per_kWh" IS NOT NULL ORDER BY time_utc`
  ).bind(utcFrom(from), utcTo(to)).all();
  const days = {};
  for (const r of results) {
    if (r.Time.slice(0, 10) < from) continue;
    (days[r.Time.slice(0, 10)] ||= []).push({ t: Date.parse(r.time_utc), time: r.Time.replace("T", " ").slice(0, 16), price: r.price });
  }
  return days;
}

// Summarize the confirmed prices of these Swedish days. A day with missing hours is still summarized (marked
// incomplete), so the tools answer from the real prices rather than a forecast.
export async function summarizeConfirmed(env, days, zone = DEFAULT_ZONE) {
  days = [...new Set(days)].sort();
  if (!days.length) return [];
  const confirmed = await confirmedByDay(env, addDays(days[0], -30), days.at(-1), zone);
  const done = days.filter((d) => confirmed[d]?.length > 0);
  await store(env, "confirmed", "", done.map((d) => [d, summarize(d, confirmed[d], confirmed)]), zone);
  return done;
}

// Summarize a model's released forecast for these Swedish days (the newest forecast per hour, as /mcp serves it).
export async function summarizeForecast(env, model, days, zone = DEFAULT_ZONE) {
  days = [...new Set(days)].sort();
  if (!days.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT * FROM ${table("forecasts", zone)} WHERE model = ?1 AND time_utc >= ?2 AND time_utc <= ?3 ORDER BY time_utc`  // * : low and high may not exist yet
  ).bind(model, utcFrom(days[0]), utcTo(days.at(-1))).all();
  const points = {};
  for (const r of results) {
    const t = Date.parse(r.time_utc);
    (points[localDay(t)] ||= []).push({ t, time: localTime(t), price: r.SEK_per_kWh, ...(r.low == null ? {} : { low: r.low, high: r.high }) });
  }
  const done = days.filter((d) => points[d]?.length);
  if (!done.length) return [];
  const before = await confirmedByDay(env, addDays(done[0], -30), addDays(done.at(-1), -1), zone);
  await store(env, "forecast", model, done.map((d) => [d, summarize(d, points[d], before)]), zone);
  return done;
}

// The Swedish days of these UTC hours.
export const daysOf = (timesUtc) => [...new Set(timesUtc.map((t) => localDay(Date.parse(t))))];

// Recompute the summaries of the Swedish days from..to: confirmed prices, and every model with a forecast for them.
export async function rebuildSummaries(env, from, to, zone = DEFAULT_ZONE) {
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const { results } = await env.DB.prepare(`SELECT DISTINCT model FROM ${table("forecasts", zone)} WHERE time_utc >= ?1 AND time_utc <= ?2`)
    .bind(utcFrom(from), utcTo(to)).all();
  const forecasts = {};
  for (const { model } of results) forecasts[model] = (await summarizeForecast(env, model, days, zone)).length;
  return { zone, from, to, confirmed_days: (await summarizeConfirmed(env, days, zone)).length, forecast_days: forecasts };
}

// One statement for all days (D1 limits the queries per request). The table is created on first use, like
// weather_forecast, so an existing database needs no migration.
async function store(env, kind, model, summaries, zone) {
  if (!summaries.length) return;
  const t = table("price_summaries", zone);
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS ${t} (kind TEXT NOT NULL, model TEXT NOT NULL, date TEXT NOT NULL, ` +
        "summary TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (kind, model, date))"
    ),
    env.DB.prepare(
      `INSERT INTO ${t} (kind, model, date, summary, created_at) ` +
        "SELECT ?1, ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?3 FROM json_each(?4) WHERE true " +
        "ON CONFLICT(kind, model, date) DO UPDATE SET summary = excluded.summary, created_at = excluded.created_at " +
        "WHERE summary != excluded.summary"
    ).bind(kind, model, new Date().toISOString(), JSON.stringify(summaries)),
  ]);
}
