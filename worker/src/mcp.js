// Minimal MCP server for LLM clients: Streamable HTTP, JSON responses, no sessions.
// Connect to <site>/mcp with the header "Authorization: Bearer <API key>" (keys are made with POST /api/keys).
// Every tool takes an optional zone (bidding_zones.json; default SE3) and reads that zone's tables (zones.js).
import { log } from "./log.js";
import { MAX_WINDOW, addDays } from "./summaries.js";
import { CATEGORIES, DEFAULTS, FEES_TEXT, dayAfter, findAction, loadCatalogue, parseStart, plan } from "./appliances.js";
import { DEFAULT_ZONE, ZONE_IDS, ZONE_INFO, ensureZone, runZone, stationName, table, zoneOf } from "./zones.js";

import COMMON from "../../pipeline/common_questions.json";

// The common questions pipeline/answers.py answers every hour (the ones without skip), served by get_common_answer.
export const ANSWERED = COMMON.questions.filter((q) => !q.skip);
export const SKIPPED = COMMON.questions.filter((q) => q.skip);  // listed as "not answered yet" on the MCP Layer page
const STALE_HOURS = 3;  // an older answer comes with a note that it may be out of date

const TZ = "Europe/Stockholm";
const unit = (zone) => `SEK/kWh, ${zone} spot price excl. VAT and fees, times in Swedish time`;
const local = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: TZ }).slice(0, 16);
// On every result with prices that are not published yet, so the model never calls a forecast confirmed.
const FORECAST_LABEL = "Forecast, not confirmed prices: call every price here a forecast, never confirmed, and give it with its low–high range.";

// Hourly measurements in D1 that get_history can read: column, unit, where the values come from (in this zone).
const MEASURE_COLUMNS = { price: "SEK_per_kWh", temperature: "Temperature", wind_speed: "Wind Speed", cloud_cover: "Cloud Coverage",
  radiation: "Radiation", sunshine: "Sunshine", demand: "Demand_MW" };
const measures = (zone) => ({
  price: ["SEK_per_kWh", "SEK/kWh", `${zone} spot price excl. VAT and fees (elprisetjustnu.se)`],
  temperature: ["Temperature", "°C", "SMHI observation at " + ZONE_INFO[zone].stations.Temperature.name],
  wind_speed: ["Wind Speed", "m/s", "SMHI observation at " + ZONE_INFO[zone].stations["Wind Speed"].name],
  cloud_cover: ["Cloud Coverage", "%", "SMHI observation at " + ZONE_INFO[zone].stations["Cloud Coverage"].name],
  radiation: ["Radiation", "W/m²", `SMHI observation at ${ZONE_INFO[zone].stations.Radiation.name}, mean over the hour`],
  sunshine: ["Sunshine", "seconds of sun per hour", "SMHI observation at " + ZONE_INFO[zone].stations.Sunshine.name],
  demand: ["Demand_MW", "MW", `ENTSO-E day-ahead load forecast for ${zone}`],
});

// The zone argument every tool takes.
const ZONES_TEXT = ZONE_IDS.map((z) => `${z} (${ZONE_INFO[z].name}: ${ZONE_INFO[z].places})`).join(", ");
const ZONE_PROPERTY = { type: "string", enum: ZONE_IDS,
  description: `Swedish bidding zone: ${ZONES_TEXT}. Default ${DEFAULT_ZONE}. Use the zone of the user's place.` };
const withZone = (schema) => ({ ...schema, properties: { ...schema.properties, zone: ZONE_PROPERTY } });

// Shared by the six tools that serve the price summaries computed at release time (summaries.js).
const SUMMARY_NOTE = "Uses the confirmed prices once they are released (tomorrow's around 13:00), otherwise the released forecast, and " +
  "says which. The numbers were computed once when those prices or that forecast were released; quote them instead of computing your own.";
const SUMMARY_PROPERTIES = {
  date: { type: "string", description: "Swedish date YYYY-MM-DD. Default: today." },
  model: { type: "string", description: "Only for forecasts: a model name as on /models, to use its forecast even when confirmed prices exist. " +
    "Default: the confirmed prices, or else the released model with the lowest validation MAE." },
};

