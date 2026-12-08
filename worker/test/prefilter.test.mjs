// Unit tests of the chat's semantic pre-filter (src/prefilter.js). Run with: cd worker && node --test test/
// Workers AI and D1 are mocked: the embeddings here are made-up vectors, so these tests check the logic (similarity,
// threshold and margin, guards, time references, templates, fallback to the LLM), not how well bge-m3 separates the
// questions. That is what scripts/calibrate.mjs measures with real embeddings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LLM_ANCHOR, MODEL, QueryCache, answerFromCommonQuestions, buildIndex, checkGuards, configFrom, cosine, currentHour, decide,
  detectLanguage, dot, embeddedTexts, extractTimeRefs, fnv1a, l2Normalize, normalizeQuery, polarityOf, prefilter, rankIntents,
  resolveTemplate, route, textsHash, timesAllowed, explain, guardChecks, routeCE, crossEncode, warmCrossEncoder, LINKS,
} from "../src/prefilter.js";
import { evaluate, sweep } from "../scripts/calibrate.mjs";

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const COMMON = read("../../pipeline/common_questions.json");
const CALIBRATION = read("./calibration.json").queries;
const INTENTS = Object.fromEntries(COMMON.questions.map((q) => [q.id, q]));
const ids = [...COMMON.questions.map((q) => q.id), LLM_ANCHOR];
const DIMS = ids.length + 4;

// Made-up embeddings: intent k points along axis k; `noise` mixes in the last axes so scores are below 1.
const axis = (k, noise = 0.3, j = 0) => { const v = new Array(DIMS).fill(0); v[k] = 1; v[ids.length + (j % 4)] = noise; return v; };
const fakeVectors = (common = COMMON) => ({
  model: MODEL, hash: textsHash(common), dims: DIMS,
  vectors: embeddedTexts(common).flatMap(([id, texts]) => texts.map((text, j) => ({ id, text, vector: axis(ids.indexOf(id), 0.3, j) }))),
});
const INDEX = buildIndex(COMMON, fakeVectors());
const CONFIG = { enabled: true, threshold: 0.8, margin: 0.03, timeoutMs: 300 };

// A vector with cosine `a` to intent i and `b` to intent j (both of their example axes have noise 0.3 on axis +0).
function between(i, j, wi, wj) { const v = new Array(DIMS).fill(0); v[ids.indexOf(i)] = wi; if (j) v[ids.indexOf(j)] = wj; return v; }

// 2026-11-19 19:30 UTC = 20:30 in Stockholm.
const NOW = Date.parse("2026-11-19T19:30:00Z");
const HOUR = "2026-11-19T19:00:00Z";
const ROWS = {
  charge_tonight: { answer: "stored text", hour: HOUR, data: JSON.stringify({
    from: "2026-11-19 20:00", to: "2026-11-20 07:00", charge_hours: 4, kind: "confirmed", mean: 0.5123, hours: 11,
    cheapest_windows: [{ hours: 3, start: "2026-11-20 02:00", end: "2026-11-20 05:00", mean: 0.3 },
      { hours: 4, start: "2026-11-20 01:00", end: "2026-11-20 05:00", mean: 0.3141 }] }) },
  cheapest_tomorrow: { answer: "stored", hour: HOUR, data: JSON.stringify({ date: "2026-11-20", kind: "confirmed and forecast",
    forecast_model: { model: "chronos2" }, mean: 0.61, hours: 24, cheapest_hours: [{ time: "2026-11-20 03:00", price: 0.2101, kind: "confirmed" }],
    cheapest_windows: [{ hours: 2, start: "2026-11-20 02:00", end: "2026-11-20 04:00", mean: 0.22 },
      { hours: 3, start: "2026-11-20 02:00", end: "2026-11-20 05:00", mean: 0.25 }] }) },
  most_expensive: { answer: "stored", hour: HOUR, data: JSON.stringify({ kind: "confirmed",
    most_expensive_hours: [{ time: "2026-11-20 08:00", price: 1.9, kind: "confirmed" }],
    days: [{ date: "2026-11-19", kind: "confirmed", max: { time: "2026-11-19 20:00", price: 1.2 },
      most_expensive_3h: { hours: 3, start: "2026-11-19 19:00", end: "2026-11-19 22:00", mean: 1.1 } },
    { date: "2026-11-20", kind: "confirmed", max: { time: "2026-11-20 08:00", price: 1.9 },
      most_expensive_3h: { hours: 3, start: "2026-11-20 07:00", end: "2026-11-20 10:00", mean: 1.7 } }] }) },
  news: { answer: "Some news.", hour: "2026-11-19T18:00:00Z", data: "{}" },  // an hour old
};
const loadAnswer = async (id) => ROWS[id] || null;
const loadLive = async () => ({ price: 0.8765 });
const ctx = (q, extra = {}) => ({ lang: detectLanguage(normalizeQuery(q)), timeRefs: extractTimeRefs(normalizeQuery(q)), now: NOW,
  loadAnswer, loadLive, ...extra });

// ---------- similarity ----------

test("normalizeQuery trims, lowercases, collapses whitespace and drops trailing punctuation", () => {
  assert.equal(normalizeQuery("  When  should I\tcharge my car TONIGHT?? "), "when should i charge my car tonight");
  assert.equal(normalizeQuery("När är elen billigast IMORGON?"), "när är elen billigast imorgon");
  assert.equal(normalizeQuery(null), "");
});

