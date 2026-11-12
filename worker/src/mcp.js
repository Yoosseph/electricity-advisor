// Minimal MCP server for LLM clients: Streamable HTTP, JSON responses, no sessions.
// Connect to <site>/mcp with the header "Authorization: Bearer <API key>" (keys are made with POST /api/keys).

const TZ = "Europe/Stockholm";
const UNIT = "SEK/kWh, SE3 spot price excl. VAT and fees, times in Swedish time";
const local = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: TZ }).slice(0, 16);

// Hourly measurements in D1 that get_history can read: column, unit, where the values come from.
const MEASURES = {
  price: ["SEK_per_kWh", "SEK/kWh", "SE3 spot price excl. VAT and fees (elprisetjustnu.se)"],
  temperature: ["Temperature", "°C", "SMHI observation at Visingsö A"],
  wind_speed: ["Wind Speed", "m/s", "SMHI observation at Växjö A"],
  cloud_cover: ["Cloud Coverage", "%", "SMHI observation at Falsterbo A"],
  radiation: ["Radiation", "W/m²", "SMHI observation at Växjö Sol, mean over the hour"],
  sunshine: ["Sunshine", "seconds of sun per hour", "SMHI observation at Växjö Sol"],
  demand: ["Demand_MW", "MW", "ENTSO-E day-ahead load forecast for SE3"],
};

export const TOOLS = [
  {
    name: "get_prices",
    description: "Confirmed SE3 electricity spot prices for one Swedish calendar day, one value per hour. " +
      "Tomorrow's prices are published around 13:00 Swedish time.",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "Swedish date YYYY-MM-DD. Default: today." } },
    },
  },
  {
    name: "forecast_prices",
    description: "Forecast SE3 electricity spot prices for the hours after the last confirmed price. " +
      "These are model estimates, not market prices.",
    inputSchema: {
      type: "object",
      properties: {
        hours: { type: "integer", minimum: 1, maximum: 72, description: "Hours ahead. Default 24." },
        model: { type: "string", description: "Model name as on /models. Default: the released model with the lowest validation MAE." },
      },
    },
  },
  {
    name: "get_weather_forecast",
    description: "Latest SMHI weather forecast: air temperature (°C), wind speed (m/s) and total cloud cover (%), " +
      "with a summary per Swedish day. Hourly for about 2.5 days ahead, then every 3-12 hours up to 10 days. " +
      "Each value is for the weather station the price models are trained on (temperature Visingsö, wind Växjö, " +
      "clouds Falsterbo), not for the user's own location. Use it for questions like what the weather will be tomorrow.",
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
    description: "Past hourly data from 2022-11-01 on, with the statistics already computed: SE3 spot price, temperature, wind speed, " +
      "cloud cover, solar radiation, sunshine and the SE3 load forecast. Returns the mean, the minimum and maximum with the hour they " +
      "occurred, and one row per hour, day or month. Use it for any question about the past, like the temperature yesterday, the average " +
      "price last month or the coldest day this year, and quote its numbers instead of computing your own. Weather is measured at fixed " +
      "SMHI stations, not at the user's location.",
    inputSchema: {
      type: "object",
      required: ["from"],
      properties: {
        from: { type: "string", description: "First Swedish date, YYYY-MM-DD." },
        to: { type: "string", description: "Last Swedish date, YYYY-MM-DD, included. Default: the same as from." },
        measures: { type: "array", items: { type: "string", enum: Object.keys(MEASURES) }, description: 'Default: ["price"].' },
        group: { type: "string", enum: ["hour", "day", "month"],
          description: "One row per hour, day or month. Default: hour for up to 2 days, day for up to 62 days, otherwise month." },
      },
    },
  },
];

// Where each forecast value is taken (the training stations, see pipeline/sources.py).
export const WEATHER_LOCATIONS = {
  temperature: "Visingsö A (SMHI station 84050), °C at 2 m",
  wind_speed: "Växjö A (SMHI station 64510), m/s at 10 m",
  cloud_cover: "Falsterbo A (SMHI station 52240), % of sky (converted from octas)",
};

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
      try {
        const data = await callTool(env, msg.params.name, msg.params.arguments || {});
        return reply({ content: [{ type: "text", text: JSON.stringify(data) }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: e.message }], isError: true });
      }
    }
    default:
      return fail(-32601, "Method not found: " + msg.method);
  }
}

const TOOL_FUNCTIONS = { get_prices: getPrices, forecast_prices: forecastPrices, get_weather_forecast: getWeatherForecast, get_history: getHistory };

export function callTool(env, name, args) {
  return TOOL_FUNCTIONS[name](env, args);
}