const TOOL_LIST = [
  {
    name: "get_common_answer",
    description: "The ready answer to one of these common questions, computed every hour from the confirmed prices, the released " +
      "forecast, the SMHI weather forecast and the latest energy news. Call it first whenever the user asks one of them or " +
      "something with the same meaning, even in other words or another language, and base the reply on its answer and data " +
      "(times are Swedish time, \"tonight\" is 18:00-07:00, or until 07:00 when asked after midnight, a car charge is 4 hours). For anything else, or a different date, " +
      "length or place, use the other tools.\n" +
      ANSWERED.map((q) => `- ${q.id}: ${q.question}`).join("\n"),
    inputSchema: {
      type: "object",
      required: ["question_id"],
      properties: { question_id: { type: "string", enum: ANSWERED.map((q) => q.id), description: "The id of the matching question." } },
    },
  },
  {
    name: "get_prices",
    description: "Confirmed electricity spot prices of one bidding zone for one Swedish calendar day, one value per hour. " +
      "Tomorrow's prices are published around 13:00 Swedish time. For a day without confirmed prices it returns the released " +
      "forecast of that day instead (kind forecast, with low and high).",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "Swedish date YYYY-MM-DD. Default: today." } },
    },
  },
  {
    name: "forecast_prices",
    description: "Forecast electricity spot prices of one bidding zone for the hours after the last confirmed price, up to last_forecast_hour " +
      "in the result. Nothing is forecast after it, so never say the forecasts reach further, and when asked how far ahead " +
      "you can forecast, give last_forecast_hour. Each hour has days_ahead: 1 for the day after the last confirmed price, " +
      "2 for the day after that. Forecasts further ahead are less accurate: days gives each day's validation MAE, and " +
      "warning what to tell the user. These are model estimates, not market prices. For the Chronos models each hour also " +
      "has low and high: a calibrated 80% interval, the real price is inside it about 8 times out of 10.",
    inputSchema: {
      type: "object",
      properties: {
        hours: { type: "integer", minimum: 1, description: "Hours from the first forecast hour. Default 24. The result is never " +
          "longer than the released forecast, which ends at last_forecast_hour." },
        model: { type: "string", description: "Model name as on /models. Default: the released model with the lowest validation MAE." },
      },
    },
  },
  {
    name: "get_weather_forecast",
    description: "Latest SMHI weather forecast: air temperature (°C), wind speed (m/s) and total cloud cover (%), " +
      "with a summary per Swedish day. Hourly for about 2.5 days ahead, then every 3-12 hours up to 10 days. " +
      "Each value is for the weather station of the zone the price models are trained on (listed in locations), " +
      "not for the user's own location. Use it for questions like what the weather will be tomorrow.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Swedish date YYYY-MM-DD. Default: the next `hours` hours from now." },
        hours: { type: "integer", minimum: 1, maximum: 264, description: "Hours ahead from now when no date is given. Default 48, at most 264 (11 days)." },
      },
    },
  },
  {
    name: "get_history",
    description: "Past hourly data from 2022-11-01 on, with the statistics already computed: the zone's spot price, temperature, wind speed, " +
      "cloud cover, solar radiation, sunshine and the zone's load forecast. Returns the mean, the minimum and maximum with the hour they " +
      "occurred, and one row per hour, day or month. Use it for any question about the past, like the temperature yesterday, the average " +
      "price last month or the coldest day this year, and quote its numbers instead of computing your own. Weather is measured at fixed " +
      "SMHI stations, not at the user's location.",
    inputSchema: {
      type: "object",
      required: ["from"],
      properties: {
        from: { type: "string", description: "First Swedish date, YYYY-MM-DD." },
        to: { type: "string", description: "Last Swedish date, YYYY-MM-DD, included. Default: the same as from." },
        measures: { type: "array", items: { type: "string", enum: Object.keys(MEASURE_COLUMNS) }, description: 'Default: ["price"].' },
        group: { type: "string", enum: ["hour", "day", "month"],
          description: "One row per hour, day or month. Default: hour for up to 2 days, day for up to 62 days, otherwise month." },
      },
    },
  },
  {
    name: "get_average_price",
    description: "The average spot price of one Swedish calendar day. Use it for questions like the average price tomorrow. " + SUMMARY_NOTE,
    inputSchema: { type: "object", properties: SUMMARY_PROPERTIES },
  },
  {
    name: "get_max_price",
    description: "The highest spot price of one Swedish calendar day and the hour it occurs. Use it for questions like how expensive " +
      "it gets today. " + SUMMARY_NOTE,
    inputSchema: { type: "object", properties: SUMMARY_PROPERTIES },
  },
  {
    name: "get_min_price",
    description: "The lowest spot price of one Swedish calendar day and the hour it occurs. Use it for questions like how low the " +
      "price goes tomorrow. " + SUMMARY_NOTE,
    inputSchema: { type: "object", properties: SUMMARY_PROPERTIES },
  },
  {
    name: "get_cheapest_window",
    description: `The cheapest block of 1 to ${MAX_WINDOW} consecutive hours within one Swedish calendar day, with its start, end, average ` +
      "price and how far below the day's average it is. Use it for questions like when to run the dishwasher for 2 hours or charge the " +
      "car for 4 hours. The block does not cross midnight. " + SUMMARY_NOTE,
    inputSchema: {
      type: "object",
      properties: { hours: { type: "integer", minimum: 1, maximum: MAX_WINDOW, description: "Length of the block in hours. Default 2." },
        ...SUMMARY_PROPERTIES },
    },
  },
  {
    name: "get_cheapest_hours",
    description: "The cheapest and the most expensive single hours of one Swedish calendar day (not necessarily consecutive), and " +
      "optionally every hour below a price. Use it for questions like which hours to avoid tomorrow or when the price is under 0.50 SEK/kWh. " +
      SUMMARY_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "integer", minimum: 1, maximum: 12, description: "Hours in each list. Default 3." },
        below: { type: "number", description: "Also list every hour with a price below this, in SEK/kWh." },
        ...SUMMARY_PROPERTIES,
      },
    },
  },
  {
    name: "compare_to_recent_days",
    description: "How one Swedish day's average price compares with the confirmed prices of the 7 and 30 days before it: their average, " +
      "the difference in SEK/kWh and in percent. Use it for questions like whether tomorrow is expensive or cheap. " + SUMMARY_NOTE,
    inputSchema: { type: "object", properties: SUMMARY_PROPERTIES },
  },
  {
    name: "get_action_cost",
    description: "What an everyday action at home costs in electricity at a given time, in SEK with tax and fees, and the cheapest " +
      "time that day to do it with how much that saves. Use it for any question about what something costs or when it is cheapest " +
      "to do it, like how much toasting bread at 7 costs, what baking bread tomorrow costs, what the Christmas ham costs to roast, " +
      "an evening in the sauna or charging the car. The action's energy use is a typical figure (give it with the answer as " +
      "an assumption). Without action it lists every action. For something not listed, give action as its name with kwh and " +
      "minutes. Quote the costs as returned: in öre (cost_ore) when under 1 kr, otherwise in kr (cost_sek). When kind is forecast, " +
      "call the costs forecasts. Actions: " + "{ACTIONS}",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "The action's id from the list (or its name in English or Swedish)." },
        date: { type: "string", description: "Swedish date YYYY-MM-DD, or today or tomorrow. Default: today, or tomorrow when start has passed today." },
        start: { type: "string", description: "Swedish time of day the user wants to start, HH:MM (\"7 am\" is \"07:00\"). Default: none, " +
          "then only the cheapest, the most expensive and the average time are given." },
        kwh: { type: "number", exclusiveMinimum: 0, description: "Energy of one use in kWh, to replace the typical figure (or for an unlisted action)." },
        minutes: { type: "integer", minimum: 1, description: "How long it runs, in minutes, to replace the typical figure." },
      },
    },
  },
];