test("l2Normalize gives unit vectors and rejects zero vectors", () => {
  const v = l2Normalize([3, 4]);
  assert.deepEqual([...v].map((x) => +x.toFixed(6)), [0.6, 0.8]);
  assert.ok(Math.abs(dot(v, v) - 1) < 1e-6);
  assert.equal(l2Normalize([0, 0]), null);
  assert.equal(l2Normalize([NaN, 1]), null);
});

test("cosine similarity is the dot product of normalized vectors", () => {
  assert.ok(Math.abs(cosine([1, 2, 3], [2, 4, 6]) - 1) < 1e-6);
  assert.ok(Math.abs(cosine([1, 0], [0, 5])) < 1e-9);
  assert.ok(Math.abs(cosine([1, 0], [-1, 0]) + 1) < 1e-6);
  assert.ok(Math.abs(cosine([1, 1], [1, 0]) - Math.SQRT1_2) < 1e-6);
});

test("rankIntents takes the best score per intent, best first", () => {
  const ranked = rankIntents(l2Normalize(axis(ids.indexOf("charge_tonight"), 0.3, 1)), INDEX);
  assert.equal(ranked[0].id, "charge_tonight");
  assert.ok(Math.abs(ranked[0].score - 1) < 1e-6);   // identical to one of its examples
  assert.equal(new Set(ranked.map((r) => r.id)).size, ranked.length);
  assert.equal(ranked.length, ids.length);
  for (let i = 1; i < ranked.length; i++) assert.ok(ranked[i - 1].score >= ranked[i].score);
});

test("scoring stays far below the 10 ms CPU limit", () => {
  const big = { ok: true, vectors: Array.from({ length: 200 }, (_, i) => ({ id: "i" + (i % 12), v: l2Normalize(Array.from({ length: 1024 }, () => Math.random() - 0.5)) })) };
  const q = l2Normalize(Array.from({ length: 1024 }, () => Math.random() - 0.5));
  rankIntents(q, big);
  const t = performance.now();
  for (let i = 0; i < 20; i++) rankIntents(q, big);
  const ms = (performance.now() - t) / 20;
  assert.ok(ms < 3, `rankIntents took ${ms.toFixed(2)} ms for 200 vectors of 1024 dims`);
});

// ---------- threshold and margin ----------

test("decide: the threshold is inclusive", () => {
  assert.equal(decide([{ id: "a", score: 0.8 }, { id: "b", score: 0.5 }], CONFIG).intent, "a");
  assert.equal(decide([{ id: "a", score: 0.7999 }, { id: "b", score: 0.5 }], CONFIG).reason, "below_threshold");
});

test("decide: the margin to the second-best intent is inclusive", () => {
  assert.equal(decide([{ id: "a", score: 0.9 }, { id: "b", score: 0.87 }], { threshold: 0.8, margin: 0.03 - 1e-9 }).intent, "a");
  assert.equal(decide([{ id: "a", score: 0.9 }, { id: "b", score: 0.88 }], CONFIG).reason, "margin");
  assert.equal(decide([{ id: "a", score: 0.9 }], CONFIG).intent, "a");
  assert.equal(decide([], CONFIG).reason, "no_intents");
});

test("configFrom reads the env vars and falls back to the defaults", () => {
  const ce = { ce: false, ceUrl: "", budgetMs: 800, ceCut: 0.7, ceEntail: 0.95, ceContra: 0.8, ceWarmMs: 120000 };
  assert.deepEqual(configFrom({}), { enabled: true, threshold: 0.7, margin: 0.03, timeoutMs: 300, ...ce });
  const c = configFrom({ SIMILARITY_THRESHOLD: "0.86", MARGIN: "0.05", PREFILTER_TIMEOUT_MS: "250", PREFILTER: "off" });
  assert.deepEqual(c, { enabled: false, threshold: 0.86, margin: 0.05, timeoutMs: 250, ...ce });
  // The cross-encoder needs both its address and its key; the key never enters the config.
  assert.equal(configFrom({ CE_URL: "https://ce.example/" }).ce, false);
  const on = configFrom({ CE_URL: "https://ce.example/", CE_KEY: "k", PREFILTER_BUDGET_MS: "600" });
  assert.deepEqual([on.ce, on.ceUrl, on.budgetMs], [true, "https://ce.example", 600]);
  assert.ok(!Object.values(on).includes("k"));
  assert.equal(configFrom({ SIMILARITY_THRESHOLD: "high", MARGIN: "-1" }).threshold, 0.7);
  assert.equal(configFrom({ MARGIN: "-1" }).margin, 0.03);
});

// ---------- time references ----------

test("extractTimeRefs finds tonight, tomorrow, now and today in English and Swedish", () => {
  const refs = (q) => [...extractTimeRefs(normalizeQuery(q))].sort().join("+");
  assert.equal(refs("When should I charge my car tonight?"), "tonight");
  assert.equal(refs("När ska jag ladda bilen ikväll?"), "tonight");
  assert.equal(refs("När ska jag ladda bilen i kväll?"), "tonight");
  assert.equal(refs("Vilka timmar inatt?"), "tonight");
  assert.equal(refs("När är elen billigast imorgon?"), "tomorrow");
  assert.equal(refs("När är elen billigast i morgon?"), "tomorrow");
  assert.equal(refs("Vad kostar elen nu?"), "now");
  assert.equal(refs("Vad kostar elen just nu?"), "now");
  assert.equal(refs("What does electricity cost right now?"), "now");
  assert.equal(refs("Ladda ikväll eller imorgon?"), "tomorrow+tonight");
  assert.equal(refs("What is the price today?"), "today");
  assert.equal(refs("What is the price?"), "");
});

