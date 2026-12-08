// Semantic pre-filter for the chat: before the LLM runs, a question that means the same as one of the common questions
// (pipeline/common_questions.json) gets that question's answer at once, and the LLM is skipped.
//
//   1. Normalize the question (lowercase, collapse whitespace) and look it up in an exact-match cache (in memory,
//      seeded with the example phrasings). A miss embeds it with Workers AI (@cf/baai/bge-m3, the model
//      pipeline/embed_intents.py used for intent-vectors.json) and L2-normalizes it, within PREFILTER_TIMEOUT_MS.
//   2. Cosine similarity (a dot product of normalized vectors) with every example vector, best score per intent.
//   3. Served only if best >= SIMILARITY_THRESHOLD, best - second best intent >= MARGIN, the keyword guards agree
//      (cheap vs expensive, negations, numbers, follow-ups, "why"), the time references in the question are ones
//      the answer covers, and the intent's template for the question's language can be filled from data of the
//      current hour. Anything else, and any error or timeout, goes to the LLM exactly as before.
//   4. Every request is logged as one JSON line: query, best and second intent and score, path (cache, semantic, llm)
//      and why, for tuning the threshold and finding new common questions.
//
// With a cross-encoder (CE_URL and the CE_KEY secret set; ce_space/ on Google Cloud Run), step 3 is instead the design
// tested in experiments/ (results in experiments/results.md on the ce-experiments branch), because bge-m3 measures
// topic, not meaning ("cheapest" and "most expensive" score alike). The thresholds are fixed in DEFAULTS below:
//   a. Only the best common question counts, if its similarity is >= 0.70 and no llm_anchor scores as high
//      (no margin rule). An exact match (an example itself) is answered without the cross-encoder.
//   b. The cross-encoder (joeddav/xlm-roberta-large-xnli) reads the question together with that intent's closest
//      example, in both directions: one call with one text (~0.3 s).
//   c. Entailment >= 0.95 and every keyword guard agrees: that intent's answer.
//      Contradiction >= 0.8: straight to its fixed opposite in LINKS, if the opposite's time, number, why and
//      follow-up guards agree (the cross-encoder does not check the opposite: a second call does not fit the budget).
//      Anything else, an error, or running out of PREFILTER_BUDGET_MS (800 ms for the whole pre-filter: embedding
//      and the call together): the LLM.
// Without CE_URL or CE_KEY, step 3 is the threshold, margin and guards above, as before.
//
// Pure functions except answerFromCommonQuestions, which takes env (AI, DB) and the two JSON files; so everything
// here can be tested with node --test (worker/test) without Cloudflare.

export const MODEL = "@cf/baai/bge-m3";
export const DEFAULTS = { threshold: 0.7, margin: 0.03, timeoutMs: 300,
  budgetMs: 800, ceCut: 0.7, ceEntail: 0.95, ceContra: 0.8, ceWarmMs: 120000 };
// The literal opposite of a common question, answered when a question contradicts it ("which hours tonight are worst to
// charge?" is closest to charge_tonight). most_expensive has none: its opposites turned "avoid" questions into cheap ones.
export const LINKS = {
  charge_tonight: "most_expensive_tonight", cheapest_tonight: "most_expensive_tonight",
  charge_tonight_or_tomorrow: "most_expensive", cheapest_today: "most_expensive", cheapest_tomorrow: "most_expensive",
  run_appliance: "most_expensive", use_now: "use_now_flip", tomorrow_vs_today: "tomorrow_vs_today_flip",
};
const LINK_GUARDS = ["time", "number", "why", "follow_up"];  // a linked answer is the opposite, so not polarity or negation
export const LLM_ANCHOR = "_llm";   // intent id of llm_anchors: look-alike questions that must go to the LLM
const CACHE_SIZE = 1000;            // exact-match cache entries per Worker instance (besides the examples)
const MIN_WORDS = 3;                // shorter questions ("and tomorrow?") depend on the conversation

// ---------- text ----------