// The built-in actions, named in get_action_cost's description (actions added in D1 are found by the tool too).
for (const t of TOOL_LIST) t.description = t.description.replace("{ACTIONS}",
  DEFAULTS.map((a) => `${a.id} (${a.name.toLowerCase()}, ${a.kwh} kWh)`).join(", ") + ".");

export const TOOLS = TOOL_LIST.map((t) => ({ ...t, inputSchema: withZone(t.inputSchema) }));

// Where each forecast value of a zone is taken (the training stations, pipeline/bidding_zones.json).
export const weatherLocations = (zone) => ({
  temperature: stationName(zone, "Temperature") + ", °C at 2 m",
  wind_speed: stationName(zone, "Wind Speed") + ", m/s at 10 m",
  cloud_cover: stationName(zone, "Cloud Coverage") + ", % of sky (converted from octas)",
});

export async function sha256(text) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleMcp(req, env) {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  const key = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const known = key && (await env.DB.prepare("SELECT 1 FROM api_keys WHERE key_hash = ?1").bind(await sha256(key)).first());
  if (!known) return Response.json({ error: "invalid or missing API key" }, { status: 401 });

  const msg = await req.json();
  if (msg.id === undefined) return new Response(null, { status: 202 }); // notifications need no answer
  const reply = (result) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => Response.json({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: ["2025-06-18", "2025-03-26", "2024-11-05"].includes(asked) ? asked : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "electricity-advisor", version: "1.0.0" },
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      if (!(msg.params?.name in TOOL_FUNCTIONS)) return fail(-32602, "Unknown tool: " + msg.params?.name);
      const started = Date.now(), args = msg.params.arguments || {};
      try {
        const data = await callTool(env, msg.params.name, args);
        log("mcp_tool", { tool: msg.params.name, zone: args.zone ?? null, ms: Date.now() - started, error: null });
        return reply({ content: [{ type: "text", text: JSON.stringify(data) }] });
      } catch (e) {
        log("mcp_tool", { tool: msg.params.name, zone: args.zone ?? null, ms: Date.now() - started, error: e.message });
        return reply({ content: [{ type: "text", text: e.message }], isError: true });
      }
    }
    default:
      return fail(-32601, "Method not found: " + msg.method);
  }
}

const TOOL_FUNCTIONS = { get_common_answer: commonAnswer, get_prices: getPrices, forecast_prices: forecastPrices, get_weather_forecast: getWeatherForecast, get_history: getHistory,
  get_average_price: averagePrice, get_max_price: maxPrice, get_min_price: minPrice, get_cheapest_window: cheapestWindow, get_cheapest_hours: cheapestHours, compare_to_recent_days: compareToRecent,
  get_action_cost: actionCost };

// args.zone is checked here (an unknown zone is an error) and every tool gets it as a zone id.
export async function callTool(env, name, args = {}) {
  const zone = zoneOf(args.zone);
  await ensureZone(env, zone);
  return TOOL_FUNCTIONS[name](env, { ...args, zone });
}