test("extractTimeRefs marks times no answer covers as other", () => {
  for (const q of ["the day after tomorrow", "i övermorgon", "yesterday", "igår", "on Saturday", "på lördag", "next week",
    "tomorrow morning", "imorgon bitti", "this morning"])
    assert.ok(extractTimeRefs(normalizeQuery(q)).has("other"), q);
  assert.ok(!extractTimeRefs("i know it snows now").has("other"));
  assert.deepEqual([...extractTimeRefs("i know it snows")], []);   // "now" inside other words is not "now"
});

test("timesAllowed matches the exact set of references", () => {
  assert.ok(timesAllowed(new Set(), ["", "tonight"]));
  assert.ok(timesAllowed(new Set(["tonight"]), ["", "tonight"]));
  assert.ok(!timesAllowed(new Set(["tomorrow"]), ["", "tonight"]));
  assert.ok(timesAllowed(new Set(["tomorrow", "tonight"]), ["tonight+tomorrow"]));
  assert.ok(!timesAllowed(new Set(["tonight"]), ["tonight+tomorrow"]));
  assert.ok(!timesAllowed(new Set(["other"]), ["", "tonight"]));
  assert.ok(!timesAllowed(new Set(), ["tomorrow"]));
});

// ---------- keyword guards ----------

test("polarity: cheapest vs most expensive, in English and Swedish", () => {
  assert.equal(polarityOf(normalizeQuery("When is electricity cheapest tomorrow?")), "cheap");
  assert.equal(polarityOf(normalizeQuery("När är elen billigast?")), "cheap");
  assert.equal(polarityOf(normalizeQuery("When is electricity most expensive tonight?")), "expensive");
  assert.equal(polarityOf(normalizeQuery("När är elen dyrast?")), "expensive");
  assert.equal(polarityOf(normalizeQuery("When is it least expensive?")), "cheap");
  assert.equal(polarityOf(normalizeQuery("When should I charge my car tonight?")), null);
  assert.equal(polarityOf(normalizeQuery("cheapest and most expensive hours")), "both");
});

test("guards: opposite meaning is refused", () => {
  const q = (s) => normalizeQuery(s);
  assert.equal(checkGuards(q("When is electricity most expensive tonight?"), INTENTS.charge_tonight), "guard:polarity");
  assert.equal(checkGuards(q("Vilka timmar ikväll är dyrast?"), INTENTS.charge_tonight), "guard:polarity");
  assert.equal(checkGuards(q("When is electricity cheapest?"), INTENTS.most_expensive), "guard:polarity");
  assert.equal(checkGuards(q("När är elen billigast?"), INTENTS.most_expensive), "guard:polarity");
  assert.equal(checkGuards(q("What is the cheapest price right now?"), INTENTS.price_now), "guard:polarity");
  assert.equal(checkGuards(q("How expensive is electricity right now?"), INTENTS.price_now), null);
});

test("guards: negations are refused", () => {
  for (const s of ["When should I not charge my car tonight?", "When shouldn't I charge my car tonight?", "When don't I charge the car tonight?",
    "När ska jag inte ladda bilen ikväll?", "Should I avoid charging my car tonight?", "När ska jag undvika att ladda bilen ikväll?"])
    assert.equal(checkGuards(normalizeQuery(s), INTENTS.charge_tonight), "guard:negation", s);
});

test("guards: numbers, follow-ups, why and other times are refused", () => {
  const g = (s, id) => checkGuards(normalizeQuery(s), INTENTS[id]);
  assert.equal(g("Which 6 hours tonight are cheapest for charging?", "charge_tonight"), "guard:number");
  assert.equal(g("Which three hours tonight are best to charge?", "charge_tonight"), "guard:number");
  assert.equal(g("Price forecast for the next 24 hours?", "forecast_24h"), null);
  assert.equal(g("Price forecast for the next 48 hours?", "forecast_24h"), "guard:number");
  assert.equal(g("What does electricity cost in SE3 right now?", "price_now"), null);
  assert.equal(g("And what about tomorrow?", "cheapest_tomorrow"), "guard:follow_up");
  assert.equal(g("Och imorgon?", "cheapest_tomorrow"), "guard:follow_up");
  assert.equal(g("Varför är elen så dyr just nu?", "price_now"), "guard:why");
  assert.equal(g("When should I charge my car on Saturday?", "charge_tonight"), "guard:time");
  assert.equal(g("When should I charge my car tomorrow?", "charge_tonight"), "guard:time");
  assert.equal(g("When is electricity most expensive tonight?", "most_expensive"), "guard:time");
});

test("the spec examples: same intent for both charge questions, the expensive one is refused", () => {
  const a = normalizeQuery("When should I charge my car tonight?");
  const b = normalizeQuery("I want to charge my car tonight but what time window is the cheapest?");
  const c = normalizeQuery("When is electricity most expensive tonight?");
  assert.equal(checkGuards(a, INTENTS.charge_tonight), null);
  assert.equal(checkGuards(b, INTENTS.charge_tonight), null);
  assert.notEqual(checkGuards(c, INTENTS.charge_tonight), null);
  // Even if the embedding scored it as charge_tonight, route() sends it to the LLM.
  assert.equal(route(c, [{ id: "charge_tonight", score: 0.95 }, { id: "news", score: 0.2 }], INDEX, CONFIG).intent, null);
  assert.equal(route(b, [{ id: "charge_tonight", score: 0.9 }, { id: "news", score: 0.2 }], INDEX, CONFIG).intent, "charge_tonight");
});

