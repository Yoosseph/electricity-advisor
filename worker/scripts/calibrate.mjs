// Calibrates SIMILARITY_THRESHOLD and MARGIN of the chat's pre-filter (src/prefilter.js) on the labelled questions
// in test/calibration.json, with real bge-m3 embeddings from Workers AI.
//
//   cd worker
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/calibrate.mjs [--threshold 0.7 --margin 0.03]
//   (PowerShell: $env:CLOUDFLARE_ACCOUNT_ID="..."; $env:CLOUDFLARE_API_TOKEN="..."; node scripts/calibrate.mjs)
//
// Needs src/intent-vectors.json built from the current examples (python -m pipeline.embed_intents in the repository
// root). Each question goes through route() of prefilter.js, the same decision the Worker makes (threshold, margin,
// keyword guards, time references, language), for every threshold and margin in the grid. It prints, per setting,
// how many questions would get a correct instant answer, a WRONG instant answer, or go to the LLM, and recommends the
// setting with no wrong answers that answers the most at once (ties: the higher threshold). A wrong instant answer is
// worse than a slower correct one, so only settings with zero wrong answers are recommended.
// Template filling is not part of this (it depends on the hour's data); a match whose template can't be filled goes
// to the LLM at run time, which only lowers the hit rate.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MODEL, buildIndex, l2Normalize, normalizeQuery, rankIntents, route } from "../src/prefilter.js";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const readJson = (p) => JSON.parse(readFileSync(here(p), "utf8"));

export const THRESHOLDS = Array.from({ length: 31 }, (_, i) => Math.round((0.65 + i * 0.01) * 100) / 100);  // 0.65 .. 0.95
export const MARGINS = [0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.07, 0.1];

// Outcome counts of one setting. items: [{query, intent, ranked}] with ranked from rankIntents.
export function evaluate(items, index, config) {
  const r = { threshold: config.threshold, margin: config.margin, correct: 0, wrong: 0, missed: 0, llm: 0, wrongs: [], misses: [] };
  for (const it of items) {
    const d = route(normalizeQuery(it.query), it.ranked, index, config);
    if (d.intent && d.intent === it.intent) r.correct++;
    else if (d.intent) { r.wrong++; r.wrongs.push({ query: it.query, label: it.intent, got: d.intent, score: d.best.score }); }
    else if (it.intent !== "none") { r.missed++; r.misses.push({ query: it.query, label: it.intent, reason: d.reason }); }
    else r.llm++;
  }
  return r;
}

// Every setting of the grid, and the recommended one (null if every setting gives a wrong answer).
export function sweep(items, index, thresholds = THRESHOLDS, margins = MARGINS) {
  const all = thresholds.flatMap((threshold) => margins.map((margin) => evaluate(items, index, { threshold, margin })));
  const safe = all.filter((r) => r.wrong === 0);
  const best = safe.sort((a, b) => b.correct - a.correct || b.threshold - a.threshold || a.margin - b.margin)[0] || null;
  return { all, best };
}

async function embed(texts) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (a token with the Workers AI permission).");
  const out = [];
  for (let i = 0; i < texts.length; i += 50) {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${MODEL}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: texts.slice(i, i + 50) }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !Array.isArray(body.result?.data)) throw new Error(`Workers AI returned ${r.status}: ${JSON.stringify(body).slice(0, 300)}`);
    out.push(...body.result.data);
  }
  return out;
}

const f3 = (v) => (typeof v === "number" ? v.toFixed(3) : "  -  ");

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, d) => { const i = args.indexOf("--" + name); return i >= 0 ? Number(args[i + 1]) : d; };
  const index = buildIndex(readJson("../../pipeline/common_questions.json"), readJson("../src/intent-vectors.json"));
  if (!index.ok) throw new Error(`src/intent-vectors.json is ${index.reason}: run python -m pipeline.embed_intents first`);
  const { queries } = readJson("../test/calibration.json");
  const vectors = await embed(queries.map((q) => normalizeQuery(q.query)));
  const items = queries.map((q, i) => ({ ...q, ranked: rankIntents(l2Normalize(vectors[i]), index) }));

  console.log(`\n${queries.length} labelled questions (${queries.filter((q) => q.intent !== "none").length} with an intent)\n`);
  console.log("best   second  label -> best intent (second) | question");
  for (const it of items) {
    const [a, b] = it.ranked;
    console.log(`${f3(a?.score)}  ${f3(b?.score)}  ${it.intent} -> ${a?.id} (${b?.id}) | ${it.query}`);
  }

  const { all, best } = sweep(items, index);
  console.log("\nthreshold margin  correct wrong missed llm-ok");
  for (const r of all.filter((r) => r.margin === 0.03 || (best && r.threshold === best.threshold)))
    console.log(`  ${r.threshold.toFixed(2)}     ${r.margin.toFixed(2)}   ${String(r.correct).padStart(5)} ${String(r.wrong).padStart(5)} ${String(r.missed).padStart(6)} ${String(r.llm).padStart(6)}`);

  const chosen = evaluate(items, index, { threshold: opt("threshold", 0.7), margin: opt("margin", 0.03) });
  console.log(`\nWith SIMILARITY_THRESHOLD=${chosen.threshold} MARGIN=${chosen.margin}: ${chosen.correct} correct instant answers, ` +
    `${chosen.wrong} wrong, ${chosen.missed} sent to the LLM that could have been instant, ${chosen.llm} correctly sent to the LLM.`);
  for (const w of chosen.wrongs) console.log(`  WRONG  ${w.query}  (label ${w.label}, got ${w.got} at ${f3(w.score)})`);
  for (const m of chosen.misses) console.log(`  missed ${m.query}  (label ${m.label}: ${m.reason})`);
  if (best) console.log(`\nRecommended: SIMILARITY_THRESHOLD=${best.threshold} MARGIN=${best.margin} ` +
    `(${best.correct} of ${queries.length} answered at once, none wrong).`);
  else console.log("\nEvery setting gives at least one wrong instant answer: add guards, examples or llm_anchors, rebuild the vectors and run again.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