// The stored answer to a common question (table common_answers, written by POST /api/answers).
async function commonAnswer(env, { question_id, zone = DEFAULT_ZONE }) {
  if (zone !== DEFAULT_ZONE) throw new Error(`The common answers are for ${DEFAULT_ZONE} only. Use the other tools for ${zone}.`);
  const q = ANSWERED.find((x) => x.id === question_id);
  if (!q) throw new Error("Unknown question_id. Use one of: " + ANSWERED.map((x) => x.id).join(", "));
  let row = null;
  try {
    row = await env.DB.prepare("SELECT answer, data, hour, computed_at FROM common_answers WHERE id = ?1").bind(q.id).first();
  } catch (e) {
    if (!/no such table/.test(e.message)) throw e;
  }
  if (!row) throw new Error("No answer has been stored for this question yet. Use the other tools.");
  const data = JSON.parse(row.data || "null");
  const out = { question_id: q.id, question: q.question, answer: row.answer, computed: local(row.computed_at), data };
  const hours = (Date.now() - Date.parse(row.computed_at)) / 36e5;
  if (hours > STALE_HOURS)
    out.note = `This answer was computed ${Math.floor(hours)} hours ago and may be out of date; check it with the other tools.`;
  // "Right now" changes every hour: if the answer is from an earlier hour, give the current hour's price from its data.
  const current = new Date().toISOString().slice(0, 13) + ":00:00Z";
  if (q.id === "price_now" && row.hour < current) {
    const now = data?.next_hours?.find((p) => p.time === local(current));
    out.note = `This answer is for ${local(row.hour)}, an earlier hour. ` +
      (now ? `The price for the current hour (${now.time}) is ${now.price} SEK/kWh (${now.kind}).` : "Use get_prices for the current hour.");
    if (now) out.current_hour = now;
  }
  return out;
}

async function getPrices(env, { date, zone }) {
  const day = date || new Date().toLocaleDateString("sv-SE", { timeZone: TZ });
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw new Error("date must be YYYY-MM-DD");
  // A Swedish day starts 1-2 hours before UTC midnight: read a wider UTC window, then keep that day.
  const from = new Date(Date.parse(day + "T00:00:00Z") - 3 * 36e5).toISOString().slice(0, 19) + "Z";
  const { results } = await env.DB.prepare(
    `SELECT "Time", "SEK_per_kWh" FROM ${table("hourly", zone)} WHERE time_utc >= ?1 AND time_utc <= ?2 AND "SEK_per_kWh" IS NOT NULL ORDER BY time_utc`
  ).bind(from, day + "T23:00:00Z").all();
  const prices = results.filter((r) => r.Time.startsWith(day)).map((r) => ({ time: r.Time.replace("T", " ").slice(0, 16), price: r.SEK_per_kWh }));
  if (!prices.length) {  // not published (yet): the day's forecast, labelled as one
    const f = await forecastPrices(env, { hours: MAX_FORECAST_HOURS, zone }).catch(() => null);
    const hours = f?.forecast.filter((p) => p.time.startsWith(day)) || [];
    if (hours.length) return { kind: "forecast", zone, unit: f.unit, date: day, label: FORECAST_LABEL, model: f.model,
      last_confirmed_hour: f.last_confirmed_hour, ...(f.interval ? { interval: f.interval } : {}), ...(f.warning ? { warning: f.warning } : {}), prices: hours };
  }
  return {
    kind: "confirmed", zone, unit: unit(zone), date: day, source: "elprisetjustnu.se (Nord Pool day-ahead)", prices,
    ...(prices.length ? {} : { note: "No prices for this day. Tomorrow's prices are published around 13:00." }),
  };
}

// days_ahead of a forecasts row: rows released before the column existed are all day 1.
const daysAhead = (r) => r.days_ahead ?? 1;
// The validation MAE of a model's forecast for day n ahead (MAE_day2 etc. on /models), or null if not scored.
const dayMae = (metrics, n) => metrics?.[n === 1 ? "MAE" : `MAE_day${n}`] ?? null;

// The released forecast of one model split per days_ahead: date, first and last hour, hours and validation MAE.
export function dayParts(rows, metrics) {
  const days = [];
  for (const r of rows) {
    const n = daysAhead(r);
    let d = days.find((x) => x.days_ahead === n);
    if (!d) days.push(d = { days_ahead: n, date: local(r.time_utc).slice(0, 10), from: local(r.time_utc), hours: 0,
      validation_MAE: dayMae(metrics, n) });
    d.to = local(r.time_utc);
    d.hours++;
  }
  return days;
}

// What to tell the user about the days (dayParts) forecast more than one day ahead: they are less accurate.
export function accuracyWarning(days) {
  const later = days.filter((d) => d.days_ahead > 1);
  if (!later.length) return null;
  const first = days.find((d) => d.days_ahead === 1);
  return "Forecasts further ahead are less accurate. " + later.map((d) =>
    `${d.date} is forecast ${d.days_ahead} days ahead` + (d.validation_MAE != null && first?.validation_MAE != null
      ? ` (validation MAE ${d.validation_MAE} SEK/kWh, against ${first.validation_MAE} for ${first.date})` : "")).join("; ") +
    ". Say so whenever you give prices for that day.";
}