test("route sends skipped questions, llm_anchors and languages without a template to the LLM", () => {
  const r = (s, id) => route(normalizeQuery(s), [{ id, score: 0.99 }, { id: "news", score: 0.1 }], INDEX, CONFIG).reason;
  assert.equal(r("Which bidding zone is the cheapest in Sweden?", "cheapest_zone"), "skipped_intent");
  assert.equal(r("When is electricity cheapest today?", LLM_ANCHOR), "llm_anchor");
  assert.equal(r("Finns det några nyheter om elpriset?", "news"), "no_template_sv");
  assert.equal(r("Is there any news about electricity prices?", "news"), "match");
});

// ---------- templates ----------

test("charge_tonight is filled from this hour's stored answer, in English and Swedish", async () => {
  const en = await resolveTemplate(INTENTS.charge_tonight, ctx("When should I charge my car tonight?"));
  assert.equal(en.text, "Tonight the cheapest 4 hours to charge are **01:00-05:00** (starting 2026-11-20 01:00), averaging **0.3141 SEK/kWh**, " +
    "against 0.5123 on average between 20:00 and 07:00.\n\n*These are confirmed spot prices.*");
  const sv = await resolveTemplate(INTENTS.charge_tonight, ctx("När ska jag ladda bilen ikväll?"));
  assert.match(sv.text, /^Ikväll är de billigaste 4 timmarna att ladda \*\*01:00-05:00\*\* .*\n\n\*Det är bekräftade spotpriser\.\*$/);
});

test("price_now uses the live price of the current hour", async () => {
  const r = await resolveTemplate(INTENTS.price_now, ctx("What does electricity cost right now?"));
  assert.equal(r.text, "Right now (20:00-21:00) electricity costs **0.8765 SEK/kWh**, the confirmed SE3 spot price excl. VAT and fees.");
  assert.equal((await resolveTemplate(INTENTS.price_now, ctx("Vad kostar elen nu?", { loadLive: async () => null }))).reason, "no_live_price");
});

test("cheapest_tomorrow says when prices are forecast", async () => {
  const r = await resolveTemplate(INTENTS.cheapest_tomorrow, ctx("When is electricity cheapest tomorrow?"));
  assert.equal(r.text, "Tomorrow (2026-11-20) electricity is cheapest at **03:00-04:00**, **0.2101 SEK/kWh** (day average 0.61). " +
    "The cheapest 3-hour block is **02:00-05:00**, averaging 0.25 SEK/kWh.\n\n*Hours after the last confirmed price are forecast by chronos2, " +
    "model estimates and not market prices.*");
});

test("most_expensive follows the time reference of the question", async () => {
  const ahead = await resolveTemplate(INTENTS.most_expensive, ctx("When is electricity most expensive?"));
  assert.match(ahead.text, /^The most expensive hour ahead is \*\*2026-11-20 08:00\*\* at \*\*1.9 SEK\/kWh\*\*, and the priciest 3 hours are \*\*2026-11-20 07:00-10:00/);
  const today = await resolveTemplate(INTENTS.most_expensive, ctx("When is electricity most expensive today?"));
  assert.match(today.text, /^The most expensive hour today \(2026-11-19\) is \*\*20:00-21:00\*\* at \*\*1.2 SEK\/kWh\*\*, and the priciest 3 hours are \*\*19:00-22:00/);
  const sv = await resolveTemplate(INTENTS.most_expensive, ctx("När är elen dyrast imorgon?"));
  assert.match(sv.text, /^Den dyraste timmen imorgon \(2026-11-20\) är \*\*08:00-09:00\*\*, \*\*1.9 kr\/kWh\*\*/);
});

test("a stored answer from an earlier hour is never served", async () => {
  assert.equal((await resolveTemplate(INTENTS.news, ctx("Any news affecting energy prices?"))).reason, "stale_answer");
  assert.equal((await resolveTemplate(INTENTS.charge_tonight, ctx("When should I charge my car tonight?", { now: NOW + 36e5 }))).reason, "stale_answer");
  assert.equal((await resolveTemplate(INTENTS.forecast_24h, ctx("Price forecast for the next 24 hours?"))).reason, "no_stored_answer");
});

test("a placeholder that can't be filled sends the question to the LLM", async () => {
  const empty = { answer: "x", hour: HOUR, data: JSON.stringify({ date: "2026-11-20", hours: 0 }) };
  const r = await resolveTemplate(INTENTS.cheapest_tomorrow, ctx("When is electricity cheapest tomorrow?", { loadAnswer: async () => empty }));
  assert.match(r.reason, /^unresolved:/);
});

test("every template uses known placeholders and every answered question has an English template", async () => {
  for (const q of COMMON.questions.filter((q) => !q.skip)) {
    assert.ok(q.templates?.en, q.id);
    for (const t of Object.values(q.templates))
      for (const [, n] of t.matchAll(/\{(\w+)\}/g)) assert.ok((await import("../src/prefilter.js")).PLACEHOLDERS.includes(n), `${q.id}: {${n}}`);
  }
});

// ---------- the data ----------

test("every question has English and Swedish examples, and its examples pass its own guards", () => {
  for (const q of COMMON.questions) {
    const langs = new Set((q.examples || []).map((e) => detectLanguage(normalizeQuery(e))));
    assert.ok(langs.has("en") && langs.has("sv"), q.id);
    if (q.skip) continue;
    assert.ok(["cheap", "expensive", "neutral"].includes(q.polarity), q.id);
    for (const e of [q.question, ...q.examples]) {
      const d = route(normalizeQuery(e), INDEX.seeds.get(normalizeQuery(e)), INDEX, CONFIG);
      assert.ok(d.intent === q.id || d.reason === "no_template_sv", `${q.id}: "${e}" -> ${d.reason}`);
    }
  }
});

