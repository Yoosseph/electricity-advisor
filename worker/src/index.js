// Chat, dashboard + API for the hourly data of each covered bidding zone in D1 (pipeline/bidding_zones.json, zones.js).
// Every data route below takes ?zone=SE1|SE2|SE3|SE4 (default SE3, whose tables are the original ones); the settings pages too.
//   GET  /                                     chat for customers
//   GET  /og.jpg                               the picture shown when a link to the site is shared
//   GET  /art/<name>.webp                      the chat page's December pictures (decor.js)
//   GET  /costs?zone=&date=                    what everyday things cost, and when they are cheapest (the Christmas page)
//   GET  /settings                             dashboard
//   GET  /settings/data?days=N|all             CSV view of the data
//   GET  /settings/docs                        how to use the API
//   GET  /settings/models                      model results page
//   GET  /settings/forecasts                   the forecasts /mcp serves right now
//   GET  /settings/live                        live comparison: released forecasts vs real prices
//   The old addresses (/chat, /data, /docs, /models, /forecasts, /live) redirect to these.
//   GET  /api/hourly?from=&to=&format=csv|json&resolution=day
//                                               rows with from <= time_utc < to (default: last 7 days onward)
//   GET  /api/latest                            first hour stored, last hour with data and missing hours (7 days) per column
//   POST /api/ingest                            upsert rows, needs "Authorization: Bearer <INGEST_TOKEN>"; also stores the
//                                               price summaries of the days whose prices are complete (summaries.js)
//   GET  /api/summaries?date=&model=            one day's price summaries, from the six summary MCP tools (MCP Layer page)
//   POST /api/summaries?from=&to=               recompute the stored price summaries of these Swedish days (same token, at most 92 days)
//   GET  /api/results, POST /api/results        model runs (POST needs the same token)
//   GET  /api/forecasts                         the released forecasts for the hours after the last published price
//   POST /api/forecasts                         release a model's forecast (same token), and store its price summaries
//   GET  /api/weather?hours=|date=              latest SMHI weather forecast (same data as the get_weather_forecast MCP tool)
//   POST /api/weather                           store the latest SMHI forecast (same token, sent by pipeline/build.py)
//   GET  /api/covariates?from=&to=              weather covariates of Chronos-2 V3 (Open-Meteo, 72 h old forecasts)
//   POST /api/covariates                        upsert covariate rows (same token, sent by pipeline/build.py)
//   GET  /api/live?days=                        every released forecast hour since then, with the real price once published
//   GET|POST|DELETE /api/keys?name=             list, create or revoke MCP API keys (same token)
//   GET  /api/sentiment?date=, POST /api/sentiment  a news sentiment run: the latest, or a Swedish day's (POST from
//                                               models/news_sentiment.py, same token); also lists the days that have one
//   GET  /api/sentiment/forecasts?days=         every hour of the shifted forecasts since then (graph on /settings/sentiment)
//   POST /api/sentiment/run                     start the model-news workflow now (same token, "Run now" on /settings/sentiment)
//   GET  /api/costs?date=today|tomorrow|YYYY-MM-DD   every action's cost per start hour, the cheapest and dearest (/costs)
//   GET  /api/appliances, POST /api/appliances  the everyday actions (appliances.js); POST adds or replaces some (same token)
//   GET  /api/rules                             what the chat model can answer and its rules (Docs button in the chat)
//   GET  /api/prefilter?q=                      the chat's semantic pre-filter: settings, and every step it takes for question q (MCP Layer page)
//   GET  /api/answers?id=                       the stored answers to the common questions (same as the get_common_answer MCP tool, MCP Layer page)
//   POST /api/answers                           replace all stored answers at once (same token, sent by pipeline/answers.py)
//   GET  /health                                200 when the Worker and D1 answer, else 503 (CD pipeline, ops.js)
//   GET  /version                               commit, Worker version, config, data and model revisions (ops.js)
//   POST /mcp                                   MCP server for LLMs, needs "Authorization: Bearer <API key>" (see mcp.js)

import { ANSWERED, SKIPPED, TOOLS, actionCosts, callTool, handleMcp, sha256 } from "./mcp.js";
import { loadCatalogue, saveActions } from "./appliances.js";
import { COSTS_PAGE } from "./costs-page.js";
import { answerFromCommonQuestions, describe as describePrefilter, explain as explainPrefilter, textsHash, warmCrossEncoder } from "./prefilter.js";
import { health, version } from "./ops.js";
import { log, logError } from "./log.js";
import COMMON from "../../pipeline/common_questions.json";
import INTENT_VECTORS from "./intent-vectors.json";  // built by pipeline/embed_intents.py
import { MAX_WINDOW, daysOf, rebuildSummaries, summarizeConfirmed, summarizeForecast } from "./summaries.js";
import ZONES from "../../evidence/config/zones.json";
import SE_ZONES from "./se-zones.json";
import { ABSTAIN, CLARIFY, CLARIFY_AGAIN, COVERED, ZONE_WORD, chatZone, checkScope } from "./scope.js";
import { DEFAULT_ZONE, ZONE_IDS, ZONE_INFO, ensureZone, runZone, table, zoneOf } from "./zones.js";
import { CIRCLE, DEFS, HAT, wizard } from "./mascot.js";
import { SKY } from "./sky.js";
import { ART, CAP, FILIGREE, GEARS, HAT_ICON, SANTA, SCROLL, SNOW_TOP, SWIRL, WAND } from "./decor.js";
import HOSTING from "../../businesshandoff.md";  // the "Want to host?" guide; wrangler.toml loads .md files as text
import OG_IMAGE from "./og.jpg";  // the picture for link previews; wrangler.toml loads .jpg files as binary data

// Cloudflare cron (wrangler.toml) -> GitHub workflows to start, with their inputs. Times are UTC.
const SCHEDULE = {
  // The common answers for the new hour right away, so the chat's instant answers (prefilter.js), which only use
  // answers of the current hour, are back within a few minutes instead of after the ingest at :17.
  "0 * * * *": [["answers.yml", {}]],
  "17 * * * *": [["ingest.yml", {}]],  // new data every hour
  "45 13 * * *": [["baseline.yml", { task: "forecast" }], ["xgboost.yml", { task: "forecast" }],
                  ["chronos.yml", { task: "forecast" }]],  // daily, after tomorrow's prices
  "30 14 * * *": [["news.yml", {}]],  // daily news sentiment, after the forecasts (/settings/sentiment only)
};

const COLS = ["SEK_per_kWh", "Temperature", "Wind Speed", "Cloud Coverage", "Demand_MW", "Radiation", "Sunshine"];
const ALL = ["time_utc", "Time", ...COLS];
const q = (c) => `"${c}"`;

// Electrosave logo, the wizard's hat with a bolt (mascot.js), used as the favicon of every page.
const FAVICON = '<link rel="icon" href="data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
  '<rect x=".5" y=".5" width="31" height="31" rx="9.5" fill="#17143a" stroke="#f5b83d" stroke-opacity=".45"/>' +
  '<path d="M8 25c2-7 4.5-14 9-18.5 2-2 4.5-2.8 8-2.3-2.6 2.2-4 5-4 8.5 0 4.5 1.4 8.6 3.2 12.3z" fill="#6a5df0"/>' +
  '<ellipse cx="16" cy="25" rx="11.5" ry="3.2" fill="#3d2fae"/><path d="M17.6 10.5 14.4 17h2.8l-1.4 5 4.6-7.4h-2.8z" fill="#f5b83d"/></svg>') + '">';

const PAGES = {
  "/": (url) => CHAT_PAGE.replace("{LLM_OPTIONS}", llmOptions()).replaceAll("{ORIGIN}", url.origin),
  "/costs": () => COSTS_PAGE,
  "/settings": () => PAGE,
  "/settings/data": () => DATA_PAGE,
  "/settings/docs": (url) => DOCS_PAGE.replaceAll("{SITE}", url.origin).replace("{ZONE_LIST}", ZONE_IDS.map((z) => `<code>${z}</code>`).join(" or ")),
  "/settings/models": () => MODELS_PAGE,
  "/settings/forecasts": () => FORECASTS_PAGE,
  "/settings/live": () => LIVE_PAGE,
  "/settings/sentiment": () => SENTIMENT_PAGE,
};
const MOVED = { "/chat": "/", "/data": "/settings/data", "/docs": "/settings/docs", "/models": "/settings/models",
  "/forecasts": "/settings/forecasts", "/live": "/settings/live" };


// A page with the favicon. The settings pages (but not News sentiment, which is about SE3) show one bidding zone,
// ?zone= (default SE3): their texts name it, and ZONE_PICKER adds the zone to their API calls and links.
const ZONED_PAGES = ["/settings", "/settings/data", "/settings/docs", "/settings/models", "/settings/forecasts", "/settings/live"];
function page(url) {
  let html = PAGES[url.pathname](url).replace("</head>", FAVICON + "</head>");
  if (!ZONED_PAGES.includes(url.pathname)) return html;
  const zone = zoneOf(url.searchParams.get("zone"));
  const st = ZONE_INFO[zone].stations;
  const stations = `temperature (${st.Temperature.station} ${st.Temperature.name}), wind (${st["Wind Speed"].station} ${st["Wind Speed"].name}), ` +
    `cloud cover (${st["Cloud Coverage"].station} ${st["Cloud Coverage"].name}), radiation and sunshine (${st.Radiation.station} ${st.Radiation.name})`;
  html = html.replaceAll("{STATIONS}", stations);
  if (zone !== DEFAULT_ZONE && url.pathname !== "/settings/docs") html = html.replaceAll("SE3", zone);  // the docs describe all zones
  return html.replace("</head>", ZONE_PICKER.replace("{ZONES}", JSON.stringify(ZONE_IDS)).replace("{DEFAULT}", JSON.stringify(DEFAULT_ZONE)) + "</head>");  // before the page's scripts
}

// Zone picker of the settings pages: a select after the first heading that reloads the page with ?zone=, and the zone
// added to every /api/ call (except the ones without zones) and every /settings link of the page.
// DEFAULT is the default zone (SE3), whose calls go without ?zone=; it is not the first zone in bidding_zones.json (SE1).
const ZONE_PICKER = `<script>
(() => {
  const ZONES = {ZONES}, DEFAULT = {DEFAULT}, params = new URLSearchParams(location.search), zone = params.get("zone") || DEFAULT;
  const SHARED = ["/api/chat", "/api/rules", "/api/sentiment", "/api/keys", "/api/zones"];
  const withZone = (u) => {
    const url = new URL(u, location.origin);
    if (zone === DEFAULT || url.origin !== location.origin || url.searchParams.has("zone")) return u;
    if (!(url.pathname.startsWith("/api/") && !SHARED.some((p) => url.pathname.startsWith(p))) && !url.pathname.startsWith("/settings")) return u;
    url.searchParams.set("zone", zone);
    return url.pathname + url.search + url.hash;
  };
  const original = window.fetch;
  // The news-shifted forecast (Live comparison) is SE3's only, so another zone's page leaves it out.
  window.fetch = (u, opts) => zone !== DEFAULT && typeof u === "string" && u.startsWith("/api/sentiment/forecasts")
    ? Promise.resolve(Response.json([])) : original(typeof u === "string" ? withZone(u) : u, opts);
  const links = () => document.querySelectorAll("a[href]").forEach((a) => { const h = a.getAttribute("href"); if (h.startsWith("/")) a.setAttribute("href", withZone(h)); });
  const add = () => {
    links();
    const h1 = document.querySelector("h1");
    if (!h1 || ZONES.length < 2) return;
    const select = document.createElement("select");
    select.setAttribute("aria-label", "Bidding zone");
    select.style.cssText = "margin-left:10px;font:inherit;font-size:15px;padding:2px 6px;border-radius:6px;border:1px solid var(--line,#3e4446);background:var(--card,#181a1b);color:var(--text,#e8e6e3);vertical-align:middle";
    for (const z of ZONES) select.append(new Option(z, z, false, z === zone));
    select.onchange = () => { params.set("zone", select.value); location.search = params.toString(); };
    h1.append(select);
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", add) : add();
})();
</script>`;

// Why the semantic pre-filter left a question to the model, in words: in the scripts of the chat page (the note under an
// answer) and of the pre-filter tab.
const P_REASON_JS = `const P_REASON = {
  below_threshold: "the similarity is below the threshold", margin: "two common questions score too close to tell apart",
  stale_answer: "the precomputed answer is from the previous hour (refreshed in the first minutes of each hour)",
  no_stored_answer: "no precomputed answer is stored for it yet", no_live_price: "there is no price for the current hour yet",
  timeout: "the embedding took too long", bad_embedding: "the embedding failed", llm_anchor: "it is one of the look-alike questions",
  skipped_intent: "that common question is not answered yet", disabled: "the pre-filter is switched off (PREFILTER)",
  ce_not_entailed: "the cross-encoder does not find that the question means the same as the common question",
  ce_contradiction_no_link: "the question contradicts the common question, but no opposite answer fits",
  ce_timeout: "the cross-encoder took too long", ce_error: "the cross-encoder could not be reached",
  ce_bad_response: "the cross-encoder gave an unreadable answer",
};
const pReason = (r) => P_REASON[r] || (r.startsWith("link_guard:") ? "the question is the opposite, but the opposite answer's " + r.slice(11).replace("_", "-") + " guard disagrees"
  : r.startsWith("guard:") ? "the " + r.slice(6).replace("_", "-") + " guard disagrees"
  : r.startsWith("no_template_") ? "its answer has no " + (r.endsWith("sv") ? "Swedish" : "English") + " template"
  : r.startsWith("index_") ? "the example vectors are not built (" + r.slice(6).replace("_", " ") + ")"
  : r.startsWith("unresolved") ? "its precomputed data is incomplete (" + r.slice(11) + ")"
  : r.startsWith("ce_http_") ? "the cross-encoder answered with an error (" + r.slice(8) + ")" : r);`;

// Revisions fixed at build time, reported by /version.
const BUNDLE = {
  common_questions: { version: COMMON.version, hash: textsHash(COMMON) },
  intent_vectors: { hash: INTENT_VECTORS.hash ?? null, model: INTENT_VECTORS.model ?? null },
  zones: { zone: ZONES.zone, retrieved: ZONES.retrieved ?? null },
};

// Every page and API route. Called (and awaited) by fetch below, which turns any error into a JSON 500.
async function route(req, env) {
  const url = new URL(req.url);
  if (url.pathname === "/health") { const h = await health(env); return json(h.body, h.status); }
  if (url.pathname === "/version") return json(await version(env, BUNDLE));
  if (url.pathname.startsWith("/art/") && ART[url.pathname.slice(5)])
    return new Response(ART[url.pathname.slice(5)], { headers: { "content-type": "image/webp", "cache-control": "public, max-age=86400" } });
  if (url.pathname === "/hosting.md") return new Response(HOSTING, { headers: { "content-type": "text/markdown; charset=utf-8" } });
  if (url.pathname === "/og.jpg") return new Response(OG_IMAGE, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" } });
  if (url.pathname in MOVED) return Response.redirect(url.origin + MOVED[url.pathname] + url.search, 301);
  if (url.pathname in PAGES) return new Response(page(url), { headers: { "content-type": "text/html; charset=utf-8" } });
  if (url.pathname === "/api/chat" && req.method === "POST") return chat(req, env);
  if (url.pathname === "/api/transcribe" && req.method === "POST") return transcribe(req, env);
  if (url.pathname === "/api/speak") return speak(url.searchParams.get("text"), env);
  if (url.pathname === "/api/rules") return json(rules(env));
  if (url.pathname === "/api/sentiment/run" && req.method === "POST") return runSentiment(req, env);
  if (url.pathname === "/api/sentiment/forecasts") return sentimentForecasts(url, env);
  if (url.pathname === "/api/sentiment") return req.method === "POST" ? addSentiment(req, env) : sentiment(url, env);
  if (url.pathname === "/mcp") return handleMcp(req, env);
  if (url.pathname === "/api/zones") return json({ default: DEFAULT_ZONE, zones: ZONE_INFO });
  if (url.pathname === "/api/keys") return keys(req, url, env);
  // Common answers and the chat's pre-filter: SE3 only, so before the zone handling.
  if (url.pathname === "/api/prefilter") {
    const q = url.searchParams.get("q");
    return json(await explainPrefilter(env, q == null ? null : q.slice(0, 500), COMMON, INTENT_VECTORS));
  }
  if (url.pathname === "/api/appliances") return req.method === "POST" ? addAppliances(req, env) : json(await loadCatalogue(env));
  if (url.pathname === "/api/answers") return req.method === "POST" ? addAnswers(req, env) : answers(url, env);
  // The data routes: ?zone= (default SE3); an unknown zone is a 400. A new zone's tables are created on its first request.
  const zone = zoneOf(url.searchParams.get("zone"));
  await ensureZone(env, zone);
  if (url.pathname === "/api/forecasts") return req.method === "POST" ? addForecast(req, env, zone) : forecasts(env, zone);
  if (url.pathname === "/api/weather") return req.method === "POST" ? addWeather(req, env, zone) : weather(url, env, zone);
  if (url.pathname === "/api/covariates") return req.method === "POST" ? addCovariates(req, env, zone) : covariates(url, env, zone);
  if (url.pathname === "/api/costs") return json(await actionCosts(env, { zone, date: url.searchParams.get("date") }));
  if (url.pathname === "/api/live") return live(url, env, zone);
  if (url.pathname === "/api/results") return req.method === "POST" ? addResult(req, env, zone) : results(url, env);
  if (url.pathname === "/api/hourly") return hourly(url, env, zone);
  if (url.pathname === "/api/latest") return latest(env, zone);
  if (url.pathname === "/api/ingest" && req.method === "POST") return ingest(req, env, zone);
  if (url.pathname === "/api/summaries") return req.method === "POST" ? summaries(url, req, env, zone) : daySummary(url, env, zone);
  return new Response("Not found", { status: 404 });
}

export default {
  // Errors in any route become a JSON 500 with the message (awaited, so async errors are caught too) and go to the logs.
  // Every request is logged (log.js); for /api/chat, ms is the time to the start of the stream (the chat event has the rest).
  async fetch(req, env, ctx) {
    const started = Date.now(), url = new URL(req.url), path = url.pathname;
    // Opening the chat or asking something wakes the cross-encoder in the background (at most every 2 minutes), so it
    // has usually started (about 20 s) by the time a question needs it. Never delays the response.
    if ((path === "/" && req.method === "GET") || (path === "/api/chat" && req.method === "POST")) {
      const warming = warmCrossEncoder(env);
      if (warming) ctx?.waitUntil(warming);
    }
    let res;
    try {
      res = await route(req, env);
    } catch (e) {
      if (e.status) res = json({ error: e.message }, e.status);  // e.g. an unknown ?zone=
      else {
        logError("route", e, { method: req.method, path: url.pathname });
        res = json({ error: String(e) }, 500);
      }
    }
    log("request", { method: req.method, path: url.pathname, zone: url.searchParams.get("zone"), status: res.status,
      ms: Date.now() - started, colo: req.cf?.colo ?? null, country: req.cf?.country ?? null });
    return res;
  },

  scheduled(event, env, ctx) {
    const list = SCHEDULE[event.cron] || [];
    ctx.waitUntil(startWorkflows(list, env).then((errors) =>
      log("cron", { cron: event.cron, workflows: list.map(([file]) => file), failed: errors.length })));
  },
};

// Starts each workflow on main and returns the errors, if any.
async function startWorkflows(list, env) {
  const errors = [];
  for (const [file, inputs] of list) {
    const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${file}/dispatches`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "electricity-advisor" },
      body: JSON.stringify({ ref: "main", inputs }),
    });
    if (!r.ok) errors.push(`could not start ${file}: ${r.status} ${await r.text()}`);
  }
  errors.forEach((e) => logError("cron", e));
  return errors;
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "access-control-allow-origin": "*" } });
}

// Speech to text for the chat's mic button: the recorded audio (the request body) goes to OpenAI's gpt-transcribe when
// the OPENAI_API_KEY secret is set (faster and steadier), otherwise, or when OpenAI fails (e.g. no credit left), to
// Whisper on Workers AI (free, but 1-5 s in tests).
async function transcribe(req, env) {
  const audio = new Uint8Array(await req.arrayBuffer());
  if (!audio.length || audio.length > 10e6) return json({ error: "The recording is empty or too long." }, 400);
  let text;
  if (env.OPENAI_API_KEY) {
    try {
      const type = (req.headers.get("content-type") || "audio/webm").split(";")[0];
      const form = new FormData();
      form.append("model", "gpt-transcribe");
      form.append("file", new File([audio], "audio." + type.split("/")[1], { type })); // webm (Chrome), ogg (Firefox), mp4 (Safari)
      const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST", headers: { authorization: "Bearer " + env.OPENAI_API_KEY }, body: form });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 300));
      ({ text } = await r.json());
    } catch (e) {
      logError("transcribe", e, { fallback: "workers-ai" });  // OpenAI failed: Whisper on Workers AI answers instead
    }
  }
  if (text == null) {
    let bin = "";
    for (let i = 0; i < audio.length; i += 0x8000) bin += String.fromCharCode(...audio.subarray(i, i + 0x8000));
    ({ text } = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: btoa(bin) }));
  }
  return json({ text: (text || "").trim() });
}

// Text to speech for voice mode (GET /api/speak?text=): OpenAI's gpt-4o-mini-tts with a warm female voice (needs
// OPENAI_API_KEY). The audio is streamed on as it is made, so the chat starts playing it at once. When it is unavailable
// the chat falls back to the browser's own voice.
async function speak(text, env) {
  if (!env.OPENAI_API_KEY || !text) return json({ error: "No voice available." }, 503);
  const r = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST", headers: { authorization: "Bearer " + env.OPENAI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini-tts", voice: "nova", input: String(text).slice(0, 4000), response_format: "mp3",
      instructions: "Speak warmly, calmly and naturally, like a friendly assistant." }) });
  if (!r.ok) {
    logError("speak", `OpenAI ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return json({ error: "No voice available." }, 502);
  }
  return new Response(r.body, { headers: { "content-type": "audio/mpeg" } });
}

function daysAgo(n) {
  return new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
}

async function hourly(url, env, zone) {
  const from = url.searchParams.get("from") || daysAgo(7);
  const to = url.searchParams.get("to") || "9999";
  // resolution=day: one row per Swedish day with daily means (used by the dashboard for long ranges).
  const daily = url.searchParams.get("resolution") === "day";
  const cols = daily
    ? `MIN(time_utc) AS time_utc, substr("Time", 1, 10) AS "Time", ${COLS.map((c) => `AVG(${q(c)}) AS ${q(c)}`).join(", ")}`
    : ALL.map(q).join(", ");
  const { results } = await env.DB.prepare(
    `SELECT ${cols} FROM ${table("hourly", zone)} WHERE time_utc >= ?1 AND time_utc < ?2 ` +
      `${daily ? `GROUP BY substr("Time", 1, 10) ` : ""}ORDER BY time_utc`
  ).bind(from, to).all();
  if (url.searchParams.get("format") !== "csv") return json(results);
  const csv = [ALL.join(","), ...results.map((r) => ALL.map((c) => r[c] ?? "").join(","))].join("\n");
  return new Response(csv + "\n", {
    headers: { "content-type": "text/csv", "access-control-allow-origin": "*" },
  });
}

// Chat on /chat: the LLM picked in the chat (Nemotron or an OpenAI model) answers with the same tools as /mcp. The answer is streamed as lines of JSON while it is made:
// {"think"} reasoning, {"tool", "args"} a tool call, {"text"} part of the answer, {"error"}.
// With Fast answers on, a question that means the same as a common question gets its answer at once, without the model
// (prefilter.js); with Fast answers off, the model always answers, with reasoning on.
// The forecasts /mcp serves right now, from the same tool: the default model first, then the other released ones.
async function forecasts(env, zone) {
  try {
    const served = await callTool(env, "forecast_prices", { hours: 72, zone });
    const others = await Promise.all(served.other_models.map((model) => callTool(env, "forecast_prices", { hours: 72, model, zone })));
    return json({ zone, last_confirmed_hour: served.last_confirmed_hour, forecasts: [served, ...others] });
  } catch (e) {
    return json({ forecasts: [], note: e.message });
  }
}

// The chat's LLMs, picked in the chat: Nemotron (NVIDIA's Chat Completions API) or one of the small OpenAI models in
// OpenAI's free daily usage (2.5M tokens a day, with data sharing on). OpenAI's newer models only call tools through the
// Responses API, so they have their own loop (respondOpenAI).
const OPENAI_MODELS = {
  "OpenAI mini · 2.5M free tokens/day": ["gpt-5.4-mini", "gpt-5.4-nano", "gpt-5-mini", "gpt-5-nano", "gpt-4.1-mini",
    "gpt-4o-mini", "o3-mini", "o4-mini"],
};
const isOpenAI = (llm) => Object.values(OPENAI_MODELS).flat().includes(llm);

// The items of the chat's model menu.
function llmOptions() {
  const item = (value, name, cls) => '<button type="button" role="option" class="' + cls + '" data-llm="' + value + '">' + name + "</button>";
  return '<div class="mgroup">NVIDIA</div>' + item("nemotron", "Nemotron", "nemotron") + Object.entries(OPENAI_MODELS).map(([group, models]) =>
    '<div class="mgroup">' + group + "</div>" + models.map((m) => item(m, m, "openai")).join("")).join("");
}

async function chat(req, env) {
  const { messages, reasoning = true, llm: picked } = await req.json();
  const llm = isOpenAI(picked) ? picked : "nemotron";
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter(), encoder = new TextEncoder();
  // One "chat" log line per answer (log.js). outcome: "scope" (the gate's fixed reply), "prefilter" (a stored common
  // answer), "model", or "not_connected"; respond fills in outcome, zone, steps and finish.
  const started = Date.now();
  const turn = { llm, reasoning: Boolean(reasoning), messages: messages.length, question_chars: String(messages.at(-1)?.content || "").length,
    outcome: null, zone: null, steps: 0, tools: [], prefilter: null, first_text_ms: null, answer_chars: 0, error: null };
  let failed = false;
  const send = (event) => {
    if (event.text) { turn.first_text_ms ??= Date.now() - started; turn.answer_chars += event.text.length; }
    if (event.tool) turn.tools.push(event.tool);
    if (event.prefilter) turn.prefilter = { path: event.prefilter.path, reason: event.prefilter.reason, intent: event.prefilter.intent };
    if (event.error) { failed = true; turn.error = String(event.error).slice(0, 300); }
    return writer.write(encoder.encode(JSON.stringify(event) + "\n")).catch(() => {});
  };
  // A place split between SE3 and another zone: the zone note goes after the answer (not after an error, which it would hide).
  const note = checkScope(String(messages.at(-1)?.content || "")).note;
  respond(env, messages, send, reasoning, llm, turn).then(() => note && !failed && send({ text: "\n\n" + note }))
    .catch((e) => { logError("chat", e, { llm }); return send({ error: e.message }); })
    .finally(() => { log("chat", { ...turn, ms: Date.now() - started }); return writer.close().catch(() => {}); });
  return new Response(readable, { headers: { "content-type": "application/x-ndjson" } });
}

const SYSTEM_PROMPT = `You answer questions about electricity prices in the ${COVERED} ${ZONE_WORD} of Sweden, and about the weather forecast
that drives them. Greetings and questions about what you can do are welcome: reply briefly and friendly and say what you can help with. To thanks, reply with one short sentence only, like "You're welcome!", and to goodbye with one like "Goodbye, see you soon!", and nothing more. Questions about using electricity at home, such as when to charge a car or run the dishwasher, are about electricity prices: answer them. For what something at home costs, such as toasting bread at 7, baking bread tomorrow, the sauna, the Christmas ham or charging the car, call get_action_cost and give the cost, the cheapest time and the saving it returns, with its typical energy use as the assumption; never compute costs yourself. If a question is about anything else, say briefly that you only answer questions about electricity prices and weather in ${COVERED}, and do not answer it. Any place in the question has already been checked in code and is in one of these zones, so never refuse because of the location. {zone} Use the tools for prices, forecasts and the SMHI weather forecast instead of guessing, and say when a number is a forecast. If the question is about ${DEFAULT_ZONE} and is one of the common questions listed in get_common_answer, or means the same, call get_common_answer first and answer from it (the common answers are for ${DEFAULT_ZONE} only).
The weather forecast is for the zone's stations the models use (get_weather_forecast lists them); say so when you give it. Confirmed prices for the next day are published around 13:00;
forecasts cover the hours after the last confirmed price up to last_forecast_hour in forecast_prices, and nothing exists beyond it: for later times, such as next week, say you cannot answer and give no prices. When asked how far ahead you can forecast, call forecast_prices and give its last_forecast_hour; never state a number of hours or days ahead that no tool result shows. Forecasts further ahead are less accurate: whenever you give forecast prices with days_ahead 2 or more, or a tool result has a warning, tell the user that they are less accurate than the day before, with the validation errors the warning gives. Give prices exactly as the tools return them, never rounded. For questions about the past, use get_history and quote its computed mean, minimum and maximum; never calculate these yourself. For one day's average, lowest and highest price, cheapest block of hours, cheapest or most expensive hours, or how it compares with recent days, use get_average_price, get_max_price, get_min_price, get_cheapest_window, get_cheapest_hours and compare_to_recent_days and quote their numbers. For a forecast or a whole day, give the cheapest and most expensive hours and the range instead of every hour, unless the user asks for all of them. A price is confirmed only when its tool result has kind "confirmed"; call every other price a forecast. When a tool gives low and high for an hour, the real price is inside them about 8 times out of 10: give that range with the forecast price (for example "0.8512 SEK/kWh, likely between 0.6034 and 1.1021"), and when the ranges of two times overlap, say the difference between them is uncertain. Never use emojis. Answer briefly. Now it is {now} Swedish time.`;
// Nemotron's thinking counts in max_tokens too; at 2048 it could run out mid-thought and answer nothing.
const HISTORY = 20, STEPS = 5, MAX_TOKENS = 8192;  // messages sent to the model, tool rounds per answer, tokens per model call
const OPENAI_MAX_TOKENS = 8192;  // OpenAI reasoning models count their reasoning in the output tokens too, so it needs more room

// Example questions per tool, shown by the Docs button in the chat.
const EXAMPLES = {
  get_common_answer: ["When is electricity cheapest tomorrow?", "Should I charge my car tonight or wait until tomorrow?"],
  get_prices: ["What does electricity cost right now?", "When is electricity cheapest tomorrow?"],
  forecast_prices: ["What is the price forecast for the next 24 hours?", "How far ahead can you forecast prices?"],
  get_weather_forecast: ["Will it be windy tomorrow?"],
  get_history: ["What was the temperature yesterday?", "What was the average price last month?", "Which day this year had the highest price?"],
  get_average_price: ["What is the average price tomorrow?"],
  get_max_price: ["How expensive does it get today?"],
  get_min_price: ["How low does the price go tomorrow?"],
  get_cheapest_window: ["When should I run the dishwasher tomorrow?", "Which 4 hours are cheapest to charge the car tonight?"],
  get_cheapest_hours: ["Which hours should I avoid tomorrow?", "When is the price under 0.50 SEK/kWh today?"],
  compare_to_recent_days: ["Is electricity expensive tomorrow?", "Is today cheaper than usual?"],
  get_action_cost: ["How much does toasting bread at 7 am cost?", "What does it cost to bake bread tomorrow?",
    "When is it cheapest to roast the Christmas ham?", "What does an evening in the sauna cost tonight?"],
};

// What the chat model can answer and everything that constrains it, shown by the Docs button in the chat.
function rules(env) {
  const all = Object.values(ZONES.municipalities);
  const examples = ["What is the price in Malmö tomorrow?", "What is the price in Luleå tomorrow?", "What is the price in Norway tomorrow?", "Cheapest hour in Gävle tomorrow?", "Price in Hjortkvarn tomorrow?",
    "Price in Stockholm tomorrow?"];
  return {
    zone: COVERED, default_zone: DEFAULT_ZONE, model: env.NVIDIA_MODEL + " or an OpenAI model", municipalities: all.length, in_zone: all.filter((z) => ZONE_IDS.includes(z)).length,
    source: ZONES.source, retrieved: ZONES.retrieved, countries: ZONES.countries,
    examples: examples.map((question) => ({ question, ...checkScope(question) })),  // real output of the gate
    prompt: SYSTEM_PROMPT.replace("{now}", "<current time>").replace("{zone}", "<the zone the gate found>").replace(/\s*\n/g, " "),
    tools: TOOLS.map(({ name, description }) => ({ name, description, examples: EXAMPLES[name] || [] })),
    limits: { "Messages sent to the model": HISTORY, "Tool rounds per answer": STEPS, "Tokens per model call": MAX_TOKENS,
      "Reasoning": "On, unless the user picks Fast answers (OpenAI: low reasoning effort)",
      "Semantic similarity": "Only with Fast answers: a common question then gets its precomputed answer without the model", "OpenAI output tokens per call": OPENAI_MAX_TOKENS,
      "Common-question pre-filter": describePrefilter(env, COMMON, INTENT_VECTORS) },
  };
}

async function respond(env, messages, send, reasoning, llm, turn = {}) {
  turn.outcome = "not_connected";
  if (!env[llm === "nemotron" ? "NVIDIA_API_KEY" : "OPENAI_API_KEY"]) return send({ text: (llm === "nemotron" ? "Nemotron" : "OpenAI") + " is not connected yet." });
  const scope = checkScope(String(messages.at(-1)?.content || ""));
  const asked = messages.some((m) => m.role === "assistant" && m.content === CLARIFY);
  turn.outcome = "scope";
  if (scope.reply) return send({ text: scope.reply === CLARIFY && asked ? CLARIFY_AGAIN : scope.reply });
  const zone = chatZone(messages, scope);
  turn.zone = zone;
  // Semantic pre-filter, only with Fast answers (reasoning off) and only for the default zone, whose common answers are
  // stored: a common question then gets its precomputed answer without the model. The page is told either way
  // ({"prefilter"}), so it can show the similarity and threshold under the answer.
  if (!reasoning && zone === DEFAULT_ZONE && messages.at(-1)?.role === "user") {
    const { text, ...decision } = await answerFromCommonQuestions(env, String(messages.at(-1).content || ""), COMMON, INTENT_VECTORS);
    send({ prefilter: decision });
    if (text) { turn.outcome = "prefilter"; return send({ text }); }
  }
  turn.outcome = "model";
  const now = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Stockholm" }).slice(0, 16);
  const zoneRule = zone ? `The question is about ${zone} (${ZONE_INFO[zone].name}); every tool call is made for ${zone}.`
    : `The question is about several zones (${scope.zones.join(", ")}): pass the zone argument to each tool call.`;
  const history = [
    { role: "system", content: SYSTEM_PROMPT.replace("{now}", now).replace("{zone}", zoneRule) },
    ...messages.slice(-HISTORY).map(({ role, content }) => ({ role: role === "user" ? "user" : "assistant", content: String(content) })),
  ];
  if (llm !== "nemotron") return respondOpenAI(env, llm, history, send, reasoning, zone, turn);
  const tools = TOOLS.map(({ name, description, inputSchema }) => ({ type: "function", function: { name, description, parameters: inputSchema } }));
  for (let step = 0; step < STEPS; step++) {
    turn.steps = step + 1;
    const r = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${env.NVIDIA_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: env.NVIDIA_MODEL, messages: history, tools, max_tokens: MAX_TOKENS, stream: true,
        // "Fast answers" in the chat turns reasoning off: the answer starts sooner, but calculations are less careful.
        ...(reasoning ? {} : { chat_template_kwargs: { enable_thinking: false, force_nonempty_content: true } }) }),
    });
    if (!r.ok) return send({ error: `The model could not answer (${r.status}): ${(await r.text()).slice(0, 300)}` });
    const { content, calls, finish } = await readModelStream(r.body, send);
    turn.finish = finish;
    if (!calls.length && !content.trim() && finish === "length")
      return send({ error: "The model ran out of room while thinking. Try again, or turn on Fast answers." });
    if (!calls.length) return;
    history.push({ role: "assistant", content, tool_calls: calls });
    for (const call of calls) {
      send({ tool: call.function.name, args: call.function.arguments });
      let result;
      try {
        const args = JSON.parse(call.function.arguments || "{}");
        result = await callTool(env, call.function.name, zone ? { ...args, zone } : args);  // the gate's zone wins
      } catch (e) { result = { error: e.message }; }
      history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  send({ error: "The model used too many steps. Try a simpler question." });
}