async function getPrices(env, { date }) {
  const day = date || new Date().toLocaleDateString("sv-SE", { timeZone: TZ });
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw new Error("date must be YYYY-MM-DD");
  // A Swedish day starts 1-2 hours before UTC midnight: read a wider UTC window, then keep that day.
  const from = new Date(Date.parse(day + "T00:00:00Z") - 3 * 36e5).toISOString().slice(0, 19) + "Z";
  const { results } = await env.DB.prepare(
    `SELECT "Time", "SEK_per_kWh" FROM hourly WHERE time_utc >= ?1 AND time_utc <= ?2 AND "SEK_per_kWh" IS NOT NULL ORDER BY time_utc`
  ).bind(from, day + "T23:00:00Z").all();
  const prices = results.filter((r) => r.Time.startsWith(day)).map((r) => ({ time: r.Time.replace("T", " ").slice(0, 16), price: r.SEK_per_kWh }));
  return {
    kind: "confirmed", unit: UNIT, date: day, source: "elprisetjustnu.se (Nord Pool day-ahead)", prices,
    ...(prices.length ? {} : { note: "No prices for this day. Tomorrow's prices are published around 13:00." }),
  };
}

async function forecastPrices(env, { hours = 24, model }) {
  hours = Math.min(Math.max(parseInt(hours) || 24, 1), 72);
  const last = await env.DB.prepare(
    `SELECT time_utc FROM hourly WHERE "SEK_per_kWh" IS NOT NULL ORDER BY time_utc DESC LIMIT 1`
  ).first("time_utc");
  const { results: released } = await env.DB.prepare(
    "SELECT model, version, MAX(created_at) AS created_at FROM forecasts WHERE time_utc > ?1 GROUP BY model"
  ).bind(last).all();
  if (!released.length) throw new Error("No forecast has been released yet.");

  // Latest validation MAE per model, from the runs on /models (newest first; test runs are ignored).
  const mae = {};
  for (const r of (await env.DB.prepare("SELECT run FROM model_runs ORDER BY created_at DESC, id DESC").all()).results) {
    const run = JSON.parse(r.run);
    if (run.evaluated_on === "val" && !(run.model in mae)) mae[run.model] = run.metrics?.MAE;
  }
  const pick = model
    ? released.find((r) => r.model === model)
    : released.reduce((a, b) => ((mae[b.model] ?? Infinity) < (mae[a.model] ?? Infinity) ? b : a));
  if (!pick) throw new Error("No released forecast for model " + model + ". Released: " + released.map((r) => r.model).join(", "));

  const { results } = await env.DB.prepare(
    `SELECT time_utc, "SEK_per_kWh" FROM forecasts WHERE model = ?1 AND time_utc > ?2 ORDER BY time_utc LIMIT ?3`
  ).bind(pick.model, last, hours).all();
  return {
    kind: "forecast", unit: UNIT, model: pick.model, model_version: pick.version, validation_MAE: mae[pick.model] ?? null,
    created: local(pick.created_at), last_confirmed_hour: local(last), other_models: released.map((r) => r.model).filter((m) => m !== pick.model),
    forecast: results.map((r) => ({ time: local(r.time_utc), price: r.SEK_per_kWh })),
  };
}

async function getWeatherForecast(env, { date, hours = 48 }) {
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
      `SELECT time_utc, "Time", "Temperature", "Wind Speed", "Cloud Coverage", reference_time FROM weather_forecast ` +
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
    kind: "weather forecast", source: "SMHI open data, snow1g point forecast", made: made ? local(made) : null,
    units: { temperature: "°C", wind_speed: "m/s", cloud_cover: "% of sky" }, locations: WEATHER_LOCATIONS,
    times: "Swedish time", daily, forecast,
    ...(forecast.length ? {} : { note: "No forecast for this period. SMHI forecasts reach about 10 days ahead." }),
  };
}

// Past values with their statistics computed here, so the model never does the arithmetic itself.
async function getHistory(env, { from, to = from, measures = ["price"], group }) {
  if (![from, to].every((d) => /^\d{4}-\d\d-\d\d$/.test(d || ""))) throw new Error("from and to must be YYYY-MM-DD");
  if (to < from) [from, to] = [to, from];
  const unknown = measures.filter((m) => !(m in MEASURES));
  if (unknown.length) throw new Error("Unknown measures: " + unknown.join(", ") + ". Use: " + Object.keys(MEASURES).join(", "));
  const days = (Date.parse(to) - Date.parse(from)) / 864e5 + 1;
  group ||= days <= 2 ? "hour" : days <= 62 ? "day" : "month";
  const key = { hour: 16, day: 10, month: 7 }[group];
  if (!key) throw new Error("group must be hour, day or month");
  if (group === "hour" && days > 7) throw new Error("Use group day or month for more than 7 days.");
  // Same wide UTC window as getPrices; the Swedish days are picked out below.
  const { results } = await env.DB.prepare(
    `SELECT "Time", ${measures.map((m) => `"${MEASURES[m][0]}"`).join(", ")} FROM hourly WHERE time_utc >= ?1 AND time_utc <= ?2 ORDER BY time_utc`
  ).bind(new Date(Date.parse(from + "T00:00:00Z") - 3 * 36e5).toISOString().slice(0, 19) + "Z", to + "T23:00:00Z").all();
  const rows = results.filter((r) => r.Time.slice(0, 10) >= from && r.Time.slice(0, 10) <= to);
  const out = { from, to, group, times: "Swedish time" };
  for (const m of measures) {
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