test("the calibration set has 50+ labelled questions, with the spec examples and none of the example phrasings", () => {
  assert.ok(CALIBRATION.length >= 50);
  const labels = new Set([...COMMON.questions.filter((q) => !q.skip).map((q) => q.id), "none"]);
  for (const c of CALIBRATION) assert.ok(labels.has(c.intent), c.query);
  const find = (s) => CALIBRATION.find((c) => c.query === s)?.intent;
  assert.equal(find("When should I charge my car tonight?"), "charge_tonight");
  assert.equal(find("I want to charge my car tonight but what time window is the cheapest?"), "charge_tonight");
  assert.equal(find("When is electricity most expensive tonight?"), "none");
  const examples = new Set([...COMMON.questions.flatMap((q) => q.examples || []), ...COMMON.llm_anchors].map(normalizeQuery));
  for (const c of CALIBRATION) assert.ok(!examples.has(normalizeQuery(c.query)), `calibration question is an example: ${c.query}`);
  assert.ok(CALIBRATION.some((c) => detectLanguage(normalizeQuery(c.query)) === "sv"));
  assert.ok(CALIBRATION.filter((c) => c.intent === "none").length >= 15);
});

test("the vectors hash is the same as in pipeline/embed_intents.py", () => {
  assert.equal(fnv1a("När är elen billigast? ⚡"), "eb989982");   // python: fnv1a("När är elen billigast? ⚡")
  assert.equal(fnv1a(""), "811c9dc5");
});

test("buildIndex refuses missing, outdated and other-model vectors", () => {
  assert.equal(buildIndex(COMMON, { model: MODEL, hash: null, vectors: [] }).reason, "not_built");
  assert.equal(buildIndex(COMMON, { ...fakeVectors(), hash: "00000000" }).reason, "outdated");
  assert.equal(buildIndex(COMMON, { ...fakeVectors(), model: "@cf/baai/bge-base-en-v1.5" }).reason, "other_model");
  const bad = fakeVectors();
  bad.vectors[3] = { ...bad.vectors[3], vector: [1, 2] };
  assert.equal(buildIndex(COMMON, bad).reason, "bad_vector");
  assert.ok(INDEX.ok);
});

// ---------- the whole pre-filter and the LLM fallback ----------

const deps = (extra = {}) => ({ index: INDEX, cache: new QueryCache(INDEX.seeds), config: CONFIG, now: NOW, loadAnswer, loadLive,
  embed: async () => between("charge_tonight", "charge_tonight_or_tomorrow", 1, 0.2), ...extra });

test("a close paraphrase is answered at once (semantic), then from the cache", async () => {
  let calls = 0;
  const d = deps({ embed: async () => { calls++; return between("charge_tonight", "charge_tonight_or_tomorrow", 1, 0.2); } });
  const q = "I want to charge my car tonight but what time window is the cheapest?";
  const first = await prefilter(q, d);
  assert.equal(first.path, "semantic");
  assert.equal(first.intent, "charge_tonight");
  assert.match(first.text, /^Tonight the cheapest 4 hours/);
  const again = await prefilter("  i want to charge my car tonight but what time window is the CHEAPEST ", d);
  assert.equal(again.path, "cache");
  assert.equal(calls, 1);
});

test("an example phrasing is an exact-match hit without embedding", async () => {
  const r = await prefilter("När ska jag ladda bilen ikväll?", deps({ embed: async () => { throw new Error("must not embed"); } }));
  assert.equal(r.path, "cache");
  assert.match(r.text, /^Ikväll/);
});

test("LLM fallback: embedding error, timeout, no AI binding, bad vector", async () => {
  const q = "Best hours to charge the car this evening?";
  assert.equal((await prefilter(q, deps({ embed: async () => { throw new Error("AI down"); } }))).reason, "error:AI down");
  const slow = await prefilter(q, deps({ config: { ...CONFIG, timeoutMs: 20 }, embed: () => new Promise((r) => setTimeout(() => r(axis(0)), 200)) }));
  assert.equal(slow.path, "llm");
  assert.equal(slow.reason, "timeout");
  assert.ok(slow.ms < 150);
  assert.equal((await prefilter(q, deps({ embed: async () => undefined }))).reason, "bad_embedding");
  assert.equal((await prefilter(q, deps({ embed: async () => [1, 2, 3] }))).reason, "bad_embedding");
});

test("LLM fallback: below the threshold, too small a margin, guards, stale data, switched off", async () => {
  const q = "Best hours to charge the car this evening?";
  const low = await prefilter(q, deps({ embed: async () => between("charge_tonight", "news", 0.6, 0.55) }));
  assert.equal(low.reason, "below_threshold");
  assert.equal(low.best_intent, "charge_tonight");
  const close = await prefilter(q, deps({ config: { ...CONFIG, threshold: 0.5 }, embed: async () => between("charge_tonight", "charge_tonight_or_tomorrow", 1, 0.97) }));
  assert.equal(close.reason, "margin");
  assert.equal((await prefilter("When is electricity most expensive tonight?", deps())).reason, "guard:polarity");
  assert.equal((await prefilter(q, deps({ now: NOW + 2 * 36e5 }))).reason, "stale_answer");
  assert.equal((await prefilter(q, deps({ config: { ...CONFIG, enabled: false } }))).reason, "disabled");
  assert.equal((await prefilter(q, deps({ index: buildIndex(COMMON, null) }))).reason, "index_not_built");
  assert.equal((await prefilter(q, deps({ loadAnswer: async () => { throw new Error("D1 down"); } }))).reason, "error:D1 down");
});