const MAX_FORECAST_HOURS = 72;  // a cap on rows read; the released forecasts are shorter (2 days)

async function forecastPrices(env, { hours = 24, model, zone }) {
  hours = Math.max(parseInt(hours) || 24, 1);
  const last = await env.DB.prepare(
    `SELECT time_utc FROM ${table("hourly", zone)} WHERE "SEK_per_kWh" IS NOT NULL ORDER BY time_utc DESC LIMIT 1`
  ).first("time_utc");
  if (!last) throw new Error(`No ${zone} prices have been stored yet.`);
  const { results: released } = await env.DB.prepare(
    `SELECT model, version, MAX(created_at) AS created_at, MAX(time_utc) AS until FROM ${table("forecasts", zone)} WHERE time_utc > ?1 GROUP BY model`
  ).bind(last).all();
  if (!released.length) throw new Error(`No ${zone} forecast has been released yet.`);

  const metrics = await validationMetrics(env, zone);
  const mae = (m) => metrics[m]?.MAE;
  const ranged = await rangedModels(env, zone, last);
  const pick = model
    ? released.find((r) => r.model === model)
    : best(released, ranged, mae);
  if (!pick) throw new Error("No released forecast for model " + model + ". Released: " + released.map((r) => r.model).join(", "));

  const { results: all } = await env.DB.prepare(
    `SELECT * FROM ${table("forecasts", zone)} WHERE model = ?1 AND time_utc > ?2 ORDER BY time_utc LIMIT ?3`  // * : low, high, days_ahead may not exist yet
  ).bind(pick.model, last, MAX_FORECAST_HOURS).all();
  const results = all.slice(0, hours);
  const days = dayParts(all, metrics[pick.model]);
  const warning = accuracyWarning(days);
  const further = released.filter((r) => r.until > pick.until).map((r) => `${r.model} until ${local(r.until)}`);
  const notes = [
    ...(hours > all.length ? [`Only ${all.length} hours are forecast, up to ${local(pick.until)}; nothing exists after that.`] : []),
    ...(further.length ? [`Other models reach further: ${further.join(", ")} (pass model to use one).`] : []),
  ];
  const interval = results.some((r) => r.low != null);
  return {
    kind: "forecast", label: FORECAST_LABEL, zone, unit: unit(zone), model: pick.model, model_version: pick.version, validation_MAE: mae(pick.model) ?? null,
    created: local(pick.created_at), last_confirmed_hour: local(last), last_forecast_hour: local(pick.until), days,
    ...(warning ? { warning } : {}), ...(notes.length ? { note: notes.join(" ") } : {}),
    other_models: released.map((r) => r.model).filter((m) => m !== pick.model),
    ...(interval ? { interval: "low and high: calibrated 80% interval (conformal prediction), the real price is inside it about 8 times out of 10" } : {}),
    forecast: results.map((r) => ({ time: local(r.time_utc), days_ahead: daysAhead(r), price: r.SEK_per_kWh,
      ...(r.low == null ? {} : { low: r.low, high: r.high }) })),
  };
}

// The models with a calibrated range (low and high) in their forecast after this hour; a table without the columns has none.
async function rangedModels(env, zone, after) {
  try {
    const { results } = await env.DB.prepare(`SELECT DISTINCT model FROM ${table("forecasts", zone)} WHERE time_utc > ?1 AND low IS NOT NULL`).bind(after).all();
    return new Set(results.map((r) => r.model));
  } catch (e) {
    if (!/no such column/.test(e.message)) throw e;
    return new Set();
  }
}

// The default forecast: the lowest validation MAE among the models with a range, or among all if none has one.
const best = (rows, ranged, mae) => {
  const pool = rows.filter((r) => ranged.has(r.model));
  return (pool.length ? pool : rows).reduce((a, b) => ((mae(b.model) ?? Infinity) < (mae(a.model) ?? Infinity) ? b : a));
};

// Latest validation metrics per model in this zone, from the runs on /models (newest first; test runs are ignored).
async function validationMetrics(env, zone) {
  const metrics = {};
  for (const r of (await env.DB.prepare("SELECT run FROM model_runs ORDER BY created_at DESC, id DESC").all()).results) {
    const run = JSON.parse(r.run);
    if (run.evaluated_on === "val" && runZone(run) === zone && !(run.model in metrics)) metrics[run.model] = run.metrics || {};
  }
  return metrics;
}

// Latest validation MAE per model in this zone (day 1).
async function validationMae(env, zone) {
  return Object.fromEntries(Object.entries(await validationMetrics(env, zone)).map(([m, x]) => [m, x.MAE]));
}

