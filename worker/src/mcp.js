// Minimal MCP server for LLM clients: Streamable HTTP, JSON responses, no sessions.
// Connect to <site>/mcp with the header "Authorization: Bearer <API key>" (keys are made with POST /api/keys).

const TZ = "Europe/Stockholm";
const UNIT = "SEK/kWh, SE3 spot price excl. VAT and fees, times in Swedish time";
const local = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: TZ }).slice(0, 16);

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
];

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

const TOOL_FUNCTIONS = { get_prices: getPrices, forecast_prices: forecastPrices };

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
  for (const r of (await env.DB.prepare("SELECT run FROM model_runs ORDER BY id DESC").all()).results) {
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