test("every request is logged with query, best and second intent, scores and path", async () => {
  const lines = [];
  await prefilter("Best hours to charge the car this evening?", deps({ log: (e) => lines.push(e) }));
  await prefilter("Tell me a joke please", deps({ embed: async () => between("news", null, 0.1, 0), log: (e) => lines.push(e) }));
  assert.equal(lines.length, 2);
  for (const l of lines) for (const k of ["query", "best_intent", "best_score", "second_intent", "second_score", "path", "reason", "ms"]) assert.ok(k in l, k);
  assert.equal(lines[0].path, "semantic");
  assert.equal(lines[1].path, "llm");
});

test("answerFromCommonQuestions (the Worker entry) returns no text whenever the LLM should answer, with the reason", async () => {
  const vectors = fakeVectors();
  const db = (rows, live) => ({ prepare: (sql) => ({ bind: (arg) => ({ first: async () => (/common_answers/.test(sql) ? rows[arg] ?? null : live) }) }) });
  const quiet = console.log;
  console.log = () => {};
  try {
    const ok = { AI: { run: async () => ({ data: [between("charge_tonight", null, 1, 0)] }) }, DB: db(ROWS, { price: 0.5 }) };
    const hit = await answerFromCommonQuestions(ok, "Best time to charge the car this evening, any idea?", COMMON, vectors, NOW);
    assert.equal(hit.intent, "charge_tonight");
    assert.equal(hit.path, "semantic");
    assert.equal(hit.question, "When should I charge my car tonight?");
    assert.equal(hit.threshold, 0.7);
    assert.match(hit.text, /^Tonight/);
    const llm = async (...a) => { const r = await answerFromCommonQuestions(...a); assert.equal(r.path, "llm"); assert.equal(r.text ?? null, null); return r.reason; };
    // Failures: no AI binding, AI throws, AI hangs (300 ms timeout), D1 throws, no match.
    assert.equal(await llm({ DB: db(ROWS, null) }, "Best hours for charging the car this evening?", COMMON, vectors, NOW), "error:no AI binding");
    assert.equal(await llm({ ...ok, AI: { run: async () => { throw new Error("x"); } } }, "Good hours to charge my car this evening?", COMMON, vectors, NOW), "error:x");
    const t = Date.now();
    assert.equal(await llm({ ...ok, AI: { run: () => new Promise(() => {}) } }, "Good hours for charging this evening?", COMMON, vectors, NOW), "timeout");
    assert.ok(Date.now() - t < 1000);
    assert.equal(await llm({ ...ok, DB: { prepare: () => { throw new Error("D1"); } } }, "Which evening hours suit car charging?", COMMON, vectors, NOW), "error:D1");
    assert.equal(await llm({ ...ok, AI: { run: async () => ({ data: [Array.from({ length: DIMS }, (_, i) => (i === DIMS - 1 ? 1 : 0))] }) } }, "What is the meaning of life?", COMMON, vectors, NOW), "below_threshold");
    assert.equal(await llm({ ...ok, DB: db({ ...ROWS, charge_tonight: { ...ROWS.charge_tonight, hour: "2026-11-19T18:00:00Z" } }, null) }, "Best time to charge the car this evening, any tips?", COMMON, vectors, NOW), "stale_answer");
  } finally {
    console.log = quiet;
  }
});

test("explain (MCP Layer page) runs the chat's steps and shows every guard", async () => {
  const vectors = fakeVectors();
  const db = { prepare: (sql) => ({ bind: (arg) => ({ first: async () => (/common_answers/.test(sql) ? ROWS[arg] ?? null : null) }) }) };
  const env = { DB: db, AI: { run: async () => ({ data: [between("charge_tonight", null, 1, 0)] }) } };
  const info = await explain(env, null, COMMON, vectors, NOW);
  assert.equal(info.trace, undefined);
  assert.equal(info.config.threshold, 0.7);
  assert.equal(info.questions.length, COMMON.questions.length);
  const hit = (await explain(env, "Best time to charge the car this evening, any idea?", COMMON, vectors, NOW)).trace;
  assert.equal(hit.path, "semantic");
  assert.equal(hit.intent, "charge_tonight");
  assert.match(hit.answer, /^Tonight/);
  assert.equal(hit.scores.length, ids.length);
  assert.deepEqual(hit.guards.map((g) => g.ok), [true, true, true, true, true, true]);
  const no = (await explain(env, "When is electricity most expensive tonight?", COMMON, vectors, NOW)).trace;
  assert.equal(no.path, "llm");
  assert.equal(no.reason, "guard:polarity");
  assert.equal(no.guards.find((g) => g.name === "polarity").ok, false);
  assert.equal((await explain({ DB: db }, "Best hours for charging tonight?", COMMON, vectors, NOW)).trace.reason, "error:no AI binding");
  assert.equal(guardChecks(normalizeQuery("When should I not charge tonight?"), INTENTS.charge_tonight)[0].ok, false);
});

// ---------- calibration ----------