// The summary stored for a Swedish day at release time (summaries.js): the confirmed prices once released, otherwise
// the forecast of `model`, or of the released model with the lowest validation MAE. Returns [common fields, summary].
async function storedSummary(env, { date, model, zone }) {
  const day = date || new Date().toLocaleDateString("sv-SE", { timeZone: TZ });
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw new Error("date must be YYYY-MM-DD");
  let rows = [];
  try {
    ({ results: rows } = await env.DB.prepare(`SELECT kind, model, summary, created_at FROM ${table("price_summaries", zone)} WHERE date = ?1`).bind(day).all());
  } catch (e) {
    if (!/no such table/.test(e.message)) throw e;
  }
  const forecasts = rows.filter((r) => r.kind === "forecast");
  let row = model ? forecasts.find((r) => r.model === model) : rows.find((r) => r.kind === "confirmed");
  if (model && !row)
    throw new Error(`No released forecast of ${model} for ${day}.` + (forecasts.length ? " Released: " + forecasts.map((r) => r.model).join(", ") : ""));
  if (!row && forecasts.length) {
    const mae = await validationMae(env, zone);
    const ranged = new Set(forecasts.filter((r) => JSON.parse(r.summary).min?.low != null).map((r) => r.model));
    row = best(forecasts, ranged, (m) => mae[m]);
  }
  if (!row) throw new Error(`No released prices or forecast for ${day}. Tomorrow's prices are published around 13:00, forecasts around 13:45.`);
  const s = JSON.parse(row.summary);
  return [{
    kind: row.kind, zone, date: day, unit: unit(zone),
    ...(row.kind === "forecast" ? { label: FORECAST_LABEL, model: row.model, ...await forecastLead(env, row.model, day, zone) }
      : { source: "elprisetjustnu.se (Nord Pool day-ahead)" }),
    computed: local(row.created_at), hours: s.hours, ...(s.complete ? {} : { incomplete: `Covers only ${s.hours} hours of this day.` }),
  }, s];
}

// How many days ahead a model's stored forecast of a Swedish day was made (as forecast_prices gives it), and the warning
// that it is less accurate when that is more than 1.
async function forecastLead(env, model, day, zone) {
  const from = new Date(Date.parse(day + "T00:00:00Z") - 3 * 36e5).toISOString().slice(0, 19) + "Z";  // as summaries.js
  const { results } = await env.DB.prepare(`SELECT * FROM ${table("forecasts", zone)} WHERE model = ?1 AND time_utc >= ?2 AND time_utc <= ?3`)
    .bind(model, from, day + "T23:00:00Z").all();  // * : days_ahead may not exist yet
  const hours = results.filter((r) => local(r.time_utc).startsWith(day));
  if (!hours.length) return {};
  const n = Math.max(...hours.map(daysAhead));
  if (n === 1) return { days_ahead: 1 };
  const metrics = (await validationMetrics(env, zone))[model];
  const warning = accuracyWarning([{ days_ahead: 1, date: addDays(day, 1 - n), validation_MAE: dayMae(metrics, 1) },
    { days_ahead: n, date: day, validation_MAE: dayMae(metrics, n) }]);
  return { days_ahead: n, warning };
}

async function averagePrice(env, args) {
  const [head, s] = await storedSummary(env, args);
  return { ...head, mean: s.mean };
}

async function maxPrice(env, args) {
  const [head, s] = await storedSummary(env, args);
  return { ...head, max: s.max };
}

async function minPrice(env, args) {
  const [head, s] = await storedSummary(env, args);
  return { ...head, min: s.min };
}

async function cheapestWindow(env, { hours = 2, ...args }) {
  hours = Math.min(Math.max(parseInt(hours) || 2, 1), MAX_WINDOW);
  const [head, s] = await storedSummary(env, args);
  const window = s.cheapest_windows.find((w) => w.hours === hours);
  if (!window) throw new Error(`There are no ${hours} consecutive hours with prices on ${head.date}.`);
  return { ...head, day_mean: s.mean, window };
}

async function cheapestHours(env, { count = 3, below, ...args }) {
  count = Math.min(Math.max(parseInt(count) || 3, 1), 12);
  const [head, s] = await storedSummary(env, args);
  const out = { ...head, day_mean: s.mean, cheapest: s.ranked.slice(0, count), most_expensive: s.ranked.slice(-count).reverse() };
  if (below != null && below !== "") {
    const price = Number(below);
    if (!Number.isFinite(price)) throw new Error("below must be a number in SEK/kWh");
    out.below = { price, hours: s.ranked.filter((p) => p.price < price).sort((a, b) => a.time.localeCompare(b.time)) };
  }
  return out;
}

async function compareToRecent(env, args) {
  const [head, s] = await storedSummary(env, args);
  return { ...head, mean: s.mean, ...s.compared_with };
}

