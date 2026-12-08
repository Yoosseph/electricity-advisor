// Multi-step evaluation runner for electricity-advisor (Lecture 6 & Milestone 5).
//
// Modes:
//   1. replay (default): deterministic offline replay of eval/cases.json against the real Worker scope gate,
//      semantic pre-filter and MCP tools backed by a fixed data snapshot (data revision D1-2026-11-26).
//      Fast, zero secrets, runs in CI on every PR/push.
//   2. live: sends the same fixed cases to a running site's POST /api/chat (+ GET /version) across N trials.
//
// Usage:
//   node eval/run.mjs
//   node eval/run.mjs --out eval/reports/baseline.json --markdown eval/reports/baseline.md
//   node eval/run.mjs --simulate-bug drop_zone_sv --compare eval/reports/baseline.json
//   node eval/run.mjs --mode live --url https://<site> --llm nemotron --trials 3
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname } from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

// Worker modules import JSON files without import attributes (handled by Wrangler's bundler); add them for Node.
register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s, c, next) { const r = await next(s, c); return r.url.endsWith('.json') ? { ...r, importAttributes: { type: 'json' } } : r; }"
));

const { chatZone, checkScope, scopeStatus } = await import("../worker/src/scope.js");
const { answerFromCommonQuestions } = await import("../worker/src/prefilter.js");
const { callTool } = await import("../worker/src/mcp.js");
const { DEFAULT_ZONE } = await import("../worker/src/zones.js");
const {
  COMMON, SNAPSHOT_NOW_MS, SNAPSHOT_VECTORS, createSnapshotEnv, planReplayToolCall, replayCrossEncoder, synthesizeReplayAnswer,
} = await import("./fixture.mjs");
const { aggregateReport, compareRuns, evaluateSteps, formatMarkdownReport } = await import("./scoring.mjs");

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

function gitCommit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7);
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "local";
  }
}

// Executes one case deterministically against the real Worker modules + fixed snapshot D1.
async function runReplayCase(testCase, { simulateBug = null } = {}) {
  const started = performance.now();
  const messages = [...(testCase.prior_messages || []), { role: "user", content: testCase.question }];
  const env = createSnapshotEnv({ fault: testCase.fault || null, ce: testCase.ce || null });

  // Step 1: Scope gate (real worker/src/scope.js)
  const scope = checkScope(testCase.question);
  const status = scopeStatus(scope);
  const effectiveZone = scope.reply ? null : chatZone(messages, scope);
  const trace = {
    scope: { status, zones: scope.zones, effective_zone: effectiveZone, reply: scope.reply || null },
    prefilter: null,
    tool_calls: [],
    answer: "",
  };

  if (scope.reply) {
    trace.answer = scope.reply;
  } else {
    // Step 2: Semantic pre-filter (real worker/src/prefilter.js) when Fast answers is on & default zone
    let answeredByPrefilter = false;
    if (testCase.reasoning === false && effectiveZone === DEFAULT_ZONE) {
      // With the cross-encoder on, its calls get the recorded scores instead of the network (fixture.mjs).
      const realFetch = globalThis.fetch;
      if (env.CE_URL) globalThis.fetch = replayCrossEncoder;
      let result;
      try {
        result = await answerFromCommonQuestions(env, testCase.question, COMMON, SNAPSHOT_VECTORS, SNAPSHOT_NOW_MS);
      } finally {
        globalThis.fetch = realFetch;
      }
      const { text, ...decision } = result;
      trace.prefilter = decision;
      if (text) {
        trace.answer = text;
        answeredByPrefilter = true;
      }
    }

    // Step 3-5: Tool call planning -> real worker/src/mcp.js callTool -> answer synthesis
    if (!answeredByPrefilter && testCase.expected.tool) {
      const planned = planReplayToolCall(testCase, effectiveZone, simulateBug);
      const callsToRun = [planned];
      // Multi-zone comparison case (ev-20): call both zones
      if (testCase.id === "ev-20") {
        callsToRun.push({ name: planned.name, args: { ...planned.args, zone: "SE4" } });
      }
      for (const c of callsToRun) {
        // Mirror index.js line 411: when a single zone is determined by scope gate, normally the gate's zone wins;
        // simulateBug === "drop_zone_sv" simulates a bug where that forwarding is broken for Swedish queries.
        const forwardedArgs = effectiveZone && simulateBug !== "drop_zone_sv" ? { ...c.args, zone: effectiveZone } : c.args;
        try {
          const result = await callTool(env, c.name, forwardedArgs);
          trace.tool_calls.push({ name: c.name, args: forwardedArgs, result });
        } catch (e) {
          trace.tool_calls.push({ name: c.name, args: forwardedArgs, error: String(e?.message || e) });
        }
      }
      trace.answer = synthesizeReplayAnswer(testCase, trace.tool_calls, simulateBug);
    }
  }

  const scored = evaluateSteps(testCase, trace);
  return {
    id: testCase.id,
    question: testCase.question,
    language: testCase.language,
    zone_slice: testCase.zone_slice,
    category: testCase.category,
    ms: Math.round(performance.now() - started),
    ...scored,
    trace,
  };
}