test("calibration: evaluate counts correct, wrong, missed and correct-LLM, and sweep never recommends a wrong answer", () => {
  const items = [
    { query: "Best hours to charge the car this evening?", intent: "charge_tonight", ranked: [{ id: "charge_tonight", score: 0.9 }, { id: "news", score: 0.5 }] },
    { query: "Good time to charge my car this evening?", intent: "charge_tonight", ranked: [{ id: "charge_tonight", score: 0.78 }, { id: "news", score: 0.5 }] },
    { query: "Is there any news about the power grid?", intent: "none", ranked: [{ id: "news", score: 0.84 }, { id: "charge_tonight", score: 0.3 }] },
    { query: "Tell me a joke please", intent: "none", ranked: [{ id: "news", score: 0.4 }, { id: "charge_tonight", score: 0.3 }] },
  ];
  const r = evaluate(items, INDEX, { threshold: 0.8, margin: 0.03 });
  assert.deepEqual([r.correct, r.wrong, r.missed, r.llm], [1, 1, 1, 1]);
  const { best } = sweep(items, INDEX);
  assert.equal(best.wrong, 0);
  assert.ok(best.threshold > 0.84 || best.correct === 0);
});

// ---------- cross-encoder (CE) ----------

const CE = configFrom({ CE_URL: "https://ce.example", CE_KEY: "k" });
const ceRoute = (q, ranked, scores) => {
  const calls = [];
  // scores: the {e, c} of the matched example, or an Error.
  const check = async (question, texts) => { calls.push(texts); if (scores instanceof Error) throw scores; return [scores]; };
  return routeCE(q, normalizeQuery(q), ranked, INDEX, CE, check).then((d) => ({ ...d, calls }));
};
const ranks = (pairs) => pairs.map(([id, score]) => ({ id, score, text: id === LLM_ANCHOR ? "anchor" : INTENTS[id].question }));

test("every link points from a common question to an existing opposite one", () => {
  for (const [from, to] of Object.entries(LINKS)) {
    assert.ok(INTENTS[from], from);
    assert.ok(INTENTS[to] && !INTENTS[to].skip, `${from} -> ${to}`);
  }
});

test("routeCE: one call; entailed is answered, a contradiction goes straight to the opposite, anything else to the LLM", async () => {
  const r = ranks([["charge_tonight", 0.85], ["most_expensive_tonight", 0.6], [LLM_ANCHOR, 0.3]]);
  // Same meaning: answered; the cross-encoder read only the matched example.
  let d = await ceRoute("Best time to charge the car this evening?", r, { e: 0.97, c: 0.01 });
  assert.deepEqual([d.intent, d.reason, d.link], ["charge_tonight", "match", false]);
  assert.deepEqual(d.calls, [[INTENTS.charge_tonight.question]]);
  assert.deepEqual(d.ce.intents, ["charge_tonight"]);
  // Opposite meaning: straight to the fixed opposite, with the same single call.
  d = await ceRoute("When should I not charge my car tonight?", r, { e: 0.01, c: 0.95 });
  assert.deepEqual([d.intent, d.reason, d.link, d.calls.length], ["most_expensive_tonight", "link", true, 1]);
  // Unsure: the LLM.
  d = await ceRoute("Best time to charge the car this evening?", r, { e: 0.6, c: 0.3 });
  assert.deepEqual([d.intent, d.reason], [null, "ce_not_entailed"]);
  // A contradiction without an opposite in LINKS: the LLM.
  d = await ceRoute("When should I not use the price API?", ranks([["price_now", 0.85], [LLM_ANCHOR, 0.3]]), { e: 0, c: 0.95 });
  assert.deepEqual([d.intent, d.reason], [null, "ce_contradiction_no_link"]);
  // The opposite must pass its time guard: tomorrow night, a weekday or a special day is not "tonight".
  for (const q of ["When should I not charge my car tomorrow night?", "When should I not charge my car on Saturday?",
    "When is electricity cheapest at Easter?", "When should I not charge my car on Christmas Eve?", "Worst time to charge my car this Christmas?"]) {
    d = await ceRoute(q, r, { e: 0.01, c: 0.95 });
    assert.deepEqual([d.intent, d.reason], [null, "link_guard:time"], q);
  }
  d = await ceRoute("Which 6 hours tonight should I avoid charging?", r, { e: 0.01, c: 0.95 });
  assert.deepEqual([d.intent, d.reason], [null, "link_guard:number"]);
});

test("the special-day words make the time guard refuse, also for ordinary answers", () => {
  for (const q of ["When is power cheapest at Easter?", "Är elen billig i påsk?", "Cheapest hours on Christmas Eve?",
    "Vad kostar elen på nyårsafton?", "When is power cheapest in summer?", "Är elen dyr på söndagar?", "När är elen billigast i juli?",
    "When should I charge my car early tomorrow?"])
    assert.ok(extractTimeRefs(normalizeQuery(q)).has("other"), q);
  for (const q of ["Will prices fall tomorrow?", "May I charge tonight?", "When should I charge my car tonight?"])
    assert.ok(!extractTimeRefs(normalizeQuery(q)).has("other"), q);
});