async function getWeatherForecast(env, { date, hours = 48, zone }) {
  let from, to;
  if (date) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new Error("date must be YYYY-MM-DD");
    // Same wide UTC window as getPrices; the Swedish day is picked out below.
    from = new Date(Date.parse(date + "T00:00:00Z") - 3 * 36e5).toISOString().slice(0, 19) + "Z";
    to = date + "T23:00:00Z";
  } else {
    hours = Math.min(Math.max(parseInt(hours) || 48, 1), 264);
    from = new Date().toISOString().slice(0, 13) + ":00:00Z";
    to = new Date(Date.parse(from) + hours * 36e5).toISOString().slice(0, 19) + "Z";
  }
  let results;
  try {
    ({ results } = await env.DB.prepare(
      `SELECT time_utc, "Time", "Temperature", "Wind Speed", "Cloud Coverage", reference_time FROM ${table("weather_forecast", zone)} ` +
        `WHERE time_utc >= ?1 AND time_utc <= ?2 ORDER BY time_utc`
    ).bind(from, to).all());
  } catch (e) {
    if (/no such table/.test(e.message)) throw new Error("No weather forecast has been stored yet.");
    throw e;
  }
  if (date) results = results.filter((r) => r.Time.startsWith(date));
  const round = (v, d = 1) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
  const forecast = results.map((r) => ({
    time: r.Time.replace("T", " ").slice(0, 16), temperature: round(r.Temperature), wind_speed: round(r["Wind Speed"]),
    cloud_cover: round(r["Cloud Coverage"], 0),
  }));
  // Per Swedish day: min/max temperature, mean and max wind, mean cloud cover (over the forecast times of that day).
  const days = {};
  for (const p of forecast) (days[p.time.slice(0, 10)] ||= []).push(p);
  const stat = (ps, k, f) => { const v = ps.map((p) => p[k]).filter((x) => x != null); return v.length ? round(f(v)) : null; };
  const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
  const daily = Object.entries(days).map(([day, ps]) => ({
    date: day, times: ps.length, temperature_min: stat(ps, "temperature", (v) => Math.min(...v)),
    temperature_max: stat(ps, "temperature", (v) => Math.max(...v)), wind_speed_mean: stat(ps, "wind_speed", mean),
    wind_speed_max: stat(ps, "wind_speed", (v) => Math.max(...v)), cloud_cover_mean: stat(ps, "cloud_cover", (v) => Math.round(mean(v))),
  }));
  const made = results.map((r) => r.reference_time).sort().at(-1);
  return {
    kind: "weather forecast", zone, source: "SMHI open data, snow1g point forecast", made: made ? local(made) : null,
    units: { temperature: "°C", wind_speed: "m/s", cloud_cover: "% of sky" }, locations: weatherLocations(zone),
    times: "Swedish time", daily, forecast,
    ...(forecast.length ? {} : { note: "No forecast for this period. SMHI forecasts reach about 10 days ahead." }),
  };
}

// Past values with their statistics computed here, so the model never does the arithmetic itself.
async function getHistory(env, { from, to = from, measures: picked = ["price"], group, zone }) {
  if (![from, to].every((d) => /^\d{4}-\d\d-\d\d$/.test(d || ""))) throw new Error("from and to must be YYYY-MM-DD");
  if (to < from) [from, to] = [to, from];
  const MEASURES = measures(zone);
  const unknown = picked.filter((m) => !(m in MEASURES));
  if (unknown.length) throw new Error("Unknown measures: " + unknown.join(", ") + ". Use: " + Object.keys(MEASURES).join(", "));
  const days = (Date.parse(to) - Date.parse(from)) / 864e5 + 1;
  group ||= days <= 2 ? "hour" : days <= 62 ? "day" : "month";
  const key = { hour: 16, day: 10, month: 7 }[group];
  if (!key) throw new Error("group must be hour, day or month");
  if (group === "hour" && days > 7) throw new Error("Use group day or month for more than 7 days.");
  // Same wide UTC window as getPrices; the Swedish days are picked out below.
  const { results } = await env.DB.prepare(
    `SELECT "Time", ${picked.map((m) => `"${MEASURES[m][0]}"`).join(", ")} FROM ${table("hourly", zone)} WHERE time_utc >= ?1 AND time_utc <= ?2 ORDER BY time_utc`
  ).bind(new Date(Date.parse(from + "T00:00:00Z") - 3 * 36e5).toISOString().slice(0, 19) + "Z", to + "T23:00:00Z").all();
  const rows = results.filter((r) => r.Time.slice(0, 10) >= from && r.Time.slice(0, 10) <= to);
  const out = { zone, from, to, group, times: "Swedish time" };
  for (const m of picked) {
    const [col, unit, source] = MEASURES[m];
    const points = rows.filter((r) => r[col] != null).map((r) => ({ time: r.Time.replace("T", " ").slice(0, 16), value: r[col] }));
    const groups = {};
    for (const p of points) (groups[p.time.slice(0, key)] ||= []).push(p);
    out[m] = { unit, source, ...stats(points),
      rows: group === "hour" ? points : Object.entries(groups).map(([period, ps]) => ({ period, ...stats(ps) })) };
  }
  return out;
}

// Mean, and the minimum and maximum with the hour they occurred.
function stats(points) {
  if (!points.length) return { hours: 0, note: "No data for this period." };
  const min = points.reduce((a, b) => (b.value < a.value ? b : a)), max = points.reduce((a, b) => (b.value > a.value ? b : a));
  return { hours: points.length, mean: Math.round((points.reduce((sum, p) => sum + p.value, 0) / points.length) * 1e4) / 1e4, min, max };
}