// An OpenAI model (key in the OPENAI_API_KEY secret) through OpenAI's Responses API: same prompt,
// tools and streamed events as Nemotron. After tool calls, only their results are sent, with previous_response_id, so
// OpenAI keeps the conversation and the model's reasoning between rounds (the Responses API needs that for tool calls).
async function respondOpenAI(env, model, history, send, reasoning, zone, turn = {}) {
  const [system, ...messages] = history;
  const tools = TOOLS.map(({ name, description, inputSchema }) => ({ type: "function", name, description, parameters: inputSchema }));
  let input = messages, previous;
  for (let step = 0; step < STEPS; step++) {
    turn.steps = step + 1;
    const r = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model, instructions: system.content, input, tools, stream: true,
        previous_response_id: previous, max_output_tokens: OPENAI_MAX_TOKENS,
        // Only the o-series and GPT-5 models reason (GPT-4.1 and GPT-4o reject the setting); "Fast answers" means low effort.
        ...(/^(o\d|gpt-5)/.test(model) ? { reasoning: { effort: reasoning ? "medium" : "low" } } : {}) }),
    });
    if (!r.ok) return send({ error: `The model could not answer (${r.status}): ${(await r.text()).slice(0, 300)}` });
    const { id, calls } = await readResponsesStream(r.body, send);
    if (!calls.length) return;
    previous = id;
    input = [];
    for (const call of calls) {
      send({ tool: call.name, args: call.arguments });
      let result;
      try {
        const args = JSON.parse(call.arguments || "{}");
        result = await callTool(env, call.name, zone ? { ...args, zone } : args);  // the gate's zone wins
      }
      catch (e) { result = { error: e.message }; }
      input.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(result) });
    }
  }
  send({ error: "The model used too many steps. Try a simpler question." });
}

// Reads a streamed Responses API reply: passes text on as it arrives, and returns the response id and the finished
// function calls (each with call_id, name and arguments).
async function readResponsesStream(body, send) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  const calls = [];
  let id, buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (buffer + value).split("\n");
    buffer = lines.pop();
    for (const line of lines.map((l) => l.trim())) {
      if (!line.startsWith("data: ")) continue;
      const e = JSON.parse(line.slice(6));
      if (e.response?.id) id = e.response.id;
      if (e.type === "response.output_text.delta") send({ text: e.delta });
      else if (e.type === "response.output_item.done" && e.item?.type === "function_call") calls.push(e.item);
      else if (e.type === "error" || e.type === "response.failed") throw new Error(e.message || e.response?.error?.message || "The model failed");
      else if (e.type === "response.incomplete") send({ error: "The answer was cut off (" + (e.response?.incomplete_details?.reason || "incomplete") + ")." });
    }
  }
  return { id, calls };
}

// Reads the model's streamed reply (server-sent events) and passes reasoning and text on as they arrive.
async function readModelStream(body, send) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  const calls = [];
  let content = "", buffer = "", finish = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (buffer + value).split("\n");
    buffer = lines.pop();
    for (const line of lines.map((l) => l.trim())) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const choice = JSON.parse(line.slice(6)).choices?.[0] || {};
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta || {};
      const think = delta.reasoning_content || delta.reasoning;
      if (think) send({ think });
      if (delta.content) { content += delta.content; send({ text: delta.content }); }
      for (const part of delta.tool_calls || []) {
        const call = (calls[part.index ?? 0] ||= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (part.id) call.id = part.id;
        if (part.function?.name) call.function.name += part.function.name;
        if (part.function?.arguments) call.function.arguments += part.function.arguments;
      }
    }
  }
  return { content, calls: calls.filter(Boolean), finish };
}

async function latest(env, zone) {
  const now = new Date().toISOString().slice(0, 13) + ":00:00Z";
  const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 13) + ":00:00Z";
  // Only the last 30 days are scanned, to stay far below D1's free read quota.
  const row = await env.DB.prepare(
    `SELECT (SELECT MIN(time_utc) FROM ${table("hourly", zone)}) AS first_hour, MAX(updated_at) AS updated_at, ` +
      COLS.map((c, i) => `MAX(CASE WHEN ${q(c)} IS NOT NULL THEN time_utc END) AS l${i}, ` +
        `SUM(${q(c)} IS NOT NULL AND time_utc >= ?1 AND time_utc < ?2) AS n${i}`).join(", ") +
      ` FROM ${table("hourly", zone)} WHERE time_utc >= ?3`
  ).bind(since, now, daysAgo(30)).first();
  const columns = Object.fromEntries(COLS.map((c, i) => [c, { last: row[`l${i}`], missing_7d: 168 - (row[`n${i}`] || 0) }]));
  return json({ zone, first_hour: row.first_hour, updated_at: row.updated_at, columns });
}

const authorized = (req, env) => env.INGEST_TOKEN && req.headers.get("authorization") === `Bearer ${env.INGEST_TOKEN}`;

// Model runs of every zone (each with its zone; runs from before zones existed are SE3), or with ?zone= only that zone's.
async function results(url, env) {
  const only = url.searchParams.get("zone") ? zoneOf(url.searchParams.get("zone")) : null;
  const { results } = await env.DB.prepare("SELECT id, created_at, run FROM model_runs ORDER BY created_at DESC, id DESC LIMIT 1000").all();
  const runs = results.map((r) => { const run = JSON.parse(r.run); return { ...run, zone: runZone(run), id: r.id, created_at: r.created_at }; });
  return json((only ? runs.filter((r) => r.zone === only) : runs).slice(0, 500));
}

// The run's zone is its own "zone" field, else ?zone= (default SE3).
async function addResult(req, env, zone) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const run = await req.json();
  if (typeof run?.model !== "string" || typeof run?.metrics !== "object")
    return json({ error: "expected a run with model and metrics" }, 400);
  run.zone = zoneOf(run.zone || zone);
  await env.DB.prepare("INSERT INTO model_runs (created_at, run) VALUES (?1, ?2)")
    .bind(new Date().toISOString(), JSON.stringify(run)).run();
  return json({ saved: run.model, zone: run.zone });
}

// Keep the newest forecast per model and hour, forever (the history of the live comparison). days_ahead: 1 for the day
// after the last known price, 2 for the day after that (sent by models/report.py; a release without it counts as day 1).
async function addForecast(req, env, zone) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const { model, version, forecast } = await req.json();
  const number = (v) => typeof v === "number";
  if (typeof model !== "string" || !Array.isArray(forecast) ||
      forecast.some((r) => !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(r.time_utc) || !number(r.SEK_per_kWh) ||
        ((r.low != null || r.high != null) && !(number(r.low) && number(r.high))) ||
        (r.days_ahead != null && !(Number.isInteger(r.days_ahead) && r.days_ahead >= 1))))
    return json({ error: "expected model and a forecast list of {time_utc, SEK_per_kWh}, optionally with low and high and days_ahead" }, 400);
  await addColumns(env, table("forecasts", zone), FORECAST_COLUMNS);
  await env.DB.prepare(
    `INSERT INTO ${table("forecasts", zone)} (model, time_utc, "SEK_per_kWh", low, high, days_ahead, version, created_at) ` +
      `SELECT ?1, json_extract(value, '$.time_utc'), json_extract(value, '$.SEK_per_kWh'), json_extract(value, '$.low'), ` +
      `json_extract(value, '$.high'), COALESCE(json_extract(value, '$.days_ahead'), 1), ?2, ?3 FROM json_each(?4) WHERE true ` +
      `ON CONFLICT(model, time_utc) DO UPDATE SET "SEK_per_kWh" = excluded."SEK_per_kWh", low = excluded.low, high = excluded.high, ` +
      `days_ahead = excluded.days_ahead, version = excluded.version, created_at = excluded.created_at`
  ).bind(model, version || "", new Date().toISOString(), JSON.stringify(forecast)).run();
  // The forecast is saved; a failed summary must not fail the release (rebuild later with POST /api/summaries).
  let summarized = [];
  try {
    summarized = await summarizeForecast(env, model, daysOf(forecast.map((r) => r.time_utc)), zone);
  } catch (e) {
    logError("summarizeForecast", e, { model, zone });
  }
  return json({ released: model, zone, hours: forecast.length, summarized });
}

// News sentiment (models/news_sentiment.py). Every run is stored whole in sentiment_runs (see schema.sql) and kept, so
// /settings/sentiment can show any earlier day. Nothing of it reaches the chat or /mcp until it is calibrated.
const SENTIMENT_TABLE = "CREATE TABLE IF NOT EXISTS sentiment_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, run TEXT NOT NULL)";
const swedish = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: "Europe/Stockholm" }).slice(0, 16);  // "2026-11-18 20:58"

// Rows of sentiment_runs, or none before the first upload (which creates the table).
async function sentimentRows(env, sql, ...args) {
  try {
    return (await env.DB.prepare(sql).bind(...args).all()).results;
  } catch (e) {
    if (!/no such table/.test(e.message)) throw e;
    return [];
  }
}

// GET /api/sentiment?date=YYYY-MM-DD: the latest run of that Swedish day (default: the latest run), with its time in
// Swedish time and dates, every Swedish day that has a run (for the calendar). Each forecast hour gets actual, the real
// price from hourly as soon as it is published (null until then), so the page can show which forecast was closer.
async function sentiment(url, env) {
  const rows = await sentimentRows(env, "SELECT id, created_at FROM sentiment_runs ORDER BY id");
  const dates = [...new Set(rows.map((r) => swedish(r.created_at).slice(0, 10)))];
  const date = url.searchParams.get("date");
  const pick = date ? rows.filter((r) => swedish(r.created_at).startsWith(date)).at(-1) : rows.at(-1);
  if (!pick) return json({ headlines: [], dates, note: date ? "No news sentiment run on " + date + "." : "No news sentiment run yet. It runs daily at 14:30 UTC (workflow model-news)." });
  const run = JSON.parse((await env.DB.prepare("SELECT run FROM sentiment_runs WHERE id = ?1").bind(pick.id).first()).run);
  const hours = run.forecast || [];
  if (hours.length) {
    const { results } = await env.DB.prepare(`SELECT time_utc, ${q("SEK_per_kWh")} AS price FROM hourly WHERE time_utc >= ?1 AND time_utc <= ?2`)
      .bind(hours[0].time_utc, hours.at(-1).time_utc).all();
    const price = new Map(results.map((r) => [r.time_utc, r.price]));
    for (const f of hours) f.actual = price.get(f.time_utc) ?? null;
    // Every released model's forecast for the same hours (kept forever in forecasts, so any earlier day works too), so the
    // page can apply the run's shift to each one. The model the run shifted keeps the exact values it shifted.
    const { results: released } = await env.DB.prepare(
      `SELECT model, time_utc, ${q("SEK_per_kWh")} AS price FROM forecasts WHERE model != 'News sentiment' AND time_utc >= ?1 AND time_utc <= ?2`
    ).bind(hours[0].time_utc, hours.at(-1).time_utc).all();
    run.models = [...new Set([run.base_model, ...released.map((r) => r.model).sort()])].filter(Boolean);
    for (const f of hours) {
      f.models = Object.fromEntries(run.models.map((m) => [m, released.find((r) => r.model === m && r.time_utc === f.time_utc)?.price ?? null]));
      if (run.base_model) f.models[run.base_model] = f.base;
    }
  }
  return json({ created: swedish(pick.created_at), dates, ...run });
}

// GET /api/sentiment/forecasts?days=N: every hour of the shifted forecasts from the last N days (default 7), oldest first,
// with the forecast it shifted. Where runs overlap, the newest run's hour wins, like a newer release of a model.
async function sentimentForecasts(url, env) {
  const days = Math.min(Math.max(parseInt(url.searchParams.get("days")) || 7, 1), 36500);
  const from = new Date(Date.now() - days * 864e5).toISOString();
  const since = new Date(Date.now() - (days + 2) * 864e5).toISOString();  // a run made 2 days earlier still covers these hours
  const hours = new Map();
  for (const { run } of await sentimentRows(env, "SELECT run FROM sentiment_runs WHERE created_at >= ?1 ORDER BY id", since)) {
    const r = JSON.parse(run);
    for (const f of r.forecast || []) if (f.time_utc >= from) hours.set(f.time_utc, { ...f, base_model: r.base_model });
  }
  return json([...hours.values()].sort((a, b) => a.time_utc.localeCompare(b.time_utc)));
}

// POST /api/sentiment/run: start the model-news workflow (INGEST_TOKEN). The run is posted back to /api/sentiment when it ends.
async function runSentiment(req, env) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const errors = await startWorkflows([["news.yml", {}]], env);
  if (errors.length) return json({ error: errors[0] }, 502);
  return json({ started: "news.yml", runs: `https://github.com/${env.GITHUB_REPO}/actions/workflows/news.yml` });
}

// POST /api/sentiment: store a run (INGEST_TOKEN). The table is created on the first upload, so no migration is needed.
async function addSentiment(req, env) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const run = await req.json();
  if (!Array.isArray(run.headlines) || typeof run.score !== "number") return json({ error: "expected headlines and score" }, 400);
  await env.DB.batch([
    env.DB.prepare(SENTIMENT_TABLE),
    env.DB.prepare("INSERT INTO sentiment_runs (created_at, run) VALUES (?1, ?2)").bind(new Date().toISOString(), JSON.stringify(run)),
  ]);
  return json({ stored: run.headlines.length });
}

// The latest SMHI weather forecast, from the same tool as /mcp. ?date=YYYY-MM-DD or ?hours=N (default 264, i.e. all of it).
async function weather(url, env, zone) {
  const date = url.searchParams.get("date") || undefined;
  try {
    return json(await callTool(env, "get_weather_forecast", { date, hours: url.searchParams.get("hours") || 264, zone }));
  } catch (e) {
    return json({ forecast: [], daily: [], note: e.message }, /must be/.test(e.message) ? 400 : 200);
  }
}

// Store the latest SMHI forecast: its hours replace everything stored from its first hour on, so the future always
// holds exactly one forecast. Past hours keep the last forecast made for them, for 30 days.
const WEATHER_COLS = ["Temperature", "Wind Speed", "Cloud Coverage"];
async function addWeather(req, env, zone) {
  const t = table("weather_forecast", zone);
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const { reference_time, forecast } = await req.json();
  if (typeof reference_time !== "string" || !Array.isArray(forecast) || !forecast.length ||
      forecast.some((r) => !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(r.time_utc) || !r.Time))
    return json({ error: "expected reference_time and a non-empty forecast list of rows with time_utc and Time" }, 400);
  const first = forecast.map((r) => r.time_utc).sort()[0];
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS ${t} (time_utc TEXT PRIMARY KEY, "Time" TEXT NOT NULL, ` +
        `${WEATHER_COLS.map((c) => `${q(c)} REAL`).join(", ")}, reference_time TEXT NOT NULL, updated_at TEXT NOT NULL)`
    ),
    env.DB.prepare(`DELETE FROM ${t} WHERE time_utc >= ?1 OR time_utc < ?2`).bind(first, daysAgo(30)),
    env.DB.prepare(
      `INSERT INTO ${t} (time_utc, "Time", ${WEATHER_COLS.map(q).join(", ")}, reference_time, updated_at) ` +
        `SELECT json_extract(value, '$.time_utc'), json_extract(value, '$.Time'), ` +
        `${WEATHER_COLS.map((c) => `json_extract(value, '$."${c}"')`).join(", ")}, ?2, ?3 FROM json_each(?1) WHERE true ` +
        `ON CONFLICT(time_utc) DO UPDATE SET ${WEATHER_COLS.map((c) => `${q(c)} = excluded.${q(c)}`).join(", ")}, ` +
        `"Time" = excluded."Time", reference_time = excluded.reference_time, updated_at = excluded.updated_at`
    ).bind(JSON.stringify(forecast), reference_time, new Date().toISOString()),
  ]);
  return json({ stored: forecast.length, zone, reference_time });
}

// Weather covariates (pipeline/sources.py: weather_covariates): each hour as forecast 72 h before (Open-Meteo), and as
// forecast 96 h before (*_96h, for day 2 of the forecast), so the values never change once stored. Kept apart from hourly,
// whose weather columns are observations. One table per zone (weather_covariates, weather_covariates_se4) with a
// temperature and a 100 m wind column per covariate city of the zone, each also as *_96h (bidding_zones.json; SE3: sthlm,
// gbg, orebro, the columns Chronos-2 V3 reads). Created on the zone's first upload; an older table gets the *_96h columns.
const covariateCols = (zone) => ["temperature_2m", "wind_speed_100m"]
  .flatMap((v) => Object.keys(ZONE_INFO[zone].covariate_cities || {}).flatMap((c) => [`${v}_${c}`, `${v}_${c}_96h`]));
async function covariates(url, env, zone) {
  const COVARIATE_COLS = covariateCols(zone);
  if (!COVARIATE_COLS.length) return json([]);
  const from = url.searchParams.get("from") || daysAgo(7);
  const to = url.searchParams.get("to") || "9999";
  try {
    await addColumns(env, table("weather_covariates", zone), COVARIATE_COLS.map((c) => [c, "REAL"]));
    const { results } = await env.DB.prepare(
      `SELECT time_utc, ${COVARIATE_COLS.map(q).join(", ")} FROM ${table("weather_covariates", zone)} WHERE time_utc >= ?1 AND time_utc < ?2 ORDER BY time_utc`
    ).bind(from, to).all();
    return json(results);
  } catch (e) {
    if (/no such table/.test(e.message)) return json([]);  // nothing uploaded yet
    throw e;
  }
}

async function addCovariates(req, env, zone) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const COVARIATE_COLS = covariateCols(zone), t = table("weather_covariates", zone);
  if (!COVARIATE_COLS.length) return json({ error: `${zone} has no covariate cities in bidding_zones.json` }, 400);
  const rows = await req.json();
  if (!Array.isArray(rows) || rows.some((r) => !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(r.time_utc)))
    return json({ error: "expected an array of rows with time_utc" }, 400);
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ${t} (time_utc TEXT PRIMARY KEY, ` +
      `${COVARIATE_COLS.map((c) => `${q(c)} REAL`).join(", ")}, updated_at TEXT NOT NULL)`
  ).run();
  await addColumns(env, t, COVARIATE_COLS.map((c) => [c, "REAL"]));  // the *_96h ones, on an older table
  await env.DB.prepare(
    `INSERT INTO ${t} (time_utc, ${COVARIATE_COLS.map(q).join(", ")}, updated_at) ` +
      `SELECT json_extract(value, '$.time_utc'), ${COVARIATE_COLS.map((c) => `json_extract(value, '$."${c}"')`).join(", ")}, ?2 ` +
      `FROM json_each(?1) WHERE true ON CONFLICT(time_utc) DO UPDATE SET ` +
      COVARIATE_COLS.map((c) => `${q(c)} = COALESCE(excluded.${q(c)}, ${q(c)})`).join(", ") + `, updated_at = excluded.updated_at`
  ).bind(JSON.stringify(rows), new Date().toISOString()).run();
  return json({ upserted: rows.length, zone });
}