test("routeCE: the CE is skipped for exact matches, the LLM anchor and low scores, and its failures go to the LLM", async () => {
  let d = await ceRoute("When should I charge my car tonight?", ranks([["charge_tonight", 1], [LLM_ANCHOR, 0.3]]), new Error("unused"));
  assert.deepEqual([d.intent, d.calls.length], ["charge_tonight", 0]);
  d = await ceRoute("Best time to charge the car this evening?", ranks([["charge_tonight", 0.8], [LLM_ANCHOR, 0.8]]), new Error("unused"));
  assert.deepEqual([d.reason, d.calls.length], ["llm_anchor", 0]);
  d = await ceRoute("Best time to charge the car this evening?", ranks([["charge_tonight", 0.69], [LLM_ANCHOR, 0.3]]), new Error("unused"));
  assert.deepEqual([d.reason, d.calls.length], ["below_threshold", 0]);
  for (const reason of ["ce_timeout", "ce_http_503"]) {
    d = await ceRoute("Best time to charge the car this evening?", ranks([["charge_tonight", 0.85], [LLM_ANCHOR, 0.3]]), new Error(reason));
    assert.deepEqual([d.intent, d.reason], [null, reason]);
  }
  d = await ceRoute("Best time to charge the car this evening?", ranks([["charge_tonight", 0.85], [LLM_ANCHOR, 0.3]]), new TypeError("boom"));
  assert.equal(d.reason, "ce_error");
});

test("routeCE: the call gets what is left of the pre-filter's budget, and none is made when nothing is left", async () => {
  const q = "When should I not charge my car tonight?", norm = normalizeQuery(q);
  const r = ranks([["charge_tonight", 0.85], [LLM_ANCHOR, 0.3]]);
  const given = [];
  const check = async (question, texts, left) => { given.push(left); return [{ e: 0, c: 0.95 }]; };
  let d = await routeCE(q, norm, r, INDEX, CE, check, Date.now() + 500);
  assert.equal(d.intent, "most_expensive_tonight");
  assert.ok(given[0] <= 500 && given[0] > 450, String(given[0]));
  d = await routeCE(q, norm, r, INDEX, CE, check, Date.now() - 1);
  assert.deepEqual([d.reason, given.length], ["ce_timeout", 1]);
});

test("crossEncode sends the key in a header and turns every failure into a ce_ reason", async () => {
  let sent;
  const reply = (status, body) => async (url, init) => { sent = { url, init }; return { ok: status === 200, status, json: async () => body }; };
  const ok = await crossEncode(CE, "k", "q", ["a", "b"], 500, reply(200, { scores: [{ e: 0.9, c: 0.1 }, { e: 0.2, c: 0.7 }], ms: 5 }));
  assert.deepEqual(ok, [{ e: 0.9, c: 0.1 }, { e: 0.2, c: 0.7 }]);
  assert.equal(sent.url, "https://ce.example/check");
  assert.equal(sent.init.headers["x-api-key"], "k");
  assert.deepEqual(JSON.parse(sent.init.body), { question: "q", texts: ["a", "b"] });
  const fails = (p) => p.then(() => assert.fail("should throw"), (e) => e.message);
  assert.equal(await fails(crossEncode(CE, "k", "q", ["a"], 500, reply(401, {}))), "ce_http_401");
  assert.equal(await fails(crossEncode(CE, "k", "q", ["a", "b"], 500, reply(200, { scores: [{ e: 0.9, c: 0.1 }] }))), "ce_bad_response");
  assert.equal(await fails(crossEncode(CE, "k", "q", ["a"], 500, async () => { throw new TypeError("network"); })), "ce_error");
  const hang = (url, init) => new Promise((_, no) => init.signal.addEventListener("abort", () => no(new Error("aborted"))));
  const t = Date.now();
  assert.equal(await fails(crossEncode(CE, "k", "q", ["a"], 50, hang)), "ce_timeout");
  assert.ok(Date.now() - t < 500);
});

test("warmCrossEncoder pings the CE at most once per cooldown, and never when it is off", async () => {
  const env = { CE_URL: "https://ce.example/", CE_KEY: "k" };
  const urls = [];
  const ping = async (url) => { urls.push(url); return {}; };
  assert.equal(warmCrossEncoder({}, 1e13, ping), null);
  assert.ok(warmCrossEncoder(env, 1e13, ping));
  assert.equal(warmCrossEncoder(env, 1e13 + 60000, ping), null);
  assert.equal(await warmCrossEncoder(env, 1e13 + 120000, async () => { throw new Error("down"); }), null);  // failures are swallowed
  assert.deepEqual(urls, ["https://ce.example/"]);
});

test("answerFromCommonQuestions uses the CE when CE_URL and CE_KEY are set, and falls back to the LLM when it fails", async () => {
  const vectors = fakeVectors();
  const db = { prepare: (sql) => ({ bind: (arg) => ({ first: async () => (/common_answers/.test(sql) ? ROWS[arg] ?? null : { price: 0.5 }) }) }) };
  const env = { AI: { run: async () => ({ data: [between("charge_tonight", null, 1, 0)] }) }, DB: db, CE_URL: "https://ce.example", CE_KEY: "k" };
  const quiet = console.log, realFetch = globalThis.fetch;
  console.log = () => {};
  try {
    globalThis.fetch = async (url, init) => ({ ok: true, status: 200,
      json: async () => ({ scores: JSON.parse(init.body).texts.map((_, i) => (i ? { e: 0, c: 0.9 } : { e: 0.98, c: 0.01 })) }) });
    const hit = await answerFromCommonQuestions(env, "Best time to charge the car this evening, any idea?", COMMON, vectors, NOW);
    assert.deepEqual([hit.intent, hit.path], ["charge_tonight", "semantic"]);
    assert.equal(hit.cross_encoder.entailment, 0.98);
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const miss = await answerFromCommonQuestions(env, "Good hours to charge my car this evening?", COMMON, vectors, NOW);
    assert.deepEqual([miss.path, miss.reason], ["llm", "ce_http_503"]);
  } finally {
    console.log = quiet;
    globalThis.fetch = realFetch;
  }
});