// The clock hours of a Swedish day and the next one with their prices: index 0-23 the day, 24-47 the next day, each
// { price, low?, high?, kind }. Confirmed prices where published, otherwise the released forecast (getPrices).
async function dayHours(env, zone, day) {
  const hours = [];
  let label = null;
  for (const n of [0, 1]) {
    const r = await getPrices(env, { date: dayAfter(day, n), zone }).catch(() => null);
    for (const p of r?.prices || []) hours[n * 24 + +p.time.slice(11, 13)] = { price: p.price, low: p.low ?? null, high: p.high ?? null, kind: r.kind };
    if (r?.kind === "forecast" && r.prices.length) label = { model: r.model, ...(r.warning ? { warning: r.warning } : {}) };
  }
  return [hours, label];
}

// Today's Swedish date and the minutes of it that have passed.
function swedishNow() {
  const now = new Date().toLocaleString("sv-SE", { timeZone: TZ });
  return { today: now.slice(0, 10), nowMin: +now.slice(11, 13) * 60 + +now.slice(14, 16) };
}

function resolveDate(date, today) {
  const d = String(date || "").trim().toLowerCase();
  if (!d || d === "today" || d === "idag") return today;
  if (d === "tomorrow" || d === "imorgon") return dayAfter(today, 1);
  if (!/^\d{4}-\d\d-\d\d$/.test(d)) throw new Error("date must be YYYY-MM-DD, today or tomorrow");
  return d;
}

const describeAction = (a) => ({ id: a.id, name: a.name, kwh: a.kwh, minutes: a.minutes,
  ...(a.flexible ? {} : { runs_between: `${String(a.earliest).padStart(2, "0")}:00-${String(a.latest).padStart(2, "0")}:00` }),
  ...(a.note ? { assumption: a.note } : {}) });

// get_action_cost: one action's cost at the requested time, the cheapest and dearest times that day, and the saving.
async function actionCost(env, { action, date, start, kwh, minutes, zone }) {
  const catalogue = await loadCatalogue(env);
  if (!action) return { actions: catalogue.map((a) => ({ ...describeAction(a), category: CATEGORIES[a.category] })) };
  let a = findAction(catalogue, action);
  if (!a && !(Number(kwh) > 0))
    throw new Error("Unknown action. Use one of: " + catalogue.map((x) => x.id).join(", ") + ", or give kwh and minutes for something else.");
  a = { ...(a || { id: "custom", name: String(action), minutes: 60, earliest: 0, latest: 24, flexible: true, note: null }),
    ...(Number(kwh) > 0 ? { kwh: Number(kwh), note: "Energy use given by the user." } : {}),
    ...(Number(minutes) > 0 ? { minutes: Math.round(Number(minutes)) } : {}) };
  const { today, nowMin } = swedishNow();
  const startMin = parseStart(start);
  const notes = [];
  let day = resolveDate(date, today);
  if (!date && startMin != null && startMin + a.minutes <= nowMin) {
    day = dayAfter(today, 1);
    notes.push(`${String(start)} has passed today, so this is for tomorrow (${day}).`);
  }
  if (day < today) throw new Error("This tool is for today and later. For past prices use get_history.");
  const [hours, forecast] = await dayHours(env, zone, day);
  if (!hours.slice(0, 24).some(Boolean))
    throw new Error(`No prices or forecast for ${day} yet. Tomorrow's prices are published around 13:00 and the forecast around 13:45.`);
  const p = plan(a, hours, day, { startMin, nowMin: day === today ? nowMin : 0 });
  if (startMin != null && !p.requested) notes.push(`No price is known yet for every hour from ${start} on ${day}.`);
  if (startMin != null && !a.flexible && (startMin < a.earliest * 60 || startMin + a.minutes > a.latest * 60))
    notes.push(`The cheapest time is searched between ${a.earliest}:00 and ${a.latest}:00, when people usually do this.`);
  if (day === today && !p.cheapest) notes.push("There is no time left today to do this; ask about tomorrow.");
  const kind = [p.requested, p.cheapest, p.most_expensive].some((x) => x?.kind === "forecast") ? "forecast" : "confirmed";
  const { options, ...result } = p;
  return {
    kind, ...(kind === "forecast" ? { label: FORECAST_LABEL, ...forecast } : {}), zone, date: day, times: "Swedish time",
    action: describeAction(a), unit: "SEK incl. tax and fees for one use", fees: FEES_TEXT, ...result,
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
}

// Every action's plan for one day (GET /api/costs and the /costs page): the hourly prices once, then each action.
export async function actionCosts(env, { zone, date }) {
  const catalogue = await loadCatalogue(env);
  const { today, nowMin } = swedishNow();
  const day = resolveDate(date, today);
  const [hours, forecast] = await dayHours(env, zone, day);
  return {
    zone, date: day, today, times: "Swedish time", fees: FEES_TEXT, ...(forecast ? { forecast } : {}), categories: CATEGORIES,
    prices: hours.slice(0, 24).map((h, i) => h ? { hour: i, price: h.price, kind: h.kind } : null).filter(Boolean),
    actions: catalogue.map((a) => ({ ...a, ...plan(a, hours, day, { nowMin: day === today ? nowMin : 0 }) })),
  };
}