// trim, lowercase, collapse whitespace, drop trailing ?!. so "Price now?" and "price now" are the same key.
// Same as normalize() in pipeline/embed_intents.py: the examples are embedded in this form too.
export function normalizeQuery(text) {
  return String(text ?? "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim().replace(/[?!.]+$/, "").trim();
}

// A word or phrase as a whole word, also for å, ä, ö (\b only knows ASCII letters).
const words = (list) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.join("|")})(?![\\p{L}\\p{N}])`, "u");

const SWEDISH = words(["när", "vad", "hur", "är", "jag", "min", "mitt", "bilen", "elbilen", "elen", "elpriset", "priset", "kostar",
  "ska", "bör", "vilken", "vilka", "timmar", "timmarna", "ladda", "blir", "och", "det", "för", "med", "nu", "idag", "imorgon",
  "ikväll", "inatt", "finns", "några", "billig\\p{L}*", "dyr\\p{L}*", "strömmen", "kr"]);
export const detectLanguage = (norm) => (/[åäö]/.test(norm) || SWEDISH.test(norm) ? "sv" : "en");

// ---------- time references ----------

// Checked in this order; "other" is any time the answers don't cover (yesterday, a weekday, next week, ...).
const TIME_PATTERNS = {
  other: words(["day after tomorrow", "i övermorgon", "övermorgon", "yesterday", "igår", "i går", "i förrgår", "last night",
    "this morning", "i morse", "tomorrow morning", "tomorrow night", "tomorrow evening", "imorgon bitti", "i morgon bitti",
    "imorgon kväll", "i morgon kväll", "imorgon natt", "i morgon natt",
    "next week", "this week", "last week", "nästa vecka", "denna vecka", "den här veckan", "förra veckan", "weekend", "helgen",
    "next month", "this month", "last month", "nästa månad", "förra månaden", "den här månaden", "this year", "last year", "i år",
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
    "måndag", "tisdag", "onsdag", "torsdag", "fredag", "lördag", "söndag", "på måndag", "on monday",
    "morning", "afternoon", "morgonen", "på morgonen", "lunch", "förmiddag", "eftermiddag", "lunchtid", "midday", "mitt på dagen",
    // special days, seasons, months, "on Sundays", "early tomorrow": times no answer covers (the instant link checks
    // only these guards, so a special day must not reach a tonight or today answer)
    "early tomorrow", "tidigt imorgon", "tidigt i morgon", "weekends", "helger", "helgerna", "på helgen", "holiday", "holidays",
    "bank holiday", "helgdag", "helgdagar", "röd dag", "röda dagar", "semester", "semestern", "vacation", "easter", "påsk",
    "påsken", "påskafton", "christmas", "christmas eve", "christmas day", "xmas", "jul", "julen", "julafton", "juldagen",
    "annandag jul", "mellandagarna", "new year", "new year's", "new year's eve", "new year's day", "nyår", "nyårsafton",
    "nyårsdagen", "midsummer", "midsommar", "midsommarafton", "lucia", "summer", "winter", "spring", "autumn",
    "sommar", "sommaren", "vinter", "vintern", "våren", "hösten", "höst", "january", "february", "march", "april", "june",
    "july", "august", "september", "october", "november", "december", "januari", "februari", "mars", "maj", "juni", "juli",
    "augusti", "oktober", "mondays", "tuesdays", "wednesdays", "thursdays", "fridays", "saturdays", "sundays",
    "måndagar", "tisdagar", "onsdagar", "torsdagar", "fredagar", "lördagar", "söndagar"]),
  tonight: words(["tonight", "tonight's", "this evening", "this night", "overnight", "during the night", "in the night",
    "ikväll", "i kväll", "ikväll", "inatt", "i natt", "natten", "under natten", "kvällen"]),
  tomorrow: words(["tomorrow", "tomorrow's", "imorgon", "i morgon", "imorrn", "i morrn", "morgondagen", "morgondagens"]),
  now: words(["now", "right now", "currently", "current", "at the moment", "at present", "this hour", "nu", "just nu",
    "för närvarande", "i nuläget", "aktuell", "aktuellt", "aktuella", "nuvarande", "den här timmen", "denna timme"]),
  today: words(["today", "today's", "idag", "i dag", "dagens", "rest of the day", "resten av dagen"]),
};

// The time references in a normalized question, e.g. Set {"tonight"}; "other" if it names a time no answer covers.
export function extractTimeRefs(norm) {
  const refs = new Set();
  let rest = norm;
  for (const [ref, re] of Object.entries(TIME_PATTERNS)) {
    const all = new RegExp(re.source, "gu");
    if (all.test(rest)) { refs.add(ref); rest = rest.replace(all, " "); }  // "tomorrow morning" is not also "tomorrow"
  }
  return refs;
}

// Whether the time references fit the intent's times (["", "tonight", "today+tomorrow"]: none, tonight, both).
export function timesAllowed(refs, times = [""]) {
  if (refs.has("other")) return false;
  const key = [...refs].sort().join("+");
  return times.some((t) => t.split("+").filter(Boolean).sort().join("+") === key);
}

// ---------- keyword guards ----------

const SOFT_CHEAP = ["least expensive", "less expensive", "minst dyr\\p{L}*", "mindre dyr\\p{L}*"];
const CHEAP = words(["cheap", "cheaper", "cheapest", "cheaply", "low", "lower", "lowest", "save money", "billig\\p{L}*",
  "låg", "lågt", "låga", "lägre", "lägst", "lägsta", "bäst pris", "bästa pris", "lowest-priced"]);
const EXPENSIVE = words(["expensive", "more expensive", "most expensive", "pricey", "pricier", "priciest", "high", "higher",
  "highest", "peak", "the most", "costs? the most", "dyr\\p{L}*", "hög", "högt", "höga", "högre", "högst", "högsta", "mest",
  "kostar mest", "topp\\p{L}*"]);
// Comparatives and superlatives: a neutral answer (the price now, a forecast) doesn't answer "when is it cheapest".
const EXTREME = words(["cheaper", "cheapest", "lowest", "lower", "more expensive", "most expensive", "pricier", "priciest",
  "highest", "higher", "peak", "the most", "costs? the most", "least expensive", "less expensive", "billigare", "billigast\\p{L}*", "billigaste", "lägre", "lägst\\p{L}*",
  "dyrare", "dyrast\\p{L}*", "högre", "högst\\p{L}*", "mest", "minst"]);
const NEGATION = words(["not", "no", "never", "don't", "dont", "doesn't", "isn't", "aren't", "won't", "shouldn't", "can't",
  "cannot", "avoid", "without", "except", "besides", "instead", "inte", "ej", "icke", "aldrig", "undvik", "undvika", "utan",
  "förutom", "ingen", "inget", "inga", "istället", "i stället"]);
const NUMBER_WORDS = words(["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "half",
  "couple", "två", "tre", "fyra", "fem", "sex", "sju", "åtta", "nio", "tio", "elva", "tolv", "halv", "halvtimme", "par timmar"]);
const FOLLOW_UP = /^(and|but|also|then|so|what about|how about|same|och|men|också|då|så|vad sägs om|hur är det med|samma)(?![\p{L}\p{N}])/u;
const WHY = words(["why", "how come", "explain", "reason", "varför", "förklara", "hur kommer det sig", "orsak\\p{L}*"]);

// The polarity of a question: "cheap", "expensive", "both" or null.
export function polarityOf(norm) {
  const soft = new RegExp(words(SOFT_CHEAP).source, "gu");
  const cheap = soft.test(norm) || CHEAP.test(norm);
  const pricey = EXPENSIVE.test(norm.replace(soft, " "));
  return cheap && pricey ? "both" : cheap ? "cheap" : pricey ? "expensive" : null;
}

// Every keyword guard for this intent, in order: [{name, ok, detail}]. Shown on the MCP Layer page.
export function guardChecks(norm, intent) {
  const digits = norm.replace(/(?<![\p{L}\p{N}])se3(?![\p{L}\p{N}])/gu, " ").match(/\d+/g) || [];  // SE3 is the zone the chat covers
  const badDigits = digits.filter((d) => !(intent.allow_numbers || []).includes(d));
  const p = polarityOf(norm), want = intent.polarity || "neutral";
  const polarityOk = p !== "both" && !(want === "cheap" && p === "expensive") && !(want === "expensive" && p === "cheap") &&
    !(want === "neutral" && EXTREME.test(norm));
  const refs = extractTimeRefs(norm);
  const label = (t) => (t ? t.replace("+", " and ") : "none");
  return [
    { name: "negation", ok: !NEGATION.test(norm), detail: "not, never, avoid, inte, aldrig, undvika ..." },
    { name: "why", ok: !WHY.test(norm), detail: "why, explain, varför, förklara ..." },
    { name: "follow_up", ok: !(FOLLOW_UP.test(norm) || norm.split(" ").length < MIN_WORDS),
      detail: `starts like a follow-up (and, what about, och ...) or has fewer than ${MIN_WORDS} words` },
    { name: "number", ok: !badDigits.length && !NUMBER_WORDS.test(norm),
      detail: badDigits.length ? "numbers in the question: " + badDigits.join(", ") : "another number of hours, days ..." },
    { name: "polarity", ok: polarityOk, detail: `question: ${p || "neutral"}, answer: ${want}` },
    { name: "time", ok: timesAllowed(refs, intent.times),
      detail: `question: ${label([...refs].sort().join("+"))}, answer covers: ${(intent.times || [""]).map(label).join(", ")}` },
  ];
}

// null if the question may get this intent's answer, else why not (the first guard that disagrees); names: only these.
export function checkGuards(norm, intent, names = null) {
  const failed = guardChecks(norm, intent).find((g) => !g.ok && (!names || names.includes(g.name)));
  return failed ? "guard:" + failed.name : null;
}

// ---------- vectors ----------

// L2-normalized copy as a Float32Array, or null for a zero or invalid vector.
export function l2Normalize(vector) {
  let sum = 0;
  for (const x of vector) sum += x * x;
  if (!(sum > 0) || !Number.isFinite(sum)) return null;
  const n = Math.sqrt(sum), out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / n;
  return out;
}

export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// Cosine similarity of two vectors that need not be normalized.
export function cosine(a, b) {
  const x = l2Normalize(a), y = l2Normalize(b);
  return x && y ? dot(x, y) : 0;
}

// FNV-1a (32 bit) of the UTF-8 bytes, as 8 hex digits. Same as fnv1a() in pipeline/embed_intents.py.
export function fnv1a(text) {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// Every embedded text per intent: [[id, [normalized texts]]], the question first, then its examples; llm_anchors last.
export function embeddedTexts(common) {
  const out = common.questions.map((q) => [q.id, [q.question, ...(q.examples || [])].map(normalizeQuery)]);
  if (common.llm_anchors?.length) out.push([LLM_ANCHOR, common.llm_anchors.map(normalizeQuery)]);
  return out;
}

// Changes whenever a text or the model changes, so vectors from older examples are never used.
export const textsHash = (common) => fnv1a(JSON.stringify([MODEL, embeddedTexts(common)]));

// The index the pre-filter searches: {ok, reason, dims, ids, vectors, intents, seeds}. ok is false (and everything
// goes to the LLM) if intent-vectors.json is missing, made with another model or from other examples.
export function buildIndex(common, file) {
  const intents = Object.fromEntries(common.questions.map((q) => [q.id, q]));
  intents[LLM_ANCHOR] = { id: LLM_ANCHOR, skip: "look-alike question for the LLM" };
  const fail = (reason) => ({ ok: false, reason, intents, vectors: [], seeds: new Map() });
  if (!file || !Array.isArray(file.vectors) || !file.vectors.length) return fail("not_built");
  if (file.model !== MODEL) return fail("other_model");
  if (file.hash !== textsHash(common)) return fail("outdated");
  // The examples as written (the file has them normalized): the cross-encoder reads them like the experiments did.
  const written = new Map();
  for (const t of [...common.questions.flatMap((q) => [q.question, ...(q.examples || [])]), ...(common.llm_anchors || [])])
    if (!written.has(normalizeQuery(t))) written.set(normalizeQuery(t), t);
  const dims = file.vectors[0].vector.length, vectors = [];
  for (const { id, vector, text } of file.vectors) {
    const v = vector.length === dims && intents[id] ? l2Normalize(vector) : null;
    if (!v) return fail("bad_vector");
    vectors.push({ id, v, text, written: written.get(text) ?? text });
  }
  // The examples themselves are exact-match hits: score 1 for their intent.
  const seeds = new Map();
  for (const [id, texts] of embeddedTexts(common))
    for (const t of texts) if (!seeds.has(t)) seeds.set(t, [{ id, score: 1 }, { id: null, score: 0 }]);
  return { ok: true, reason: null, dims, vectors, intents, seeds };
}

// [{id, score, text}] for every intent, best first: the best example score of each intent, and that example as written.
export function rankIntents(query, index) {
  const best = new Map();
  for (const { id, v, written } of index.vectors) {
    const s = dot(query, v);
    if (!(best.get(id)?.score >= s)) best.set(id, { id, score: s, text: written });
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

// The threshold and margin rule: {intent, best, second, reason}; intent is null when the LLM should answer.
export function decide(ranked, { threshold, margin }) {
  const [first, second] = ranked;
  const out = { intent: null, best: first || null, second: second || null, reason: null };
  if (!first) return { ...out, reason: "no_intents" };
  if (!(first.score >= threshold)) return { ...out, reason: "below_threshold" };
  if (!(first.score - (second?.score ?? 0) >= margin)) return { ...out, reason: "margin" };
  return { ...out, intent: first.id, reason: "match" };
}

// Everything before the template: the decision for a normalized question and its ranked intents.
// Shared by the Worker and worker/scripts/calibrate.mjs, so calibration measures exactly what runs.
export function route(norm, ranked, index, config) {
  const d = decide(ranked, config);
  if (!d.intent) return d;
  const intent = index.intents[d.intent];
  if (!intent || intent.skip) return { ...d, intent: null, reason: d.intent === LLM_ANCHOR ? "llm_anchor" : "skipped_intent" };
  const guard = checkGuards(norm, intent);
  if (guard) return { ...d, intent: null, reason: guard };
  const lang = detectLanguage(norm);
  if (!intent.templates?.[lang]) return { ...d, intent: null, reason: "no_template_" + lang };
  return d;
}

// The same decision with the cross-encoder (see the top of this file). ranked: every intent with its closest example
// (rankIntents), or an exact match's seed. check(question, texts, ms) -> [{e, c}] per text, within ms: entailment
// (lower of the two directions) and contradiction (higher). deadline: when the pre-filter's budget runs out. Returns route()'s fields plus link (an opposite intent answers) and ce:
// {intents, texts, scores, ms}, or null when the cross-encoder wasn't asked.
export async function routeCE(query, norm, ranked, index, config, check, deadline = Infinity) {
  const usable = (id) => index.intents[id] && !index.intents[id].skip;
  const faqs = ranked.filter((r) => usable(r.id));
  const anchor = ranked.find((r) => r.id === LLM_ANCHOR)?.score ?? -Infinity;
  const [first, second] = faqs;
  const out = { intent: null, best: first || null, second: second || null, reason: null, link: false, ce: null };
  const top = ranked[0];
  if (top?.score >= 1 && !usable(top.id)) return { ...out, best: top, reason: top.id === LLM_ANCHOR ? "llm_anchor" : "skipped_intent" };
  if (!first) return { ...out, reason: "no_intents" };
  if (!(first.score >= config.ceCut)) return { ...out, reason: "below_threshold" };
  if (anchor >= first.score) return { ...out, reason: "llm_anchor" };
  const lang = detectLanguage(norm), intent = index.intents[first.id];
  const answerable = (it) => !!it.templates?.[lang];
  if (first.score >= 1) {  // an example itself: no need to ask the cross-encoder
    const guard = checkGuards(norm, intent);
    if (guard) return { ...out, reason: guard };
    return answerable(intent) ? { ...out, intent: first.id, reason: "match" } : { ...out, reason: "no_template_" + lang };
  }
  const link = LINKS[first.id];
  const linkOk = usable(link) && answerable(index.intents[link]);
  if (!answerable(intent) && !linkOk) return { ...out, reason: "no_template_" + lang };
  // One call: the question against the matched example. A contradiction goes straight to the fixed opposite
  // (no second call, so it fits the budget); only that opposite's time, number, why and follow-up guards are checked.
  const started = Date.now(), left = deadline - Date.now();
  if (!(left > 0)) return { ...out, reason: "ce_timeout" };
  let own;
  try {
    [own] = await check(String(query).trim(), [first.text], left);
  } catch (e) {
    return { ...out, reason: String(e?.message || e).startsWith("ce_") ? e.message : "ce_error" };
  }
  out.ce = { intents: [first.id], texts: [first.text], scores: [own], ms: Date.now() - started };
  if (own.e >= config.ceEntail) {
    const guard = checkGuards(norm, intent);
    if (!guard && answerable(intent)) return { ...out, intent: first.id, reason: "match" };
    if (!(own.c >= config.ceContra)) return { ...out, reason: guard || "no_template_" + lang };
  }
  if (!(own.c >= config.ceContra)) return { ...out, reason: "ce_not_entailed" };
  if (!linkOk) return { ...out, reason: "ce_contradiction_no_link" };
  const guard = checkGuards(norm, index.intents[link], LINK_GUARDS);
  return guard ? { ...out, reason: "link_" + guard } : { ...out, intent: link, reason: "link", link: true };
}

// The cross-encoder server (ce_space/app.py): [{e, c}] per text, or throws ce_timeout, ce_http_<status> or ce_bad_response.
export async function crossEncode(config, key, question, texts, timeoutMs, fetchImpl = fetch) {
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(config.ceUrl + "/check", { method: "POST", signal: ctrl.signal,
      headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify({ question, texts }) });
    if (!r.ok) throw new Error("ce_http_" + r.status);
    const { scores } = await r.json();
    if (!Array.isArray(scores) || scores.length !== texts.length || !scores.every((s) => Number.isFinite(s?.e) && Number.isFinite(s?.c)))
      throw new Error("ce_bad_response");
    return scores;
  } catch (e) {
    throw new Error(ctrl.signal.aborted ? "ce_timeout" : String(e?.message || "").startsWith("ce_") ? e.message : "ce_error");
  } finally {
    clearTimeout(timer);
  }
}

// Wakes the cross-encoder server (Cloud Run stops it when idle; a cold start takes about 20 s) when someone opens the
// chat or asks something, at most once every 2 minutes (ceWarmMs) per Worker instance. Returns the request, or null if skipped.
let lastWarm = 0;
export function warmCrossEncoder(env, now = Date.now(), fetchImpl = fetch) {
  const c = configFrom(env);
  if (!c.ce || now - lastWarm < c.ceWarmMs) return null;
  lastWarm = now;
  return fetchImpl(c.ceUrl + "/").then(() => null, () => null);
}

// ---------- templates ----------

const TZ = "Europe/Stockholm";
export const currentHour = (now) => new Date(now).toISOString().slice(0, 13) + ":00:00Z";
const swedishDate = (now, days = 0) => new Date(new Date(now).getTime() + days * 864e5).toLocaleDateString("sv-SE", { timeZone: TZ });
const hhmm = (t) => (typeof t === "string" ? t.slice(11, 16) : null);         // "2026-11-19 02:00" -> "02:00"
const plusHour = (t) => `${String((Number(t.slice(0, 2)) + 1) % 24).padStart(2, "0")}:${t.slice(3, 5)}`;
const hourSpan = (t) => (hhmm(t) ? `${hhmm(t)}-${plusHour(hhmm(t))}` : null);  // "02:00-03:00"
const windowSpan = (w) => (w?.start && w?.end ? `${hhmm(w.start)}-${hhmm(w.end)}` : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : null);  // exactly as stored, never rounded

// The note on where the prices come from, as pipeline/answers.py writes it.
function sourceNote(kind, model, lang) {
  const by = model ? (lang === "sv" ? ` från ${model}` : ` by ${model}`) : "";
  if (kind === "confirmed") return lang === "sv" ? "Det är bekräftade spotpriser." : "These are confirmed spot prices.";
  if (kind === "forecast") return lang === "sv" ? `Det är prognospriser${by}, modelluppskattningar och inte marknadspriser.`
    : `These are forecast prices${by}, model estimates and not market prices.`;
  if (kind === "confirmed and forecast") return lang === "sv"
    ? `Timmarna efter det senaste bekräftade priset är prognoser${by}, modelluppskattningar och inte marknadspriser.`
    : `Hours after the last confirmed price are forecast${by}, model estimates and not market prices.`;
  return null;
}

// most_expensive per time reference: tomorrow or today gives that day, otherwise everything ahead.
function expensiveScope(data, c) {
  const only = (r) => c.timeRefs.has(r) && c.timeRefs.size === 1;
  const date = only("tomorrow") ? swedishDate(c.now, 1) : only("today") ? swedishDate(c.now) : null;
  if (!date) {
    const top = data.most_expensive_hours?.[0];
    const w = (data.days || []).map((d) => d.most_expensive_3h).filter(Boolean).sort((a, b) => b.mean - a.mean)[0];
    return top && { scope: c.lang === "sv" ? "framöver" : "ahead", hour: top.time, price: top.price,
      w: w && { span: `${w.start.slice(0, 10)} ${windowSpan(w)}`, mean: w.mean }, kind: data.kind, model: data.forecast_model?.model };
  }
  const day = (data.days || []).find((d) => d.date === date);
  if (!day?.max) return null;
  const word = only("tomorrow") ? (c.lang === "sv" ? "imorgon" : "tomorrow") : (c.lang === "sv" ? "idag" : "today");
  const w = day.most_expensive_3h;
  return { scope: `${word} (${date})`, hour: hourSpan(day.max.time), price: day.max.price,
    w: w && { span: windowSpan(w), mean: w.mean }, kind: day.kind, model: day.forecast_model?.model };
}

const windowOf = (data, hours) => (data.cheapest_windows || []).find((w) => w.hours === hours);

// Placeholders filled from this hour's stored answer (row: {answer, data, hour}). c: {lang, timeRefs, now}.
const FROM_ANSWER = {
  answer: (r) => r.answer || null,
  source_note: (r, c) => sourceNote(r.data.kind, r.data.forecast_model?.model, c.lang),
  // charge_tonight
  charge_hours: (r) => num(r.data.charge_hours),
  cheapest_window: (r) => windowSpan(windowOf(r.data, r.data.charge_hours)),
  cheapest_window_start: (r) => windowOf(r.data, r.data.charge_hours)?.start ?? null,
  cheapest_window_mean: (r) => num(windowOf(r.data, r.data.charge_hours)?.mean),
  tonight_mean: (r) => num(r.data.mean),
  tonight_from: (r) => hhmm(r.data.from),
  tonight_to: (r) => hhmm(r.data.to),
  // cheapest_tomorrow
  tomorrow_date: (r) => r.data.date ?? null,
  cheapest_hour: (r) => hourSpan(r.data.cheapest_hours?.[0]?.time),
  cheapest_hour_price: (r) => num(r.data.cheapest_hours?.[0]?.price),
  tomorrow_mean: (r) => num(r.data.mean),
  cheapest_3h: (r) => windowSpan(windowOf(r.data, 3)),
  cheapest_3h_mean: (r) => num(windowOf(r.data, 3)?.mean),
  tomorrow_coverage: (r, c) => (typeof r.data.hours !== "number" ? null : r.data.hours >= 23 ? ""
    : c.lang === "sv" ? ` Bara ${r.data.hours} timmar av morgondagen är kända.` : ` Only ${r.data.hours} hours of tomorrow are covered.`),
  // forecast_24h
  next24_hours: (r) => num(r.data.hours),
  next24_from: (r) => r.data.from ?? null,
  next24_to: (r) => r.data.to ?? null,
  next24_mean: (r) => num(r.data.mean),
  next24_min: (r) => num(r.data.min?.price),
  next24_min_time: (r) => r.data.min?.time ?? null,
  next24_max: (r) => num(r.data.max?.price),
  next24_max_time: (r) => r.data.max?.time ?? null,
  next24_coverage: (r, c) => (typeof r.data.hours !== "number" ? null : r.data.hours >= 24 ? ""
    : c.lang === "sv" ? ` Priser och prognoser når bara till ${r.data.to}.` : ` Prices and forecasts only reach ${r.data.to}.`),
  // most_expensive, for the time reference in the question
  expensive_scope: (r, c) => expensiveScope(r.data, c)?.scope ?? null,
  expensive_hour: (r, c) => expensiveScope(r.data, c)?.hour ?? null,
  expensive_price: (r, c) => num(expensiveScope(r.data, c)?.price),
  expensive_3h: (r, c) => expensiveScope(r.data, c)?.w?.span ?? null,
  expensive_3h_mean: (r, c) => num(expensiveScope(r.data, c)?.w?.mean),
  expensive_source_note: (r, c) => { const s = expensiveScope(r.data, c); return s && sourceNote(s.kind, s.model, c.lang); },
};

// Placeholders filled from the live price of the current hour (live: {price}).
const FROM_LIVE = {
  price_now: (l) => num(l.price),
  now_window: (l, c) => {
    const t = new Date(currentHour(c.now)).toLocaleTimeString("sv-SE", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
    return `${t}-${plusHour(t)}`;
  },
};

export const PLACEHOLDERS = [...Object.keys(FROM_ANSWER), ...Object.keys(FROM_LIVE)];

// Fills the intent's template for the question's language: {text} or {reason} (then the LLM answers).
// loadAnswer(id) -> {answer, data, hour} | null; loadLive() -> {price} | null. Only an answer computed for the current
// hour is used, so no price in an instant answer is older than the hour (price_now reads the hour's price live).
export async function resolveTemplate(intent, { lang, timeRefs, now, loadAnswer, loadLive }) {
  const template = intent.templates?.[lang];
  if (!template) return { reason: "no_template_" + lang };
  const names = [...new Set([...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))];
  const unknown = names.find((n) => !PLACEHOLDERS.includes(n));
  if (unknown) return { reason: "unknown_placeholder:" + unknown };
  const c = { lang, timeRefs, now };
  let row = null, live = null;
  if (names.some((n) => n in FROM_ANSWER)) {
    row = await loadAnswer(intent.id);
    if (!row) return { reason: "no_stored_answer" };
    if (row.hour !== currentHour(now)) return { reason: "stale_answer" };
    if (typeof row.data === "string") row = { ...row, data: JSON.parse(row.data || "null") };
    row = { ...row, data: row.data || {} };
  }
  if (names.some((n) => n in FROM_LIVE)) {
    live = await loadLive();
    if (!live) return { reason: "no_live_price" };
  }
  const values = {};
  for (const n of names) {
    const v = n in FROM_LIVE ? FROM_LIVE[n](live, c) : FROM_ANSWER[n](row, c);
    if (v === null || v === undefined) return { reason: "unresolved:" + n };
    values[n] = String(v);
  }
  return { text: template.replace(/\{(\w+)\}/g, (_, n) => values[n]).replace(/\s+$/, "") };
}

// ---------- the whole pre-filter ----------

export function configFrom(env = {}) {
  const f = (v, d, lo, hi) => { const x = Number.parseFloat(v); return Number.isFinite(x) && x >= lo && x <= hi ? x : d; };
  const ceUrl = String(env.CE_URL || "").trim().replace(/\/+$/, "");
  return {
    enabled: !/^(off|false|0)$/i.test(String(env.PREFILTER ?? "on")),
    threshold: f(env.SIMILARITY_THRESHOLD, DEFAULTS.threshold, -1, 1.01),
    margin: f(env.MARGIN, DEFAULTS.margin, 0, 2),
    timeoutMs: f(env.PREFILTER_TIMEOUT_MS, DEFAULTS.timeoutMs, 1, 10000),
    // The cross-encoder: on when its address and key are set (the key itself stays in env, never in this object).
    ce: Boolean(ceUrl && env.CE_KEY), ceUrl,
    budgetMs: f(env.PREFILTER_BUDGET_MS, DEFAULTS.budgetMs, 1, 10000),  // the whole pre-filter with the cross-encoder
    // Tuned on the labelled questions (experiments/results.md on the ce-experiments branch), so constants, not vars.
    ceCut: DEFAULTS.ceCut, ceEntail: DEFAULTS.ceEntail, ceContra: DEFAULTS.ceContra,
    ceWarmMs: DEFAULTS.ceWarmMs,
  };
}

export function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The exact-match cache: normalized question -> its two best intents. Ranks, not answers, are cached, so an
// answer is always filled from the current data and a new threshold applies at once. Oldest entries go first.
export class QueryCache {
  constructor(seeds = new Map(), size = CACHE_SIZE) { this.seeds = seeds; this.map = new Map(); this.size = size; }
  get(key) { return this.seeds.get(key) || this.map.get(key) || null; }
  set(key, ranked) {
    if (this.seeds.has(key)) return;
    this.map.delete(key);
    this.map.set(key, ranked);
    if (this.map.size > this.size) this.map.delete(this.map.keys().next().value);
  }
}

// One question through the pre-filter. Never throws: any failure is {path: "llm", reason}.
// deps: {index, cache, config, embed(text) -> number[], check(question, texts, ms) -> [{e, c}] (with config.ce), loadAnswer,
// loadLive, now, log}
export async function prefilter(query, deps) {
  const started = Date.now();
  const norm = normalizeQuery(query);
  const out = { query, path: "llm", reason: null, best_intent: null, best_score: null, second_intent: null, second_score: null,
    link: false, ce: null, embed_ms: null };
  const finish = (extra) => {
    Object.assign(out, extra, { ms: Date.now() - started });
    try { deps.log?.(out); } catch {}
    return out;
  };
  try {
    const { index, cache, config } = deps;
    if (!config.enabled) return finish({ reason: "disabled" });
    if (!index?.ok) return finish({ reason: "index_" + (index?.reason || "missing") });
    let ranked = cache.get(norm);
    const cached = !!ranked;
    if (!ranked) {
      const embedStart = Date.now();
      const raw = await withTimeout(Promise.resolve().then(() => deps.embed(norm)), config.timeoutMs);
      out.embed_ms = Date.now() - embedStart;
      const v = Array.isArray(raw) || ArrayBuffer.isView(raw) ? l2Normalize(raw) : null;
      if (!v || v.length !== index.dims) return finish({ reason: "bad_embedding" });
      ranked = rankIntents(v, index);  // all intents: the best one and the llm_anchor score both decide
      cache.set(norm, ranked);
    }
    const d = config.ce && deps.check ? await routeCE(query, norm, ranked, index, config, deps.check, started + config.budgetMs) : route(norm, ranked, index, config);
    Object.assign(out, { cached, best_intent: d.best?.id ?? null, best_score: d.best?.score ?? null,
      second_intent: d.second?.id ?? null, second_score: d.second?.score ?? null, link: !!d.link, ce: d.ce ?? null });
    if (!d.intent) return finish({ reason: d.reason });
    const intent = index.intents[d.intent];
    const r = await resolveTemplate(intent, { lang: detectLanguage(norm), timeRefs: extractTimeRefs(norm), now: deps.now ?? Date.now(),
      loadAnswer: deps.loadAnswer, loadLive: deps.loadLive });
    if (!r.text) return finish({ reason: r.reason });
    return finish({ path: cached ? "cache" : "semantic", reason: "match", intent: d.intent, text: r.text });
  } catch (e) {
    return finish({ reason: e?.message === "timeout" ? "timeout" : "error:" + String(e?.message || e).slice(0, 200) });
  }
}

// ---------- the Worker side ----------

let INDEX = null, CACHE = null, INDEX_OF = null;

// What the chat page is told about the decision: whether the answer was precomputed, and if not, why not.
export function publicDecision(r, config, common) {
  const round = (v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : null);
  const id = r.intent || r.best_intent;  // the matched question, or else the closest one
  const q = id && common.questions.find((x) => x.id === id);
  return { path: r.path, reason: r.reason, intent: r.intent ?? null, question: q?.question ?? null,
    best_intent: r.best_intent, best_score: round(r.best_score), second_intent: r.second_intent, second_score: round(r.second_score),
    threshold: config.ce ? config.ceCut : config.threshold, margin: config.ce ? null : config.margin, link: !!r.link,
    cross_encoder: r.ce ? { entailment: round(r.ce.scores[0].e), contradiction: round(r.ce.scores[0].c), ms: r.ce.ms } : null,
    ms: r.ms ?? null, embed_ms: r.embed_ms ?? null, cached: !!r.cached };  // the whole pre-filter, and its embedding
}

// The Worker's entry point (worker/src/index.js). Never throws and always returns the decision:
// {text, intent, ...} to answer at once (path "cache" or "semantic"), or path "llm" with the reason.
// common and vectors are pipeline/common_questions.json and intent-vectors.json, imported by index.js.
export async function answerFromCommonQuestions(env, question, common, vectors, now = Date.now()) {
  try {
    if (INDEX_OF !== vectors) { INDEX = buildIndex(common, vectors); CACHE = new QueryCache(INDEX.seeds); INDEX_OF = vectors; }
    const config = configFrom(env);
    const r = await prefilter(question, {
      index: INDEX, cache: CACHE, config, now,
      embed: async (text) => {
        if (!env.AI) throw new Error("no AI binding");
        const res = await env.AI.run(MODEL, { text: [text] });
        return res?.data?.[0];
      },
      check: (q, texts, ms) => crossEncode(config, env.CE_KEY, q, texts, ms),
      loadAnswer: (id) => env.DB.prepare("SELECT answer, data, hour FROM common_answers WHERE id = ?1").bind(id).first(),
      loadLive: async () => {
        const row = await env.DB.prepare(`SELECT "SEK_per_kWh" AS price FROM hourly WHERE time_utc = ?1 AND "SEK_per_kWh" IS NOT NULL`)
          .bind(currentHour(now)).first();
        return row && typeof row.price === "number" ? row : null;
      },
      log: (entry) => console.log(JSON.stringify({ prefilter: { ...entry, text: undefined, ce: entry.ce && { scores: entry.ce.scores, ms: entry.ce.ms } } })),
    });
    return { ...publicDecision(r, config, common), text: r.text ?? null };
  } catch (e) {
    console.error("prefilter", e);
    return { path: "llm", reason: "error", text: null };
  }
}

// For the MCP Layer page (GET /api/prefilter): the settings and the common questions, and with a question every step
// the chat takes for it: normalization, exact match, the similarity to every common question, threshold and margin,
// each guard, language and the filled template. Uses the same functions as the chat. Nothing is cached or logged.
export async function explain(env, question, common, vectors, now = Date.now()) {
  if (INDEX_OF !== vectors) { INDEX = buildIndex(common, vectors); CACHE = new QueryCache(INDEX.seeds); INDEX_OF = vectors; }
  const config = configFrom(env), index = INDEX;
  const shown = { ...config, ceUrl: undefined };  // the page sees whether the cross-encoder is on, not where it is
  const questions = common.questions.map((q) => ({ id: q.id, question: q.question, skip: q.skip || null, examples: q.examples || [],
    polarity: q.polarity || null, times: q.times || null, templates: Object.keys(q.templates || {}),
    vectors: index.vectors.filter((v) => v.id === q.id).length }));
  const out = { model: MODEL, config: shown, index: { ok: index.ok, reason: index.reason, vectors: index.vectors.length, dims: index.dims ?? null,
    anchors: (common.llm_anchors || []).length }, questions, llm_anchors: common.llm_anchors || [] };
  if (question == null) return out;
  const norm = normalizeQuery(question);
  const trace = { question, normalized: norm, language: detectLanguage(norm), time_refs: [...extractTimeRefs(norm)], polarity: polarityOf(norm),
    exact_match: CACHE.get(norm)?.[0]?.id ?? null };
  out.trace = trace;
  if (!config.enabled) return { ...out, trace: { ...trace, path: "llm", reason: "disabled" } };
  if (!index.ok) return { ...out, trace: { ...trace, path: "llm", reason: "index_" + index.reason } };
  const started = Date.now();
  let raw;
  try {
    if (!env.AI) throw new Error("no AI binding");
    raw = (await withTimeout(env.AI.run(MODEL, { text: [norm] }), Math.max(config.timeoutMs, 3000)))?.data?.[0];
  } catch (e) {
    return { ...out, trace: { ...trace, path: "llm", reason: e.message === "timeout" ? "timeout" : "error:" + e.message } };
  }
  trace.embed_ms = Date.now() - started;
  trace.slow = trace.embed_ms > config.timeoutMs;   // the chat would have given up and asked the LLM
  const v = raw ? l2Normalize(raw) : null;
  if (!v || v.length !== index.dims) return { ...out, trace: { ...trace, path: "llm", reason: "bad_embedding" } };
  const ranked = rankIntents(v, index);
  const text = (id) => (id === LLM_ANCHOR ? "Look-alike questions (to the LLM)" : index.intents[id]?.question ?? id);
  trace.scores = ranked.map((r) => ({ id: r.id, question: text(r.id), score: Math.round(r.score * 1000) / 1000,
    skip: r.id === LLM_ANCHOR || !!index.intents[r.id]?.skip }));
  // The best example of the best intent, to show which phrasing it was closest to.
  const ex = index.vectors.filter((x) => x.id === ranked[0].id).map((x) => [dot(v, x.v), x.text]).sort((a, b) => b[0] - a[0])[0];
  trace.closest_example = ex?.[1] ?? null;
  const ranks = CACHE.get(norm) || ranked;   // an exact match decides with score 1, as in the chat
  const d = config.ce ? await routeCE(question, norm, ranks, index, config, (q, t, ms) => crossEncode(config, env.CE_KEY, q, t, ms),
      started + config.budgetMs)
    : route(norm, ranks, index, config);
  Object.assign(trace, { best: d.best, second: d.second, threshold_ok: (d.best?.score ?? 0) >= (config.ce ? config.ceCut : config.threshold),
    margin_ok: config.ce ? null : (d.best?.score ?? 0) - (d.second?.score ?? 0) >= config.margin, link: !!d.link,
    cross_encoder: d.ce });
  const best = index.intents[d.intent || d.best?.id];
  trace.guards = !best || best.skip ? [] : guardChecks(norm, best).filter((g) => !d.link || LINK_GUARDS.includes(g.name));
  if (!d.intent) return { ...out, trace: { ...trace, path: "llm", reason: d.reason } };
  const r = await resolveTemplate(index.intents[d.intent], { lang: trace.language, timeRefs: extractTimeRefs(norm), now,
    loadAnswer: (id) => env.DB.prepare("SELECT answer, data, hour FROM common_answers WHERE id = ?1").bind(id).first(),
    loadLive: async () => {
      const row = await env.DB.prepare(`SELECT "SEK_per_kWh" AS price FROM hourly WHERE time_utc = ?1 AND "SEK_per_kWh" IS NOT NULL`)
        .bind(currentHour(now)).first();
      return row && typeof row.price === "number" ? row : null;
    } }).catch((e) => ({ reason: "error:" + e.message }));
  trace.template = index.intents[d.intent].templates?.[trace.language] ?? null;
  if (!r.text) return { ...out, trace: { ...trace, path: "llm", reason: r.reason, intent: d.intent } };
  return { ...out, trace: { ...trace, path: trace.exact_match ? "cache" : "semantic", reason: "match", intent: d.intent, answer: r.text } };
}

// For /api/rules: what the pre-filter does right now.
export function describe(env, common, vectors) {
  const index = INDEX_OF === vectors ? INDEX : buildIndex(common, vectors);
  const c = configFrom(env);
  return !c.enabled ? "Off (PREFILTER)" : !index.ok ? `Off: intent-vectors.json is ${index.reason.replace("_", " ")}`
    : c.ce ? `${MODEL}, similarity >= ${c.ceCut} to the best intent, then a cross-encoder (xlm-roberta-large-xnli): entailment >= ` +
      `${c.ceEntail} gives that answer, contradiction >= ${c.ceContra} its opposite; ${index.vectors.length} example vectors`
    : `${MODEL}, similarity >= ${c.threshold} and margin >= ${c.margin} to the next intent, ${index.vectors.length} example vectors`;
}