// Executes one case against a live running Worker (/api/chat NDJSON stream).
async function runLiveCase(testCase, { baseUrl, llm = "nemotron", timeoutMs = 25000 }) {
  const started = performance.now();
  const messages = [...(testCase.prior_messages || []), { role: "user", content: testCase.question }];
  const scope = checkScope(testCase.question);
  const status = scopeStatus(scope);
  const effectiveZone = scope.reply ? null : chatZone(messages, scope);

  const trace = {
    scope: { status, zones: scope.zones, effective_zone: effectiveZone, reply: scope.reply || null },
    prefilter: null,
    tool_calls: [],
    answer: "",
    stream_error: null,
  };

  try {
    const r = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "electricity-advisor-eval" },
      body: JSON.stringify({ messages, reasoning: testCase.reasoning !== false, llm }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) {
      trace.stream_error = `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`;
    } else {
      const body = await r.text();
      for (const line of body.split("\n").map((l) => l.trim()).filter(Boolean)) {
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.prefilter) trace.prefilter = ev.prefilter;
        if (ev.tool) {
          let parsed = {};
          try { parsed = JSON.parse(ev.args || "{}"); } catch { parsed = { raw: ev.args }; }
          trace.tool_calls.push({ name: ev.tool, args: parsed });
        }
        if (ev.text) trace.answer += ev.text;
        if (ev.error) trace.stream_error = ev.error;
      }
    }
  } catch (e) {
    trace.stream_error = String(e?.message || e);
  }
  if (trace.stream_error && !trace.answer) trace.answer = `Error: ${trace.stream_error}`;

  const scored = evaluateSteps(testCase, trace);
  return {
    id: testCase.id,
    question: testCase.question,
    language: testCase.language,
    zone_slice: testCase.zone_slice,
    category: testCase.category,
    ms: Math.round(performance.now() - started),
    ...scored,
    trace,
  };
}

export async function runSuite(options = {}) {
  const mode = options.mode || "replay";
  const casesData = readJson(options.casesPath || here("./cases.json"));
  const gatesData = readJson(options.gatesPath || here("./gates.json"));
  const trials = Math.max(1, Number(options.trials || 1));

  let cases = casesData.cases;
  if (options.caseIds?.length) {
    const keep = new Set(options.caseIds);
    cases = cases.filter((c) => keep.has(c.id));
  }
  // Fault-injection cases (db_down) cannot be triggered remotely on production in live mode.
  if (mode === "live") cases = cases.filter((c) => !c.fault);

  let siteVersion = null;
  const baseUrl = options.url?.replace(/\/$/, "");
  if (mode === "live") {
    if (!baseUrl) throw new Error("--url <SITE_URL> is required in live mode");
    try {
      const r = await fetch(`${baseUrl}/version`, { signal: AbortSignal.timeout(10000) });
      if (r.ok) siteVersion = await r.json();
    } catch { /* recorded as null */ }
  }

  const trialRuns = [];
  for (let t = 1; t <= trials; t++) {
    const results = [];
    for (const tc of cases) {
      const res = mode === "live"
        ? await runLiveCase(tc, { baseUrl, llm: options.llm || "nemotron" })
        : await runReplayCase(tc, { simulateBug: options.simulateBug || null });
      results.push(res);
    }
    const passed = results.filter((r) => r.pass).length;
    trialRuns.push({ trial: t, passed, total: results.length, pass_rate: +(passed / (results.length || 1)).toFixed(4), results });
  }

  // Merge multi-trial counts onto the representative (latest) trial's case records.
  const latest = trialRuns.at(-1).results.map((r, idx) => {
    if (trials === 1) return r;
    const trialPasses = trialRuns.filter((tr) => tr.results[idx].pass).length;
    return { ...r, trial_passes: trialPasses, trials };
  });

  const candidateLabel = options.candidate || (options.simulateBug ? `candidate:${options.simulateBug}` : mode === "live" ? `live:${options.llm || "nemotron"}` : "replay:current");
  const report = aggregateReport(latest, gatesData, {
    mode,
    data_revision: mode === "live" ? (siteVersion?.data?.last_price_hour || "live") : casesData.data_revision,
    commit: mode === "live" ? (siteVersion?.commit || gitCommit()) : gitCommit(),
    candidate: candidateLabel,
    llm: mode === "live" ? (options.llm || "nemotron") : null,
    site_version: siteVersion,
    trial_summaries: trials > 1 ? trialRuns.map(({ trial, passed, total, pass_rate }) => ({ trial, passed, total, pass_rate })) : null,
  });

  let comparison = null;
  if (options.comparePath) {
    const raw = readJson(options.comparePath);
    const baseline = raw.report || raw;
    comparison = compareRuns(baseline, report, { seed: Number(options.seed || 42), resamples: Number(options.resamples || 1000) });
  }
  return { report, comparison };
}

function parseArgs(argv) {
  const opt = (name, def = null) => {
    const i = argv.indexOf("--" + name);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
  };
  const has = (name) => argv.includes("--" + name);
  const casesRaw = opt("cases");
  return {
    mode: opt("mode", "replay"),
    url: opt("url"),
    llm: opt("llm", "nemotron"),
    trials: Number(opt("trials", "1")),
    casesPath: opt("cases-file"),
    gatesPath: opt("gates-file"),
    caseIds: casesRaw ? casesRaw.split(",").map((s) => s.trim()).filter(Boolean) : null,
    candidate: opt("candidate"),
    simulateBug: opt("simulate-bug"),
    comparePath: opt("compare"),
    outPath: opt("out"),
    markdownPath: opt("markdown"),
    seed: Number(opt("seed", "42")),
    resamples: Number(opt("resamples", "1000")),
    noGate: has("no-gate"),
  };
}

function writeFileEnsureDir(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { report, comparison } = await runSuite(opts);
  const md = formatMarkdownReport(report, comparison);
  console.log(md);

  if (opts.outPath) writeFileEnsureDir(opts.outPath, JSON.stringify({ report, comparison }, null, 2) + "\n");
  if (opts.markdownPath) writeFileEnsureDir(opts.markdownPath, md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");

  if (!opts.noGate && !report.gates.all_passed) {
    console.error(`Evaluation gate FAILED (${report.gates.decision}): ${report.gates.failure_action}`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e.message || e); process.exit(1); });
}