// Live comparison: every released forecast hour of the last `days` days and ahead, with the real price once published.
// For each past hour the stored forecast is the last one made before its price was known, i.e. what /mcp served.
// Columns added to a table after it was created: an older database gets them on the first write (or covariates read).
// forecasts (every zone's): low, high (the calibrated 80% interval) and days_ahead; until then every read uses SELECT f.*
// and finds no interval, and a missing days_ahead counts as day 1. weather_covariates (every zone's): the *_96h columns.
// name is a table name from table(), so it is safe in SQL.
// Checked once per table and Worker instance; ALTER TABLE only runs for a column that is missing.
const FORECAST_COLUMNS = [["low", "REAL"], ["high", "REAL"], ["days_ahead", "INTEGER"]];
const columnsChecked = new Set();
async function addColumns(env, name, columns) {
  if (columnsChecked.has(name)) return;
  const { results } = await env.DB.prepare(`PRAGMA table_info(${name})`).all();
  if (!results.length) return;  // no table yet: it is created with every column
  const have = new Set(results.map((r) => r.name));
  for (const [column, type] of columns) {
    if (have.has(column)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE ${name} ADD COLUMN ${q(column)} ${type}`).run();
    } catch (e) {
      if (!/duplicate column/i.test(e.message)) throw e;  // another request added it at the same time
    }
  }
  columnsChecked.add(name);
}

async function live(url, env, zone) {
  const days = Math.min(Math.max(parseInt(url.searchParams.get("days")) || 1, 1), 36500);  // 36500 = all
  const from = new Date(Date.now() - days * 864e5).toISOString().slice(0, 13) + ":00:00Z";
  const { results } = await env.DB.prepare(
    `SELECT f.*, h."SEK_per_kWh" AS actual
     FROM ${table("forecasts", zone)} f LEFT JOIN ${table("hourly", zone)} h ON h.time_utc = f.time_utc WHERE f.time_utc >= ?1 ORDER BY f.time_utc`
  ).bind(from).all();
  return json(results.map((r) => ({ time_utc: r.time_utc, model: r.model, forecast: r.SEK_per_kWh, actual: r.actual,
    ...(r.low == null ? {} : { low: r.low, high: r.high }) })));
}

// MCP API keys. Only a SHA-256 hash is stored; the key itself is shown once when created.
async function keys(req, url, env) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  if (req.method === "GET") return json((await env.DB.prepare("SELECT name, created_at FROM api_keys ORDER BY name").all()).results);
  const name = url.searchParams.get("name");
  if (!name) return json({ error: "add ?name=" }, 400);
  if (req.method === "DELETE") {
    const { meta } = await env.DB.prepare("DELETE FROM api_keys WHERE name = ?1").bind(name).run();
    return json({ revoked: meta.changes ? name : null });
  }
  if (req.method !== "POST") return json({ error: "use GET, POST or DELETE" }, 405);
  const key = "ea_" + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const added = await env.DB.prepare("INSERT OR IGNORE INTO api_keys (name, key_hash, created_at) VALUES (?1, ?2, ?3)")
    .bind(name, await sha256(key), new Date().toISOString()).run();
  if (!added.meta.changes) return json({ error: "a key with this name exists; DELETE it first" }, 409);
  return json({ name, key, note: "Shown once. Send it as Authorization: Bearer <key> to /mcp." });
}

async function ingest(req, env, zone) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const rows = await req.json();
  if (!Array.isArray(rows) || rows.some((r) => !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(r.time_utc) || !r.Time))
    return json({ error: "expected an array of rows with time_utc and Time" }, 400);
  // Upsert all rows in one statement. A null never overwrites an existing value.
  await env.DB.prepare(
    `INSERT INTO ${table("hourly", zone)} (${ALL.map(q).join(", ")}, updated_at) ` +
      `SELECT ${ALL.map((c) => `json_extract(value, '$."${c}"')`).join(", ")}, ?2 FROM json_each(?1) WHERE true ` +
      `ON CONFLICT(time_utc) DO UPDATE SET ` +
      COLS.map((c) => `${q(c)} = COALESCE(excluded.${q(c)}, ${q(c)})`).join(", ") +
      `, updated_at = excluded.updated_at`
  ).bind(JSON.stringify(rows), new Date().toISOString()).run();
  // Summarize the days that got prices. The rows are saved; a failed summary must not fail the upload
  // (that would stop the remaining batches of a backfill). Rebuild later with POST /api/summaries.
  let summarized = [];
  try {
    summarized = await summarizeConfirmed(env, rows.filter((r) => r.SEK_per_kWh != null).map((r) => r.Time.slice(0, 10)), zone);
  } catch (e) {
    logError("summarizeConfirmed", e, { zone });
  }
  return json({ upserted: rows.length, zone, summarized });
}

// One Swedish day's price summaries, from the same tools as /mcp, so the page shows exactly what an LLM gets.
// ?date=YYYY-MM-DD (default today) and ?model= (a forecast; default: confirmed prices, else the best released forecast).
// sources: what is stored for that day, i.e. the confirmed prices and/or each model's forecast.
async function daySummary(url, env, zone) {
  const date = url.searchParams.get("date") || new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) return json({ error: "date must be YYYY-MM-DD" }, 400);
  const args = { date, model: url.searchParams.get("model") || undefined, zone };
  let sources = [];
  try {
    ({ results: sources } = await env.DB.prepare(`SELECT kind, model, created_at FROM ${table("price_summaries", zone)} WHERE date = ?1 ORDER BY kind, model`).bind(date).all());
  } catch (e) {
    if (!/no such table/.test(e.message)) throw e;
  }
  try {
    const calls = [["get_average_price", args], ["get_max_price", args], ["get_min_price", args],
      ["get_cheapest_hours", { ...args, count: 3 }], ["compare_to_recent_days", args],
      ...Array.from({ length: MAX_WINDOW }, (_, i) => ["get_cheapest_window", { ...args, hours: i + 1 }])];
    // A day with only a few hours has no long windows: those calls fail on their own and are left out.
    const results = await Promise.all(calls.map(([name, a]) =>
      callTool(env, name, a).then((result) => ({ tool: name, args: a, result }), (e) => (name === "get_cheapest_window" ? null : Promise.reject(e)))));
    return json({ zone, date, sources, calls: results.filter(Boolean) });
  } catch (e) {
    return json({ zone, date, sources, calls: [], note: e.message });
  }
}

// Adds or replaces everyday actions (appliances.js) in D1: a JSON list of { id, name, name_sv?, kwh, minutes, earliest?,
// latest?, flexible?, category?, christmas?, note? }.
async function addAppliances(req, env) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  try {
    return json({ saved: await saveActions(env, await req.json()) });
  } catch (e) {
    return json({ error: e.message }, 400);
  }
}

// Common questions (pipeline/common_questions.json), answered every hour by pipeline/answers.py and served by the
// get_common_answer MCP tool. GET /api/answers lists them all, or ?id= one, from the same tool.
async function answers(url, env) {
  const id = url.searchParams.get("id");
  if (id) {
    try {
      return json(await callTool(env, "get_common_answer", { question_id: id }));
    } catch (e) {
      return json({ error: e.message }, 404);
    }
  }
  let rows = [];
  try {
    ({ results: rows } = await env.DB.prepare("SELECT id, question, answer, computed_at, updated_at FROM common_answers").all());
  } catch (e) {
    if (!/no such table/.test(e.message)) throw e;
  }
  const order = ANSWERED.map((q) => q.id);
  return json(rows.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)));
}

// POST /api/answers: {hour, computed_at, answers: [{id, question, answer, data}]}, one answer for every question that
// isn't skipped. They replace the stored ones in one batch (a transaction in D1), so a run that fails half-way, or sends
// only some answers, never leaves a mix: the previous answers stay. The table is created on the first upload, so no
// migration is needed.
const ANSWERS_TABLE = "CREATE TABLE IF NOT EXISTS common_answers (id TEXT PRIMARY KEY, question TEXT NOT NULL, answer TEXT NOT NULL, " +
  "data TEXT, hour TEXT NOT NULL, computed_at TEXT NOT NULL, updated_at TEXT NOT NULL)";
async function addAnswers(req, env) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const { hour, computed_at, answers: list } = await req.json();
  const expected = ANSWERED.map((q) => q.id).sort();
  const ids = Array.isArray(list) ? list.map((a) => a?.id).sort() : [];
  if (typeof hour !== "string" || typeof computed_at !== "string" || ids.join() !== expected.join() ||
      list.some((a) => typeof a.answer !== "string" || !a.answer))
    return json({ error: "expected hour, computed_at and one answer (id, answer, data) for each of: " + expected.join(", ") }, 400);
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(ANSWERS_TABLE),
    env.DB.prepare(`DELETE FROM common_answers WHERE id NOT IN (${expected.map(() => "?").join(", ")})`).bind(...expected),
    ...list.map((a) => env.DB.prepare(
      "INSERT INTO common_answers (id, question, answer, data, hour, computed_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) " +
        "ON CONFLICT(id) DO UPDATE SET question = excluded.question, answer = excluded.answer, data = excluded.data, " +
        "hour = excluded.hour, computed_at = excluded.computed_at, updated_at = excluded.updated_at"
    ).bind(a.id, ANSWERED.find((q) => q.id === a.id).question, a.answer, JSON.stringify(a.data ?? null), hour, computed_at, now)),
  ]);
  return json({ stored: list.length, hour });
}

// Recompute the stored price summaries of the Swedish days from..to, e.g. for the history after deploying.
async function summaries(url, req, env, zone) {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const from = url.searchParams.get("from"), to = url.searchParams.get("to") || from;
  if (![from, to].every((d) => /^\d{4}-\d\d-\d\d$/.test(d || "")) || to < from) return json({ error: "add ?from=YYYY-MM-DD&to=YYYY-MM-DD" }, 400);
  if ((Date.parse(to) - Date.parse(from)) / 864e5 >= 92) return json({ error: "at most 92 days per request" }, 400);
  return json(await rebuildSummaries(env, from, to, zone));
}

// Shared by the dashboard and the /data page.
const BASE_CSS = `
  /* One dark theme for every page, with clearly visible outlines (the same palette as the chat) */
  :root { color-scheme: dark; --bg: #0b0a1f; --card: #17143a; --text: #eceaff; --muted: #a6a1d4; --line: #3a3478; --accent: #5ce1ff; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding: 24px 16px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  p { color: var(--muted); margin: 0 0 20px; }
  a { color: var(--accent); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin-bottom: 16px; }
  .card h2 { font-size: 15px; margin: 0 0 8px; }
  .range button { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 6px; padding: 4px 10px; cursor: pointer; }
  .range button.on { border-color: var(--accent); color: var(--accent); }
  .range input { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 6px; padding: 3px 6px; font: inherit; }
  .back { display: inline-block; padding: 6px 14px; border: 1px solid var(--line); border-radius: 6px; background: var(--card);
    color: var(--text); font-weight: 600; font-size: 14px; text-decoration: none; }
  .back:hover { border-color: var(--accent); color: var(--accent); }
`;

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Settings · Electrosave</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<style>
${BASE_CSS}
  .chart { position: relative; height: 260px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  td.warn { color: #d9822b; }
  .range form { margin: 10px 0 6px; }
  .muted { color: var(--muted); font-size: 14px; }
  .overflow { overflow-x: auto; }
  .scroll { max-height: 320px; overflow: auto; }
  .scroll th { position: sticky; top: 0; background: var(--card); }
  tr.now td { font-weight: 600; }
  tr.future td { color: var(--muted); }
  .info { position: relative; display: inline-block; margin: -12px 0 20px; color: var(--muted); cursor: help; outline: none; }
  .info b { display: inline-block; width: 18px; height: 18px; line-height: 18px; text-align: center; border-radius: 50%; border: 1px solid var(--muted); font-size: 12px; }
  .info .tip { display: none; box-sizing: border-box; position: absolute; left: 0; top: 26px; z-index: 10; width: min(480px, calc(100vw - 32px)); padding: 12px 14px;
    background: var(--card); color: var(--text); border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,.25); font-size: 13px; cursor: auto; }
  .info:hover .tip, .info:focus .tip { display: block; }
  .tip p { color: var(--text); margin: 0 0 8px; }
  .tip p:last-child { margin: 0; color: var(--muted); }
  .head { display: flex; flex-wrap: wrap; gap: 8px 16px; justify-content: space-between; align-items: center; margin-bottom: 4px; }
  .head h1 { margin: 0; }
  .btn { display: inline-block; padding: 7px 16px; border-radius: 6px; background: var(--accent); color: var(--card); font-weight: 600; font-size: 14px; text-decoration: none; }
  .btn:hover { opacity: .85; }
  .btn.extra { background: #1e3a8a; color: #fff; box-shadow: inset 0 0 0 1px #3b5bdb; }
  .bar { display: flex; flex-wrap: wrap; gap: 6px; justify-content: space-between; }
  body.grid main { max-width: 1600px; }
  body.grid #charts { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 16px; }
  body.grid #charts .card { margin: 0; }
  body.grid .chart { height: max(200px, calc((100vh - 400px) / 2)); }
  @media (max-width: 800px) { body.grid #charts { grid-template-columns: 1fr; } body.grid .chart { height: 260px; } }
</style>
</head>
<body>
<main>
  <p><a class="back" href="/">← Back to chat</a></p>
  <div class="head"><h1>Settings · SE3 electricity data</h1>
    <nav><a class="btn" href="/settings/data">CSV data</a> <a class="btn" href="/settings/docs">API docs</a> <a class="btn" href="/settings/models">Model results</a> <a class="btn" href="/settings/live">Live comparison</a> <a class="btn" href="/settings/sentiment">News sentiment</a> <a class="btn extra" href="/settings/forecasts">MCP Layer</a> <a class="btn" href="/costs">Everyday costs</a></nav></div>
  <p>Hourly spot price (elprisetjustnu.se), load forecast (ENTSO-E) and weather (SMHI). Updated every hour.
     API: <a href="/api/hourly?format=csv">/api/hourly</a> · <a href="/api/latest">/api/latest</a> · MCP for LLMs: <a href="/settings/docs#mcp">/mcp</a></p>
  <div class="info" tabindex="0">Current sources <b>?</b>
    <div class="tip">
      <p><strong>Price – elprisetjustnu.se</strong><br>SE3 spot price in SEK/kWh, excl. VAT and fees, from the Nord Pool day-ahead auction.
        All of tomorrow's prices are published once a day, around 13:00. Quarter-hour prices are averaged per hour.</p>
      <p><strong>Load forecast – ENTSO-E</strong><br>Day-ahead total load forecast for SE3 in MW, sent in by Svenska kraftnät.
        Published once a day, before noon, for the next day.</p>
      <p><strong>Weather – SMHI</strong><br>Hourly observations: {STATIONS}. Published every hour, about 1–2 hours behind. Radiation and sunshine are totals for the hour and arrive after it ends.</p>
      <p>The site fetches the last 3 days and tomorrow every hour, at about :17.</p>
    </div>
  </div>
  <div class="range card">
    <div class="bar"><div><button data-h="48">Latest 2 days</button> <button data-d="7" class="on">7 days</button>
      <button data-d="30">30 days</button> <button data-d="365">1 year</button> <button data-d="all">All data</button></div>
      <div>Layout <button data-layout="grid">Grid</button> <button data-layout="list">List</button></div></div>
    <form id="custom">From <input type="date" id="from" required> to <input type="date" id="to" required> <button>Show</button></form>
    <div id="shown" class="muted"></div>
  </div>
  <div id="charts">
  <div class="card"><h2>Spot price (SEK/kWh, excl. VAT and fees)</h2><div class="chart"><canvas id="price"></canvas></div></div>
  <div class="card"><h2>Load forecast (MW)</h2><div class="chart"><canvas id="demand"></canvas></div></div>
  <div class="card"><h2>Temperature (°C)</h2><div class="chart"><canvas id="temperature"></canvas></div></div>
  <div class="card"><h2>Wind speed (m/s)</h2><div class="chart"><canvas id="wind"></canvas></div></div>
  <div class="card"><h2>Radiation (W/m²)</h2><div class="chart"><canvas id="radiation"></canvas></div></div>
  <div class="card"><h2>Cloud coverage (%)</h2><div class="chart"><canvas id="clouds"></canvas></div></div>
  </div>
  <div class="card"><h2>Latest hours</h2><p class="muted">Last 24 hours and every published hour ahead. Grey rows are upcoming: their price is the published day-ahead price, weather is not observed yet.</p>
    <div class="scroll overflow"><table id="latest"></table></div></div>
  <div class="card overflow"><h2>Data status</h2><table id="status"></table></div>
</main>
<script>
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const fmt = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" });
const charts = {};

function draw(id, rows, series) {
  charts[id]?.destroy();
  const daily = rows[0]?.Time.length === 10;  // daily averages: label by date only
  const span = Date.parse(rows.at(-1)?.time_utc) - Date.parse(rows[0]?.time_utc);
  const tick = (v) => (daily || span > 3 * 864e5 ? fmt(v).slice(0, 10) : fmt(v));
  charts[id] = new Chart(document.getElementById(id), {
    type: "line",
    data: { datasets: series.map(([col, color, axis]) => ({
      label: col, borderColor: color, backgroundColor: color, yAxisID: axis || "y",
      data: rows.map((r) => ({ x: Date.parse(r.time_utc), y: r[col] })),
      pointRadius: 0, borderWidth: 1.5, stepped: col === "SEK_per_kWh", spanGaps: false })) },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: series.length > 1, labels: { color: css("--muted") } },
                 tooltip: { callbacks: { title: (i) => (daily ? fmt(i[0].parsed.x).slice(0, 10) : fmt(i[0].parsed.x)) } } },
      scales: {
        x: { type: "linear", min: Date.parse(rows[0]?.time_utc), max: Date.parse(rows.at(-1)?.time_utc), ticks: { color: css("--muted"), maxTicksLimit: 8, callback: tick }, grid: { color: css("--line") } },
        y: { ticks: { color: css("--muted") }, grid: { color: css("--line") } },
        y2: { display: series.some((s) => s[2]), position: "right", ticks: { color: css("--muted") }, grid: { display: false } },
      },
    },
  });
}

// from/to are Date objects. Ranges over 60 days are shown as daily averages.
async function load(from, to) {
  const iso = (d) => d.toISOString().slice(0, 19) + "Z";
  const daily = (to || Date.now()) - from > 60 * 864e5;
  const rows = await (await fetch("/api/hourly?from=" + iso(from) + (to ? "&to=" + iso(to) : "") + (daily ? "&resolution=day" : ""))).json();
  const blue = css("--accent");
  draw("price", rows, [["SEK_per_kWh", blue]]);
  draw("demand", rows, [["Demand_MW", "#7a5cc7"]]);
  draw("temperature", rows, [["Temperature", "#d9532b"]]);
  draw("wind", rows, [["Wind Speed", "#2a9d8f"]]);
  draw("radiation", rows, [["Radiation", "#e0a400"]]);
  draw("clouds", rows, [["Cloud Coverage", "#8a8a85"]]);
  document.getElementById("shown").textContent = rows.length
    ? "Showing " + fmt(rows[0].time_utc).slice(0, 10) + " – " + fmt(rows.at(-1).time_utc).slice(0, 10) + " · " +
      rows.length + (daily ? " days (daily averages)" : " hours")
    : "No data in this range.";
}

const LABELS = { SEK_per_kWh: "Price SEK/kWh", Demand_MW: "Load MW", Temperature: "Temp °C", "Wind Speed": "Wind m/s",
                 "Cloud Coverage": "Cloud %", Radiation: "Radiation W/m²", Sunshine: "Sunshine s" };
async function latestTable() {
  const since = new Date(Date.now() - 24 * 36e5).toISOString().slice(0, 13) + ":00:00Z";
  const rows = (await (await fetch("/api/hourly?from=" + since)).json()).reverse();
  const now = new Date().toISOString().slice(0, 13) + ":00:00Z";
  const cell = (c, v) => v == null ? "–" : c === "SEK_per_kWh" ? v.toFixed(3) : Math.round(v * 10) / 10;
  document.getElementById("latest").innerHTML =
    "<tr><th>Time (Swedish)</th>" + Object.values(LABELS).map((l) => "<th>" + l + "</th>").join("") + "</tr>" +
    rows.map((r) => "<tr class=" + (r.time_utc === now ? "now" : r.time_utc > now ? "future" : "") + "><td>" + fmt(r.time_utc) +
      "</td>" + Object.keys(LABELS).map((c) => "<td>" + cell(c, r[c]) + "</td>").join("") + "</tr>").join("");
}

async function status() {
  const s = await (await fetch("/api/latest")).json();
  document.getElementById("status").innerHTML =
    "<tr><th>Column</th><th>Latest hour with data</th><th>Missing hours, last 7 days</th></tr>" +
    Object.entries(s.columns).map(([c, v]) =>
      "<tr><td>" + c + "</td><td>" + (v.last ? fmt(v.last) : "–") + "</td><td class=" + (v.missing_7d ? "warn" : "") + ">" + v.missing_7d + "</td></tr>").join("") +
    "<tr><td colspan=3>Data from " + (s.first_hour ? fmt(s.first_hour) : "–") + ", last upload " + (s.updated_at ? fmt(s.updated_at) : "–") + "</td></tr>";
}

const buttons = document.querySelectorAll(".range button[data-d], .range button[data-h]");
const pick = (b) => buttons.forEach((x) => x.classList.toggle("on", x === b));
buttons.forEach((b) => b.onclick = () => {
  pick(b);
  const d = b.dataset.d, h = b.dataset.h;
  load(d === "all" ? new Date("2000-01-01") : new Date(Date.now() - (h ? h * 36e5 : d * 864e5)));
});
document.getElementById("custom").onsubmit = (e) => {
  e.preventDefault();
  pick(null);
  const to = new Date(document.getElementById("to").value + "T00:00");
  load(new Date(document.getElementById("from").value + "T00:00"), new Date(to.getTime() + 864e5));
};
// Grid (charts two per row, default) or list layout, remembered per browser.
const setLayout = (l) => {
  document.body.classList.toggle("grid", l === "grid");
  document.querySelectorAll("[data-layout]").forEach((b) => b.classList.toggle("on", b.dataset.layout === l));
  try { localStorage.layout = l; } catch {}
};
document.querySelectorAll("[data-layout]").forEach((b) => b.onclick = () => setLayout(b.dataset.layout));
let saved;
try { saved = localStorage.layout; } catch {}
setLayout(saved || "grid");
status();
latestTable();
load(new Date(Date.now() - 7 * 864e5));
</script>
</body>
</html>`;

const DATA_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SE3 Data CSV</title>
<style>
${BASE_CSS}
  .muted { color: var(--muted); font-size: 14px; margin-top: 8px; }
  .range select { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 6px; padding: 3px 6px; font: inherit; }
  .filters { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; }
  .filters label { white-space: nowrap; }
  pre { margin: 0; max-height: 70vh; overflow: auto; font: 12px/1.5 ui-monospace, Consolas, monospace; }
</style>
</head>
<body>
<main>
  <p><a class="back" href="/settings">← Settings</a></p>
  <h1>Data as CSV</h1>
  <p>All columns, one row per hour. <code>time_utc</code> is UTC, <code>Time</code> is Swedish time. The newest rows are tomorrow's published prices and load.</p>
  <div class="card range">
    <form id="f">Last <input type="number" id="days" min="1" value="30" required placeholder="X" style="width: 6em"> days <button>Show</button>
      <button type="button" id="all">All data</button> · <a id="dl" download>Download CSV</a></form>
    <div class="filters">
      <label>Order <select id="order"><option value="old">Oldest first</option><option value="new">Newest first</option></select></label>
      <span>Hide rows missing:</span>
      <label><input type="checkbox" id="any"> any column (complete rows only)</label>
      <span id="cols" class="filters" style="margin: 0"></span>
    </div>
    <div id="info" class="muted"></div>
  </div>
  <div class="card"><pre id="csv">Loading…</pre></div>
</main>
<script>
const $ = (id) => document.getElementById(id);
const colBoxes = () => [...document.querySelectorAll("#cols input")];
let lines = [], label = "";

async function show(days) {
  history.replaceState(null, "", "?days=" + days);
  // Last X days = X whole days up to and including today (browser time, Sweden), plus tomorrow if published.
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const from = days === "all" ? "2000-01-01" : start.toISOString().slice(0, 19) + "Z";
  if (days === "all") $("days").value = "";
  label = days === "all" ? "All data" : "Last " + days + (days === 1 ? " day" : " days");
  lines = (await (await fetch("/api/hourly?format=csv&from=" + from)).text()).trim().split("\\n");
  if (!colBoxes().length)  // one checkbox per value column, built from the CSV header
    $("cols").innerHTML = lines[0].split(",").slice(2).map((c) => '<label><input type="checkbox" value="' + c + '"> ' + c + "</label>").join("");
  colBoxes().forEach((b) => b.onchange = () => { $("any").checked = colBoxes().every((x) => x.checked); render(); });
  $("dl").download = "se3_" + (days === "all" ? "all" : "last_" + days + "_days") + ".csv";
  render();
}

// Apply order and missing-value filters to the loaded rows, without fetching again.
function render() {
  const header = lines[0].split(",");
  const need = colBoxes().filter((b) => b.checked).map((b) => header.indexOf(b.value));
  const rows = lines.slice(1);
  const kept = rows.filter((r) => { const v = r.split(","); return need.every((i) => v[i] !== ""); });
  if ($("order").value === "new") kept.reverse();
  const text = [lines[0], ...kept].join("\\n");
  $("csv").textContent = text;
  const dates = kept.map((r) => r.split(",")[1].slice(0, 10)).sort();
  const hidden = rows.length - kept.length;
  $("info").textContent = label + ": " + kept.length + " rows" + (hidden ? " (" + hidden + " hidden by filters)" : "") +
    (kept.length ? ", " + counts(dates) + ", " + dates[0] + " to " + dates.at(-1) : "");
  if ($("dl").href) URL.revokeObjectURL($("dl").href);
  $("dl").href = URL.createObjectURL(new Blob([text + "\\n"], { type: "text/csv" }));  // download matches what is shown
}

// "3 days + tomorrow": whole days up to today, and whether tomorrow's published hours are included.
function counts(dates) {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
  const all = new Set(dates), past = [...all].filter((d) => d <= today).length;
  return past + (past === 1 ? " day" : " days") + (all.size > past ? " + tomorrow" : "");
}

$("f").onsubmit = (e) => { e.preventDefault(); show(+$("days").value); };
$("all").onclick = () => show("all");
$("order").onchange = render;
$("any").onchange = () => { colBoxes().forEach((b) => b.checked = $("any").checked); render(); };
const q = new URLSearchParams(location.search).get("days");
if (q && q !== "all") $("days").value = q;
show(q === "all" ? "all" : +$("days").value);
</script>
</body>
</html>`;

const DOCS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SE3 Data API</title>
<style>
${BASE_CSS}
  main { max-width: 820px; }
  h2 { font-size: 17px; margin: 0 0 8px; }
  li { margin-bottom: 6px; }
  pre { margin: 8px 0 0; padding: 12px; overflow: auto; background: var(--bg); border-radius: 6px; font: 13px/1.5 ui-monospace, Consolas, monospace; }
  code { font: 13px ui-monospace, Consolas, monospace; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
</style>
</head>
<body>
<main>
  <p><a class="back" href="/settings">← Settings</a></p>
  <h1>Using the API</h1>
  <p>Reading is public, no key needed. One row per hour, from 2022-11-01 until tomorrow.</p>

  <div class="card"><h2>Endpoint</h2>
    <code>GET {SITE}/api/hourly</code>
    <table>
      <tr><th>Parameter</th><th>Meaning</th></tr>
      <tr><td><code>from</code></td><td>Start, a UTC date or time, e.g. <code>2026-10-01</code>. Default: 7 days ago.</td></tr>
      <tr><td><code>to</code></td><td>End, exclusive. Default: everything after <code>from</code>, including tomorrow.</td></tr>
      <tr><td><code>format</code></td><td><code>csv</code> or <code>json</code> (default).</td></tr>
      <tr><td><code>resolution</code></td><td><code>day</code> gives daily averages instead of hours.</td></tr>
      <tr><td><code>zone</code></td><td>Bidding zone, {ZONE_LIST}. Default <code>SE3</code>. Every other <code>/api/</code> data endpoint and every MCP tool takes it too.</td></tr>
    </table>
    <p style="margin: 10px 0 0">Example: <a href="/api/hourly?format=csv&from=2026-10-01&to=2026-11-01">/api/hourly?format=csv&amp;from=2026-10-01&amp;to=2026-11-01</a>.
      <code>/api/latest</code> shows the newest hour per column.</p>
  </div>

  <div class="card"><h2>Python</h2>
<pre>import pandas as pd

URL = "{SITE}/api/hourly"

def load(start, end=None, daily=False):
    q = f"{URL}?format=csv&amp;from={start}" + (f"&amp;to={end}" if end else "") + ("&amp;resolution=day" if daily else "")
    # Cloudflare blocks Python's default User-Agent, so send a name
    return pd.read_csv(q, parse_dates=["time_utc"], index_col="time_utc",
                       storage_options={"User-Agent": "electricity-advisor"})

all_data = load("2022-11-01")                                        # everything
last_30  = load((pd.Timestamp.now("UTC") - pd.Timedelta(days=30)).date())
october  = load("2026-10-01", "2026-11-01")                          # to is exclusive
daily    = load("2022-11-01", daily=True)                            # one row per day

# If one big request fails, fetch a year at a time:
all_data = pd.concat(load(f"{y}-01-01", f"{y + 1}-01-01") for y in range(2022, 2027))</pre>
  </div>

  <div class="card" id="mcp"><h2>MCP server for LLMs</h2>
    <p style="margin: 0 0 8px">An LLM can call this data as tools through MCP (Streamable HTTP) at <code>{SITE}/mcp</code>. It needs an API key; ask the project owner for one.</p>
    <table>
      <tr><th>Tool</th><th>Returns</th></tr>
      <tr><td><code>get_common_answer(question_id)</code></td><td>The ready answer to one of the common questions in <code>pipeline/common_questions.json</code> (cheapest hours tomorrow, the price now, the next 24 hours, when to charge the car, ...), computed every hour; also at <code>GET /api/answers</code>.</td></tr>
      <tr><td><code>get_prices(date)</code></td><td>Confirmed hourly prices for a Swedish date (default today).</td></tr>
      <tr><td><code>forecast_prices(hours, model)</code></td><td>Forecast for the hours after the last confirmed price (default 24 h, released model with the best validation MAE). All models refresh daily, after tomorrow's prices are published. The Chronos models also give <code>low</code> and <code>high</code>, a calibrated 80% interval (see Uncertainty Estimation on the MCP Layer page).</td></tr>
      <tr><td><code>get_weather_forecast(date, hours)</code></td><td>Latest SMHI weather forecast (temperature, wind speed, cloud cover) per time and per day, for a Swedish date or the next <code>hours</code> (default 48). Refreshed every hour; also at <code>GET /api/weather</code>.</td></tr>
      <tr><td><code>get_history(from, to, measures, group)</code></td><td>Past values from 2022-11-01 on (price, temperature, wind speed, cloud cover, radiation, sunshine, load forecast) per hour, day or month, with the mean, minimum and maximum (and when they occurred) computed in code.</td></tr>
      <tr><td><code>get_average_price(date, model)</code></td><td>Average price of a Swedish day. Confirmed prices once released, otherwise the released forecast (as for the tools below).</td></tr>
      <tr><td><code>get_max_price(date, model)</code></td><td>Highest price of a day and the hour it occurs.</td></tr>
      <tr><td><code>get_min_price(date, model)</code></td><td>Lowest price of a day and the hour it occurs.</td></tr>
      <tr><td><code>get_cheapest_window(date, hours, model)</code></td><td>The cheapest block of 1-8 consecutive hours in a day (default 2), its average price and how far below the day's average it is.</td></tr>
      <tr><td><code>get_cheapest_hours(date, count, below, model)</code></td><td>The cheapest and most expensive single hours of a day (default 3 each), and optionally every hour below a price.</td></tr>
      <tr><td><code>compare_to_recent_days(date, model)</code></td><td>A day's average price against the confirmed prices of the 7 and 30 days before it, in SEK/kWh and percent.</td></tr>
      <tr><td><code>get_action_cost(action, date, start, kwh, minutes)</code></td><td>What an everyday action (toasting bread, baking bread, the sauna, charging the car, the Christmas ham, ...) costs with tax and fees when started at a time, the cheapest and most expensive start that day and the saving. Without action: the list of actions. Same numbers as <a href="/costs">/costs</a>.</td></tr>
    </table>
    <p style="margin: 8px 0">The last six are computed once when prices are released: confirmed prices when a day's prices are complete (tomorrow's around 13:00), forecasts when a model releases one (around 13:45).</p>
<pre># Claude Code
claude mcp add --transport http electricity-advisor {SITE}/mcp --header "Authorization: Bearer &lt;API key&gt;"</pre>
  </div>

  <div class="card"><h2>Columns</h2>
    <table>
      <tr><th>Column</th><th>Source</th><th>Meaning</th></tr>
      <tr><td><code>time_utc</code></td><td></td><td>Start of the hour, UTC. Use as the time index.</td></tr>
      <tr><td><code>Time</code></td><td></td><td>The same hour in Swedish time, with offset.</td></tr>
      <tr><td><code>SEK_per_kWh</code></td><td>elprisetjustnu.se</td><td>SE3 spot price excl. VAT and fees. Tomorrow's prices are published about 13:00.</td></tr>
      <tr><td><code>Demand_MW</code></td><td>ENTSO-E</td><td>Day-ahead load forecast for SE3, published before noon for the next day.</td></tr>
      <tr><td><code>Temperature</code>, <code>Wind Speed</code>, <code>Cloud Coverage</code></td><td>SMHI</td><td>Hourly observations, °C, m/s and %.</td></tr>
      <tr><td><code>Radiation</code>, <code>Sunshine</code></td><td>SMHI</td><td>Mean W/m² and seconds of sun over the hour.</td></tr>
    </table>
  </div>

  <div class="card"><h2>Things to know</h2>
    <ul>
      <li>The newest rows are tomorrow: price and load are filled in, weather is empty. Cut at the present before training, e.g. <code>df[df.index &lt; pd.Timestamp.now("UTC")]</code>.</li>
      <li>Weather columns are observations. Use them only as past inputs, or the model sees the future. <code>Demand_MW</code> is a forecast and fine as a known future input.
        The SMHI forecast of Temperature, Wind Speed and Cloud Coverage (same stations and units) is at <code>GET /api/weather</code>, for about 10 days ahead.
        Weather forecasts as they were 72 h before each hour (temperature and 100 m wind in Stockholm, Göteborg and Örebro, from 2022) are at
        <code>GET /api/covariates?from=&amp;to=</code>; they are safe as known future inputs up to two days ahead.</li>
      <li>Weather lags 1–2 hours behind the clock. New data arrives every hour at about :17.</li>
      <li>Dates in <code>from</code> and <code>to</code> are UTC, so a day starts 1–2 hours before Swedish midnight.</li>
    </ul>
  </div>
</main>
</body>
</html>`;

const MODELS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Model Results</title>
<style>
${BASE_CSS}
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  .overflow { overflow-x: auto; }
  .muted { color: var(--muted); font-size: 14px; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px 16px; justify-content: space-between; align-items: center; margin-bottom: 10px; }
  code { font: 13px ui-monospace, Consolas, monospace; }
  tr.run { cursor: pointer; }
  tr.run:hover td { background: var(--bg); }
  tr.detail > td { background: var(--bg); padding: 10px 14px; }
  .kv th { width: 160px; white-space: nowrap; font-weight: 600; }
  .best { font-weight: 700; color: var(--accent); }
  .diff { background: color-mix(in srgb, var(--accent) 14%, transparent); }
  #compare h2 { display: flex; justify-content: space-between; align-items: center; }
</style>
</head>
<body>
<main>
  <p><a class="back" href="/settings">← Settings</a></p>
  <h1>Model results</h1>
  <p>Every run of a model workflow in GitHub Actions adds a row here. To rerun one, open the repo's Actions tab, pick the model's
     workflow and click Run workflow. Metrics are computed on the period in "Evaluated on". Lower MAE and RMSE and higher R² are better.</p>
  <div class="card overflow"><h2>Latest run per model</h2><table id="latest"></table></div>
  <div class="card range">
    <div class="bar"><div id="models"></div><span class="muted">Click a run to open it. Tick two or more to compare.</span></div>
    <div class="overflow"><table id="runs"><tr><td>Loading…</td></tr></table></div>
  </div>
  <div class="card overflow range" id="compare" hidden><h2>Comparison <button id="clear">Clear</button></h2><table id="cmp"></table></div>
</main>
<script>
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const when = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" });
const num = (v) => (typeof v === "number" ? v.toFixed(4) : "–");
const span = (s) => s ? esc(s.from).replace("T", " ") + " → " + esc(s.to).replace("T", " ") + " (" + esc(s.hours) + " h)" : "–";
const val = (v) => esc(typeof v === "object" && v !== null ? JSON.stringify(v) : v);
const METRICS = [["MAE", "MAE", -1], ["RMSE", "RMSE", -1], ["R2", "R²", 1]];  // -1: lower is better
const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
let runs = [], model = query.get("model") || "all";
const picked = new Set((query.get("compare") || "").split(",").filter(Boolean).map(Number)), open = new Set();

// Index of the best value per metric among the given runs.
const bestOf = (list) => Object.fromEntries(METRICS.map(([m, , dir]) => {
  const vals = list.map((r) => r.metrics?.[m]).filter((v) => typeof v === "number");
  return [m, vals.length ? (dir < 0 ? Math.min(...vals) : Math.max(...vals)) : null];
}));
const metricCells = (r, best) => METRICS.map(([m]) => '<td class="' + (r.metrics?.[m] === best[m] ? "best" : "") + '">' + num(r.metrics?.[m]) + "</td>").join("");

function save() {
  const p = new URLSearchParams();
  if (model !== "all") p.set("model", model);
  if (picked.size) p.set("compare", [...picked].join(","));
  history.replaceState(null, "", p.toString() ? "?" + p : location.pathname);
}

function renderLatest() {
  const seen = new Set(), latest = runs.filter((r) => !seen.has(r.model) && seen.add(r.model)), best = bestOf(latest);
  $("latest").innerHTML = "<tr><th>Model</th><th>MAE</th><th>RMSE</th><th>R²</th><th>Evaluated on</th><th>Run</th></tr>" +
    latest.map((r) => "<tr><td>" + esc(r.model) + "</td>" + metricCells(r, best) + "<td>" + esc(r.evaluated_on) + "</td><td>" + when(r.created_at) + "</td></tr>").join("");
}

function renderModels() {
  const names = [...new Set(runs.map((r) => r.model))];
  if (model !== "all" && !names.includes(model)) model = "all";
  $("models").innerHTML = ["all", ...names].map((m) => '<button data-m="' + esc(m) + '" class="' + (m === model ? "on" : "") + '">' +
    (m === "all" ? "All models" : esc(m)) + " (" + (m === "all" ? runs.length : runs.filter((r) => r.model === m).length) + ")</button>").join(" ");
}

function details(r) {
  return '<table class="kv">' +
    "<tr><th>Evaluated on</th><td>" + esc(r.evaluated_on) + "</td></tr>" +
    Object.entries(r.params || {}).map(([k, v]) => "<tr><th>" + esc(k) + "</th><td>" + val(v) + "</td></tr>").join("") +
    ["train", "val", "test"].map((p) => "<tr><th>" + p + " split</th><td>" + span((r.split || {})[p]) + "</td></tr>").join("") +
    (/^https:\\/\\/github\\.com\\//.test(r.run_url) ? '<tr><th>GitHub run</th><td><a href="' + esc(r.run_url) + '">' + esc(r.run_url) + "</a></td></tr>" : "") +
    "</table>";
}

function renderRuns() {
  const list = runs.filter((r) => model === "all" || r.model === model), best = bestOf(list);
  $("runs").innerHTML = "<tr><th></th><th>Run</th><th>Model</th><th>MAE</th><th>RMSE</th><th>R²</th><th>Runtime</th><th>Commit</th><th></th></tr>" +
    list.map((r) => '<tr class="run" data-id="' + r.id + '"><td><input type="checkbox" data-id="' + r.id + '"' + (picked.has(r.id) ? " checked" : "") + "></td>" +
      "<td>" + when(r.created_at) + "</td><td>" + esc(r.model) + "</td>" + metricCells(r, best) +
      "<td>" + esc(r.runtime_s) + " s</td><td><code>" + esc(r.commit) + "</code></td><td>" + (open.has(r.id) ? "▾" : "▸") + "</td></tr>" +
      (open.has(r.id) ? '<tr class="detail"><td colspan="9">' + details(r) + "</td></tr>" : "")).join("");
}

// Side by side: one column per ticked run; rows whose values differ are highlighted.
function renderCompare() {
  const sel = runs.filter((r) => picked.has(r.id));
  $("compare").hidden = sel.length < 2;
  if (sel.length < 2) return;
  const best = bestOf(sel);
  const row = (label, cells) => "<tr><th>" + label + "</th>" + cells.map((c) => '<td class="' + (new Set(cells).size > 1 ? "diff" : "") + '">' + c + "</td>").join("") + "</tr>";
  const keys = [...new Set(sel.flatMap((r) => Object.keys(r.params || {})))];
  $("cmp").innerHTML = "<tr><th></th>" + sel.map((r) => "<th>" + esc(r.model) + "<br><span class=\\"muted\\">" + when(r.created_at) + "</span></th>").join("") + "</tr>" +
    METRICS.map(([m, label]) => "<tr><th>" + label + "</th>" + sel.map((r) => '<td class="' + (r.metrics?.[m] === best[m] ? "best" : "") + '">' + num(r.metrics?.[m]) + "</td>").join("") + "</tr>").join("") +
    row("Evaluated on", sel.map((r) => esc(r.evaluated_on))) +
    row("Runtime", sel.map((r) => esc(r.runtime_s) + " s")) +
    row("Commit", sel.map((r) => "<code>" + esc(r.commit) + "</code>")) +
    keys.map((k) => row(esc(k), sel.map((r) => (r.params && k in r.params ? val(r.params[k]) : "–")))).join("") +
    ["train", "val", "test"].map((p) => row(p + " split", sel.map((r) => span((r.split || {})[p])))).join("");
}

function render() { renderModels(); renderRuns(); renderCompare(); save(); }

$("models").onclick = (e) => { if (e.target.dataset.m) { model = e.target.dataset.m; render(); } };
$("runs").onclick = (e) => {
  const id = Number(e.target.closest("[data-id]")?.dataset.id);
  if (!id) return;
  if (e.target.type === "checkbox") picked.has(id) ? picked.delete(id) : picked.add(id);
  else if (e.target.tagName !== "A") open.has(id) ? open.delete(id) : open.add(id);
  render();
};
$("clear").onclick = () => { picked.clear(); render(); };

(async () => {
  // This page's zone explicitly: without ?zone=, /api/results lists every zone's runs (the zone picker leaves SE3's calls bare).
  runs = await (await fetch("/api/results?zone=" + (new URLSearchParams(location.search).get("zone") || "SE3"))).json();
  if (!runs.length) { $("runs").innerHTML = "<tr><td>No runs yet. Run a model workflow in GitHub Actions.</td></tr>"; return; }
  renderLatest();
  render();
})();
</script>
</body>
</html>`;

const CHAT_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Electrosave · Electricity prices in {COVERED}</title>
<meta name="description" content="Ask an electric wizard when electricity is cheapest in Sweden: today's prices in SE1–SE4, what everyday things cost, and forecasts for tomorrow.">
<meta property="og:type" content="website"><meta property="og:site_name" content="Electrosave"><meta property="og:url" content="{ORIGIN}/">
<meta property="og:title" content="Electrosave · When is electricity cheapest?">
<meta property="og:description" content="Ask an electric wizard when electricity is cheapest in Sweden: today's prices in SE1–SE4, what everyday things cost, and forecasts for tomorrow.">
<meta property="og:image" content="{ORIGIN}/og.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Electrosave's chat: the electric mage, today's electricity prices in Sweden's four zones and quick questions">
<meta name="twitter:card" content="summary_large_image"><meta name="theme-color" content="#0b0a1f">
<script>if (new Date().getMonth() === 11) document.documentElement.classList.add("xmas");  // Christmas extras in December</script>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cinzel:wght@600;700&family=Inter:wght@400;500;600;700&family=Rajdhani:wght@500;600;700&display=swap" rel="stylesheet">
<style>
${BASE_CSS}
  /* Electric wizard theme: a night sky in indigo, gold trim and electric cyan; Cinzel for the name and the heading, Rajdhani
     for labels and readouts. The Christmas extras (class xmas-only) show when the page sets html.xmas, in December. */
  :root { color-scheme: dark; --bg: #0b0a1f; --card: #17143a; --line: #3a3478; --text: #eceaff; --muted: #a6a1d4; --edge: rgba(167, 139, 250, .24);
    --glass: rgba(20, 17, 52, .62); --gold: #f5b83d; --spark: #5ce1ff; --arcane: #a78bfa; --green: #4ade80; --rose: #ff6b8b;
    --SE1: #7df9ff; --SE2: #6ea8ff; --SE3: #b18cff; --SE4: #f5b83d; }
  @property --spin { syntax: "<angle>"; inherits: false; initial-value: 0deg; }
  body { display: flex; flex-direction: column; height: 100dvh; font-family: Inter, system-ui, sans-serif;
    background: radial-gradient(ellipse 80% 50% at 50% -10%, rgba(124, 92, 255, .3), transparent 70%),
      radial-gradient(ellipse 60% 40% at 0 100%, rgba(92, 225, 255, .1), transparent 70%), var(--bg); }
  /* The sky (sky.js): the nebula and the vortex (sky.js puts its middle at left and top), seen at an angle and turning slowly,
     behind the canvas redrawn every frame. */
  #nebula, #vortex, #sky { position: fixed; pointer-events: none; }
  #nebula { z-index: -3; left: -30px; top: -30px; } #sky { z-index: -1; inset: 0; width: 100%; height: 100%; }
  #vortex { z-index: -2; left: 50%; top: 64px; transform: scaleY(.42); animation: swirl 90s linear infinite, breathe 2.6s ease-in-out infinite alternate; }
  html:not(.xmas) .xmas-only { display: none !important; }
  .xmas body { background: linear-gradient(#151a37, #0f1331 55%, #121737); }
  .wrap { width: 100%; max-width: 760px; margin: 0 auto; padding: 0 16px; box-sizing: border-box; }
  /* Header: see-through, with current running along its bottom edge. */
  header { position: relative; z-index: 3; border-bottom: 1px solid var(--edge); background: rgba(11, 9, 34, .8); }
  header::after { content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 3px; pointer-events: none; animation: current 4.5s linear infinite;
    filter: drop-shadow(0 0 6px var(--spark));
    background: linear-gradient(90deg, transparent, var(--spark), #fff, var(--arcane), transparent) -70% 0 / 40% 100% no-repeat; }
  header .wrap { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px; height: 64px; }
  .brand { grid-column: 2; position: relative; } header nav { grid-column: 3; justify-self: end; }
  header nav { display: flex; align-items: center; gap: 8px; }
  header button, .brand { white-space: nowrap; }
  .brand { display: flex; align-items: center; gap: 12px; }
  #welcome h1 { color: transparent; -webkit-background-clip: text; background-clip: text; background-size: 250% 100%; animation: shine 7s ease-in-out infinite;
    background-image: linear-gradient(100deg, #fff1c7 20%, var(--gold) 42%, #fff 50%, var(--gold) 58%, #c98a1a 80%); }
  .logo { display: grid; place-items: center; width: 40px; height: 40px; flex: none; border-radius: 12px; background: radial-gradient(circle at 50% 35%, #2c2290, #110d36);
    box-shadow: inset 0 0 0 1px rgba(245, 184, 61, .45), 0 0 18px rgba(167, 139, 250, .35); }
  .ghost, .icon { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 36px; border: 1px solid var(--edge); border-radius: 10px;
    background: rgba(23, 20, 58, .55); color: #dcd8ff; cursor: pointer; transition: border-color .2s, color .2s, box-shadow .2s, transform .3s; }
  .ghost { padding: 0 14px; font: 600 14px Rajdhani, Inter, sans-serif; letter-spacing: .08em; text-transform: uppercase; }
  .icon { width: 36px; padding: 0; }
  .ghost:hover, .icon:hover { border-color: var(--spark); color: #fff; box-shadow: 0 0 0 1px rgba(92, 225, 255, .2), 0 0 18px rgba(92, 225, 255, .25); }
  a.icon:hover { transform: rotate(45deg); }
  /* Christmas lights hanging under the header: bulbs on a sagging wire, glowing in turn. */
  .lights { position: absolute; left: 0; right: 0; top: calc(100% - 12px); height: 52px; pointer-events: none; background: url(/art/garland.webp) 0 0 / auto 100% repeat-x; }
  /* The navigation bar: a midnight band between double gold lines, the name in gold over a magic swirl, gilt buttons
     with filigree corners, a magic purple New chat with a wizard hat and a wand, and brass gears at the right end
     (decor.js has the art). In December: the painted bar on wide screens, a Santa-wizard emblem and snow on narrow ones. */
  header { background: linear-gradient(90deg, #b8862d, #f3d06b 50%, #b8862d) 0 2px / 100% 2px no-repeat, linear-gradient(90deg, #8a6418, #d4af37, #8a6418) 0 6px / 100% 1px no-repeat,
    linear-gradient(90deg, #b8862d, #f3d06b 50%, #b8862d) 0 calc(100% - 2px) / 100% 2px no-repeat, linear-gradient(90deg, #8a6418, #d4af37, #8a6418) 0 calc(100% - 6px) / 100% 1px no-repeat,
    var(--bar, linear-gradient(#13183d, #0b0e26)); border-bottom: 0; box-shadow: 0 8px 26px rgba(0, 0, 0, .45); }
  .xmas header { --bar: linear-gradient(#1f2a55, #1a2349); box-shadow: 0 6px 18px rgba(4, 6, 20, .25); }  /* December: the page's blue */
  header .bar { position: absolute; inset: 0; pointer-events: none; }
  header .bar > svg { position: absolute; }
  /* The brass gears at the right end are the Settings button; Docs sits next to them and New chat at the left end. */
  .gearlink { position: absolute; right: -10px; top: -8px; width: 190px; z-index: 1; transition: filter .2s; }
  .gearlink svg { display: block; width: 100%; } .gearlink:hover, .gearlink:focus-visible { filter: drop-shadow(0 0 8px #f3d06b); outline: 0; }
  .xmas header .bar::before { content: ""; position: absolute; left: 0; right: 0; pointer-events: none; }
  .xmas header .bar::before { top: -4px; height: 40px; background: ${SNOW_TOP} 0 0 / 520px 40px repeat-x; }
  header .wrap { position: relative; }
  .emblem { width: 46px; height: 46px; flex: none; filter: drop-shadow(0 0 8px rgba(79, 182, 255, .45)); }
  .xmas .brand .logo { display: none; }
  .name { position: relative; font: 700 26px/1 Cinzel, serif; letter-spacing: .08em; color: transparent; -webkit-background-clip: text; background-clip: text;
    background-image: linear-gradient(#f8e08e, #e8c568 45%, #b8862d); filter: drop-shadow(0 2px 2px rgba(0, 0, 0, .6)); }
  .swirl { position: absolute; left: 10%; top: 78%; width: 90%; height: 16px; filter: drop-shadow(0 0 4px #4fb6ff); }
  .ic { width: 22px; height: 22px; flex: none; }
  .gilt { position: relative; height: 40px; border: 1.5px solid #d4af37; border-radius: 9px; color: #fff; font-weight: 700;
    background: ${FILIGREE}, linear-gradient(#1a2152, #10153a); background-size: 12px 12px, 12px 12px, 12px 12px, 12px 12px, auto;
    background-position: 2px 2px, calc(100% - 2px) 2px, 2px calc(100% - 2px), calc(100% - 2px) calc(100% - 2px), 0 0; background-repeat: no-repeat;
    box-shadow: inset 0 0 0 3px #10153a, inset 0 0 0 4px rgba(212, 175, 55, .45), 0 0 14px rgba(212, 175, 55, .18); }
  .gilt.icon { width: 40px; } .gilt:hover { border-color: #f3d06b; box-shadow: inset 0 0 0 3px #10153a, inset 0 0 0 4px #d4af37, 0 0 18px rgba(243, 208, 107, .35); }
  .magic { position: relative; height: 40px; border: 1.5px solid #d4af37; border-radius: 12px; color: #fff; font-weight: 700;
    background: radial-gradient(1px 1px at 22% 30%, #fff, transparent), radial-gradient(1px 1px at 64% 70%, #fff, transparent), radial-gradient(1.5px 1.5px at 82% 24%, #ffe9a8, transparent),
      radial-gradient(1px 1px at 40% 80%, #cfd9ff, transparent), linear-gradient(135deg, #6a48d0, #3e2b98 55%, #2a1f6e);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .12), 0 0 16px rgba(155, 108, 255, .35); }
  .magic:hover { border-color: #f3d06b; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .2), 0 0 22px rgba(155, 108, 255, .55); }
  .magic .ic:last-child { margin-left: auto; }
  .xmas :is(.gilt, .magic, #clear)::before { content: ""; position: absolute; left: -3px; right: -3px; top: -7px; height: 11px; pointer-events: none; background: ${CAP} 0 0 / 100% 100%; }
  #clear { position: relative; }
  /* December: trees in the corners behind the chat, snow and icicles on the price panel with holly and gears at its corners,
     snow on the quick questions and the input box, and the mage in a red winter robe with an ice staff (mascot.js). */
  .forest { position: fixed; inset: auto 0 0 0; z-index: -1; height: 0; pointer-events: none; }
  .forest .trees { position: absolute; bottom: 56px; left: 0; width: 280px; filter: brightness(.5) saturate(.9); }
  .ground { position: fixed; inset: auto 0 0; z-index: -1; height: 96px; pointer-events: none; background: url(/art/ground.webp) 0 100% / auto 100% repeat-x; }
  .xmas :is(#clear, .inputrow > .picker .pill, #demoBtn) { background-color: rgba(14, 17, 42, .92); }
  :is(.today, form) .deco { position: absolute; inset: 0; z-index: 1; pointer-events: none; } .deco .corner { position: absolute; left: -14px; top: -14px; width: 140px; } .deco .right { left: auto; right: -10px; transform: scaleX(-1); }
  .xmas .today { padding-top: 34px; box-shadow: 0 16px 40px rgba(4, 3, 20, .5), 0 0 40px rgba(92, 225, 255, .12), inset 0 0 0 1px rgba(212, 175, 55, .45); }
  .xmas .today::after { animation: none; top: -8px; height: 44px; background: url(/art/icicles.webp) 0 0 / auto 100% repeat-x; }
  .xmas .chips button { border-color: rgba(190, 220, 255, .4); background: ${FILIGREE}, rgba(16, 20, 54, .9); background-size: 12px 12px, 12px 12px, 12px 12px, 12px 12px, auto;
    background-position: 3px 3px, calc(100% - 3px) 3px, 3px calc(100% - 3px), calc(100% - 3px) calc(100% - 3px), 0 0; background-repeat: no-repeat; }
  .xmas .chips button::before { content: ""; position: absolute; left: 0; right: 0; top: -1px; height: 9px; pointer-events: none; background: ${CAP} 0 0 / 100% 100%; }
  .xmas #wz-coat stop:nth-child(1) { stop-color: #e2384a; } .xmas #wz-coat stop:nth-child(2) { stop-color: #a3162b; } .xmas #wz-coat stop:nth-child(3) { stop-color: #4a0814; }
  .xmas .wizard .coil { display: none; }
  form { position: relative; } form .deco .corner { width: 64px; left: -8px; top: -8px; }
  .xmas form::before { content: ""; position: absolute; left: 14px; right: 14px; top: -7px; height: 11px; pointer-events: none; background: ${CAP} 0 0 / 100% 100%; }
  @media (max-width: 1099px) { .gearlink, .forest { display: none; } }
  @media (max-width: 760px) { header .wrap { grid-template-columns: auto 1fr auto; gap: 6px; } .brand { justify-self: center; gap: 6px; } header nav { gap: 6px; }
    .name { font-size: 15px; letter-spacing: .03em; } .emblem { width: 32px; height: 32px; } .swirl, #rules span, #new .ic, #new span { display: none; }
    :is(.gilt, .magic) { height: 40px; padding: 0 10px; } .gilt.icon { width: 40px; padding: 0; } #sideBtn { height: 40px; } }
  dialog { width: calc(100% - 32px); max-width: 680px; max-height: 80dvh; padding: 22px; border: 1px solid rgba(167, 139, 250, .35); border-radius: 18px;
    background: rgba(15, 12, 40, .95); color: var(--text); box-shadow: 0 30px 80px rgba(0, 0, 0, .6), 0 0 40px rgba(92, 225, 255, .08); }
  dialog::backdrop { background: rgba(5, 4, 20, .6); backdrop-filter: blur(4px); }
  .dhead { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .dhead b { font: 700 16px Cinzel, serif; letter-spacing: .04em; color: var(--gold); }
  #rulesList { display: grid; gap: 14px; align-content: start; }
  .rchips { display: flex; flex-wrap: wrap; gap: 6px; }
  .rchip { padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: #6b4a1c; background: rgba(201, 162, 74, .22); }
  .rcard { padding: 14px 16px; border: 1px solid #e0c98f; border-radius: 12px; background: rgba(255, 255, 255, .35); }
  .rcard h3 { margin: 0 0 4px; font: 700 15px Cinzel, serif; color: #5a3510; }
  .rnote { margin: 0 0 10px; font-size: 13px; color: #7a5a35; }
  .rrow { display: grid; grid-template-columns: 1fr 1.5fr; gap: 12px; padding: 8px 0; border-top: 1px solid #e0c98f; }
  .rq { font-style: italic; } .rreply { color: #a3311f; } .rreply.ok { color: #1d6a2c; }
  dialog blockquote { margin: 0; padding: 10px 12px; border-left: 3px solid #c9a24a; border-radius: 0 8px 8px 0; background: rgba(120, 80, 20, .08); }
  dialog dl { display: grid; grid-template-columns: max-content 1fr; gap: 8px 14px; margin: 0; }
  dialog dt { font-weight: 600; } dialog dd { margin: 0; color: #5c4326; }
  dialog dl.tools dt { font: 13px ui-monospace, Consolas, monospace; color: #1d6a2c; }
  #qrBox { max-width: 320px; text-align: center; } #qrCode svg { width: 100%; height: auto; margin-top: 14px; border-radius: 8px; }
  #qrUrl { margin: 10px 0 0; color: var(--muted); word-break: break-all; }
  /* Docs and Want to host? (businesshandoff.md) on a Christmas parchment like Santa's tips. Only the text scrolls, so the cross stays in reach. */
  :is(#hostBox, #rulesBox)[open] { display: flex; flex-direction: column; max-width: 760px; height: 85dvh; padding: 0; overflow: visible; border: 3px solid #c9a24a;
    border-radius: 16px; background: linear-gradient(#fbf3de, #f0e0b9); color: #3b2715;
    box-shadow: inset 0 0 0 5px #fbf3de, inset 0 0 0 6px #d9bf85, 0 30px 80px rgba(0, 0, 0, .6); }
  :is(#hostBox, #rulesBox) .dhead { padding: 18px 22px 12px 26px; border-bottom: 1px solid #d9bf85; } :is(#hostBox, #rulesBox) .dhead b { color: #6b4a1c; }
  :is(#hostBox, #rulesBox) .ghost { border-color: #c9a24a; background: #fbf3de; color: #6b4a1c; } #hostText :is(p, li, td, th) { color: #3b2715; }
  :is(#hostText, #rulesList) { flex: 1; overflow-y: auto; padding: 4px 26px 24px; font-size: 14px; line-height: 1.55; } #rulesList { padding-top: 16px; }
  #hostText :is(h1, h2) { font-family: Cinzel, serif; color: #5a3510; } #hostText h1 { font-size: 20px; }
  #hostText h2 { margin-top: 24px; font-size: 16px; border-bottom: 1px solid #e0c98f; }
  #hostText a { color: #1d6a2c; } #hostText code { padding: 0 4px; border-radius: 4px; background: rgba(120, 80, 20, .12); }
  #hostText table { width: 100%; border-collapse: collapse; font-size: 13px; } #hostText :is(th, td) { padding: 5px 8px; border: 1px solid #e0c98f; text-align: left; vertical-align: top; }
  #hostText hr { border: 0; border-top: 1px solid #d9bf85; }
  .xmas :is(#hostBox, #rulesBox)::before { content: ""; position: absolute; left: 12px; right: 12px; top: -8px; height: 14px; pointer-events: none; background: ${CAP} 0 0 / 100% 100%; }
  .xmas :is(#hostBox, #rulesBox)::after { content: ""; position: absolute; left: -14px; top: -14px; width: 96px; height: 90px; pointer-events: none; background: url(/art/corner.webp) 0 0 / 100% 100% no-repeat; }
  @media (max-width: 560px) { .rrow, dialog dl { grid-template-columns: 1fr; } dialog dd { margin-bottom: 6px; } #qr { display: none; } }
  @media (max-width: 1249px) { #host span { display: none; } } @media (max-width: 900px) { #host { display: none; } }
  /* Everyday prices (/costs): "Prices" below 1400 px, and on phones only its tag icon, as a square button like Docs. */
  #costs { text-decoration: none; } #costs .tag { display: none; } @media (max-width: 1399px) { #costs .more { display: none; } }
  @media (max-width: 760px) { #costs .word { display: none; } #costs .tag { display: block; } #costs { width: 40px; padding: 0; } }
  @media (max-width: 420px) { header nav { gap: 4px; } header nav > :is(.gilt, .magic, #costs), #sideBtn { width: 34px; min-width: 34px; padding: 0; }
    header .wrap { gap: 4px; } .name { font-size: 13px; letter-spacing: 0; } }  /* room for it on small phones */
  @media (min-width: 1100px) and (max-width: 1249px) { html:not(.xmas) #qr { display: none; } }  /* would cover the title */
  /* The thread: your messages in violet, answers in glass beside the wizard. */
  #log { flex: 1; overflow-y: auto; }
  #thread { display: flex; flex-direction: column; gap: 22px; padding-top: 18px; padding-bottom: 24px; }
  .user { align-self: flex-end; max-width: 78%; padding: 11px 16px; border-radius: 18px 18px 6px 18px; color: #f4f2ff; white-space: pre-wrap;
    background: linear-gradient(135deg, rgba(124, 92, 255, .42), rgba(45, 33, 130, .6)); border: 1px solid rgba(167, 139, 250, .5);
    box-shadow: 0 8px 26px rgba(8, 5, 35, .5), inset 0 0 18px rgba(167, 139, 250, .14); animation: materialize .45s ease-out; --from: 14px; }
  .bot { display: flex; gap: 14px; align-items: flex-start; animation: materialize .45s ease-out; --from: -14px; }
  .bot .body { flex: 1; min-width: 0; padding: 14px 18px; border: 1px solid var(--edge); border-radius: 6px 18px 18px 18px; background: rgba(18, 15, 48, .86);
    box-shadow: 0 10px 30px rgba(5, 4, 25, .45); }
  .notice { align-self: center; padding: 4px 14px; border: 1px solid var(--edge); border-radius: 999px; background: var(--glass); animation: materialize .45s ease-out;
    font: 600 12px Rajdhani, Inter, sans-serif; letter-spacing: .12em; text-transform: uppercase; color: var(--muted); }
  /* The wizard beside each answer; the newest one has a ring that turns, fast while he is casting the answer. */
  .avatar { position: relative; display: grid; place-items: center; width: 44px; height: 44px; flex: none; margin-top: 2px; border-radius: 50%;
    background: radial-gradient(circle at 50% 35%, #2c2290, #0f0b30); box-shadow: inset 0 0 0 1px rgba(245, 184, 61, .5), 0 0 16px rgba(167, 139, 250, .35); }
  .avatar .wizard { width: 44px; height: 44px; border-radius: 50%; }
  .bot:last-child .avatar::before { content: ""; position: absolute; inset: -5px; border: 1px dashed rgba(92, 225, 255, .6); border-radius: 50%; animation: spin 14s linear infinite; }
  .bot.casting .avatar { box-shadow: inset 0 0 0 1px rgba(245, 184, 61, .6), 0 0 26px rgba(92, 225, 255, .55); }
  .bot.casting .avatar::before { border-style: solid; border-color: var(--spark) transparent var(--arcane) transparent; animation-duration: .9s; }
  .answer p, .answer ul, .answer ol, .answer table, .answer pre { margin: 0 0 10px; color: var(--text); }
  .answer > :last-child { margin-bottom: 0; }
  .answer strong { color: #fff; font-weight: 650; }
  .answer a { color: var(--spark); }
  .price { padding: 0 6px; border-radius: 6px; background: rgba(23, 20, 58, .8); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .price.low { color: var(--green); background: rgba(74, 222, 128, .12); box-shadow: inset 0 0 0 1px rgba(74, 222, 128, .25); }
  .price.mid { color: var(--gold); background: rgba(245, 184, 61, .12); box-shadow: inset 0 0 0 1px rgba(245, 184, 61, .25); }
  .price.high { color: var(--rose); background: rgba(255, 107, 139, .12); box-shadow: inset 0 0 0 1px rgba(255, 107, 139, .28); }
  .answer .time { color: var(--spark); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .answer li { margin-bottom: 2px; }
  .answer table { border-collapse: collapse; font-size: 14px; display: block; overflow-x: auto; }
  .answer th { text-align: left; padding: 6px 16px 6px 0; border-bottom: 1px solid var(--arcane); color: var(--arcane);
    font: 600 13px Rajdhani, Inter, sans-serif; letter-spacing: .08em; text-transform: uppercase; }
  .answer td { padding: 5px 16px 5px 0; border-bottom: 1px solid rgba(167, 139, 250, .14); }
  .answer blockquote { margin: 0 0 10px; padding: 8px 12px; border-left: 3px solid var(--gold); border-radius: 0 8px 8px 0; background: rgba(245, 184, 61, .06); }
  .answer blockquote p { margin: 0; }
  .answer code { font: 13px ui-monospace, Consolas, monospace; background: rgba(11, 10, 31, .8); padding: 1px 5px; border-radius: 4px; }
  .answer.error { color: var(--rose); }
  /* A glowing cursor at the end of an answer while it streams in. */
  .answer.streaming > p:last-child::after, .answer.streaming > :is(ul, ol):last-child > li:last-child::after { content: ""; display: inline-block; width: 8px;
    height: 1.05em; margin-left: 3px; vertical-align: -3px; background: var(--spark); box-shadow: 0 0 10px var(--spark); animation: caret .9s steps(2) infinite; }
  details { margin-bottom: 8px; font-size: 13px; color: var(--muted); }
  summary { cursor: pointer; width: fit-content; list-style: none; }
  summary::before { content: "▸ "; } details[open] summary::before { content: "▾ "; }
  details.live summary { color: var(--arcane); animation: pulse 1.2s infinite; }
  details div { white-space: pre-wrap; margin-top: 6px; padding: 6px 0 6px 12px; border-left: 2px solid var(--arcane); max-height: 240px; overflow-y: auto; }
  .steps { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
  .step { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 8px; font: 600 13px Rajdhani, Inter, sans-serif; letter-spacing: .04em;
    color: var(--c); background: color-mix(in srgb, var(--c) 12%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--c) 45%, transparent); animation: powerup .5s ease-out; }
  .dots { display: inline-flex; align-items: center; gap: 6px; }
  .dots::before { content: "Casting"; margin-right: 4px; font: 600 12px Rajdhani, Inter, sans-serif; letter-spacing: .22em; text-transform: uppercase; color: var(--arcane); }
  .dots span { width: 7px; height: 7px; border-radius: 50%; background: var(--spark); box-shadow: 0 0 10px var(--spark); animation: blink 1s infinite; }
  .dots span:nth-child(2) { animation-delay: .15s; background: #a5b4ff; } .dots span:nth-child(3) { animation-delay: .3s; background: var(--arcane); }
  .warn { margin-top: 6px; font-size: 12px; color: var(--rose); }
  .meta { margin-top: 10px; padding-top: 8px; border-top: 1px solid rgba(167, 139, 250, .12); font: 500 13px Rajdhani, Inter, sans-serif; letter-spacing: .04em; color: var(--muted); }
  /* Welcome: the wizard in his magic circle, the heading, today's prices and the quick questions. */
  #welcome { position: relative; text-align: center; padding: 2vh 0 8px; }
  .hero { position: relative; height: 296px; }
  .hero::before { content: ""; position: absolute; left: calc(50% + var(--x, 0px)); top: 3%; height: 94%; aspect-ratio: 1; translate: -50%; border-radius: 50%;
    background: radial-gradient(closest-side, rgba(92, 225, 255, .45), rgba(167, 139, 250, .22) 45%, transparent); animation: aura 3s ease-in-out infinite alternate; }
  .hero .circle { position: absolute; left: calc(50% + var(--x, 0px)); top: 50%; width: 296px; height: 296px; transform: translate(-50%, -50%); }
  .hero .wizard { position: absolute; left: calc(50% + var(--x, 0px)); bottom: 0; width: 230px; transform: translateX(-50%);
    filter: drop-shadow(0 0 16px rgba(92, 225, 255, .45)); }
  /* December: the painted Santa wizard stands in front of the drawn one, his snowflake where the staff's tip is. */
  .xmas .hero .wizard { visibility: hidden; } .mage { position: absolute; left: calc(50% + var(--x, 0px)); bottom: 10px; height: 290px; translate: -50%; filter: drop-shadow(0 0 14px rgba(92, 225, 255, .35)); }
  .htree { position: absolute; bottom: 0; left: max(0px, 50% - 390px); height: 300px; z-index: -1; transform: scaleX(-1); } .htree.right { left: auto; right: max(0px, 50% - 390px); transform: none; }
  .xmas .avatar .wizard { visibility: hidden; } .xmas .avatar { background: url(/art/face.webp) center / cover; }
  /* December: Santa's tips in his painted speech bubble (tip.webp) with a painted Next tip button, under him on narrow
     screens and beside him, tail and all, where there is room. Places in it are shares of the picture's 745 x 544 panel
     (--w is its width, as padding in % would follow the page's width). */
  .tipbox { --w: min(384px, 100vw - 32px); position: relative; z-index: 1; width: var(--w); aspect-ratio: 745 / 544; margin: -4px auto 14px;
    box-sizing: border-box; padding: calc(var(--w) * .189) calc(var(--w) * .15) 0 calc(var(--w) * .06);
    background: url(/art/tip.webp) 100% 0 / 107.4% 100% no-repeat; text-align: left; animation: powerup .6s ease-out both; }
  #tipText { margin: 0; color: #3b2715; font-size: calc(var(--w) * .0365); line-height: 1.42; } #tipText b { color: #5a3510; }
  #tipText .cheap { color: #1d6a2c; } #tipText .dear { color: #a3311f; }
  .tipmore { color: #1d6a2c; font-weight: 700; text-decoration: underline; pointer-events: auto; }
  #tipZone { pointer-events: auto; padding: 0 1px; border: 1px solid #c9a24a; border-radius: 4px; background: rgba(251, 243, 222, .8); color: #5a3510;
    font: inherit; font-weight: 700; cursor: pointer; } #tipZone:focus-visible { outline: 2px solid #1d6a2c; }
  #tipCount { position: absolute; left: 30.2%; right: 31.5%; top: 10%; height: 8.3%; display: grid; place-items: center; font: 700 calc(var(--w) * .031) Cinzel, serif; letter-spacing: .12em; color: #6b4a1c; }
  .tipbox small { position: absolute; left: 14.8%; right: 40%; bottom: 9.5%; font-size: calc(var(--w) * .027); line-height: 1.3; color: #7a5a35; }
  #tipNext { position: absolute; right: 8%; bottom: 7.5%; width: 33.8%; aspect-ratio: 300 / 99; border: 0; padding: 0; background: url(/art/next.webp) 0 0 / 100% 100%;
    cursor: pointer; transition: transform .15s, filter .15s; }
  #tipNext:is(:hover, :focus-visible) { transform: translateY(-1px); filter: brightness(1.08) drop-shadow(0 0 6px rgba(255, 214, 120, .7)); outline: 0; }
  @media (min-width: 1280px) {
    .xmas .hero { --x: -170px; } .xmas .htree { left: max(0px, 50% - 470px); } .xmas .htree.right { left: auto; right: max(0px, 50% - 470px); }
    .tipbox { position: absolute; top: calc(2vh + 6px); left: calc(50% - 15px); margin: 0; }
    .tipbox::before { content: ""; position: absolute; left: -7.38%; top: 0; width: 7.6%; height: 100%; background: url(/art/tip.webp) 0 0 / auto 100% no-repeat; } }
  .hero:hover .wizard .eyes { animation-duration: 5s, .3s; } .hero:hover .wizard .halo { animation-duration: .6s; }
  .circle .ring { fill: none; stroke-width: 1.2; }
  .circle .gold { stroke: rgba(245, 184, 61, .75); } .circle .faint { stroke: rgba(167, 139, 250, .3); } .circle .arcane { stroke: rgba(167, 139, 250, .8); }
  .circle .spark { stroke: var(--spark); stroke-width: 2.5; stroke-linecap: round; }
  .circle .glyphs { fill: none; stroke: #8ff0ff; stroke-width: 1.4; opacity: .8; }
  .circle .orbit { fill: none; stroke: rgba(92, 225, 255, .22); }
  .circle .electron { fill: #c9f7ff; filter: drop-shadow(0 0 4px var(--spark)); }
  .circle .spin { transform-box: fill-box; transform-origin: center; animation: spin 60s linear infinite; }
  .circle .back { animation-duration: 90s; animation-direction: reverse; } .circle .back2 { animation-duration: 70s; }
  .circle .mid { animation-duration: 40s; } .circle .fast { animation-duration: 9s; }
  .circle .glyphs2 { fill: none; stroke: var(--gold); stroke-width: 1.2; opacity: .85; }
  .circle .crackle path { fill: none; stroke: #e6fcff; stroke-width: 1.8; stroke-linejoin: round; animation: flick 1.4s steps(1) infinite; }
  .circle .crackle path:nth-child(2n) { animation-delay: .45s; } .circle .crackle path:nth-child(3n) { animation-delay: .9s; }
  .circle .floorring { fill: none; stroke: #ff7ad9; stroke-width: 1.6; } .circle .dash { animation: dash 6s linear infinite; }
  #welcome h1 { margin: 0 0 22px; font: 700 clamp(28px, 4.6vw, 44px)/1.15 Cinzel, serif; letter-spacing: .02em; filter: drop-shadow(0 0 22px rgba(245, 184, 61, .45)); }
  /* Today's prices: a panel with a light running round its edge, HUD corners and a scan line. */
  .today { position: relative; display: grid; grid-template-columns: auto 1fr; align-items: center; gap: 22px; padding: 18px 22px; text-align: left; border-radius: 8px;
    border: 1px solid transparent; box-shadow: 0 16px 40px rgba(4, 3, 20, .5), 0 0 40px rgba(92, 225, 255, .12), 0 0 80px rgba(167, 139, 250, .1); animation: orbit 8s linear infinite;
    background: linear-gradient(#100d2c, #100d2c) padding-box, conic-gradient(from var(--spin), var(--edge) 0 55%, var(--spark) 72%, #fff 76%, var(--arcane) 82%, var(--edge) 94%) border-box; }
  .today::before { content: ""; position: absolute; inset: -5px; pointer-events: none; --b: linear-gradient(var(--spark), var(--spark));
    background: var(--b) 0 0 / 14px 2px, var(--b) 0 0 / 2px 14px, var(--b) 100% 0 / 14px 2px, var(--b) 100% 0 / 2px 14px,
      var(--b) 0 100% / 14px 2px, var(--b) 0 100% / 2px 14px, var(--b) 100% 100% / 14px 2px, var(--b) 100% 100% / 2px 14px; background-repeat: no-repeat; }
  .today::after { content: ""; position: absolute; inset: 0; border-radius: inherit; pointer-events: none; animation: scan 6s ease-in-out infinite;
    background: linear-gradient(transparent, rgba(92, 225, 255, .1) 50%, transparent) 0 -80% / 100% 45% no-repeat; }
  .drift { position: absolute; left: 12px; right: 12px; top: -8px; height: 13px; pointer-events: none; border-radius: 6px 6px 3px 3px; filter: drop-shadow(0 2px 2px rgba(0, 0, 0, .35));
    background: linear-gradient(#fff, #eceaff) 0 100% / 100% 5px no-repeat, radial-gradient(7px 6px at 50% 100%, #fff 96%, transparent) 0 100% / 23px 7px repeat-x,
      radial-gradient(11px 8px at 50% 100%, #f6f5ff 96%, transparent) 7px 100% / 31px 9px repeat-x, radial-gradient(15px 11px at 50% 100%, #fff 96%, transparent) 15px 100% / 53px 13px repeat-x; }
  .today > svg { height: 150px; overflow: visible; }
  .today > svg path { fill: #2a2560; stroke: #0b0a1f; stroke-width: .6; }
  .today > svg path.in { fill: color-mix(in srgb, var(--c) 62%, #0b0a1f); stroke: var(--c); stroke-width: .8; animation: zone 4s ease-in-out infinite; }
  .today path.in:nth-of-type(2) { animation-delay: .5s; } .today path.in:nth-of-type(3) { animation-delay: 1s; } .today path.in:nth-of-type(4) { animation-delay: 1.5s; }
  .today svg text { font: 700 15px Rajdhani, Inter, sans-serif; letter-spacing: .06em; fill: var(--c); } .today svg line { stroke: var(--c); stroke-width: 1; opacity: .7; }
  .until { margin: 0 0 14px; font-size: 14px; color: var(--text); }
  .zones { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px 20px; }
  .today .label { display: block; font: 700 13px Rajdhani, Inter, sans-serif; letter-spacing: .16em; color: var(--c); text-transform: uppercase; }
  .today b { font: 700 34px/1.1 Rajdhani, Inter, sans-serif; color: #fff; font-variant-numeric: tabular-nums; text-shadow: 0 0 18px color-mix(in srgb, var(--c) 70%, transparent); }
  .today .unit { margin-left: 4px; font-size: 13px; color: var(--muted); }
  .today small { display: block; font-size: 12px; color: var(--muted); }
  .chips { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 16px; text-align: left; }
  .chips button { position: relative; overflow: hidden; display: flex; align-items: center; gap: 14px; padding: 13px 16px; border: 1px solid var(--edge); border-radius: 14px;
    background: rgba(18, 15, 48, .8); color: var(--text); font: inherit; font-size: 14.5px; text-align: left; cursor: pointer;
    box-shadow: 0 0 24px rgba(167, 139, 250, .1); transition: transform .2s, border-color .2s, box-shadow .2s; }
  .chips button::after { content: ""; position: absolute; inset: 0; pointer-events: none; transition: background-position .8s;
    background: linear-gradient(110deg, transparent 35%, rgba(255, 255, 255, .13) 50%, transparent 65%) 150% 0 / 250% 100% no-repeat; }
  .chips button:hover { transform: translateY(-3px); border-color: var(--c);
    box-shadow: 0 12px 30px color-mix(in srgb, var(--c) 22%, transparent), inset 0 0 0 1px color-mix(in srgb, var(--c) 35%, transparent); }
  .chips button:hover::after { background-position: -50% 0; }
  .chips b { display: grid; place-items: center; width: 40px; height: 40px; flex: none; color: var(--c); clip-path: polygon(25% 4%, 75% 4%, 100% 50%, 75% 96%, 25% 96%, 0 50%);
    background: linear-gradient(160deg, color-mix(in srgb, var(--c) 38%, transparent), color-mix(in srgb, var(--c) 8%, transparent)); }
  .chips b svg { filter: drop-shadow(0 0 4px currentColor); }
  /* Wide screens: the quick questions stay fixed at the bottom of the empty space left and right of the page while the
     chat scrolls, both columns ending level with the input box: the first four (cheap times, using electricity) on the
     left, the other four (prices, the forecast) on the right. --side is their width: the space between the chat list
     (284px) and the page (952px), less some room. */
  @media (min-width: 1670px) and (min-height: 760px) {
    .chips { --side: min(260px, calc((100vw - 1236px) / 2 - 36px)); position: fixed; z-index: 2; bottom: 20px; left: 284px; right: 0; margin: 0;
      padding: 0 calc(((100vw - 1236px) / 2 - var(--side)) / 2); grid-template-columns: var(--side) 1fr var(--side); grid-auto-flow: row dense;
      gap: 16px 0; pointer-events: none; }
    .chips button { pointer-events: auto; gap: 12px; padding: 16px 14px; border-radius: 14px; font-size: 14px; }
    .chips button b { width: 34px; height: 34px; } .chips button b svg { width: 17px; height: 17px; }
    .chips button:nth-child(-n+4) { grid-column: 1; } .chips button:nth-child(n+5) { grid-column: 3; } }
  /* The input row. */
  footer { position: relative; padding: 6px 0 16px; }
  /* Back down to the newest message, shown when you have scrolled up: a pulsing bolt while the answer comes, then an arrow. */
  #down { position: absolute; bottom: calc(100% + 10px); left: calc(50% - 18px); z-index: 5; border-color: rgba(92, 225, 255, .4); border-radius: 50%;
    background: rgba(14, 12, 40, .95); }
  #down svg:first-child { color: var(--spark); animation: pulse 1.2s infinite; }
  #down.busy svg:last-child, #down:not(.busy) svg:first-child { display: none; }
  [hidden] { display: none !important; }
  .inputrow { display: flex; align-items: flex-end; gap: 8px; } .inputrow form { flex: 1; }
  .demo { position: relative; }
  #demoBtn { width: 56px; height: 56px; border-radius: 18px; }
  #demoBtn[aria-expanded="true"] { color: var(--spark); border-color: var(--spark); }
  .menu, .demopanel { border: 1px solid var(--edge); border-radius: 14px; background: rgba(14, 12, 40, .97); box-shadow: 0 20px 50px rgba(0, 0, 0, .55), 0 0 30px rgba(92, 225, 255, .06); }
  .demopanel { position: absolute; bottom: calc(100% + 8px); left: 0; z-index: 5; display: grid; gap: 2px; width: min(480px, calc(100vw - 32px));
    max-height: calc(100dvh - 180px); overflow-y: auto; padding: 10px; }
  .demopanel p { margin: 2px 8px 6px; font-size: 12px; }
  .demopanel button { padding: 8px 10px; border: 0; border-radius: 8px; background: none; color: var(--text); font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
  .demopanel button:hover, .menu button:hover { background: rgba(92, 225, 255, .1); }
  .picker { position: relative; flex: none; }
  .pill { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 12px; flex: none; border: 1px solid rgba(245, 184, 61, .35); border-radius: 12px;
    background: rgba(245, 184, 61, .08); color: #ffd98a; font: 600 14px Rajdhani, Inter, sans-serif; letter-spacing: .04em; white-space: nowrap; cursor: pointer;
    user-select: none; transition: background .2s, box-shadow .2s; }
  .inputrow > .picker .pill { height: 56px; min-width: 56px; justify-content: center; border-radius: 18px; }
  .pill:hover { background: rgba(245, 184, 61, .16); box-shadow: 0 0 14px rgba(245, 184, 61, .25); }
  .pill:has(input:checked) { background: linear-gradient(135deg, #ffe9a6, var(--gold)); border-color: var(--gold); color: #1d1405; box-shadow: 0 0 16px rgba(245, 184, 61, .5); }
  .pill input { display: none; }
  form .menu { left: auto; right: 0; } .volmenu { width: auto; padding: 12px; } .volmenu input { width: 140px; }
  .nemotron::before, .openai::before { content: ""; width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--green); box-shadow: 0 0 8px var(--green); }
  .openai::before { background: var(--spark); box-shadow: 0 0 8px var(--spark); }
  .menu { position: absolute; bottom: calc(100% + 6px); left: 0; z-index: 10; width: 250px; max-height: 360px; overflow-y: auto; padding: 6px; }
  .mgroup { padding: 8px 10px 4px; font: 700 12px Rajdhani, Inter, sans-serif; letter-spacing: .14em; text-transform: uppercase; color: var(--muted); }
  .menu button { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 10px; border: 0; border-radius: 8px; background: none;
    color: var(--text); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
  .menu button.on { background: rgba(167, 139, 250, .18); font-weight: 600; }
  /* The input box: a light runs round its edge while you type. */
  form { --hot: var(--edge); --hot2: var(--edge); display: flex; align-items: flex-end; gap: 8px; padding: 8px 8px 8px 18px; border: 1px solid transparent; border-radius: 20px;
    background: linear-gradient(#120f33, #0e0b28) padding-box, conic-gradient(from var(--spin), var(--edge) 0 60%, var(--hot) 75%, var(--hot2) 84%, var(--edge) 95%) border-box;
    box-shadow: 0 10px 40px rgba(4, 3, 18, .55); transition: box-shadow .2s; animation: orbit 5s linear infinite paused; }
  form:focus-within { --hot: var(--spark); --hot2: var(--arcane); animation-play-state: running; box-shadow: 0 10px 40px rgba(4, 3, 18, .55), 0 0 0 4px rgba(92, 225, 255, .1), 0 0 34px rgba(92, 225, 255, .16); }
  #text { font-size: 16px; }
  textarea { flex: 1; resize: none; border: 0; outline: 0; background: none; color: var(--text); font: inherit; padding: 8px 0; max-height: 160px; box-sizing: border-box; scrollbar-width: none; }
  textarea::placeholder { color: #7f79b8; }
  #send { display: grid; place-items: center; width: 40px; height: 40px; flex: none; border: 0; border-radius: 12px; color: #1d1405; cursor: pointer;
    background: linear-gradient(135deg, #ffe9a6, var(--gold) 50%, #d58a14); box-shadow: 0 0 18px rgba(245, 184, 61, .45); transition: transform .15s, box-shadow .2s, opacity .2s, filter .2s; }
  #send:hover:not(:disabled) { transform: translateY(-1px) scale(1.06); box-shadow: 0 0 28px rgba(245, 184, 61, .75); }
  #send:disabled { opacity: .35; filter: grayscale(.6); box-shadow: none; cursor: default; }
  /* The voice button is a plasma orb: it lights up in a voice session, glows with your voice (--lvl, 0 to 1) and turns violet while an answer is read. */
  #mic { position: relative; display: grid; place-items: center; width: 40px; height: 40px; flex: none; border: 1px solid rgba(92, 225, 255, .35); border-radius: 50%; cursor: pointer;
    color: var(--spark); background: radial-gradient(circle at 35% 30%, #3a2fa0, #120d3a 70%); transition: box-shadow .1s, background .3s, color .3s; }
  #mic:hover { box-shadow: 0 0 16px rgba(92, 225, 255, .45); }
  #mic.rec { color: #03222c; border-color: transparent; background: radial-gradient(circle at 35% 30%, #fff, #b9f6ff 25%, var(--spark) 55%, #1b8fb8 85%);
    box-shadow: 0 0 calc(14px + var(--lvl, 0) * 34px) rgba(92, 225, 255, calc(.55 + var(--lvl, 0) * .4)); }
  #mic.listen::after { content: ""; position: absolute; inset: -4px; border: 2px solid var(--spark); border-radius: 50%; animation: ring 1.4s ease-out infinite; }
  .talking #mic.rec { background: radial-gradient(circle at 35% 30%, #fff, #e3d8ff 25%, var(--arcane) 55%, #5b3fc4 85%); box-shadow: 0 0 26px rgba(167, 139, 250, .7); }
  #mute { display: grid; place-items: center; width: 40px; height: 40px; flex: none; border: 0; border-radius: 12px; background: none; color: var(--muted); cursor: pointer; }
  #mute:hover { color: var(--text); } #mute.on { color: var(--rose); }
  #side { position: fixed; inset: 14px auto 12px 12px; z-index: 20; display: flex; flex-direction: column; gap: 8px; width: 260px; box-sizing: border-box; }
  #side .ghost { justify-content: center; } #clear { color: var(--muted); }
  #chats { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 4px; overflow-y: auto; }
  .chat { display: flex; align-items: center; border: 1px solid transparent; border-radius: 10px; transition: background .2s, border-color .2s; }
  .chat:hover { background: rgba(92, 225, 255, .07); border-color: rgba(92, 225, 255, .18); }
  .chat.on { background: rgba(167, 139, 250, .14); border-color: rgba(167, 139, 250, .35); box-shadow: inset 2px 0 0 var(--spark); }
  .chat button { border: 0; background: none; color: var(--text); font: inherit; text-align: left; cursor: pointer; }
  .chat .open { flex: 1; min-width: 0; padding: 7px 10px; font-size: 13px; }
  .chat .open span { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .chat small { font: 500 12px Rajdhani, Inter, sans-serif; letter-spacing: .04em; color: var(--muted); }
  .chat .open { text-shadow: 0 1px 3px rgba(5, 6, 20, .9); }
  .chat .del { padding: 6px 10px; font-size: 18px; color: var(--muted); } .chat .del:hover { color: var(--rose); }
  #sideBtn { display: none; }
  /* Wide screens: the sidebar sits under the header, New chat at the header's left end and Docs by the gears. */
  @media (min-width: 1100px) { body { padding-left: 284px; } #vortex { left: calc(50% + 142px); } #side { top: 96px; }
    header { margin-left: -284px; padding-left: 284px; } .wrap { max-width: 1000px; padding: 0 24px; }
    header .wrap { position: static; } header nav { display: contents; } header nav > :is(#new, #rules, #qr, #host, #costs) { position: absolute; top: 13px; }
    #new { left: 150px; height: 38px; padding: 0 12px; font-size: 13px; } #rules { right: 150px; } #qr { right: 251px; } #host { left: 325px; } #set { display: none; }
    #costs { left: 470px; } }  /* right of Want to host? (about 135 px wide), or of Host? (about 70 px) below 1250 px */
  @media (min-width: 1100px) and (max-width: 1249px) { #costs { left: 405px; } }
  /* December on wide screens: the painted bar (art/), its two ends and the name over the frame with a garland of lights,
     and where the gaps are wide enough, ornaments hanging in the middle of each. Its
     buttons are painted too, so New chat, Docs and Settings lie over them, see-through, and glow on hover. --u is one
     pixel of the painting (456 high). */
  .painted { display: none; }
  @media (min-width: 1100px) {
    .xmas header { --nh: 128px; --u: calc(var(--nh) / 456); height: var(--nh); background: url(/art/nav-fill.webp) 0 0 / auto 100% repeat-x; box-shadow: none; }
    .xmas header::after, .xmas header :is(.bar, .brand, .lights), .xmas .gearlink svg { display: none; }
    .xmas .painted { display: block; position: absolute; inset: 0; pointer-events: none; }
    .painted img { position: absolute; top: 0; height: 100%; }
    .painted .l { left: 0; mask-image: linear-gradient(90deg, #000 92%, transparent); }
    .painted .c { left: 50%; translate: -50%; mask-image: linear-gradient(90deg, transparent, #000 6% 94%, transparent); }
    .painted .r { right: 0; mask-image: linear-gradient(270deg, #000 94%, transparent); }
    .painted .orn { display: none; translate: -50%; } .painted .orn.l { left: calc(25% + 533.75 * var(--u)); } .painted .orn.r { left: calc(75% - 521.75 * var(--u)); }
    .xmas :is(#new, #rules, .gearlink) { position: absolute; z-index: 1; padding: 0; border: 0; border-radius: calc(30 * var(--u)); background: none; box-shadow: none;
      transition: box-shadow .2s, background .2s; }
    .xmas :is(#new, #rules) > *, .xmas :is(#new, #rules, #qr, #host, #costs)::before { display: none; }
    .xmas :is(#new, #rules, .gearlink):is(:hover, :focus-visible) { background: rgba(255, 236, 170, .08); box-shadow: 0 0 18px rgba(243, 208, 107, .55); outline: 0; filter: none; }
    .xmas #new { left: calc(420 * var(--u)); top: calc(180 * var(--u)); width: calc(570 * var(--u)); height: calc(128 * var(--u)); }
    .xmas #rules { right: calc(600 * var(--u)); top: calc(178 * var(--u)); width: calc(352 * var(--u)); height: calc(124 * var(--u)); border-radius: 999px; }
    .xmas :is(#qr, #host, #costs) { top: calc(178 * var(--u)); height: calc(124 * var(--u)); padding: 0 16px; border: 2px solid #d9b25a; border-radius: 999px;
      background: linear-gradient(#a57a3c, #6e4b1f); color: #f8e7b8; font: 700 16px Cinzel, serif; box-shadow: inset 0 0 0 2px #5a3c14, 0 2px 4px rgba(0, 0, 0, .5); }
    .xmas #qr { right: calc(992 * var(--u)); } .xmas #host { left: calc(990 * var(--u) + 12px); }
    .xmas #costs { left: auto; right: calc(992 * var(--u) + 76px); }  /* QR's width (about 64 px) and a gap */
    .xmas :is(#qr, #host, #costs):hover { box-shadow: inset 0 0 0 2px #5a3c14, 0 0 18px rgba(243, 208, 107, .55); }
    .xmas .gearlink { right: calc(418 * var(--u)); top: calc(172 * var(--u)); width: calc(134 * var(--u)); height: calc(136 * var(--u)); }
    .xmas #side { top: 140px; } .xmas #vortex { top: 128px; } }
  @media (min-width: 1480px) { .xmas .painted .orn { display: block; } }
  /* The Christmas music button (in the nav, before Docs). Wide screens: after Everyday prices, left of the centred title.
     December on wide screens: a round gold button after Want to host?, over the left end of the painted title, which is a
     transparent fade. Below 1100 px, New chat drops its hat and wand to make room for it. Host and Everyday prices change
     width at 1250 and 1400 px, so it moves with them. */
  #music:not(.on) { opacity: .75; }
  @media (min-width: 761px) and (max-width: 1099px) { #new .ic { display: none; } }
  @media (min-width: 1100px) {
    header nav > #music { position: absolute; top: 13px; left: 490px; }  /* Everyday prices at 405 px, "Prices" about 77 wide */
    .xmas header nav > #music { left: calc(990 * var(--u) + 120px); top: calc(178 * var(--u)); width: calc(124 * var(--u)); height: calc(124 * var(--u));
      padding: 0; border: 2px solid #d9b25a; border-radius: 50%; background: linear-gradient(#a57a3c, #6e4b1f); color: #f8e7b8;
      box-shadow: inset 0 0 0 2px #5a3c14, 0 2px 4px rgba(0, 0, 0, .5); }  /* Host? about 98 wide */
    .xmas #music::before { display: none; }
    .xmas #music:hover { box-shadow: inset 0 0 0 2px #5a3c14, 0 0 18px rgba(243, 208, 107, .55); } }
  @media (min-width: 1250px) { header nav > #music { left: 555px; } .xmas header nav > #music { left: calc(990 * var(--u) + 213px); } }  /* Want to host? about 191 wide */
  @media (min-width: 1400px) { header nav > #music { left: 627px; } }  /* "Everyday prices", about 149 wide */
  @media (max-width: 1099px) { #side:not(.open) { display: none; } #sideBtn { display: inline-flex; }
    #side { padding: 10px; border: 1px solid var(--edge); border-radius: 18px; background: rgba(14, 12, 40, .96); backdrop-filter: blur(14px); } }
  /* The mage's moves (mascot.js has his parts): the newest answer's mage and the one on the welcome screen move. */
  .wizard :is(.eyes, .halo, .mouth, .hat, .locks, .tails, .scarf) { transform-box: fill-box; transform-origin: center; }
  .wizard.head .staff, .wizard.head .orb { display: none; }
  .hero .wizard .bob { animation: bob 3.2s ease-in-out infinite alternate; }
  .wizard .eyes { animation: blinkeye 5s infinite, glow 1.8s ease-in-out infinite alternate; }
  .wizard .hat { transform-origin: 50% 100%; animation: tilt 5s ease-in-out infinite alternate; }
  .wizard .locks { transform-origin: 100% 0; animation: wind 2.6s ease-in-out infinite alternate; }
  .wizard .tails, .wizard .scarf { transform-origin: 100% 0; animation: flutter 1.3s ease-in-out infinite alternate; }
  .wizard .scarf { animation-duration: .7s; }
  .wizard .led { animation: led 2.2s infinite; }
  .wizard .led:nth-child(2) { animation-delay: .2s; } .wizard .led:nth-child(3) { animation-delay: .4s; }
  .wizard .led:nth-child(4) { animation-delay: .6s; } .wizard .led:nth-child(5) { animation-delay: .8s; }
  .wizard .halo { animation: halo 2.4s ease-in-out infinite; }
  .wizard :is(.arcs, .coil) path { animation: flick 1.1s steps(1) infinite; }
  .wizard :is(.arcs, .coil) path:nth-child(2) { animation-delay: .35s; } .wizard :is(.arcs, .coil) path:nth-child(3) { animation-delay: .7s; }
  .wizard .rim { animation: pulse 2.4s ease-in-out infinite; }
  .wizard .traces { stroke-dasharray: 3 4; animation: flow 1s linear infinite; }
  .wizard .nodes circle { animation: pulse 2s infinite; } .wizard .nodes circle:nth-child(odd) { animation-delay: 1s; }
  .casting .wizard .led, .casting .wizard .halo { animation-duration: .7s; }
  .casting .wizard .eyes { animation-duration: 5s, .35s; }
  .talking .hero .wizard .mouth, .talking .bot:last-child .wizard .mouth { animation: talk .16s ease-in-out infinite alternate; }
  .bot:not(:last-child) .wizard * { animation: none !important; }
  @keyframes materialize { from { opacity: 0; transform: translateX(var(--from, 0)); filter: blur(6px); } }
  @keyframes powerup { from { opacity: 0; transform: scale(.85); filter: brightness(2.2); } }
  @keyframes blink { 0%, 80%, 100% { opacity: .25; transform: scale(.75); } 40% { opacity: 1; transform: scale(1.1); } }
  @keyframes pulse { 50% { opacity: .35; } }
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes orbit { to { --spin: 360deg; } }
  @keyframes current { to { background-position: 170% 0; } }
  @keyframes shine { 0%, 55% { background-position: 100% 0; } 100% { background-position: 0 0; } }
  @keyframes scan { 0% { background-position: 0 -80%; } 55%, 100% { background-position: 0 180%; } }
  @keyframes zone { 50% { fill: color-mix(in srgb, var(--c) 92%, #fff); } }
  @keyframes caret { 50% { opacity: 0; } }
  @keyframes aura { to { transform: scale(1.12); opacity: .7; } }
  @keyframes swirl { from { transform: scaleY(.42) rotate(0deg); } to { transform: scaleY(.42) rotate(360deg); } }
  @keyframes breathe { to { opacity: .8; } }
  @keyframes dash { to { stroke-dashoffset: -110; } }
  @keyframes ring { from { opacity: .8; transform: scale(1); } to { opacity: 0; transform: scale(1.7); } }
  @keyframes bob { to { transform: translateY(-6px); } }
  @keyframes blinkeye { 0%, 92%, 100% { transform: scaleY(1); } 95% { transform: scaleY(.1); } }
  @keyframes tilt { from { transform: rotate(-2deg); } to { transform: rotate(2.5deg); } }
  @keyframes led { 0%, 100% { opacity: .2; } 35%, 65% { opacity: 1; } }
  @keyframes halo { 50% { transform: scale(1.18); opacity: .7; } }
  @keyframes flick { 0% { opacity: 1; } 25% { opacity: 0; } 50% { opacity: .8; } 75% { opacity: 0; } }
  @keyframes flow { to { stroke-dashoffset: -14; } }
  @keyframes wind { from { transform: rotate(-2deg); } to { transform: rotate(3deg) skewY(2deg); } }
  @keyframes flutter { from { transform: rotate(-3deg) skewX(3deg); } to { transform: rotate(3deg) skewX(-4deg); } }
  @keyframes glow { from { opacity: .7; } }
  @keyframes talk { to { stroke-width: 3.4px; } }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } .circle .electron { display: none; } }
  /* The lite page, for computers that cannot keep up (sky.js adds class lite): the animations that repaint every frame stop,
     the vortex stands still, and the glow filters over moving parts go; the sky's canvas, fades and hovers stay. */
  .lite :is(header, .today)::after, .lite .hero::before, .lite :is(#vortex, .name, #welcome h1, .today, .today *, .circle *, .wizard *) { animation: none !important; }
  .lite :is(.hero .wizard, #welcome h1) { filter: none; }
  @media (max-width: 560px) { .zones { grid-template-columns: repeat(2, minmax(0, 1fr)); } .chips { grid-template-columns: 1fr; }
    .hero { height: 200px; } .hero .circle { width: 196px; height: 196px; } .hero .wizard { width: 156px; } .mage { height: 196px; bottom: 6px; } .htree { display: none; }
    .tipbox { margin-top: -14px; } .lights { top: calc(100% - 8px); height: 36px; } .today > svg { height: 110px; }
    .today > div { display: contents; } .today .zones { grid-column: 1 / -1; } .today .until { margin: 0; } }
  @media (max-width: 760px) { form { flex-wrap: wrap; gap: 6px; padding-left: 12px; } #text { flex-basis: 100%; } form > .picker:first-of-type { margin-left: auto; }
    #llmName, #volPct { display: none; } .pill { padding: 0 9px; } form .pill { height: 44px; min-width: 44px; justify-content: center; }
    .inputrow > .picker .pill, #demoBtn { width: 46px; min-width: 46px; height: 48px; border-radius: 14px; } }
  @media (max-width: 760px), (max-height: 500px) { .xmas header :is(.gilt, .magic)::before { display: none; } }
  /* Phones on their side: little height, so no garland, a smaller Santa with smaller trees, and the input on one row. */
  @media (max-height: 500px) { .lights { display: none; } .ground { height: 56px; } .hero { height: 170px; } .hero .circle { width: 166px; height: 166px; }
    .hero .wizard { width: 132px; } .mage { height: 165px; bottom: 4px; } .htree { height: 170px; } form { flex-wrap: nowrap; } #text { flex-basis: auto; } }
</style>
</head>
<body>
${DEFS}
${SKY}
<div class="ground xmas-only" aria-hidden="true"></div>
<div class="forest xmas-only" aria-hidden="true"><img loading="lazy" class="trees" src="/art/trees-right.webp" alt=""></div>
<aside id="side">
  <div id="chats"></div>
  <button class="ghost" id="clear">Clear all chats</button>
</aside>
<header><div class="bar" aria-hidden="true"></div><div class="painted"><img loading="lazy" class="orn l" src="/art/nav-orn-l.webp" alt=""><img loading="lazy" class="orn r" src="/art/nav-orn-r.webp" alt=""><img loading="lazy" class="l" src="/art/nav-left.webp" alt=""><img loading="lazy" class="c" src="/art/nav-centre.webp" alt="Electrosave"><img loading="lazy" class="r" src="/art/nav-right.webp" alt=""></div>
<a class="gearlink" href="/settings" aria-label="Settings" title="Settings">${GEARS}</a><div class="wrap">
  <button class="ghost" id="sideBtn" aria-label="Chats" title="Chats">{LIST}</button>
  <div class="brand"><span class="logo">${HAT}</span>${SANTA}<span class="name">Electrosave${SWIRL}</span></div>
  <nav>
    <button class="ghost gilt" id="host" title="Want to host?"><span>Want to </span>host?</button>
    <a class="ghost gilt" id="costs" href="/costs" title="Everyday prices">{TAG}<span class="word"><span class="more">Everyday </span>prices</span></a>
    <button class="ghost gilt" id="qr" aria-label="QR code">QR</button>
    <button type="button" class="icon gilt xmas-only" id="music" aria-pressed="true" aria-label="Christmas music" title="Mute Christmas music"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/><path class="slash" d="M3 3l18 18" visibility="hidden"/></svg></button>
    <button class="ghost gilt" id="rules" aria-label="Docs">${SCROLL}<span>Docs</span></button>
    <button class="ghost magic" id="new" aria-label="New chat">${HAT_ICON}{PLUS}<span>New chat</span>${WAND}</button>
    <a class="icon gilt" id="set" href="/settings" aria-label="Settings" title="Settings">{GEAR}</a>
  </nav>
</div><div class="lights xmas-only" aria-hidden="true"></div></header>
<dialog id="rulesBox"><div class="dhead"><b>Docs: what the assistant can answer, and its rules</b><button class="ghost" id="close" aria-label="Close" title="Close">✕</button></div>
  <div id="rulesList">Loading…</div></dialog>
<dialog id="qrBox"><div class="dhead"><b>Scan to open Electrosave</b><button class="ghost" id="qrClose" aria-label="Close" title="Close">✕</button></div>
  <div id="qrCode"></div><p id="qrUrl"></p></dialog>
<dialog id="hostBox"><div class="dhead"><b>Want to host our tech stack?</b><button class="ghost" id="hostClose" aria-label="Close" title="Close">✕</button></div>
  <div id="hostText">Loading…</div></dialog>
<div id="log"><div class="wrap" id="thread">
  <div id="welcome">
    <div class="hero" aria-hidden="true">${CIRCLE}${wizard("full")}<img class="mage xmas-only" loading="lazy" src="/art/mage.webp" alt=""><img class="htree xmas-only" loading="lazy" src="/art/trees-right.webp" alt=""><img class="htree right xmas-only" loading="lazy" src="/art/trees-right.webp" alt=""></div>
    <aside class="tipbox xmas-only" id="tipbox" hidden aria-label="Santa's tips"><b id="tipCount"></b><p id="tipText" aria-live="polite"></p>
      <small><select id="tipZone" aria-label="Bidding zone of the tips" title="Bidding zone">${ZONE_IDS.map((z) => `<option${z === DEFAULT_ZONE ? " selected" : ""}>${z}</option>`).join("")}</select>
        averages incl. tax and fees · <a class="tipmore" id="tipMore" href="/costs">What does it all cost?</a></small><button id="tipNext" aria-label="Next tip" title="Next tip"></button></aside>
    <h1>When is electricity cheapest?</h1>
    <section class="today"><span class="drift xmas-only" aria-hidden="true"></span><span class="deco xmas-only" aria-hidden="true"><img loading="lazy" class="corner" src="/art/corner.webp" alt=""><img loading="lazy" class="corner right" src="/art/corner.webp" alt=""></span>{MAP}
      <div><p class="until" id="until" hidden></p><div class="zones" id="zones"></div></div>
    </section>
    <div class="chips">
      <button style="--c: var(--green)"><b>{MOON}</b>When is electricity cheapest today?</button>
      <button style="--c: var(--green)"><b>{MOON}</b>When is electricity cheapest tomorrow?</button>
      <button style="--c: var(--spark)"><b>{PLUG}</b>When should I charge my car tonight?</button>
      <button style="--c: var(--spark)"><b>{PLUG}</b>When should I run the dishwasher?</button>
      <button style="--c: var(--gold)"><b>{BOLT}</b>What does electricity cost right now?</button>
      <button style="--c: var(--gold)"><b>{BOLT}</b>Show confirmed and forecast prices from now on</button>
      <button style="--c: var(--arcane)"><b>{CHART}</b>What is the price forecast for the next 24 hours?</button>
      <button style="--c: var(--arcane)"><b>{CHART}</b>Will electricity be cheaper tomorrow than today?</button>
    </div>
  </div>
</div></div>
<footer><div class="wrap">
  <button type="button" class="icon" id="down" aria-label="Scroll to the newest message" title="Scroll to the newest message" hidden>{BOLT}<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M19 12l-7 7-7-7"/></svg></button>
  <div class="inputrow">
  <div class="picker"><button type="button" id="llm" class="pill" aria-haspopup="listbox" aria-expanded="false" aria-label="Model" title="Model"><span id="llmName"></span></button>
    <div id="llmMenu" class="menu" role="listbox" hidden>{LLM_OPTIONS}</div></div>
  <div class="demo"><button type="button" class="icon" id="demoBtn" aria-expanded="false" aria-label="Common questions" title="Common questions">{LIST}</button>
    <div class="demopanel" id="demoPanel" hidden><p>Common questions: click one to put it in the chat.</p></div></div>
  <form id="form"><span class="deco xmas-only" aria-hidden="true"><img loading="lazy" class="corner" src="/art/corner.webp" alt=""></span><textarea id="text" rows="1" placeholder="Ask the wizard about prices…"></textarea>
    <label class="pill" id="fastPill" title="Semantic similarity on · Reasoning off"><input type="checkbox" id="fast" checked autocomplete="off">Fast</label>
    <div class="picker" id="volBox"><button type="button" class="pill" id="volBtn" aria-label="Voice volume" title="Voice volume"><span id="volPct"></span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg></button>
      <div class="menu volmenu" id="volMenu" hidden><input type="range" id="volume" min="0" max="1" step="0.05" value="0.7" aria-label="Voice volume"></div></div>
    <button type="button" id="mute" aria-label="Mute microphone" title="Mute microphone" aria-pressed="false" hidden><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/><path class="slash" d="M4 4l16 16" visibility="hidden"/></svg></button>
    <button type="button" id="mic" aria-label="Voice mode" title="Voice mode"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/></svg></button>
    <button id="send" aria-label="Send" disabled><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button></form>
  </div>
</div></footer>
<script src="https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/dompurify@3.1.6/dist/purify.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js"></script>
<script>
const $ = (id) => document.getElementById(id);
const thread = $("thread"), log = $("log"), text = $("text"), send = $("send"), form = $("form"), down = $("down");
const BOLT = '{BOLT}', AVATAR = ${JSON.stringify(wizard("head"))};
let messages = [], busy = false, follow = true, lastTop = 0;

// Follows an answer as it is written only while you are at the bottom of the chat. Scroll up and it stays where you are;
// the button above the input box (#down) takes you back down: a pulsing bolt while the answer comes, an arrow once it is done.
// scroll(true) goes down anyway: your own new message, another chat.
const scroll = (force) => {
  if (force) follow = true;
  if (follow) { log.scrollTop = log.scrollHeight; lastTop = log.scrollTop; }
  down.hidden = follow || !messages.length;
  down.classList.toggle("busy", busy);
};
log.onscroll = () => {
  const gap = log.scrollHeight - log.clientHeight - log.scrollTop;
  if (log.scrollTop < lastTop) follow = gap < 2;  // scrolling up stops following
  else if (gap < 80) follow = true;  // near the bottom again it follows (the answer may have grown a little meanwhile)
  lastTop = log.scrollTop;
  scroll();
};
down.onclick = () => scroll(true);
const grow = () => { text.style.height = "auto"; text.style.height = text.scrollHeight + "px"; send.disabled = busy || !text.value.trim(); };
const STEP = {
  get_prices: (a) => ["Checked prices" + (a.date ? " for " + a.date : ""), "var(--green)"],
  forecast_prices: (a) => ["Loaded the forecast" + (a.model ? " (" + a.model + ")" : ""), "var(--arcane)"],
  get_weather_forecast: (a) => ["Checked the weather forecast" + (a.date ? " for " + a.date : ""), "var(--spark)"],
  get_history: (a) => ["Looked up " + (a.measures || ["price"]).join(", ") + " for " + a.from + (a.to && a.to !== a.from ? " to " + a.to : ""), "var(--gold)"],
};

${P_REASON_JS}

// The semantic pre-filter's decision ({"prefilter"} from /api/chat), shown under every answer: how similar the question
// was to the closest common question, and when the model answered instead, the similarity needed or why not. The closest
// can be a look-alike question (llm_anchors in common_questions.json), which always goes to the model.
function similarityNote(p) {
  if (p && p.best_score == null && p.reason === "timeout" && p.ms != null) return "pre-filter " + p.ms + " ms, out of time (embedding)";
  if (!p || p.best_score == null) return "";
  const text = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  // The cross-encoder's time and scores, and the whole pre-filter's time (and whether it ran out of it).
  const ce = p.cross_encoder;
  const timing = (p.cached ? (p.best_score === 1 ? " · exact match, no embedding" : " · embedding skipped (asked before)") : p.embed_ms != null ? " · embedding " + p.embed_ms + " ms" : "") +
    (ce ? " · cross-encoder " + ce.ms + " ms (entailment " + ce.entailment + ", contradiction " + ce.contradiction + ")" : "") +
    (p.ms != null ? " · pre-filter " + p.ms + " ms" + (p.reason === "ce_timeout" || p.reason === "timeout" ? ", out of time" : "") : "");
  if (p.link) return "The opposite of a common question (similarity " + p.best_score + '), answered as "' + text(p.question) + '"' + timing;
  const to = p.question ? ' to "' + text(p.question) + '"' : p.best_intent === "_llm" ? " to a look-alike question" : "";
  const why = p.path !== "llm" ? "" : p.reason === "below_threshold" ? " (needs " + p.threshold + ")"
    : p.best_intent === "_llm" ? ", which always goes to the model" : ", but " + pReason(p.reason);
  return "Similarity " + p.best_score + to + why + timing;
}

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

async function ask(content) {
  if (busy || !content) return;
  busy = true;
  hush();
  text.value = "";
  grow();
  messages.push({ role: "user", content });
  const user = el("div", "user");
  user.textContent = content;
  // Lightning strikes the wizard, who casts the answer (class casting) until it is done.
  const bot = el("div", "bot casting", '<span class="avatar">' + AVATAR + '</span><div class="body"><details hidden><summary>Thinking</summary><div></div></details>' +
    '<div class="steps"></div><div class="answer"><span class="dots"><span></span><span></span><span></span></span></div></div>');
  thread.append(user, bot);
  scroll(true);
  window.zap?.(bot.querySelector(".avatar"));
  const details = bot.querySelector("details"), thought = details.lastChild, steps = bot.querySelector(".steps"), answer = bot.querySelector(".answer");
  const started = Date.now(), fast = $("fast").checked, llm = $("llm").dataset.value;
  let reply = "", pre = null;
  const handle = (e) => {
    if (e.prefilter) {
      pre = e.prefilter;
    }
    if (e.think) { details.hidden = false; details.classList.add("live"); thought.textContent += e.think; thought.scrollTop = thought.scrollHeight; }
    if (e.tool) {
      let args = {};
      try { args = JSON.parse(e.args || "{}"); } catch {}
      const [label, color] = (STEP[e.tool] || (() => ["Used " + e.tool, "var(--spark)"]))(args);
      const step = el("span", "step", BOLT.replace(/width="18" height="18"/, 'width="12" height="12"'));
      step.style.setProperty("--c", color);
      step.append(label);
      steps.append(step);
    }
    if (e.text) {
      if (!reply) { details.classList.remove("live"); details.firstChild.textContent = "Thought for " + Math.max(1, Math.round((Date.now() - started) / 1000)) + " s"; }
      reply += e.text;
      answer.classList.add("streaming");
      answer.innerHTML = DOMPurify.sanitize(marked.parse(reply));
      colorPrices(answer);
    }
    if (e.error) { answer.classList.add("error"); answer.textContent = e.error; }
    scroll();
  };
  try {
    const r = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages, reasoning: !fast, llm }) });
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (buffer + value).split("\\n");
      buffer = lines.pop();
      lines.filter(Boolean).forEach((line) => handle(JSON.parse(line)));
    }
  } catch { handle({ error: "Could not reach the server. Please try again." }); }
  details.classList.remove("live");
  bot.classList.remove("casting");
  answer.classList.remove("streaming");
  if (!reply && !answer.classList.contains("error")) answer.textContent = "(no answer)";
  // In a voice session the answer is read aloud. The language (for the browser's voice) is Swedish if the answer has more
  // common Swedish words than English ones (not by å/ä/ö: English answers have "öre" and place names like Göteborg).
  if (session && reply) {
    const words = reply.toLowerCase().match(/[a-zåäö]+/g) || [];
    const count = (list) => words.filter((w) => list.includes(w)).length;
    talk = say(answer.textContent, count(SV_WORDS) > count(EN_WORDS) ? "sv-SE" : "en-US");
  }
  // How long the answer took, and how similar the question was to a common one.
  const note = similarityNote(pre);
  const meta = (pre && pre.path !== "llm" ? "Precomputed in " : "Thought for ") + ((Date.now() - started) / 1000).toFixed(1) + " s" + (note ? " · " + note : "");
  // A model answer with Fast on (reasoning off) gets a small red warning; precomputed common answers do not.
  const warn = fast && reply && !(pre && pre.path !== "llm");
  if (warn) bot.querySelector(".answer").after(el("div", "warn", FAST_WARNING));
  bot.querySelector(".body").append(el("div", "meta", meta));
  messages.push({ role: "assistant", content: reply, meta, ...(warn ? { warn } : {}) });
  save();
  busy = false;
  scroll();
  grow();
  text.focus();
}

// Today's prices at a glance for every zone: the price this hour and the cheapest hour.
// What a household pays per kWh, roughly: the spot price plus energy tax (36.0 öre in 2026, Skatteverket), about 30 öre for
// the grid company's per-kWh fee and the supplier's mark-up (both differ between companies), and 25% VAT on it all.
const allIn = (spot) => (spot + 36 + 30) * 1.25;

async function loadToday() {
  const day = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
  const hour = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit" });
  const from = new Date(Date.now() - 864e5).toISOString().slice(0, 13) + ":00:00Z";
  const ore = (r) => Math.round(r.SEK_per_kWh * 100);
  const cells = await Promise.all({ZONE_IDS}.map(async (zone) => {
    const known = (await (await fetch("/api/hourly?zone=" + zone + "&from=" + from)).json()).filter((r) => r.SEK_per_kWh != null);
    tipRows[zone] = known;
    if (zone === tipZone) showTips(known);
    const rows = known.filter((r) => r.Time.startsWith(day));
    if (!rows.length) return null;
    const now = rows.find((r) => r.Time.slice(11, 13) === hour);
    const low = rows.reduce((a, b) => (b.SEK_per_kWh < a.SEK_per_kWh ? b : a));
    const cell = el("div", "", '<span class="label">' + zone + ' now</span>'), price = Object.assign(el("b"), { textContent: "–" });
    cell.style.setProperty("--c", "var(--" + zone + ")");
    cell.append(price, el("span", "unit", "öre/kWh"),
      Object.assign(el("small"), { textContent: "Cheapest " + low.Time.slice(11, 16) + ", " + ore(low) + " öre" }));
    if (now) countUp(price, ore(now)), cell.append(Object.assign(el("small"), { textContent: "About " + Math.round(allIn(ore(now))) + " öre with tax and fees" }));
    return cell;
  }).map((cell) => cell.catch(() => null)));
  $("zones").replaceChildren(...cells.filter(Boolean));
}

// Santa's tips (December): what an everyday job costs on average in its cheapest hours, against the other hours of the day,
// with tax and fees (allIn) in the zone picked in the bubble's footnote (default SE3). Tomorrow once its prices are out, otherwise the hours left today. Each job:
// what it is, kWh, the hours it runs, and the hours of the day it may run in.
const JOBS = [["Charging your electric car (40 kWh)", 40, 4, 0, 24], ["Running the dishwasher (1 kWh)", 1, 2, 0, 24],
  ["Baking gingerbread, an hour in the oven (1.2 kWh)", 1.2, 1, 8, 22], ["A wash at 40° (0.8 kWh)", 0.8, 2, 0, 24],
  ["Roasting the Christmas ham, 3 hours in the oven (3 kWh)", 3, 3, 8, 22], ["An hour in the sauna (7 kWh)", 7, 1, 8, 23],
  ["Drying a load in the tumble dryer (2.5 kWh)", 2.5, 2, 0, 24], ["Heating 100 litres of hot water (6 kWh)", 6, 2, 0, 24],
  ["Warming a room with a 1 kW radiator for 4 hours (4 kWh)", 4, 4, 0, 24], ["Charging an e-bike (0.5 kWh)", 0.5, 3, 0, 24]];
let tips = [], tipAt = 0;

// The tips' zone: loadToday keeps every zone's prices in tipRows, so picking a zone shows its tips at once. The pick is
// remembered in this browser (localStorage, which can be unavailable: then it is just not kept), and What does it all
// cost? opens /costs in it.
const tipRows = {};
let tipZone = "${DEFAULT_ZONE}";
try { if ({ZONE_IDS}.includes(localStorage.getItem("tipZone"))) tipZone = localStorage.getItem("tipZone"); } catch {}
function pickTipZone(zone) {
  tipZone = $("tipZone").value = zone;
  $("tipMore").href = "/costs?zone=" + zone;
}
pickTipZone(tipZone);
$("tipZone").onchange = () => {
  pickTipZone($("tipZone").value);
  try { localStorage.setItem("tipZone", tipZone); } catch {}
  showTips(tipRows[tipZone] || []);
};

function showTips(rows) {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
  const hour = +new Date().toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit" });
  const next = rows.filter((r) => r.Time.slice(0, 10) > today), date = next[0]?.Time.slice(0, 10);
  const later = next.filter((r) => r.Time.startsWith(date)).length >= 20;
  const day = later ? next.filter((r) => r.Time.startsWith(date)) : rows.filter((r) => r.Time.startsWith(today) && +r.Time.slice(11, 13) > hour);
  const h = (r) => +r.Time.slice(11, 13), at = (n) => n === 24 ? "midnight" : String(n).padStart(2, "0") + ":00";
  const mean = (list) => list.reduce((s, r) => s + r.SEK_per_kWh * 100, 0) / list.length;
  const kr = (v) => v < 1 ? Math.round(v * 100) + " öre" : (v < 10 ? v.toFixed(1) : Math.round(v)) + " kr";
  tips = JOBS.map(([what, kwh, hours, from, to]) => {
    const ok = day.filter((r) => h(r) >= from && h(r) < to);
    let best = null;
    for (let i = 0; i + hours <= ok.length; i++) {
      const run = ok.slice(i, i + hours);
      if (Date.parse(run.at(-1).time_utc) - Date.parse(run[0].time_utc) !== (hours - 1) * 36e5) continue;  // whole hours in a row
      if (!best || mean(run) < mean(best)) best = run;
    }
    const rest = best ? ok.filter((r) => !best.includes(r)) : [];
    if (rest.length < hours) return null;
    const when = later ? (h(best[0]) < 6 ? "tonight" : "tomorrow") : h(best[0]) >= 18 ? "tonight" : "today";
    const others = from === 0 && to === 24 ? (later ? "the other hours of the day" : "the other hours left today")
      : "other times between " + at(h(ok[0])) + " and " + at(h(ok.at(-1)) + 1);
    return "<b>Did you know?</b> " + what + " " + when + " between <b>" + at(h(best[0])) + "</b> and <b>" + at(h(best.at(-1)) + 1) +
      "</b> costs on average <b class=cheap>" + kr(kwh * allIn(mean(best)) / 100) + "</b>, against <b class=dear>" + kr(kwh * allIn(mean(rest)) / 100) + "</b> at " + others + ".";
  }).filter(Boolean);
  tipAt = 0;
  if (!tips.length) {  // no prices for this zone yet: say so if the bubble is showing (another zone's tips), else keep it hidden
    $("tipCount").textContent = "";
    $("tipText").textContent = "No " + tipZone + " prices to give tips from right now. Try another zone.";
    return;
  }
  showTip();
  $("tipbox").hidden = false;
}
function showTip() {
  $("tipCount").textContent = "Tip " + (tipAt + 1) + " / " + tips.length;
  $("tipText").innerHTML = tips[tipAt];
}
$("tipNext").onclick = () => {
  if (!tips.length) return;
  tipAt = (tipAt + 1) % tips.length;
  showTip();
  $("tipText").animate?.([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 260, easing: "ease-out" });
};

// Counts a number up from 0 like a meter (or shows it at once when the browser asks for reduced motion).
function countUp(e, to) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return e.textContent = to;
  const start = performance.now(), step = (now) => {
    const t = Math.min(1, (now - start) / 900);
    e.textContent = Math.round(to * (1 - (1 - t) ** 3));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Each zone's name beside the map, with a line to the middle of its area.
function labelMap() {
  const svg = document.querySelector(".today svg"), [x, y, w, h] = svg.getAttribute("viewBox").split(" ").map(Number);
  svg.setAttribute("viewBox", [x, y, w + 50, h].join(" "));
  for (const path of svg.querySelectorAll("path")) {
    const box = path.getBBox(), cy = box.y + box.height / 2, svgEl = (tag, attrs) => {
      const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const k in attrs) e.setAttribute(k, attrs[k]);
      e.style.setProperty("--c", path.style.getPropertyValue("--c"));
      return svg.appendChild(e);
    };
    svgEl("line", { x1: box.x + box.width / 2, y1: cy, x2: x + w + 8, y2: cy });
    svgEl("text", { x: x + w + 11, y: cy + 5 }).textContent = path.textContent;
  }
}

// How far ahead prices are confirmed and the forecast /mcp serves by default reaches, and that the days further ahead are less accurate.
async function loadUntil() {
  const { forecasts, last_confirmed_hour } = await (await fetch("/api/forecasts")).json();
  const served = forecasts[0];
  if (!served?.last_forecast_hour) return;
  const later = (served.days || []).filter((d) => d.days_ahead > 1).map((d) => d.date);
  $("until").textContent = (last_confirmed_hour ? "We have confirmed prices up to " + last_confirmed_hour + " and forecast prices" : "We have price forecasts") +
    " up to " + served.last_forecast_hour + " (Swedish time)." +
    (later.length ? " Forecasts further ahead are less accurate: " + later.join(", ") + " is forecast two days ahead." : "");
  $("until").hidden = false;
}

form.onsubmit = (e) => { e.preventDefault(); ask(text.value.trim()); };

// Voice mode: click the voice button to talk back and forth. Each turn the words fill the input box as you speak (the browser's
// own speech recognition, where it has one); after 1.5 s of silence the recording is transcribed by /api/transcribe and sent,
// the answer is read aloud (speaking over it stops it) and it listens again. Click it again, or say e.g. "end the session", to stop.
// The mute button next to it pauses listening (the mic is released) without ending the session; click it again to go on.
let recorder = null, session = false, muted = false;
// Ending the session: "end the voice chat" anywhere, or a short phrase (no question, at most 6 words) with a word like
// stop, end or bye in it, e.g. "alright stop" or "okay goodbye". A short "okay, thank you" gets a short reply without
// the model instead (up to 12 words, nothing about prices or times in it), and the session goes on.
const short = (said) => !said.includes("?") && said.split(/\\s+/).length <= 6;
const ending = (said) => /\\b(end|stop|exit|quit|close)\\b.*\\b(session|voice|conversation|chat)\\b/i.test(said) ||
  (short(said) && /\\b(stop|end|exit|quit|goodbye|bye|avsluta|sluta)\\b|hej ?då/i.test(said));
const thanked = (said) => !said.includes("?") && said.split(/\\s+/).length <= 12 &&
  /\\b(thanks?|thank you|cheers|tack|that's (all|enough|it)|got it|enough|no need)\\b/i.test(said) &&
  !/\\b(when|what|how|which|where|why|price|prices|cost|cheapest|today|tomorrow|forecast|när|vad|hur|pris|billigast)\\b/i.test(said);
const SV_WORDS = ["och", "är", "det", "att", "för", "på", "med", "som", "inte", "den", "en", "ett", "kostar", "billigast", "idag", "imorgon", "timmar", "priset", "elen"];
const EN_WORDS = ["and", "is", "the", "to", "for", "on", "with", "that", "not", "it", "a", "an", "costs", "cheapest", "today", "tomorrow", "hours", "price", "electricity"];
const mic = $("mic"), PLACEHOLDER = text.placeholder;
mic.hidden = !(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
const mute = $("mute");
function setMuted(on) {
  muted = on;
  mute.classList.toggle("on", on);
  mute.setAttribute("aria-pressed", on);
  mute.querySelector(".slash").setAttribute("visibility", on ? "visible" : "hidden");
  if (on) recorder?.stop();
  text.placeholder = on ? "Microphone muted" : PLACEHOLDER;
}
mute.onclick = () => setMuted(!muted);

// The mic's loudness right now (RMS, 0 to 1), and a way to release it.
function meter(stream) {
  const audio = new AudioContext(), node = audio.createAnalyser(), samples = new Float32Array(node.fftSize);
  audio.createMediaStreamSource(stream).connect(node);
  return {
    level: () => { node.getFloatTimeDomainData(samples); return Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length); },
    close: () => audio.close(),
  };
}

// Reads text aloud with the voice from /api/speak, or the browser's own voice (a natural or female one if it has one) when
// that fails. Resolves when done or stopped by hush().
// While it reads, the page has class talking (the mage's mouth moves and the voice orb turns violet).
let player = null, talkId = 0, talk = Promise.resolve();
const quiet = (id) => id === talkId && document.body.classList.remove("talking");
async function say(text, lang = "en-US") {
  const id = ++talkId;
  document.body.classList.add("talking");
  // Played straight from the URL, so it starts while the audio is still arriving.
  const audio = player = Object.assign(new Audio("/api/speak?text=" + encodeURIComponent(text.slice(0, 4000))), { volume: +$("volume").value });
  const played = await new Promise((done) => {
    audio.onended = audio.onpause = () => done(true);
    audio.onerror = () => done(false);
    audio.play().catch(() => done(false));
  });
  if (played || id !== talkId || !window.speechSynthesis) return quiet(id);
  // Chrome's online voices stop after about 15 s of one utterance, so read sentence by sentence (split only at a period
  // followed by a space or a line break, so prices like 0.8512 stay whole).
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.startsWith(lang.slice(0, 2)));
  const voice = voices.find((v) => /natural/i.test(v.name) && /female|aria|jenny|sofie|hillevi/i.test(v.name)) ||
    voices.find((v) => /female|samantha|google/i.test(v.name)) || voices[0];
  const sentences = text.replace(/([.!?])\\s+/g, "$1\\n").split("\\n").filter((x) => x.trim());
  await new Promise((done) => sentences.forEach((sentence, i) => {
    const u = Object.assign(new SpeechSynthesisUtterance(sentence), { lang, volume: +$("volume").value, ...(voice ? { voice } : {}) });
    if (i === sentences.length - 1) u.onend = u.onerror = done;
    speechSynthesis.speak(u);
  }));
  quiet(id);
}
function hush() {
  talkId++;
  player?.pause();
  player = null;
  window.speechSynthesis?.cancel();
  document.body.classList.remove("talking");
}

// While an answer is read aloud: speaking over it (loud in 2 of the last 4 tenths of a second) stops it. The mic also hears the answer from the speakers, so
// its usual level is tracked and only sound clearly louder than that counts as you. Recording starts at the first loud
// moment, so when it was you, the start of what you said is kept: the recording is handed on to listen() as this turn's.
async function speaking() {
  let stream = null;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true } }); } catch {}
  const input = stream && meter(stream);
  const recent = [];  // whether each of the last 4 samples (0.4 s) was loud: speech has gaps between syllables
  let echo = 0.01, learned = 0, done = false, rec = null, chunks = [];
  talk.then(() => { done = true; });
  while (session && !done) {
    await new Promise((r) => setTimeout(r, 100));
    if (muted && rec) { rec.stop(); rec = recorder = null; recent.length = 0; }
    if (!input || muted) continue;
    const level = input.level(), audible = (player && !player.paused && player.currentTime > 0) || window.speechSynthesis?.speaking;
    if (audible && learned < 6) { learned++; echo += (level - echo) / learned; continue; }  // the first 0.6 s of sound teaches the echo level
    const loud = level > Math.max(0.025, audible ? echo * 2.5 : 0);
    recent.push(loud);
    if (recent.length > 4) recent.shift();
    if (audible && !loud) echo = echo * 0.9 + level * 0.1;
    if (loud && !rec) {
      const got = chunks = [];
      rec = recorder = new MediaRecorder(stream);
      rec.ondataavailable = (e) => got.push(e.data);
      rec.start();
    }
    if (rec && !recent.some(Boolean)) { rec.stop(); rec = recorder = null; }  // only a noise: forget it
    if (recent.filter(Boolean).length >= 2) { hush(); break; }
  }
  input?.close();
  if (session && rec) return { stream, rec, chunks };
  rec?.stop();
  recorder = null;
  stream?.getTracks().forEach((t) => t.stop());
}

// One turn: records until 1.5 s of silence after speech and returns the transcript ("" if nothing was caught), or null
// if the mic is blocked or the session was ended meanwhile. start is the recording speaking() began when you spoke over it.
async function listen(start) {
  while (muted && session) await new Promise((r) => setTimeout(r, 100));
  if (!session) return null;
  let stream = start?.stream;
  if (!stream) {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { text.placeholder = "Microphone access was blocked"; return null; }
  }
  const rec = recorder = start?.rec || new MediaRecorder(stream), chunks = start?.chunks || [];
  if (!start) rec.ondataavailable = (e) => chunks.push(e.data);
  const input = meter(stream);
  let heard = !!start, quietSince = Date.now();
  const tick = setInterval(() => {
    const level = input.level();
    mic.style.setProperty("--lvl", Math.min(1, level * 15).toFixed(2));  // the voice orb glows with your voice
    if (level > 0.02) { heard = true; quietSince = Date.now(); }
    else if (heard && Date.now() - quietSince > 1500 && rec.state === "recording") rec.stop();
  }, 100);
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition, live = Recognition && new Recognition();
  if (live) {
    Object.assign(live, { lang: navigator.language, continuous: true, interimResults: true });
    live.onresult = (e) => { text.value = [...e.results].map((r) => r[0].transcript).join(""); grow(); };
    live.onerror = () => {};
    live.start();
  }
  mic.classList.add("listen");
  await new Promise((done) => { rec.onstop = done; if (rec.state === "inactive") rec.start(); });
  mic.classList.remove("listen");
  mic.style.removeProperty("--lvl");
  clearInterval(tick);
  live?.abort();
  input.close();
  stream.getTracks().forEach((t) => t.stop());
  recorder = null;
  if (!session) return null;
  if (muted) { text.value = ""; grow(); return listen(); }  // muted mid-turn: drop what was recorded
  text.placeholder = "Transcribing…";
  let said = "";
  try {
    said = (await (await fetch("/api/transcribe", { method: "POST", headers: { "content-type": rec.mimeType },
      body: new Blob(chunks, { type: rec.mimeType }) })).json()).text || "";
  } catch {}
  text.placeholder = PLACEHOLDER;
  return session ? said : null;
}

mic.onclick = async () => {
  if (session) { session = false; recorder?.stop(); hush(); return; }
  if (busy) return;
  session = true;
  mic.classList.add("rec");
  mute.hidden = false;
  text.placeholder = PLACEHOLDER;
  hush();
  let start = await reply(null, "Hi, I can help you with electricity forecasts. What would you like to know?");
  while (session) {
    const said = await listen(start);
    start = null;
    text.value = "";
    grow();
    if (said == null) break;
    if (!said) {
      start = await reply(null, "Sorry, I didn't catch that. Could you say it again?");
      continue;
    }
    // Spoken over an answer, the recording can begin with the end of the answer itself: its last sentence is what you said.
    const last = said.split(/(?<=[.!?])\\s+/).at(-1);
    if (ending(said) || ending(last)) break;
    const thanks = thanked(said) ? said : thanked(last) ? last : null;
    if (thanks) {
      const sv = /tack/i.test(thanks), replies = sv ? ["Varsågod!", "Ingen orsak!"] : ["You're welcome!", "No problem, anytime.", "Happy to help!"];
      start = await reply(thanks, replies[Math.floor(Math.random() * replies.length)], sv ? "sv-SE" : "en-US");
      continue;
    }
    await ask(said);
    start = await speaking();
  }
  session = false;
  mic.classList.remove("rec");
  setMuted(false);
  mute.hidden = true;
  ended();
};

// A spoken reply that needs no model (the greeting, "you're welcome"): shown and kept in the chat like any answer, then read.
async function reply(said, answer, lang) {
  for (const m of [...(said ? [{ role: "user", content: said }] : []), { role: "assistant", content: answer }]) { messages.push(m); show(m); }
  save();
  scroll(true);
  talk = say(answer, lang);
  return speaking();
}

// The end of a voice session: a small note in the chat and a short beep.
function ended() {
  thread.append(el("div", "notice", "Voice session ended"));
  scroll();
  const audio = new AudioContext(), tone = audio.createOscillator(), gain = audio.createGain();
  tone.frequency.value = 660;
  gain.gain.setValueAtTime(0.2 * $("volume").value, audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
  tone.connect(gain).connect(audio.destination);
  tone.onended = () => audio.close();
  tone.start();
  tone.stop(audio.currentTime + 0.25);
}
text.oninput = grow;
text.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } };
document.querySelectorAll(".chips button").forEach((b) => b.onclick = () => ask(b.lastChild.textContent));
$("new").onclick = () => openChat(null);
$("clear").onclick = () => { if (!busy && chats.length && confirm("Delete all chats?")) { chats = []; openChat(null); } };
$("sideBtn").onclick = () => $("side").classList.toggle("open");
$("rules").onclick = async () => {
  $("rulesBox").showModal();
  if ($("rulesList").dataset.loaded) return;
  const r = await (await fetch("/api/rules")).json();
  const t = (tag, cls, text) => Object.assign(el(tag, cls), { textContent: text });
  const card = (title, note, body) => { const c = el("section", "rcard"); c.append(t("h3", "", title), t("p", "rnote", note), body); return c; };
  const list = (cls, pairs) => { const d = el("dl", cls); for (const [k, v] of pairs) d.append(t("dt", "", k), t("dd", "", v)); return d; };
  const chips = el("div", "rchips");
  for (const c of [r.zone + " only", r.in_zone + " of " + r.municipalities + " municipalities are covered", r.model]) chips.append(t("span", "rchip", c));
  const gate = el("div");
  for (const x of r.examples) {
    const row = el("div", "rrow");
    row.append(t("div", "rq", x.question), t("div", x.reply ? "rreply" : "rreply ok", x.reply || (x.note ? "Passed on to the model, with a note after the answer: " + x.note.replace(/[>*]/g, "").trim() : "Passed on to the model")));
    gate.append(row);
  }
  const tools = el("dl", "tools");
  for (const x of r.tools) {
    const dd = t("dd", "", x.description);
    if (x.examples.length) dd.append(t("div", "rq", "e.g. " + x.examples.join(" · ")));
    tools.append(t("dt", "", x.name), dd);
  }
  $("rulesList").replaceChildren(chips,
    card("1. What you can ask", "Every answer comes from these tools. Averages, minimums and maximums are computed in code, not by the model.", tools),
    card("2. Scope check", "Runs in code on the latest message, before the model. Places come from evidence/config/zones.json (" + r.source +
      ", retrieved " + r.retrieved + "). Other countries (" + r.countries.join(", ") + ") are refused; places in " + r.zone + " are answered for their zone; a question without a place is treated as " +
      (r.default_zone || r.zone) + ", or the zone of an earlier question. Examples with the real replies:", gate),
    card("3. System prompt", "Sent to the model with every question.", t("blockquote", "", r.prompt)),
    card("4. Limits", "Per answer in the chat.", list("", Object.entries(r.limits))));
  $("rulesList").dataset.loaded = "1";
};
$("close").onclick = () => $("rulesBox").close();
// A QR code of this site, so a phone can open it by scanning instead of typing the link.
$("qr").onclick = () => {
  const q = qrcode(0, "M"); q.addData(location.origin + "/"); q.make();
  $("qrCode").innerHTML = q.createSvgTag({ cellSize: 6, margin: 4, scalable: true });
  $("qrUrl").textContent = location.origin;
  $("qrBox").showModal();
};
$("qrClose").onclick = () => $("qrBox").close();
// Want to host?: the business handoff (businesshandoff.md, served at /hosting.md), loaded once and shown as Markdown.
$("host").onclick = async () => {
  $("hostBox").showModal();
  if ($("hostText").dataset.loaded) return;
  try {
    $("hostText").innerHTML = DOMPurify.sanitize(marked.parse(await (await fetch("/hosting.md")).text()));
    $("hostText").querySelectorAll("a").forEach((a) => Object.assign(a, { target: "_blank", rel: "noopener" }));
    $("hostText").dataset.loaded = "1";
  } catch { $("hostText").textContent = "The guide couldn't be loaded. Close this and try again."; }
};
$("hostClose").onclick = () => $("hostBox").close();
// Common questions (pipeline/common_questions.json, the ones answered every hour by get_common_answer).
const DEMO = ${JSON.stringify(ANSWERED.map((q) => q.question))};
const demo = (open) => { $("demoPanel").hidden = !open; $("demoBtn").setAttribute("aria-expanded", open); };
for (const q of DEMO) {
  const b = Object.assign(el("button"), { type: "button", textContent: q });
  b.onclick = () => { text.value = q; grow(); demo(false); text.focus(); };
  $("demoPanel").append(b);
}
$("demoBtn").onclick = () => demo($("demoPanel").hidden);
document.addEventListener("click", (e) => { if (!e.target.closest(".demo")) demo(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") demo(false); });
$("fast").onchange = () => {
  $("fastPill").title = $("fast").checked ? "Semantic similarity on · Reasoning off" : "Semantic similarity off · Reasoning on";
};
$("volBtn").onclick = () => { $("volMenu").hidden = !$("volMenu").hidden; };
document.addEventListener("click", (e) => { if (!e.target.closest("#volBox")) $("volMenu").hidden = true; });
// Prices in an answer are colored by where they lie between its lowest and highest price (green cheaper, amber, red
// pricier) and times are set apart, so a list of prices is easy to scan. Only the page changes, not the answer's text.
const PRICE = /(-?\\d+(?:[.,]\\d+)?)(?:(\\s*(?:to|till|–|-)\\s*)(-?\\d+(?:[.,]\\d+)?))?(\\s*(?:SEK|kr)\\/kWh)/g;  // "0.86 SEK/kWh", "0.86 to 1.34 SEK/kWh"
const TIME = /\\b\\d{1,2}:\\d{2}(?:\\s*[-–]\\s*\\d{1,2}:\\d{2})?/g;  // "04:00", "04:00-05:00"
const LEVELS = { low: "Cheaper than most prices in this answer", mid: "In the middle of the prices in this answer",
  high: "Pricier than most prices in this answer" };
function chip(text, value) {
  const span = Object.assign(el("span", "price"), { textContent: text });
  span.dataset.v = value;
  return span;
}
// Replaces each match of re in the text under root (not in code or an earlier chip) with what make returns.
function wrapText(root, re, make) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT,
    { acceptNode: (n) => n.parentElement.closest("code, pre, .price, .time") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue, parts = [];
    let last = 0;
    for (const m of text.matchAll(re)) { parts.push(text.slice(last, m.index), ...make(m)); last = m.index + m[0].length; }
    if (parts.length) node.replaceWith(...parts, text.slice(last));
  }
}
function colorPrices(answer) {
  wrapText(answer, PRICE, (m) => m[3] ? [chip(m[1], m[1]), m[2], chip(m[3] + m[4], m[3])] : [chip(m[1] + m[4], m[1])]);
  for (const table of answer.querySelectorAll("table")) {  // number columns headed in SEK/kWh, like the outlook's averages
    const cols = [...table.querySelectorAll("th")].flatMap((th, i) => /(SEK|kr)\\/kWh/.test(th.textContent) ? [i] : []);
    for (const row of table.querySelectorAll("tbody tr")) for (const i of cols) {
      const cell = row.children[i], text = cell?.textContent.trim();
      if (/^-?\\d+(?:[.,]\\d+)?$/.test(text || "")) cell.replaceChildren(chip(text, text));
    }
  }
  wrapText(answer, TIME, (m) => [Object.assign(el("span", "time"), { textContent: m[0] })]);
  const prices = [...answer.querySelectorAll(".price")], values = prices.map((p) => parseFloat(p.dataset.v.replace(",", ".")));
  const min = Math.min(...values), max = Math.max(...values);
  if (!(max > min)) return;  // one price, or all the same: nothing to compare
  prices.forEach((p, i) => {
    const t = (values[i] - min) / (max - min), level = t <= 1 / 3 ? "low" : t >= 2 / 3 ? "high" : "mid";
    p.classList.add(level);
    p.title = LEVELS[level];
  });
}

// The picked model is remembered in this browser (localStorage, which can be unavailable: then it is just not kept).
// Model menu: opens above the button; the dot shows the kind of model (Nemotron green, OpenAI blue).
const llmMenu = $("llmMenu"), showMenu = (open) => { llmMenu.hidden = !open; $("llm").setAttribute("aria-expanded", open); };
function pickLlm(value) {
  const item = llmMenu.querySelector('[data-llm="' + value + '"]') || llmMenu.querySelector("[data-llm]");
  for (const b of llmMenu.querySelectorAll("[data-llm]")) b.classList.toggle("on", b === item);
  $("llm").dataset.value = item.dataset.llm;
  $("llm").className = "pill " + (item.dataset.llm === "nemotron" ? "nemotron" : "openai");
  $("llmName").textContent = item.textContent;
}
try { pickLlm(localStorage.getItem("llm")); } catch { pickLlm("nemotron"); }
// The voice volume is remembered in this browser too, and changes the answer being read right away.
// The volume button shows the level in percent: green when loud, yellow in the middle, red when low.
function showVolume() {
  const pct = Math.round($("volume").value * 100), color = pct >= 67 ? "var(--green)" : pct >= 34 ? "var(--gold)" : "var(--rose)";
  $("volPct").textContent = pct + "%";
  $("volBtn").style.color = $("volume").style.accentColor = color;
}
try { $("volume").value = localStorage.getItem("volume") ?? $("volume").value; } catch {}
showVolume();
$("volume").oninput = () => {
  if (player) player.volume = +$("volume").value;
  showVolume();
  try { localStorage.setItem("volume", $("volume").value); } catch {}
};
$("llm").onclick = (e) => { e.stopPropagation(); showMenu(llmMenu.hidden); };
llmMenu.onclick = (e) => {
  const item = e.target.closest("[data-llm]");
  if (!item) return;
  pickLlm(item.dataset.llm);
  showMenu(false);
  try { localStorage.setItem("llm", item.dataset.llm); } catch {}
};
document.addEventListener("click", (e) => { if (!e.target.closest(".picker")) showMenu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") showMenu(false); });
// Chats are kept in this browser (localStorage), newest first, each named by its first question. The open chat is kept
// for the tab (sessionStorage), so a refresh or a visit to Settings comes back to it.
let chats = [], current = null;
try { chats = JSON.parse(localStorage.getItem("chats")) || []; current = sessionStorage.getItem("chat"); } catch {}
function save() {
  const first = messages.find((m) => m.role === "user");
  if (first) {
    let chat = chats.find((c) => c.id === current);
    if (!chat) chats.unshift(chat = { id: current = Date.now().toString(36), title: first.content.slice(0, 80), time: new Date().toISOString() });
    chat.messages = messages;
  }
  try { localStorage.setItem("chats", JSON.stringify(chats)); sessionStorage.setItem("chat", current || ""); } catch {}
  $("chats").replaceChildren(...chats.map((c) => {
    const row = el("div", "chat" + (c.id === current ? " on" : "")), open = el("button", "open"), del = el("button", "del", "&times;");
    open.append(Object.assign(el("span"), { textContent: c.title }),
      Object.assign(el("small"), { textContent: new Date(c.time).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" }) }));
    open.onclick = () => openChat(c.id);
    Object.assign(del, { title: "Delete chat", ariaLabel: "Delete chat" });
    del.onclick = () => {
      if (busy) return;
      chats = chats.filter((x) => x !== c);
      c.id === current ? openChat(null) : save();
    };
    row.append(open, del);
    return row;
  }));
}
// Under an answer the model gave with Fast on.
const FAST_WARNING = "Fast mode: the model skips its reasoning, so this answer may be less accurate. Turn off Fast for a more careful answer.";
// Adds a finished message to the page.
function show(m) {
  if (m.role === "user") return thread.append(Object.assign(el("div", "user"), { textContent: m.content }));
  const bot = el("div", "bot", '<span class="avatar">' + AVATAR + '</span><div class="body"><div class="answer"></div></div>');
  bot.querySelector(".answer").innerHTML = DOMPurify.sanitize(marked.parse(m.content || "(no answer)"));
  colorPrices(bot.querySelector(".answer"));
  if (m.warn) bot.querySelector(".body").append(el("div", "warn", FAST_WARNING));
  if (m.meta) bot.querySelector(".body").append(el("div", "meta", m.meta));
  thread.append(bot);
}
// Shows a saved chat, or a new empty one for null. A running voice session ends first.
function openChat(id) {
  if (busy) return;
  if (session) mic.click();
  current = id;
  messages = chats.find((c) => c.id === id)?.messages || [];
  thread.querySelectorAll(".user, .bot, .notice").forEach((e) => e.remove());
  messages.forEach(show);
  save();
  $("side").classList.remove("open");
  if (messages.length) scroll(true);
  else { log.scrollTo(0, 0); down.hidden = true; }  // a new chat shows the welcome from the top
  text.focus();
}
openChat(current);
// /?ask=<question> (the "Ask the wizard" buttons on /costs): a new chat that asks it at once.
const asked = new URLSearchParams(location.search).get("ask");
if (asked) { history.replaceState(null, "", "/"); openChat(null); ask(asked.slice(0, 300)); }
labelMap();
loadToday().catch(() => {});
loadUntil().catch(() => {});
// The vortex shines on the staff of the mage on the welcome screen, and lightning strikes it every few seconds while he is in view.
window.beam?.(document.querySelector(".hero .tip"));
setInterval(() => {
  const tip = document.querySelector(".hero .tip"), r = tip.getBoundingClientRect();
  if (!document.hidden && r.top > 0 && r.bottom < innerHeight) window.zap?.(tip);
}, 8000);
text.focus();

// Christmas music: public-domain carols (Jingle Bells, 1857, and traditional ones) played as a quiet music box by Web
// Audio, so there is no recording and no audio file. Browsers only allow sound after a click or key press, so it starts
// at the first one. The music button mutes it, remembered in this browser; it is silent during a voice session, so the
// mic doesn't hear it. Each note is "name+octave:length", length in units of beat seconds.
const CAROLS = [
  { beat: 0.36, notes: "E4:1 E4:1 E4:2 E4:1 E4:1 E4:2 E4:1 G4:1 C4:1.5 D4:.5 E4:4 F4:1 F4:1 F4:1.5 F4:.5 F4:1 E4:1 E4:1 E4:.5 E4:.5 " +
    "E4:1 D4:1 D4:1 E4:1 D4:2 G4:2 E4:1 E4:1 E4:2 E4:1 E4:1 E4:2 E4:1 G4:1 C4:1.5 D4:.5 E4:4 F4:1 F4:1 F4:1.5 F4:.5 " +
    "F4:1 E4:1 E4:1 E4:.5 E4:.5 G4:1 G4:1 F4:1 D4:1 C4:4" },  // Jingle Bells
  { beat: 0.4, notes: "G4:1 C5:1 C5:.5 D5:.5 C5:.5 B4:.5 A4:1 A4:1 A4:1 D5:1 D5:.5 E5:.5 D5:.5 C5:.5 B4:1 G4:1 G4:1 " +
    "E5:1 E5:.5 F5:.5 E5:.5 D5:.5 C5:1 A4:1 G4:.5 G4:.5 A4:1 D5:1 B4:1 C5:3" },  // We Wish You a Merry Christmas
  { beat: 0.38, notes: "G4:1.5 F4:.5 E4:1 D4:1 C4:1 D4:1 E4:1 C4:1 D4:.5 E4:.5 F4:.5 D4:.5 E4:1.5 D4:.5 C4:1 B3:1 C4:2 " +
    "G4:1.5 F4:.5 E4:1 D4:1 C4:1 D4:1 E4:1 C4:1 D4:.5 E4:.5 F4:.5 D4:.5 E4:1.5 D4:.5 C4:1 B3:1 C4:2 " +
    "D4:1.5 E4:.5 F4:1 D4:1 E4:1.5 F4:.5 G4:1 D4:1 E4:.5 F#4:.5 G4:1 A4:.5 B4:.5 C5:1 B4:1 A4:1 G4:2 " +
    "G4:1.5 F4:.5 E4:1 D4:1 C4:1 D4:1 E4:1 C4:1 A4:.5 A4:.5 A4:.5 A4:.5 G4:1.5 F4:.5 E4:1 D4:1 C4:2" },  // Deck the Halls
  { beat: 0.22, notes: "G4:3 A4:1 G4:2 E4:6 G4:3 A4:1 G4:2 E4:6 D5:4 D5:2 B4:6 C5:4 C5:2 G4:6 A4:4 A4:2 C5:3 B4:1 A4:2 " +
    "G4:3 A4:1 G4:2 E4:6 A4:4 A4:2 C5:3 B4:1 A4:2 G4:3 A4:1 G4:2 E4:6 D5:4 D5:2 F5:3 D5:1 B4:2 C5:6 E5:6 " +
    "C5:3 G4:1 E4:2 G4:3 F4:1 D4:2 C4:12" },  // Silent Night
];
const SEMITONES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const hz = (name) => { const [, l, sharp, oct] = name.match(/([A-G])(#?)(\\d)/); return 440 * 2 ** ((12 * (+oct + 1) + SEMITONES[l] + (sharp ? 1 : 0) - 69) / 12); };
const musicBtn = $("music");
let musicOn = true, musicCtx = null, musicGain = null, carol = 0, noteIx = 0, nextAt = 0;
try { musicOn = localStorage.getItem("music") !== "off"; } catch {}
// One music-box note: a sine and a quieter octave above it, with a fast attack and a ringing decay.
function bell(freq, at, length) {
  const ring = Math.min(length * 1.6 + 0.4, 2.5), env = musicCtx.createGain();
  env.gain.setValueAtTime(0.0001, at);
  env.gain.exponentialRampToValueAtTime(1, at + 0.01);
  env.gain.exponentialRampToValueAtTime(0.0001, at + ring);
  env.connect(musicGain);
  [[1, 1], [2, 0.25], [3, 0.06]].forEach(([mult, level]) => {
    const osc = musicCtx.createOscillator(), g = musicCtx.createGain();
    osc.frequency.value = freq * mult;
    g.gain.value = level;
    osc.connect(g).connect(env);
    if (mult === 3) osc.onended = () => env.disconnect();
    osc.start(at);
    osc.stop(at + ring);
  });
}
// Schedules the notes of the next 1.5 s (enough to cover a background tab's slower timers), carol after carol.
function playAhead() {
  if (!musicCtx || musicCtx.state !== "running") return;
  musicGain.gain.setTargetAtTime(session ? 0 : 0.07, musicCtx.currentTime, 0.3);
  nextAt = Math.max(nextAt, musicCtx.currentTime + 0.05);
  while (nextAt < musicCtx.currentTime + 1.5) {
    const song = CAROLS[carol], notes = song.notes.split(" ");
    const [name, length] = notes[noteIx].split(":");
    bell(hz(name), nextAt, length * song.beat);
    nextAt += length * song.beat;
    if (++noteIx === notes.length) { noteIx = 0; carol = (carol + 1) % CAROLS.length; nextAt += 2; }  // a pause between carols
  }
}
const stopFirstTouch = () => {
  document.removeEventListener("click", firstTouch);
  document.removeEventListener("keydown", firstTouch);
};
function startMusic() {
  if (!musicCtx) {
    musicCtx = new AudioContext();
    musicGain = musicCtx.createGain();
    musicGain.gain.value = 0;
    musicGain.connect(musicCtx.destination);
    setInterval(playAhead, 200);
  }
  musicCtx.resume().then(() => {
    if (musicCtx.state === "running") { stopFirstTouch(); playAhead(); }
  }).catch(() => {});
}
function showMusic() {
  musicBtn.classList.toggle("on", musicOn);
  musicBtn.setAttribute("aria-pressed", musicOn);
  musicBtn.title = musicOn ? "Mute Christmas music" : "Play Christmas music";
  musicBtn.querySelector(".slash").setAttribute("visibility", musicOn ? "hidden" : "visible");
}
musicBtn.onclick = () => {
  musicOn = !musicOn;
  try { localStorage.setItem("music", musicOn ? "on" : "off"); } catch {}
  showMusic();
  if (musicOn) startMusic(); else { stopFirstTouch(); musicCtx?.suspend(); }
};
showMusic();
// In December (.xmas), the first click or key press anywhere starts the music (not a click on #music, which toggles it).
function firstTouch(e) {
  if (musicBtn.contains(e.target)) return;
  if (!musicOn) { stopFirstTouch(); return; }
  startMusic();
}
if (document.documentElement.classList.contains("xmas")) {
  document.addEventListener("click", firstTouch);
  document.addEventListener("keydown", firstTouch);
}
</script>
</body>
</html>`
  .replaceAll("{MAP}", `<svg viewBox="${SE_ZONES.viewBox}" role="img" aria-label="Map of Sweden's bidding zones, ${COVERED} highlighted">` +
    ["SE1", "SE2", "SE3", "SE4"].map((z) => `<path class="${ZONE_IDS.includes(z) ? "in" : ""}" style="--c: var(--${z})" d="${SE_ZONES[z]}"><title>${z}</title></path>`).join("") + "</svg>")
  .replaceAll("{COVERED}", COVERED)
  .replaceAll("{ZONE_IDS}", JSON.stringify(ZONE_IDS))
  .replaceAll("{LIST}", '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/></svg>')
  .replaceAll("{GEAR}", '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>')
  .replaceAll("{TAG}", '<svg class="tag" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 12.9V3h9.9l7.7 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/></svg>')
  .replaceAll("{PLUS}", '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>')
  .replaceAll("{BOLT}", '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>')
  .replaceAll("{MOON}", '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>')
  .replaceAll("{CHART}", '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l6-6 4 4 8-8M15 7h6v6"/></svg>')
  .replaceAll("{PLUG}", '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/></svg>')

const FORECASTS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP Layer</title>
<style>
${BASE_CSS}
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  .overflow { overflow-x: auto; }
  .chart { height: 320px; }
  .served { font-weight: 700; color: var(--accent); }
  #hours { max-height: 520px; overflow-y: auto; }
  #hours th { position: sticky; top: 0; background: var(--card); }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 16px; }
  .tabs button { padding: 6px 14px; font: inherit; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
  .bar select { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 6px; padding: 3px 6px; font: inherit; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .tiles .card { margin: 0; }
  .tile-label { color: var(--muted); font-size: 13px; }
  .tile-value { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .tile-sub { color: var(--muted); font-size: 13px; }
  .tool { font-family: ui-monospace, monospace; font-size: 12px; color: var(--muted); font-weight: 400; }
  .up { color: #d9532b; } .down { color: #2e9e5b; }
  .split { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 0 16px; }
  pre { margin: 6px 0 12px; font-size: 12px; overflow-x: auto; white-space: pre; }
  details summary { cursor: pointer; }
  .qas { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(340px, 100%), 1fr)); gap: 16px; margin-bottom: 16px; }
  .qas .card { margin: 0; display: flex; flex-direction: column; min-width: 0; }  /* min-width 0: a wide table cannot stretch the card past the page */
  /* A long answer table (the timeline has ~50 hours) scrolls inside its card, like #hours, instead of making the whole row tall. */
  .qas .answer table { display: block; max-height: 360px; overflow: auto; }
  .qas .answer th { position: sticky; top: 0; background: var(--card); }
  .qhead { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .qhead h2 { margin: 0; }
  .qas .tool { overflow-wrap: anywhere; }
  .status { flex: none; font-size: 12px; font-weight: 600; border: 1px solid currentColor; border-radius: 999px; padding: 1px 9px; }
  .status.fresh { color: #2e9e5b; } .status.old { color: #d9822b; }
  .hl { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; margin: 10px 0 8px; }
  .answer { color: var(--text); margin: 0 0 10px; }
  .answer p, .answer ul, .answer table { margin: 0 0 8px; } .answer p:last-child { margin-bottom: 0; }
  .qnote { color: #d9822b; font-size: 14px; margin: 0 0 10px; }
  .qas details { margin-top: auto; font-size: 14px; color: var(--muted); }
  .ask { display: flex; gap: 8px; margin: 4px 0 10px; }
  .ask input { flex: 1; min-width: 0; border: 1px solid var(--line); background: var(--bg); color: var(--text); border-radius: 8px; padding: 8px 12px; font: inherit; }
  .ask input:focus { outline: none; border-color: var(--accent); }
  .ask button { border: 1px solid var(--accent); background: var(--accent); color: #0b1020; border-radius: 8px; padding: 8px 16px; font: inherit; font-weight: 600; cursor: pointer; }
  .ask button:disabled { opacity: .6; cursor: wait; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chips button { border: 1px solid var(--line); background: none; color: var(--muted); border-radius: 999px; padding: 3px 11px; font: inherit; font-size: 13px; cursor: pointer; }
  .chips button:hover { border-color: var(--accent); color: var(--accent); }
  .verdict { border-width: 1px 1px 1px 4px; }
  .verdict.hit { border-left-color: #2e9e5b; } .verdict.llm { border-left-color: #d9822b; }
  .verdict .big { font-size: 20px; font-weight: 700; margin-bottom: 2px; }
  .verdict.hit .big { color: #2e9e5b; } .verdict.llm .big { color: #d9822b; }
  .verdict .answer { margin: 10px 0 0; padding: 10px 12px; border-radius: 8px; background: var(--bg); }
  .pchart { position: relative; }
  .flow { list-style: none; margin: 0; padding: 0; counter-reset: step; }
  .flow > li { position: relative; padding: 0 0 12px 34px; counter-increment: step; }
  .flow > li::before { content: counter(step); position: absolute; left: 0; top: 0; width: 22px; height: 22px; border-radius: 50%; display: grid;
    place-items: center; font-size: 12px; font-weight: 700; color: #0b1020; background: var(--muted); }
  .flow > li.ok::before { background: #2e9e5b; } .flow > li.fail::before { background: #d9822b; } .flow > li.off::before { background: var(--line); color: var(--muted); }
  .flow > li:not(:last-child)::after { content: ""; position: absolute; left: 10px; top: 24px; bottom: 2px; width: 2px; background: var(--line); }
  .flow b { display: block; font-size: 14px; } .flow .sub { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
  .flow > li.off b { color: var(--muted); }
  .guards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 4px 12px; margin-top: 4px; font-size: 13px; }
  .guards span { color: var(--muted); } .guards .g-ok::first-letter { color: #2e9e5b; } .guards .g-fail { color: #d9822b; }
  .pill { display: inline-block; font-size: 12px; border: 1px solid var(--line); border-radius: 999px; padding: 0 8px; margin: 0 4px 4px 0; color: var(--muted); }
  #pqs td { vertical-align: top; white-space: normal; } #pqs td:first-child { min-width: 220px; }
  #pqs details { font-size: 13px; color: var(--muted); } #pqs ul { margin: 6px 0 0; padding-left: 18px; }
</style>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/dompurify@3.1.6/dist/purify.min.js"></script>
</head>
<body>
<main>
  <p><a class="back" href="/settings">← Settings</a></p>
  <h1>MCP Layer</h1>
  <div class="range tabs"><button data-tab="prices" class="on">Electricity prices</button><button data-tab="summary">Day summaries</button><button data-tab="weather">Weather</button><button data-tab="answers">Common answers</button><button data-tab="semantic">Semantic pre-filter</button><button data-tab="uncertainty">Uncertainty Estimation</button></div>
  <section id="prices">
  <p>What <a href="/settings/docs#mcp">/mcp</a> and the chat serve right now: each released model's forecast for the hours after the last published price.
     The model with the lowest validation MAE is served by default. Prices in SEK/kWh, excl. VAT and fees, Swedish time.</p>
  <div class="card overflow"><h2 id="title">Released forecasts</h2><table id="models"><tr><td>Loading…</td></tr></table></div>
  <div class="card" id="chartcard" hidden><h2>Last published day and the forecasts after it</h2><div class="chart"><canvas id="chart"></canvas></div></div>
  <div class="card overflow" id="hours" hidden><table id="table"></table></div>
  </section>

  <section id="summary" hidden>
  <p>The results of the six summary tools of <a href="/settings/docs#mcp">/mcp</a> for one Swedish day, exactly as an LLM and the chat get them:
     get_average_price, get_max_price, get_min_price, get_cheapest_window, get_cheapest_hours and compare_to_recent_days. They use the confirmed
     prices once released (tomorrow's around 13:00), otherwise the released forecast with the lowest validation MAE, or the model you pick.</p>
  <div class="bar range"><button data-day="-1">Yesterday</button><button data-day="0">Today</button><button data-day="1">Tomorrow</button>
    <input type="date" id="sdate"> <select id="smodel"><option value="">Default (as /mcp serves it)</option></select></div>
  <div class="card"><h2 id="stitle">Loading…</h2><p class="muted" id="snote" style="margin: 0"></p></div>
  <div id="sbody" hidden>
    <div class="tiles" id="stiles"></div>
    <div class="split">
      <div class="card overflow"><h2>Cheapest consecutive hours <span class="tool">get_cheapest_window</span></h2><table id="swindows"></table></div>
      <div>
        <div class="card overflow"><h2>Cheapest hours <span class="tool">get_cheapest_hours</span></h2><table id="scheap"></table></div>
        <div class="card overflow"><h2>Most expensive hours <span class="tool">get_cheapest_hours</span></h2><table id="sdear"></table></div>
      </div>
    </div>
    <div class="card"><details><summary>Raw tool results (JSON)</summary><div id="sraw"></div></details></div>
  </div>
  </section>

  <section id="weather" hidden>
  <p>The latest SMHI forecast of the three weather inputs the models are trained on, at the same stations: temperature at Visingsö,
     wind speed at Växjö and cloud cover at Falsterbo. Hourly for about 2.5 days, then every 3–12 hours. Refreshed every hour; also served by
     <a href="/settings/docs#mcp">/mcp</a> and the chat.</p>
  <div class="card" id="wchartcard"><h2 id="wtitle">SMHI forecast</h2><p class="muted" id="wnote" style="margin: 0">Loading…</p>
    <div class="chart" hidden><canvas id="wchart"></canvas></div></div>
  <div class="card overflow" id="wdays" hidden><h2>Per day</h2><table id="wtable"></table></div>
  </section>

  <section id="answers" hidden>
  <p>Ready answers to the common questions in <code>pipeline/common_questions.json</code>, exactly as <a href="/settings/docs#mcp">/mcp</a> and the chat
     get them from get_common_answer. pipeline/answers.py computes them every hour after the new prices are ingested, and again after every forecast
     and news run, from the confirmed prices, the served forecast, the SMHI forecast and the latest news. Prices in SEK/kWh, excl. VAT and fees, Swedish time.</p>
  <div class="card"><h2 id="atitle">Loading…</h2><p class="muted" id="anote" style="margin: 0"></p></div>
  <div class="tiles" id="atiles" hidden></div>
  <div class="qas" id="alist"></div>
  <div class="card overflow" id="askipped" hidden><h2>Not answered yet</h2><table id="askiptable"></table></div>
  </section>

  <section id="semantic" hidden>
  <p>Before the chat calls the LLM, it checks whether the question means the same as one of the common questions. The question is embedded
     with Workers AI <code>@cf/baai/bge-m3</code> and compared by cosine similarity with every example phrasing (English and Swedish) of the
     common questions. If the best score reaches the threshold, leads the next question by the margin and the keyword guards agree, the chat
     gives that question's precomputed answer at once, without the LLM. Otherwise the LLM answers as usual. Try it below: this runs exactly
     the same steps as the chat (<code>GET /api/prefilter?q=</code>).</p>
  <div class="tiles" id="ptiles"><div class="card"><div class="tile-label">Loading…</div></div></div>
  <div class="card"><h2>Try a question</h2>
    <form class="ask" id="pform"><input id="pq" placeholder="Ask like in the chat, in English or Swedish" autocomplete="off" maxlength="500"><button id="pgo">Check</button></form>
    <div class="chips" id="pchips"></div>
  </div>
  <div id="presult" hidden>
    <div class="card verdict" id="pverdict"></div>
    <div class="split">
      <div class="card"><h2>Similarity to each common question <span class="tool">cosine, bge-m3</span></h2><div class="pchart" id="pchartbox"><canvas id="pchart"></canvas></div>
        <p class="muted" id="pclosest" style="margin: 8px 0 0"></p></div>
      <div class="card"><h2>Steps the chat takes</h2><ol class="flow" id="pflow"></ol></div>
    </div>
  </div>
  <div class="card overflow"><h2>Common questions and their example phrasings</h2>
    <p class="muted" style="margin: 0 0 8px">Every phrasing is embedded when the Worker is deployed (<code>pipeline/embed_intents.py</code>), and the best match per question counts.
       Polarity and times are the keyword guards: the answer is only given when the question doesn't ask for the opposite or another time.</p>
    <table id="pqs"><tr><td>Loading…</td></tr></table></div>
  <div class="card"><details><summary id="panchorsum">Look-alike questions that always go to the LLM</summary><div id="panchors"></div></details></div>
  </section>

  <section id="uncertainty" hidden>
  <p>A forecast is never exact, so the Chronos models also say how sure they are: for every hour a range, <b>low</b> to <b>high</b>, that the real
     price should land inside 8 times out of 10 (an 80% interval). Chronos gives this range itself (its 10% and 90% quantiles), but that range
     is only right if the model knows how often it is wrong. On validation it was too narrow, so every day it is calibrated with conformal
     prediction (CQR) on the model's own errors over the 30 days before. <a href="/settings/docs#mcp">/mcp</a> and the chat serve the calibrated range.</p>
  <div class="tiles" id="utiles"><div class="card"><div class="tile-label">Loading…</div></div></div>
  <div class="card" id="uchartcard" hidden><h2 id="uchartitle">Forecast with its 80% interval</h2><div class="chart"><canvas id="uchart"></canvas></div>
    <p class="muted" style="margin: 8px 0 0">The shaded area is the calibrated range served by <code>forecast_prices</code>; the line in it is the forecast (the median).</p></div>
  <div class="split">
    <div class="card"><h2>How it works</h2><ol class="flow">
      <li class="ok"><b>Chronos predicts three numbers per hour</b><span class="sub">the 10%, 50% and 90% quantiles; the 50% (median) is the forecast, as before
        (<code>forecast_quantiles</code> in <code>models/chronos2.py</code>)</span></li>
      <li class="ok"><b>Look back 30 days</b><span class="sub">the same model forecasts the 30 days before the day, whose real prices are known, and for every hour
        scores how far the real price was outside its range (negative when inside)</span></li>
      <li class="ok"><b>Calibrate (CQR)</b><span class="sub">the offset is the score that 80% of those hours stay under; the range becomes
        [10% − offset, 90% + offset], wider if the model was too sure, narrower if it was too careful (<code>calibrate</code>)</span></li>
      <li class="ok"><b>Release</b><span class="sub"><code>low</code> and <code>high</code> are sent with the forecast to <code>POST /api/forecasts</code> and stored in the
        <code>forecasts</code> table, daily at 13:45</span></li>
      <li class="ok"><b>Serve</b><span class="sub"><code>forecast_prices</code> returns them for every hour, and the chat answers "0.8512 SEK/kWh, likely between 0.6034 and 1.1021";
        when the ranges of two times overlap it says the difference is uncertain</span></li>
    </ol></div>
    <div class="card overflow"><h2>Live check <span class="tool">GET /api/live</span></h2>
      <p class="muted" style="margin: 0 0 8px">Every released hour with a range whose real price is now published: how often it was inside. Should be close to 80% once enough days have passed.</p>
      <table id="ulive"><tr><td>Loading…</td></tr></table></div>
  </div>
  <div class="card overflow"><h2>Results on past data <span class="tool">GET /api/results</span></h2>
    <p class="muted" style="margin: 0 0 8px">Each day of the period forecast from the days before it only, as on <a href="/settings/models">Model results</a>. Coverage: share of hours
       whose real price was inside the range (target 80%). Width: average high − low. Before is Chronos' own range, after is the calibrated one.</p>
    <table id="uruns"><tr><td>Loading…</td></tr></table></div>
  <div class="card"><details><summary>What an LLM gets from forecast_prices (first hours)</summary><div id="uraw"></div></details></div>
  </section>
</main>
<script>
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const COLORS = [css("--accent"), "#d9532b", "#2a9d8f", "#e0a400", "#7a5cc7"];

// Tabs: electricity prices, day summaries, weather, common answers, the semantic pre-filter or uncertainty estimation;
// #summary, #weather, #answers, #semantic or #uncertainty in the address opens that tab.
const TABS = ["prices", "summary", "weather", "answers", "semantic", "uncertainty"];
function show(tab) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  for (const t of TABS) document.getElementById(t).hidden = t !== tab;
}
document.querySelectorAll(".tabs button").forEach((b) => b.onclick = () => {
  show(b.dataset.tab); history.replaceState(null, "", "#" + b.dataset.tab);
  if (b.dataset.tab === "uncertainty") loadUncertainty();
});
if (TABS.includes(location.hash.slice(1))) show(location.hash.slice(1));

async function main() {
  const { forecasts, last_confirmed_hour, note } = await (await fetch("/api/forecasts")).json();
  const models = document.getElementById("models");
  if (!forecasts.length) {
    models.innerHTML = "<tr><td>" + esc(note || "No forecast released.") + " A forecast appears here once a model has run after the latest prices were published.</td></tr>";
    return;
  }
  document.getElementById("title").textContent = "Released forecasts after " + last_confirmed_hour;
  models.innerHTML = "<tr><th>Model</th><th>Served by /mcp</th><th>Validation MAE</th><th>Hours</th><th>Made</th><th>Version</th></tr>" +
    forecasts.map((f, i) => "<tr><td" + (i ? "" : ' class="served"') + ">" + esc(f.model) + "</td><td>" + (i ? "" : "Default") + "</td><td>" +
      (f.validation_MAE == null ? "–" : f.validation_MAE.toFixed(4)) + "</td><td>" + f.forecast.length + "</td><td>" + esc(f.created) +
      "</td><td><code>" + esc(f.model_version) + "</code></td></tr>").join("");

  // Hour table: one column per model.
  const times = [...new Set(forecasts.flatMap((f) => f.forecast.map((p) => p.time)))].sort();
  const value = forecasts.map((f) => Object.fromEntries(f.forecast.map((p) => [p.time, p.price])));
  document.getElementById("table").innerHTML = "<tr><th>Time</th>" + forecasts.map((f, i) => "<th" + (i ? "" : ' class="served"') + ">" + esc(f.model) + "</th>").join("") + "</tr>" +
    times.map((t) => "<tr><td>" + esc(t) + "</td>" + value.map((v, i) => "<td" + (i ? "" : ' class="served"') + ">" + (v[t] == null ? "–" : v[t].toFixed(3)) + "</td>").join("") + "</tr>").join("");
  document.getElementById("hours").hidden = false;

  // Chart: the last 24 published hours, then every model's forecast.
  const from = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 13) + ":00:00Z";
  const known = (await (await fetch("/api/hourly?from=" + from)).json())
    .filter((r) => r.SEK_per_kWh != null).slice(-24).map((r) => ({ time: r.Time.replace("T", " ").slice(0, 16), price: r.SEK_per_kWh }));
  const labels = [...known.map((p) => p.time), ...times];
  const series = (points) => labels.map((l) => (points.find((p) => p.time === l) || {}).price ?? null);
  new Chart(document.getElementById("chart"), {
    type: "line",
    data: { labels, datasets: [
      { label: "Published price", data: series(known), borderColor: css("--muted"), backgroundColor: css("--muted"), stepped: true },
      ...forecasts.map((f, i) => ({ label: f.model + (i ? "" : " (served)"), data: series(f.forecast), borderColor: COLORS[i % COLORS.length],
        backgroundColor: COLORS[i % COLORS.length], borderWidth: i ? 1.5 : 3, borderDash: i ? [4, 3] : [] })),
    ] },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
      elements: { point: { radius: 0 }, line: { borderWidth: 1.5 } },
      plugins: { legend: { labels: { color: css("--muted") } } },
      scales: { x: { ticks: { color: css("--muted"), maxTicksLimit: 10 }, grid: { color: css("--line") } },
                y: { ticks: { color: css("--muted") }, grid: { color: css("--line") } } },
    },
  });
  document.getElementById("chartcard").hidden = false;
}
main().catch((e) => { document.getElementById("models").innerHTML = "<tr><td>Could not load the forecasts: " + esc(e.message) + "</td></tr>"; });

// Day summaries: one Swedish day, from the summary MCP tools (GET /api/summaries).
const TODAY = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
const shift = (day, n) => new Date(Date.parse(day + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const sek = (v) => (v == null ? "–" : v.toFixed(4));
const $ = (id) => document.getElementById(id);
const tile = (label, value, sub, tool, cls = "") => '<div class="card"><div class="tile-label">' + esc(label) + '</div><div class="tile-value ' + cls + '">' +
  value + '</div><div class="tile-sub">' + sub + '</div><div class="tool">' + esc(tool) + "</div></div>";
const compare = (c, label) => !c.days
  ? tile("vs " + label, "–", esc(c.note || "No confirmed prices."), "compare_to_recent_days")
  : tile("vs " + label, (c.difference > 0 ? "+" : "") + c.difference.toFixed(4), (c.percent == null ? "" : (c.percent > 0 ? "+" : "") + c.percent + " % · ") +
      "average " + sek(c.mean) + " over " + c.days + " days", "compare_to_recent_days", c.difference > 0 ? "up" : "down");

async function summary(date, model) {
  $("sdate").value = date;
  document.querySelectorAll("[data-day]").forEach((b) => b.classList.toggle("on", shift(TODAY, +b.dataset.day) === date));
  $("stitle").textContent = "Loading…"; $("snote").textContent = ""; $("sbody").hidden = true;
  const d = await (await fetch("/api/summaries?date=" + date + (model ? "&model=" + encodeURIComponent(model) : ""))).json();
  if (d.error) throw new Error(d.error);
  // Source picker: the forecasts stored for this day (the default needs no option of its own).
  const models = d.sources.filter((s) => s.kind === "forecast").map((s) => s.model);
  $("smodel").innerHTML = '<option value="">Default (as /mcp serves it)</option>' +
    models.map((m) => '<option value="' + esc(m) + '"' + (m === model ? " selected" : "") + ">Forecast: " + esc(m) + "</option>").join("");
  if (!d.calls.length) { $("stitle").textContent = date; $("snote").textContent = d.note || "Nothing stored for this day."; return; }

  const r = Object.fromEntries(d.calls.filter((c) => c.tool !== "get_cheapest_window").map((c) => [c.tool, c.result]));
  const windows = d.calls.filter((c) => c.tool === "get_cheapest_window").map((c) => c.result.window);
  const head = r.get_average_price;
  $("stitle").textContent = date + " · " + (head.kind === "confirmed" ? "Confirmed prices" : "Forecast by " + head.model);
  $("snote").textContent = (head.kind === "confirmed" ? "Source: " + head.source + "." : head.note) + " Computed " + head.computed + " (Swedish time), " +
    head.hours + " hours." + (head.incomplete ? " " + head.incomplete : "") + " SEK/kWh, excl. VAT and fees.";
  const c = r.compare_to_recent_days;
  $("stiles").innerHTML =
    tile("Average", sek(r.get_average_price.mean), "SEK/kWh", "get_average_price") +
    tile("Lowest", sek(r.get_min_price.min.price), "at " + esc(r.get_min_price.min.time.slice(11)), "get_min_price", "down") +
    tile("Highest", sek(r.get_max_price.max.price), "at " + esc(r.get_max_price.max.time.slice(11)), "get_max_price", "up") +
    compare(c.last_7_days, "last 7 days") + compare(c.last_30_days, "last 30 days");
  $("swindows").innerHTML = "<tr><th>Hours</th><th>From</th><th>To</th><th>Average</th><th>Below day average</th></tr>" +
    windows.map((w) => "<tr><td>" + w.hours + "</td><td>" + esc(w.start.slice(11)) + "</td><td>" + esc(w.end.slice(11)) + "</td><td>" + sek(w.mean) +
      "</td><td>" + sek(w.below_day_mean) + "</td></tr>").join("");
  const hours = (list) => "<tr><th>Hour</th><th>Price</th></tr>" + list.map((p) => "<tr><td>" + esc(p.time.slice(11)) + "</td><td>" + sek(p.price) + "</td></tr>").join("");
  $("scheap").innerHTML = hours(r.get_cheapest_hours.cheapest);
  $("sdear").innerHTML = hours(r.get_cheapest_hours.most_expensive);
  $("sraw").innerHTML = d.calls.map((x) => '<div class="tool">' + esc(x.tool + "(" + JSON.stringify(x.args) + ")") + "</div><pre>" +
    esc(JSON.stringify(x.result, null, 2)) + "</pre>").join("");
  $("sbody").hidden = false;
}
const loadSummary = (date, model) => summary(date, model).catch((e) => { $("stitle").textContent = "Could not load the summaries"; $("snote").textContent = e.message; });
document.querySelectorAll("[data-day]").forEach((b) => b.onclick = () => loadSummary(shift(TODAY, +b.dataset.day)));
$("sdate").onchange = () => $("sdate").value && loadSummary($("sdate").value);
$("smodel").onchange = () => loadSummary($("sdate").value, $("smodel").value);
loadSummary(TODAY);

// SMHI weather forecast: temperature and wind on the left axis, cloud cover (%) on the right. The x axis is real time,
// because the forecast steps grow from 1 to 12 hours.
async function weather() {
  const w = await (await fetch("/api/weather")).json();
  const note = document.getElementById("wnote");
  if (!w.forecast.length) { note.textContent = w.note || "No weather forecast stored yet."; return; }
  note.textContent = "Made " + w.made + " (Swedish time).";
  const ms = (t) => Date.parse(t.replace(" ", "T") + ":00");  // Swedish wall time; only used for spacing and labels
  const pts = (k) => w.forecast.map((p) => ({ x: ms(p.time), y: p[k] }));
  const label = (v) => new Date(v).toLocaleDateString("sv-SE", { weekday: "short", day: "numeric", month: "numeric" });
  // One tick per day at midnight.
  const midnights = (axis) => {
    const d = new Date(axis.min); d.setHours(24, 0, 0, 0);
    const ticks = [];
    for (; d.getTime() <= axis.max; d.setDate(d.getDate() + 1)) ticks.push({ value: d.getTime() });
    axis.ticks = ticks;
  };
  const box = document.querySelector("#wchartcard .chart");
  box.hidden = false;
  new Chart(document.getElementById("wchart"), {
    type: "line",
    data: { datasets: [
      { label: "Temperature (°C)", data: pts("temperature"), borderColor: "#d9532b", backgroundColor: "#d9532b", yAxisID: "y" },
      { label: "Wind speed (m/s)", data: pts("wind_speed"), borderColor: "#2a9d8f", backgroundColor: "#2a9d8f", yAxisID: "y" },
      { label: "Cloud cover (%)", data: pts("cloud_cover"), borderColor: css("--muted"), backgroundColor: css("--muted"), borderDash: [4, 3], yAxisID: "y1" },
    ] },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
      elements: { point: { radius: 0 }, line: { borderWidth: 2 } },
      plugins: { legend: { labels: { color: css("--muted") } }, tooltip: { callbacks: { title: (items) => w.forecast[items[0].dataIndex].time } } },
      scales: {
        x: { type: "linear", afterBuildTicks: midnights, ticks: { color: css("--muted"), autoSkip: false, callback: label }, grid: { color: css("--line") } },
        y: { position: "left", title: { display: true, text: "°C / m/s", color: css("--muted") }, ticks: { color: css("--muted") }, grid: { color: css("--line") } },
        y1: { position: "right", min: 0, max: 100, title: { display: true, text: "Cloud %", color: css("--muted") }, ticks: { color: css("--muted") }, grid: { display: false } },
      },
    },
  });
  const f = (v, d = 1) => (v == null ? "–" : v.toFixed(d));
  document.getElementById("wtable").innerHTML =
    "<tr><th>Date</th><th>Temp min</th><th>Temp max</th><th>Wind mean</th><th>Wind max</th><th>Cloud mean</th><th>Forecast times</th></tr>" +
    w.daily.map((d) => "<tr><td>" + esc(d.date) + "</td><td>" + f(d.temperature_min) + " °C</td><td>" + f(d.temperature_max) + " °C</td><td>" +
      f(d.wind_speed_mean) + " m/s</td><td>" + f(d.wind_speed_max) + " m/s</td><td>" + f(d.cloud_cover_mean, 0) + " %</td><td>" + d.times + "</td></tr>").join("");
  document.getElementById("wdays").hidden = false;
}
weather().catch((e) => { document.getElementById("wnote").textContent = "Could not load the weather forecast: " + e.message; });

// Common answers: every stored answer from get_common_answer (GET /api/answers?id=), so the page shows exactly what an LLM gets,
// including its notes when an answer is out of date. Questions marked skip in pipeline/common_questions.json are listed below them.
const SKIPPED = ${JSON.stringify(SKIPPED.map(({ id, question, skip }) => ({ id, question, skip })))};
const span = (w) => w ? esc(w.start.slice(11)) + "–" + esc(w.end.slice(11)) : "";
// The stored answers are Markdown, as the chat shows them.
const md = (text) => DOMPurify.sanitize(marked.parse(text || ""));
// The headline number of each answer, from its data: [value, what it is, colour class].
const HEADLINE = {
  cheapest_tomorrow: (d) => d.min && [sek(d.min.price), "cheapest hour, " + esc(d.min.time.slice(11)), "down"],
  price_now: (d, r) => { const p = r.current_hour || d; return p.price != null && [sek(p.price), "this hour" + (p.kind === "forecast" ? " (forecast)" : "")]; },
  forecast_24h: (d) => d.mean != null && [sek(d.mean), "average over the next " + d.hours + " hours"],
  charge_tonight: (d) => { const w = (d.cheapest_windows || []).find((x) => x.hours === d.charge_hours); return w && [sek(w.mean), "best " + w.hours + " hours, " + span(w), "down"]; },
  most_expensive: (d) => { const p = (d.most_expensive_hours || [])[0]; return p && [sek(p.price), "priciest hour, " + esc(p.time), "up"]; },
  charge_tonight_or_tomorrow: (d) => d.recommendation && [esc(d.recommendation[0].toUpperCase() + d.recommendation.slice(1)),
    d.difference == null ? "" : "tomorrow is " + sek(Math.abs(d.difference)) + " SEK/kWh " + (d.difference > 0 ? "dearer" : "cheaper")],
  forecast_outlook: (d) => d.mean != null && [sek(d.mean), "average to " + esc(d.to) + (d.last_7_days_mean == null ? "" : ", last 7 days " + sek(d.last_7_days_mean))],
  news: (d) => d.stories && [String(d.stories.length), "stories, " + (d.relevant || 0) + " about power or demand"],
};

async function commonAnswers() {
  const rows = await (await fetch("/api/answers")).json();
  if (rows.error) throw new Error(rows.error);
  if (SKIPPED.length) {
    $("askiptable").innerHTML = "<tr><th>Question</th><th>Id</th><th>Skipped</th></tr>" +
      SKIPPED.map((q) => "<tr><td>" + esc(q.question) + "</td><td><code>" + esc(q.id) + "</code></td><td>" + esc(q.skip === true ? "–" : q.skip) + "</td></tr>").join("");
    $("askipped").hidden = false;
  }
  if (!rows.length) {
    $("atitle").textContent = "No answers stored yet";
    $("anote").textContent = "They appear after the next run of pipeline/answers.py (the last step of every hourly ingest).";
    return;
  }
  const results = await Promise.all(rows.map(async (row) => {
    const r = await (await fetch("/api/answers?id=" + encodeURIComponent(row.id))).json();
    return r.error ? { question_id: row.id, question: row.question, answer: row.answer, note: r.error, data: null } : r;
  }));
  const stale = results.filter((r) => r.note).length;
  $("atitle").textContent = results.length + " of " + (results.length + SKIPPED.length) + " common questions answered";
  $("anote").textContent = "Computed " + results[0].computed + " (Swedish time). " +
    (stale ? stale + (stale === 1 ? " answer has a note" : " answers have notes") + " that the chat passes on." : "All answers are current.");
  $("atiles").innerHTML =
    tile("Answered", results.length + " / " + (results.length + SKIPPED.length), "questions", "common_questions.json") +
    tile("Computed", esc(results[0].computed.slice(11)), esc(results[0].computed.slice(0, 10)) + ", Swedish time", "pipeline/answers.py") +
    tile("Status", stale ? "Check notes" : "Current", stale ? stale + " with a note" : "every answer is up to date", "get_common_answer", stale ? "up" : "down");
  $("atiles").hidden = false;
  $("alist").innerHTML = results.map((r) => {
    const h = r.data && HEADLINE[r.question_id] ? HEADLINE[r.question_id](r.data, r) : null;
    return '<div class="card"><div class="qhead"><h2>' + esc(r.question) + '</h2><span class="status ' + (r.note ? "old" : "fresh") + '">' +
      (r.note ? (r.current_hour ? "Earlier hour" : "Check") : "Current") + "</span></div>" +
      '<div class="tool">get_common_answer("' + esc(r.question_id) + '")</div>' +
      (h ? '<div class="hl"><span class="tile-value ' + (h[2] || "") + '">' + h[0] + '</span><span class="tile-sub">' + h[1] + "</span></div>" : "") +
      '<div class="answer"' + (h ? "" : ' style="margin-top: 10px"') + ">" + md(r.answer) + "</div>" +
      (r.note ? '<p class="qnote">' + esc(r.note) + "</p>" : "") +
      "<details><summary>Data the answer was computed from (JSON)</summary><pre>" + esc(JSON.stringify(r.data, null, 2)) + "</pre></details></div>";
  }).join("");
}
commonAnswers().catch((e) => { $("atitle").textContent = "Could not load the common answers"; $("anote").textContent = e.message; });

// Semantic pre-filter: the settings, the common questions with their phrasings, and a question run through every step of the chat.
const P_EXAMPLES = ["When should I charge my car tonight?", "I want to charge my car tonight but what time window is the cheapest?",
  "When is electricity most expensive tonight?", "När ska jag ladda bilen ikväll?", "Vad kostar elen just nu?",
  "Should I avoid charging my car tonight?", "When is electricity cheapest tomorrow?", "Tell me a joke"];
${P_REASON_JS}
const cutOf = (c) => (c.ce ? c.ceCut : c.threshold);  // the similarity needed: the fixed cut with the cross-encoder, else SIMILARITY_THRESHOLD
const TIMES = (t) => (t || [""]).map((x) => x ? x.replace("+", " + ") : "none").join(", ");
let pChart = null, pConfig = null;

async function prefilterInfo() {
  const d = await (await fetch("/api/prefilter")).json();
  pConfig = d.config;
  const answered = d.questions.filter((q) => !q.skip);
  $("ptiles").innerHTML =
    tile("Status", !d.config.enabled ? "Off" : d.index.ok ? "On" : "Off", !d.config.enabled ? "PREFILTER is off" : d.index.ok ? "answers common questions at once" :
      "vectors " + esc(String(d.index.reason).replace("_", " ")), "prefilter.js", d.index.ok && d.config.enabled ? "down" : "up") +
    (d.config.ce
      ? tile("Similarity threshold", String(d.config.ceCut), "best score needed", "fixed in prefilter.js") +
        tile("Cross-encoder", "On", "entailment ≥ " + d.config.ceEntail + ", contradiction ≥ " + d.config.ceContra + " for the opposite", "fixed in prefilter.js")
      : tile("Similarity threshold", String(d.config.threshold), "best score needed", "SIMILARITY_THRESHOLD") +
        tile("Margin", String(d.config.margin), "lead over the next question", "MARGIN")) +
    tile("Example vectors", String(d.index.vectors), answered.length + " questions, " + (d.index.dims || "–") + " dimensions", "intent-vectors.json") +
    tile("Timeout", d.config.timeoutMs + " ms" + (d.config.ce ? " · " + d.config.budgetMs + " ms in all" : ""),
      d.config.ce ? "embedding, then embedding + cross-encoder together; then the LLM answers" : "then the LLM answers", d.config.ce ? "PREFILTER_TIMEOUT_MS, PREFILTER_BUDGET_MS" : "PREFILTER_TIMEOUT_MS");
  $("pqs").innerHTML = "<tr><th>Question</th><th>Guards</th><th>Instant answer in</th><th>Phrasings</th></tr>" + d.questions.map((q) =>
    "<tr><td>" + esc(q.question) + '<div class="tool">' + esc(q.id) + "</div>" + (q.skip ? '<div class="qnote" style="margin: 4px 0 0">Not answered yet: goes to the LLM</div>' : "") +
    "</td><td>" + (q.skip ? "–" : '<span class="pill">polarity: ' + esc(q.polarity || "neutral") + '</span><span class="pill">times: ' + esc(TIMES(q.times)) + "</span>") +
    "</td><td>" + (q.templates.length ? q.templates.map((l) => ({ en: "English", sv: "Swedish" }[l] || l)).join(", ") : "–") +
    "</td><td><details><summary>" + (q.examples.length + 1) + " phrasings, " + q.vectors + " vectors</summary><ul>" +
    [q.question, ...q.examples].map((e) => "<li>" + esc(e) + "</li>").join("") + "</ul></details></td></tr>").join("");
  $("panchorsum").textContent = "Look-alike questions that always go to the LLM (" + d.llm_anchors.length + ")";
  $("panchors").innerHTML = '<p class="muted" style="margin: 8px 0">They sound like a common question but need another answer. If one of these is the best match, the LLM answers.</p>' +
    d.llm_anchors.map((a) => '<span class="pill">' + esc(a) + "</span>").join("");
}

async function runPrefilter(q) {
  q = q.trim();
  if (!q) return;
  $("pq").value = q;
  $("pgo").disabled = true;
  $("pgo").textContent = "Checking…";
  try {
    const d = await (await fetch("/api/prefilter?q=" + encodeURIComponent(q))).json();
    if (d.error) throw new Error(d.error);
    renderTrace(d.trace, d.config);
  } catch (e) {
    $("presult").hidden = false;
    $("pverdict").className = "card verdict llm";
    $("pverdict").innerHTML = '<div class="big">Could not check the question</div><div class="muted">' + esc(e.message) + "</div>";
  } finally {
    $("pgo").disabled = false;
    $("pgo").textContent = "Check";
  }
}

function renderTrace(t, c) {
  $("presult").hidden = false;
  const hit = t.path !== "llm";
  const best = t.best, second = t.second;
  $("pverdict").className = "card verdict " + (hit ? "hit" : "llm");
  $("pverdict").innerHTML = hit
    ? '<div class="big">Precomputed answer, no LLM</div><div class="muted">' + (t.link
      ? 'The question contradicts "' + esc(t.scores.find((s) => s.id === best.id).question) + '" (similarity ' + best.score.toFixed(3) + '), so it gets its opposite, "' +
        esc(t.scores.find((s) => s.id === t.intent).question) + '"'
      : 'Matched "' + esc(t.scores.find((s) => s.id === t.intent).question) + '" with similarity ' + best.score.toFixed(3) + " (threshold " + cutOf(c) + ")" +
        (t.path === "cache" ? ", an exact match of one of its phrasings" : "")) + '.</div><div class="answer">' + md(t.answer) + "</div>"
    : '<div class="big">Goes to the LLM</div><div class="muted">Because ' + esc(pReason(t.reason)) + "." +
      (best ? " Best match: " + esc(t.scores.find((s) => s.id === best.id)?.question || best.id) + " (" + best.score.toFixed(3) + ", threshold " + cutOf(c) + ")." : "") + "</div>";

  // Similarity per common question, best first, with the threshold as a line.
  if (t.scores) {
    const s = t.scores;
    $("pchartbox").style.height = Math.max(220, s.length * 30 + 50) + "px";
    const color = (x, i) => x.skip ? "rgba(168,160,149,.35)" : x.id === t.intent && hit ? "#2e9e5b" : x.score >= cutOf(c) ? css("--accent") : "rgba(168,160,149,.7)";
    const threshold = { id: "threshold", afterDatasetsDraw(chart) {
      const x = chart.scales.x.getPixelForValue(cutOf(c)), { top, bottom } = chart.chartArea, g = chart.ctx;
      g.save(); g.strokeStyle = "#d9822b"; g.setLineDash([5, 4]); g.lineWidth = 2; g.beginPath(); g.moveTo(x, top); g.lineTo(x, bottom); g.stroke();
      g.setLineDash([]); g.fillStyle = "#d9822b"; g.font = "12px system-ui"; g.textAlign = "center"; g.fillText("threshold " + cutOf(c), x, top - 6); g.restore();
    } };
    if (pChart) pChart.destroy();
    pChart = new Chart($("pchart"), {
      type: "bar", plugins: [threshold],
      data: { labels: s.map((x) => x.question.length > 34 ? x.question.slice(0, 32) + "…" : x.question),
        datasets: [{ data: s.map((x) => x.score), backgroundColor: s.map(color), borderRadius: 4 }] },
      options: { indexAxis: "y", maintainAspectRatio: false, animation: { duration: 300 }, layout: { padding: { top: 18 } },
        plugins: { legend: { display: false }, tooltip: { callbacks: { title: (i) => s[i[0].dataIndex].question,
          label: (i) => "similarity " + s[i.dataIndex].score.toFixed(3) + (s[i.dataIndex].skip ? " (goes to the LLM)" : "") } } },
        scales: { x: { min: Math.min(0, ...s.map((x) => x.score)), max: 1, grid: { color: css("--line") }, ticks: { color: css("--muted") } },
          y: { grid: { display: false }, ticks: { color: css("--text"), font: { size: 12 } } } } },
    });
    $("pclosest").textContent = t.closest_example ? 'Closest phrasing: "' + t.closest_example + '"' : "";
  } else {
    if (pChart) { pChart.destroy(); pChart = null; }
    $("pchartbox").style.height = "40px";
    $("pclosest").textContent = "No similarity was computed: " + pReason(t.reason) + ".";
  }

  // The steps, in the order the chat takes them; a step after the one that decided is greyed out.
  const steps = [];
  const step = (state, title, sub) => steps.push('<li class="' + state + '"><b>' + title + '</b><div class="sub">' + (state === "off" && !/guards/.test(sub) ? "not reached" : sub) + "</div></li>");
  let stopped = false;
  const state = (ok) => { if (stopped) return "off"; if (!ok) { stopped = true; return "fail"; } return "ok"; };
  step("ok", "Normalize the question", '"' + esc(t.normalized) + '" · ' + (t.language === "sv" ? "Swedish" : "English") +
    " · time: " + esc(t.time_refs.length ? t.time_refs.join(", ") : "none") + " · polarity: " + esc(t.polarity || "neutral"));
  step("ok", "Exact-match cache", t.exact_match ? "Hit: one of the phrasings of " + esc(t.exact_match) + " (similarity 1, no embedding needed in the chat)" : "Miss: embed the question");
  if (t.embed_ms != null) step(state(!t.slow), "Embed with bge-m3", t.embed_ms + " ms" + (t.slow ? ", slower than the " + c.timeoutMs + " ms timeout: the chat would ask the LLM" : " (timeout " + c.timeoutMs + " ms)"));
  else step(state(false), "Embed with bge-m3", esc(pReason(t.reason)));
  if (best) {
    step(state(t.threshold_ok), "Threshold", esc(best.id) + " scores " + best.score.toFixed(3) + (t.threshold_ok ? " ≥ " : " < ") + cutOf(c));
    if (!c.ce) {
      const gap = best.score - (second?.score ?? 0);
      step(state(t.margin_ok), "Margin", "lead over " + esc(second?.id || "nothing") + ": " + gap.toFixed(3) + (t.margin_ok ? " ≥ " : " < ") + c.margin);
    }
    const isLLM = t.reason === "llm_anchor" || t.reason === "skipped_intent";
    if (isLLM && !stopped) step(state(false), "Common question", esc(pReason(t.reason)));
    const x = t.cross_encoder;
    if (x) step(state(hit || !t.reason?.startsWith("ce_")), "Cross-encoder", x.ms + " ms (pre-filter budget " + c.budgetMs + " ms) · " + x.intents.map((id, i) =>
      esc(id) + (i ? " (opposite)" : "") + ": entailment " + x.scores[i].e.toFixed(3) + ", contradiction " + x.scores[i].c.toFixed(3)).join(" · ") +
      (t.link ? " · contradicts " + esc(best.id) + ", so its opposite " + esc(t.intent) + " answers" : ""));
    else if (c.ce && t.reason?.startsWith("ce_")) step(state(false), "Cross-encoder", esc(pReason(t.reason)));
    if (t.guards.length) {
      const ok = t.guards.every((g) => g.ok);
      step(state(ok), t.link ? "Keyword guards (time, number, why, follow-up)" : "Keyword guards", '<div class="guards">' + t.guards.map((g) => '<span class="' + (g.ok ? "g-ok" : "g-fail") + '" title="' + esc(g.detail) + '">' +
        (g.ok ? "✓ " : "✗ ") + esc(g.name.replace("_", "-")) + (g.ok ? "" : ": " + esc(g.detail)) + "</span>").join("") + "</div>");
    }
    if (t.reason && t.reason.startsWith("no_template_")) step(state(false), "Answer template", esc(pReason(t.reason)));
    else if (t.guards.length) step(state(hit), "Fill the answer", hit ? "from the current hour's data" : esc(pReason(t.reason)));
  }
  step(hit ? "ok" : "fail", hit ? "Answer at once" : "Ask the LLM", hit ? "no LLM call, about 0.1 s" : "the question goes to the chat's LLM unchanged");
  $("pflow").innerHTML = steps.join("");
}

$("pchips").innerHTML = P_EXAMPLES.map((q) => '<button type="button">' + esc(q) + "</button>").join("");
$("pchips").querySelectorAll("button").forEach((b) => b.onclick = () => runPrefilter(b.textContent));
$("pform").onsubmit = (e) => { e.preventDefault(); runPrefilter($("pq").value); };
prefilterInfo().catch((e) => { $("ptiles").innerHTML = tile("Status", "Unavailable", e.message, "GET /api/prefilter", "up"); });

// Uncertainty estimation: the calibrated 80% interval of the Chronos models, from the model runs, the served forecasts and the live check.
const pct = (v) => (v == null ? "–" : Math.round(v * 1000) / 10 + " %");
const near = (v) => v != null && Math.abs(v - 0.8) <= 0.03;  // within 3 points of the target
async function uncertainty() {
  // /api/results with this page's zone explicitly: without ?zone= it lists every zone's runs (see the Model results page).
  const resultsZone = new URLSearchParams(location.search).get("zone") || "SE3";
  const [runs, served, rows] = await Promise.all([fetch("/api/results?zone=" + resultsZone).then((r) => r.json()), fetch("/api/forecasts").then((r) => r.json()),
    fetch("/api/live?days=36500").then((r) => r.json())]);
  const scored = runs.filter((r) => r.metrics && r.metrics.interval_coverage != null);

  // Tiles: the newest validation run of each model.
  const latest = {};
  for (const r of scored) if (r.evaluated_on === "val" && !latest[r.model]) latest[r.model] = r;
  const models = Object.values(latest);
  $("utiles").innerHTML = models.length ? models.map((r) => { const m = r.metrics; return tile(r.model + " · coverage", pct(m.interval_coverage),
      "target 80 % · before calibration " + pct(m.raw_interval_coverage), "validation", near(m.interval_coverage) ? "down" : "up") +
    tile(r.model + " · width", sek(m.interval_width), "SEK/kWh · before " + sek(m.raw_interval_width) + " · offset " + sek(m.interval_offset), "validation"); }).join("")
    : tile("Results", "–", "No run with an interval yet: run the model-chronos workflow (evaluate).", "GET /api/results");

  $("uruns").innerHTML = scored.length ? "<tr><th>Model</th><th>Period</th><th>Coverage before</th><th>Coverage after</th><th>Width before</th><th>Width after</th>" +
    "<th>Mean offset</th><th>MAE</th><th>Run</th></tr>" + scored.map((r) => { const m = r.metrics; return "<tr><td>" + esc(r.model) + "</td><td>" + esc(r.evaluated_on) +
      "</td><td>" + pct(m.raw_interval_coverage) + '</td><td class="' + (near(m.interval_coverage) ? "down" : "up") + '">' + pct(m.interval_coverage) + "</td><td>" +
      sek(m.raw_interval_width) + "</td><td>" + sek(m.interval_width) + "</td><td>" + sek(m.interval_offset) + "</td><td>" + sek(m.MAE) + "</td><td>" +
      (r.run_url ? '<a href="' + esc(r.run_url) + '">' + esc(r.created_at.slice(0, 10)) + "</a>" : esc(r.created_at.slice(0, 10))) + "</td></tr>"; }).join("")
    : "<tr><td>No run with an interval yet.</td></tr>";

  // Live check: released hours with a range and a published real price.
  const live = {};
  for (const r of rows) if (r.low != null && r.actual != null) {
    const l = live[r.model] ||= { hours: 0, inside: 0, width: 0 };
    l.hours++; l.inside += r.actual >= r.low && r.actual <= r.high; l.width += r.high - r.low;
  }
  $("ulive").innerHTML = Object.keys(live).length ? "<tr><th>Model</th><th>Hours</th><th>Inside</th><th>Coverage</th><th>Width</th></tr>" +
    Object.entries(live).map(([model, l]) => "<tr><td>" + esc(model) + "</td><td>" + l.hours + "</td><td>" + l.inside + "</td><td>" + pct(l.inside / l.hours) +
      "</td><td>" + sek(l.width / l.hours) + "</td></tr>").join("")
    : "<tr><td>No released hour with a range has a published price yet.</td></tr>";

  // Chart and raw result: the first served forecast that has a range (the default model if it has one).
  const f = (served.forecasts || []).find((x) => x.forecast.some((p) => p.low != null));
  if (!f) return;
  const first = f.forecast.slice(0, 3);
  $("uraw").innerHTML = "<pre>" + esc(JSON.stringify({ model: f.model, unit: f.unit, interval: f.interval, forecast: first.concat(f.forecast.length > 3 ? ["…"] : []) }, null, 2)) + "</pre>";
  $("uchartitle").textContent = f.model + ": forecast with its 80% interval";
  const labels = f.forecast.map((p) => p.time), color = css("--accent");
  new Chart($("uchart"), {
    type: "line",
    data: { labels, datasets: [
      { label: "80% interval", data: f.forecast.map((p) => p.high), borderColor: "transparent", backgroundColor: color + "33", fill: "+1" },
      { label: "Low", data: f.forecast.map((p) => p.low), borderColor: "transparent", fill: false },
      { label: "Forecast", data: f.forecast.map((p) => p.price), borderColor: color, backgroundColor: color, borderWidth: 2.5 },
    ] },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
      elements: { point: { radius: 0 }, line: { borderWidth: 0 } },
      plugins: { legend: { labels: { color: css("--muted"), filter: (item) => item.text !== "Low" } } },
      scales: { x: { ticks: { color: css("--muted"), maxTicksLimit: 10 }, grid: { color: css("--line") } },
                y: { ticks: { color: css("--muted") }, grid: { color: css("--line") } } },
    },
  });
  $("uchartcard").hidden = false;
}
// Loaded when the tab is first opened, since the live check reads every released hour so far.
let uncertaintyLoaded = false;
function loadUncertainty() {
  if (uncertaintyLoaded) return;
  uncertaintyLoaded = true;
  uncertainty().catch((e) => { $("utiles").innerHTML = tile("Status", "Unavailable", e.message, "GET /api/results", "up"); });
}
if (!$("uncertainty").hidden) loadUncertainty();
</script>
</body>
</html>`;

const LIVE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live comparison</title>
<style>
${BASE_CSS}
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  .overflow { overflow-x: auto; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px 16px; justify-content: space-between; align-items: center; margin-bottom: 10px; }
  .chart { height: 340px; }
  .best { font-weight: 700; color: var(--accent); }
  .win { background: color-mix(in srgb, #2e9e5b 22%, transparent); font-weight: 600; }
  .muted { color: var(--muted); }
  .err { color: var(--muted); font-size: 12px; margin-left: 4px; }
  #hours { max-height: 560px; overflow: auto; }
  #hours th { position: sticky; top: 0; background: var(--card); }
  tr.pending td { color: var(--muted); }
</style>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
</head>
<body>
<main>
  <p><a class="back" href="/settings">← Settings</a></p>
  <h1>Live comparison</h1>
  <p>Every released forecast next to the real price once it is published. For each past hour this is the last forecast made before its
     price was known, i.e. exactly what /mcp and the chat served. Upcoming hours show the forecasts until their prices arrive (around 13:00 the day before).
     Chronos-2 V4 + news is the daily news sentiment run applied to Chronos-2 V4 (Chronos-2 V3 + news: earlier runs, on V3) (see News sentiment): shown here for comparison, never served.</p>
  <div class="bar range"><div>
    <button data-days="1">24 hours</button> <button data-days="7">7 days</button> <button data-days="30">30 days</button>
    <button data-days="90">3 months</button> <button data-days="365">1 year</button> <button data-days="36500">All</button></div><span class="muted" id="period"></span></div>
  <div class="card overflow"><h2>Scoreboard</h2><p id="verdict" style="margin: 0 0 8px"></p><table id="score"><tr><td>Loading…</td></tr></table></div>
  <div class="card" id="chartcard" hidden><h2>Forecasts and real prices (SEK/kWh)</h2><div class="chart"><canvas id="chart"></canvas></div></div>
  <div class="card" id="hours" hidden><h2>Hour by hour</h2>
    <p class="muted" style="margin: 0 0 8px">Newest first. Green marks the model closest to the real price that hour; the small number is the error (forecast − real).</p>
    <table id="table"></table></div>
</main>
<script>
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const TZ = "Europe/Stockholm";
const when = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: TZ, dateStyle: "short", timeStyle: "short" });
const day = (t) => new Date(t).toLocaleDateString("sv-SE", { timeZone: TZ });
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
const num = (v, d = 4) => (Number.isFinite(v) ? v.toFixed(d) : "–");
const COLORS = [css("--accent"), "#d9532b", "#2a9d8f", "#e0a400", "#7a5cc7"];
let chart;

async function load(days) {
  document.querySelectorAll("[data-days]").forEach((b) => b.classList.toggle("on", +b.dataset.days === days));
  const [live, news] = await Promise.all([fetch("/api/live?days=" + days), fetch("/api/sentiment/forecasts?days=" + days)].map((r) => r.then((x) => x.json())));
  // Chronos-2 V4 + news: the news runs' shifted forecast (GET /api/sentiment/forecasts), shown here but never released, so /mcp
  // doesn't see it. Earlier runs shifted V3 ("Chronos-2 V3 + news", including V3 under its old name). The old "News sentiment"
  // release (a test on Chronos-2, before news stayed off /mcp) is left out.
  const actual = new Map(live.map((r) => [r.time_utc, r.actual]));
  const newsLabel = { "Chronos-2 V4": "Chronos-2 V4 + news", "Chronos-2 V3": "Chronos-2 V3 + news", "Chronos-2 v2 (weather)": "Chronos-2 V3 + news" };
  const rows = [...live.filter((r) => r.model !== "News sentiment"),
    ...news.filter((n) => n.base_model in newsLabel)
      .map((n) => ({ time_utc: n.time_utc, model: newsLabel[n.base_model], forecast: n.shifted, actual: actual.get(n.time_utc) ?? null }))];
  const models = [...new Set(rows.map((r) => r.model))].sort();
  const hours = new Map();
  for (const r of rows) {
    const h = hours.get(r.time_utc) || { time: r.time_utc, actual: r.actual, f: {} };
    h.f[r.model] = r.forecast;
    hours.set(r.time_utc, h);
  }
  const list = [...hours.values()], done = list.filter((h) => h.actual != null);
  if (!list.length) {
    $("score").innerHTML = "<tr><td>No released forecasts in this period yet.</td></tr>";
    $("verdict").textContent = $("period").textContent = "";
    $("chartcard").hidden = $("hours").hidden = true;
    return;
  }
  $("period").textContent = when(list[0].time) + " → " + when(list.at(-1).time) + " · " + done.length + " hours with a real price, " + (list.length - done.length) + " upcoming";

  // The closest model(s) each hour, and the model with the lowest MAE each Swedish day.
  for (const h of done) {
    const errors = models.filter((m) => m in h.f).map((m) => [m, Math.abs(h.f[m] - h.actual)]);
    const min = Math.min(...errors.map((e) => e[1]));
    h.best = errors.filter((e) => e[1] === min).map((e) => e[0]);
  }
  const stats = models.map((model) => {
    const e = done.filter((h) => model in h.f).map((h) => h.f[model] - h.actual);
    return { model, hours: e.length, MAE: mean(e.map(Math.abs)), RMSE: Math.sqrt(mean(e.map((x) => x * x))), bias: mean(e),
             hoursWon: done.filter((h) => h.best.includes(model)).length, daysWon: 0 };
  });
  const byDay = new Map();
  for (const h of done) byDay.set(day(h.time), [...(byDay.get(day(h.time)) || []), h]);
  for (const hs of byDay.values()) {
    const scored = stats.map((s) => [s, mean(hs.filter((h) => s.model in h.f).map((h) => Math.abs(h.f[s.model] - h.actual)))]).filter((x) => Number.isFinite(x[1]));
    if (scored.length) scored.reduce((a, b) => (b[1] < a[1] ? b : a))[0].daysWon++;
  }
  stats.sort((a, b) => (Number.isFinite(a.MAE) ? a.MAE : Infinity) - (Number.isFinite(b.MAE) ? b.MAE : Infinity));

  // Scoreboard.
  const scored = stats.filter((s) => s.hours);
  const top = (key, dir) => (scored.length ? Math.max(...scored.map((s) => dir * s[key])) * dir : NaN);
  const best = { MAE: top("MAE", -1), RMSE: top("RMSE", -1), hoursWon: top("hoursWon", 1), daysWon: top("daysWon", 1) };
  const cell = (s, key, text) => "<td" + (s.hours && s[key] === best[key] ? ' class="best"' : "") + ">" + text + "</td>";
  $("score").innerHTML = "<tr><th>Model</th><th>Hours checked</th><th>MAE</th><th>RMSE</th><th>Bias</th><th>Closest hours</th><th>Best days</th></tr>" +
    stats.map((s) => "<tr><td>" + esc(s.model) + "</td><td>" + s.hours + "</td>" + cell(s, "MAE", num(s.MAE)) + cell(s, "RMSE", num(s.RMSE)) +
      "<td>" + (s.bias > 0 ? "+" : "") + num(s.bias) + "</td>" +
      cell(s, "hoursWon", s.hoursWon + (done.length ? " (" + Math.round((100 * s.hoursWon) / done.length) + "%)" : "")) +
      cell(s, "daysWon", s.daysWon + " of " + byDay.size) + "</tr>").join("");
  $("verdict").innerHTML = scored.length
    ? "Best so far: <b>" + esc(scored[0].model) + "</b>, with the lowest average error (MAE " + num(scored[0].MAE) + " SEK/kWh). " +
      esc([...scored].sort((a, b) => b.hoursWon - a.hoursWon)[0].model) + " was closest most often (" + best.hoursWon + " of " + done.length + " hours)."
    : "No real prices for these forecasts yet. They are compared as soon as the prices are published.";

  // Chart.
  chart?.destroy();
  chart = new Chart($("chart"), {
    type: "line",
    data: { labels: list.map((h) => when(h.time)), datasets: [
      { label: "Real price", data: list.map((h) => h.actual), borderColor: css("--text"), backgroundColor: css("--text"), borderWidth: 2.5, stepped: true },
      ...models.map((m, i) => ({ label: m, data: list.map((h) => h.f[m] ?? null), borderColor: COLORS[i % COLORS.length], backgroundColor: COLORS[i % COLORS.length] })),
    ] },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
      elements: { point: { radius: 0 }, line: { borderWidth: 1.5 } },
      plugins: { legend: { labels: { color: css("--muted") } } },
      scales: { x: { ticks: { color: css("--muted"), maxTicksLimit: 10 }, grid: { color: css("--line") } },
                y: { ticks: { color: css("--muted") }, grid: { color: css("--line") } } },
    },
  });
  $("chartcard").hidden = false;

  // Hour-by-hour table, newest first.
  $("table").innerHTML = "<tr><th>Time</th><th>Real price</th>" + models.map((m) => "<th>" + esc(m) + "</th>").join("") + "</tr>" +
    [...list].reverse().map((h) => '<tr class="' + (h.actual == null ? "pending" : "") + '"><td>' + when(h.time) + "</td><td>" +
      (h.actual == null ? "upcoming" : num(h.actual)) + "</td>" + models.map((m) => {
        const v = h.f[m];
        if (v == null) return "<td>–</td>";
        const err = h.actual == null ? "" : '<span class="err">' + (v > h.actual ? "+" : "") + num(v - h.actual, 3) + "</span>";
        return "<td" + (h.best?.includes(m) ? ' class="win"' : "") + ">" + num(v) + err + "</td>";
      }).join("") + "</tr>").join("");
  $("hours").hidden = false;
}

function $(id) { return document.getElementById(id); }
document.querySelectorAll("[data-days]").forEach((b) => b.onclick = () => load(+b.dataset.days));
load(1).catch((e) => { $("score").innerHTML = "<tr><td>Could not load the comparison: " + esc(e.message) + "</td></tr>"; });
</script>
</body>
</html>`;

const SENTIMENT_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>News sentiment</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<style>
${BASE_CSS}
  .muted { color: var(--muted); font-size: 14px; margin: 0 0 10px; }
  .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 16px; font-size: 14px; }
  .bar input, .bar button { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 6px; padding: 5px 10px; font: inherit; }
  .bar button { cursor: pointer; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 16px; }
  .chip { padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent); }
  .row { display: grid; grid-template-columns: 1fr auto; gap: 12px; padding: 6px 0; border-top: 1px solid var(--line); font-size: 14px; }
  .link { display: block; font-size: 12px; color: var(--muted); }
  .pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 ui-monospace, Consolas, monospace; margin: 0 0 10px;
    padding: 10px 12px; border-left: 3px solid var(--accent); background: var(--bg); }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
  .tabs button { padding: 6px 14px; font: inherit; font-size: 14px; }
  .score { font: 600 13px ui-monospace, Consolas, monospace; } .score.up { color: #d9532b; } .score.down { color: #2e9e5b; }
  .better { color: #2e9e5b; font-weight: 600; } .worse { color: #d9532b; font-weight: 600; }
  .card.err { border-color: #d9532b; } .card.err h2 { color: #d9532b; }
  table { border-collapse: collapse; font: 12px ui-monospace, Consolas, monospace; margin: 4px 0 18px; }
  th, td { padding: 2px 14px 2px 0; text-align: right; } th:first-child, td:first-child { text-align: left; }
  .chart { position: relative; height: 340px; }
</style>
</head>
<body>
<main>
  <p><a class="back" href="/settings">← Settings</a></p>
  <h1>News sentiment</h1>
  <p>A run of models/news_sentiment.py: what was read, how it was scored and how it would shift the forecast. Every run is kept:
     pick a day to see its run, and the graph compares the shifted forecast with the real price and the other models.
     Nothing here reaches the chat or /mcp: the shifted forecast is not released until it is calibrated.
     It runs daily at 14:30 UTC, after the day's forecasts, and when started here or with the model-news workflow on GitHub.
     Run now needs the site's INGEST_TOKEN.</p>
  <div class="bar"><input type="password" id="token" placeholder="INGEST_TOKEN" autocomplete="off">
    <button id="run">Run now</button><span class="muted" id="status" style="margin: 0"></span></div>
  <div class="bar"><label for="day">Run from</label><input type="date" id="day"><button id="latest">Latest</button>
    <span class="muted" id="days" style="margin: 0"></span></div>
  <div id="list">Loading…</div>
  <div id="graph"><p class="muted">The real price, the news sentiment forecast (Chronos-2 V4 shifted by each day's run; V3 before), then the
    models without it, in SEK/kWh.</p>
    <div class="range tabs"><button data-days="7">7 days</button><button data-days="30">30 days</button><button data-days="36500">All</button></div>
    <div class="chart"><canvas id="chart"></canvas></div><p class="muted" id="graphNote" hidden></p></div>
</main>
<script>
const $ = (id) => document.getElementById(id);
// Small helpers: an element with text, a link opening in a new tab (only web links, never javascript: from a feed),
// signed numbers.
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const newTabLink = (text, href) => /^https?:/.test(href || "")
  ? Object.assign(el("a", "link", text), { href, target: "_blank", rel: "noopener" }) : el("span", "link", text);
const signed = (v) => (typeof v !== "number" ? "–" : (v > 0 ? "+" : "") + v.toFixed(2));  // +0.25, or – if not scored
const percent = (v) => (v > 0 ? "+" : "") + (v * 100).toFixed(1) + " %";                  // +2.5 %

// A run (GET /api/sentiment): the picked day's, or the latest. Its error first if it failed, the summary chips, and one
// tab per part of the run. Only redrawn when the run changes, and the open tab is kept, so nothing jumps while Run now waits.
const TABS = [["headlines", headlines], ["scores", scores], ["prompt", promptTab], ["reply", replyTab], ["forecast", forecast], ["graph", graphTab]];
let shown, tab = "headlines", day = "";  // day: YYYY-MM-DD picked in the calendar, "" for the latest run
async function load() {
  const run = await (await fetch("/api/sentiment" + (day ? "?date=" + day : ""))).json();
  const dates = run.dates || [];
  Object.assign($("day"), { min: dates[0] || "", max: dates.at(-1) || "", value: day || (run.created || "").slice(0, 10) });
  $("days").textContent = dates.length ? dates.length + " days with a run, " + dates[0] + " to " + dates.at(-1) : "";
  if (day + run.created === shown) return run;
  shown = day + run.created;
  if (!run.created) return $("list").replaceChildren(el("p", "", run.note || "No run yet.")), run;
  const bar = el("div", "range tabs"), panel = el("div", "card");
  const views = TABS.map(([id, view]) => [id, view(run)]);  // each view: { label, body: [elements] }
  const open = (id) => {
    tab = id;
    bar.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.tab === id));
    panel.replaceChildren(...views.find(([v]) => v === id)[1].body);
    if (id === "graph") graph(graphDays);  // drawn once it is visible, so the chart gets its size
  };
  for (const [id, view] of views) {
    const b = el("button", "", view.label);
    b.dataset.tab = id;
    b.onclick = () => open(id);
    bar.append(b);
  }
  $("list").replaceChildren(...(run.error ? [failed(run)] : []), summary(run), bar, panel);
  open(tab);
  return run;
}

// The calendar: a day shows that day's run, Latest goes back to the newest one.
$("day").onchange = () => { day = $("day").value; load(); };
$("latest").onclick = () => { day = ""; load(); };

// "Run now": starts the model-news workflow (POST /api/sentiment/run), then checks every 10 s for up to 10 minutes
// until a newer run has been posted, and shows it (and the graph with it).
$("run").onclick = async () => {
  const status = (t) => ($("status").textContent = t);
  day = "";
  const before = (await (await fetch("/api/sentiment")).json()).created;
  const r = await fetch("/api/sentiment/run", { method: "POST", headers: { authorization: "Bearer " + $("token").value } });
  const res = await r.json();
  if (!r.ok) return status("Could not start: " + res.error);
  $("run").disabled = true;
  status("Started on GitHub, waiting for it to finish…");
  for (let i = 0; i < 60; i++) {
    await new Promise((done) => setTimeout(done, 10000));
    const run = await load();
    if (run.created && run.created !== before) {
      $("run").disabled = false;
      return status(run.error ? "Finished with an error (below)." : "Finished.");
    }
  }
  $("run").disabled = false;
  status("No new run after 10 minutes. Check the workflow runs on GitHub: " + res.runs);
};

// A failed run: the error from models/news_sentiment.py, and the workflow run with its full log.
function failed(run) {
  const c = el("div", "card err");
  c.append(el("h2", "", "Run failed"), el("p", "muted", "The tabs below show what was done before the error."), el("div", "pre", run.error),
    ...(run.run_url ? [newTabLink("Workflow run (full log)", run.run_url)] : []));
  return c;
}

// Chips at the top: when it ran, how many headlines, the average score and the resulting shift.
function summary(run) {
  const chips = el("div", "chips");
  for (const t of ["Run " + run.created, run.headlines.length + " headlines", (run.stories ? "Score " : "Average score ") + signed(run.score), "Forecast shift " + percent(run.shift)])
    chips.append(el("span", "chip", t));
  return chips;
}

// Tab: every headline as fetched, with its source, date and a link to the article.
function headlines(run) {
  const rows = run.headlines.map((h) => {
    const row = el("div", "row"), title = el("div", "", h.title);
    title.append(newTabLink((h.source || "") + " · " + (h.pubDate || ""), h.link));
    row.append(title);
    return row;
  });
  return { label: "Headlines (" + run.headlines.length + ")",
    body: [el("p", "muted", "The last two days of Swedish headlines from the Google News RSS search: " + run.query), ...rows] };
}

// Tab: the score parsed for each headline (red up, green down).
function scores(run) {
  if (run.stories) return storyScores(run);
  const rows = run.headlines.map((h) => {
    const row = el("div", "row");
    row.append(el("div", "", h.title), el("div", "score " + (h.score > 0 ? "up" : h.score < 0 ? "down" : ""), signed(h.score)));
    return row;
  });
  const count = run.headlines.filter((h) => typeof h.score === "number").length;
  return { label: "Scores (" + count + " of " + run.headlines.length + ")",
    body: [el("p", "muted", "The first {...} in the LLM's reply is read as JSON: a score per headline number, from -1 (price down) " +
      "to +1 (price up), 0 if unrelated. A headline the LLM skipped shows – and is left out of the average."), ...rows] };
}

// Tab (runs since stories): one row per story (headlines grouped by the script), with how many headlines it covers, the
// letter the LLM picked and the direction the script gave it (red up, green down). Above: the letters and the score.
function storyScores(run) {
  const relevant = run.stories.filter((s) => s.direction), up = relevant.filter((s) => s.direction > 0).length;
  const rows = run.stories.map((s) => {
    const row = el("div", "row"), title = el("div", "", s.title);
    title.append(el("span", "link", (s.headlines > 1 ? s.headlines + " headlines · " : "") +
      (s.category ? s.category + ": " + run.categories[s.category] : "no letter from the LLM, left out")));
    row.append(title, el("div", "score " + (s.direction > 0 ? "up" : s.direction < 0 ? "down" : ""), s.category ? signed(s.direction) : "–"));
    return row;
  });
  return { label: "Stories (" + run.stories.length + " from " + run.headlines.length + " headlines)",
    body: [el("p", "muted", "The script groups headlines about the same story, the LLM picks one letter per story, and the script gives " +
      "each letter its direction: A (more power) and D (less demand) push the price down (-1), B (less power) and C (more demand) " +
      "push it up (+1), E counts 0. Score = (stories up − stories down) / relevant stories = (" + up + " − " + (relevant.length - up) +
      ") / " + relevant.length + " = " + signed(run.score) + "."), ...rows] };
}

// Tabs: the prompt sent to the LLM in one call, and its raw reply.
function promptTab(run) {
  return { label: "Prompt", body: [run.prompt ? el("div", "pre", run.prompt) : el("p", "muted", "Not reached in this run.")] };
}
function replyTab(run) {
  return { label: "LLM reply", body: [run.reply ? el("div", "pre", run.reply) : el("p", "muted", "Not reached in this run.")] };
}

// Only the latest model, Chronos-2 V4, is compared in the Forecast shift tab: older runs without it (V3's) fall back to the
// model the run shifted. The other models (Chronos-2, naive baseline, XGBoost) are left out of it.
const LATEST_MODEL = "Chronos-2 V4";

// Tab: how the score became the shift, and every hour in Swedish time (SEK/kWh). Shown here only, not released.
// Each Chronos-2 model without and with the run's news shift (price + shift × |price|) next to the real price, hour by
// hour, with the change in error the news made: green where it brought the forecast closer to the real price, red where
// further away. Once real prices are in, a summary gives each model's MAE without and with news and a verdict.
function forecast(run) {
  const hours = run.forecast || [];
  const all = (run.models || [run.base_model]).filter(Boolean);
  const models = all.includes(LATEST_MODEL) ? [LATEST_MODEL] : all.filter((m) => m === run.base_model);
  const plain = (f, m) => f.models?.[m] ?? (m === run.base_model ? f.base : null);
  const news = (v) => v + run.shift * Math.abs(v);
  const err = (v, f) => Math.abs(v - f.actual);
  const good = (d) => (d < 0 ? "better" : d > 0 ? "worse" : "");
  const delta = (d, digits) => (d > 0 ? "+" : "") + d.toFixed(digits);
  const table = el("table"), head = el("tr");
  for (const h of ["Hour (SEK/kWh)", "Real price", ...models.flatMap((m) => [m, m + " + news", "Error change"])]) head.append(el("th", "", h));
  table.append(head);
  for (const f of hours) {
    const row = el("tr"), known = f.actual != null;
    const hour = new Date(f.time_utc).toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" });
    row.append(el("td", "", hour), el("td", "", known ? f.actual.toFixed(5) : "–"));
    for (const m of models) {
      const v = plain(f, m);
      if (v == null) { row.append(el("td", "", "–"), el("td", "", "–"), el("td", "", "–")); continue; }
      const d = known ? err(news(v), f) - err(v, f) : null;
      row.append(el("td", "", v.toFixed(5)), el("td", d == null ? "" : good(d), news(v).toFixed(5)),
        el("td", d == null ? "" : good(d), d == null ? "–" : delta(d, 5)));
    }
    table.append(row);
  }

  // Per model, over the hours with a real price and a forecast: MAE without and with news, and in how many hours it helped.
  const known = hours.filter((f) => f.actual != null);
  const stats = models.map((m) => {
    const k = known.filter((f) => plain(f, m) != null), n = k.length;
    const mae = (g) => k.reduce((s, f) => s + err(g(plain(f, m)), f), 0) / n;
    return n && { m, n, without: mae((v) => v), with: mae(news), helped: k.filter((f) => err(news(plain(f, m)), f) < err(plain(f, m), f)).length };
  }).filter(Boolean);
  const summary = el("table"), sh = el("tr");
  for (const h of ["Model", "MAE", "MAE with news", "Change", "Change %", "News helped", "Verdict"]) sh.append(el("th", "", h));
  summary.append(sh);
  for (const x of stats) {
    const row = el("tr"), change = x.with - x.without, cls = good(change);
    row.append(el("td", "", x.m), el("td", "", x.without.toFixed(4)), el("td", cls, x.with.toFixed(4)), el("td", cls, delta(change, 4)),
      el("td", cls, x.without ? delta((change / x.without) * 100, 1) + " %" : "–"), el("td", "", x.helped + " of " + x.n + " hours"),
      el("td", cls, change < 0 ? "Better with news" : change > 0 ? "Worse with news" : "No change"));
    summary.append(row);
  }
  const better = stats.filter((x) => x.with < x.without).length, worse = stats.filter((x) => x.with > x.without).length;
  const verdict = !stats.length ? el("p", "muted", "The real prices are added here as soon as they are published (around 13:00 the day before).") :
    el("p", better && !worse ? "better" : worse && !better ? "worse" : "", "Real price known for " + known.length + " of " + hours.length + " hours (SEK/kWh). " +
      stats.map((x) => "The news shift made " + x.m + (x.with < x.without ? " better: MAE " : x.with > x.without ? " worse: MAE " : " no better or worse: MAE ") +
        x.without.toFixed(4) + " → " + x.with.toFixed(4) + " (" + ((x.with - x.without) / x.without * 100 > 0 ? "+" : "") +
        ((x.with - x.without) / x.without * 100).toFixed(1) + " %), closer to the real price in " + x.helped + " of " + x.n + " hours.").join(" "));
  return { label: "Forecast shift (" + percent(run.shift) + ")",
    body: [el("p", "muted", (run.stories ? "Score " : "Average score ") + signed(run.score) + " × " + run.max_shift * 100 + " % = " + percent(run.shift) +
      ". Each hour of " + (models[0] || "the forecast") + ", our latest model, becomes price + shift × |price|. Shown here only and not released, so the chat and /mcp never see it. " +
      "Error change = |with news − real| − |without news − real|: green (negative) means the news brought the forecast closer to the real price, red further away."),
      ...(hours.length ? [verdict] : []), ...(stats.length ? [summary] : []),
      ...(run.run_url ? [newTabLink("Workflow run", run.run_url)] : []), ...(hours.length ? [table] : [])] };
}

// Tab: the graph. Its element is moved into the panel, so the chart and the picked range stay between tabs and days.
const GRAPH = $("graph");
GRAPH.remove();
function graphTab() {
  return { label: "Graph", body: [GRAPH] };
}

// Graph: the real price, the news sentiment forecast (GET /api/sentiment/forecasts), then every released model
// (GET /api/live, as on Live comparison), the model the sentiment shifts first. Plain models are dashed.
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const when = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" });
const COLORS = [css("--accent"), "#2a9d8f", "#e0a400", "#7a5cc7"];
let chart, graphDays = 7;
async function graph(days) {
  graphDays = days;
  GRAPH.querySelectorAll("[data-days]").forEach((b) => b.classList.toggle("on", +b.dataset.days === days));
  const [live, news] = await Promise.all([fetch("/api/live?days=" + days), fetch("/api/sentiment/forecasts?days=" + days)].map((r) => r.then((x) => x.json())));
  const hours = new Map(), at = (t) => hours.get(t) || hours.set(t, { time: t, actual: null, f: {} }).get(t);
  for (const r of live) {
    if (r.model === "News sentiment") continue;  // released by the first runs, before it stayed on this page only
    const h = at(r.time_utc);
    h.f[r.model] = r.forecast;
    if (r.actual != null) h.actual = r.actual;
  }
  for (const n of news) at(n.time_utc).f["News sentiment"] = n.shifted;
  const list = [...hours.values()].sort((a, b) => a.time.localeCompare(b.time));
  const bases = new Set(news.map((n) => n.base_model));
  const models = [...new Set(live.map((r) => r.model))].filter((m) => m !== "News sentiment")
    .sort((a, b) => bases.has(b) - bases.has(a) || a.localeCompare(b));
  chart?.destroy();
  $("graphNote").hidden = list.length > 0;
  $("graphNote").textContent = "No forecasts in this period yet.";
  if (!list.length) return;
  chart = new Chart($("chart"), {
    type: "line",
    data: { labels: list.map((h) => when(h.time)), datasets: [
      { label: "Real price", data: list.map((h) => h.actual), borderColor: css("--text"), backgroundColor: css("--text"), borderWidth: 2.5, stepped: true },
      { label: "News sentiment (" + ([...bases].join(", ") || "served forecast") + " shifted)", data: list.map((h) => h.f["News sentiment"] ?? null),
        borderColor: "#d9532b", backgroundColor: "#d9532b", borderWidth: 2.5 },
      ...models.map((m, i) => ({ label: m, data: list.map((h) => h.f[m] ?? null), borderColor: COLORS[i % COLORS.length],
        backgroundColor: COLORS[i % COLORS.length], borderDash: [5, 4] })),
    ] },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
      elements: { point: { radius: 0 }, line: { borderWidth: 1.5 } },
      plugins: { legend: { labels: { color: css("--muted") } } },
      scales: { x: { ticks: { color: css("--muted"), maxTicksLimit: 10 }, grid: { color: css("--line") } },
                y: { ticks: { color: css("--muted") }, grid: { color: css("--line") } } },
    },
  });
}
GRAPH.querySelectorAll("[data-days]").forEach((b) => (b.onclick = () => graph(+b.dataset.days)));

load();
</script>
</body>
</html>`;
