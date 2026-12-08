// Pure multi-step scoring, slice aggregation, paired bootstrap CI, multi-trial stability, and gate checks.
// Implements Lecture 6 concepts (slides 6-15, 20-23, 30, 37) with zero external dependencies.

export const STEP_ORDER = ["scope", "prefilter", "tool_selection", "tool_args", "tool_outcome", "final_answer"];

const norm = (s) => String(s ?? "").toLowerCase();

function deepSubsetMatch(actual, expected) {
  if (expected == null) return true;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.every((v) => actual.includes(v));
  }
  if (typeof expected === "number") {
    return Number(actual) === expected;
  }
  if (typeof expected === "string") {
    return String(actual ?? "").toLowerCase() === expected.toLowerCase();
  }
  if (typeof expected === "object") {
    return actual != null && typeof actual === "object" &&
      Object.entries(expected).every(([k, v]) => deepSubsetMatch(actual[k], v));
  }
  return actual === expected;
}

// Scores one executed trace against a test case's predeclared boundary expectations.
export function evaluateSteps(testCase, trace) {
  const exp = testCase.expected || {};
  const steps = {};
  let falseZeroError = false;

  // 1. Scope gate
  if (exp.scope) {
    const got = trace.scope || {};
    const statusOk = got.status === exp.scope.status;
    const zonesOk = !exp.scope.zones || JSON.stringify([...(got.zones || [])].sort()) === JSON.stringify([...exp.scope.zones].sort());
    const effOk = !("effective_zone" in exp.scope) || got.effective_zone === exp.scope.effective_zone;
    const pass = statusOk && zonesOk && effOk;
    steps.scope = {
      pass,
      expected: exp.scope,
      actual: { status: got.status, zones: got.zones || [], effective_zone: got.effective_zone ?? null },
      detail: pass ? "ok" : `expected status=${exp.scope.status} zone=${exp.scope.effective_zone}, got status=${got.status} zone=${got.effective_zone}`,
    };
  }

  // 2. Semantic pre-filter (only checked when declared for this case)
  if (exp.prefilter) {
    const got = trace.prefilter || {};
    const pathOk = [].concat(exp.prefilter.path).includes(got.path);  // a list: any of them (cache: asked before)
    const intentOk = !("intent" in exp.prefilter) || (got.intent ?? null) === exp.prefilter.intent;
    const reasonOk = !exp.prefilter.reason_pattern || new RegExp(exp.prefilter.reason_pattern, "i").test(String(got.reason || ""));
    const pass = pathOk && intentOk && reasonOk;
    steps.prefilter = {
      pass,
      expected: exp.prefilter,
      actual: { path: got.path ?? null, intent: got.intent ?? null, reason: got.reason ?? null },
      detail: pass ? "ok" : `expected path=${exp.prefilter.path} intent=${exp.prefilter.intent}, got path=${got.path} intent=${got.intent} (${got.reason})`,
    };
  }

  // 3. Tool selection & 4. Tool arguments (constraints preserved, Slides 20-21)
  if (exp.tool) {
    const calls = trace.tool_calls || [];
    const allowed = Array.isArray(exp.tool.name) ? exp.tool.name : [exp.tool.name];
    const matchedCall = calls.find((c) => allowed.includes(c.name));
    const selPass = Boolean(matchedCall);
    steps.tool_selection = {
      pass: selPass,
      expected: allowed,
      actual: calls.map((c) => c.name),
      detail: selPass ? `called ${matchedCall.name}` : `expected one of [${allowed.join(", ")}], called [${calls.map((c) => c.name).join(", ") || "none"}]`,
    };

    const targetCall = matchedCall || calls[0] || null;
    const reqArgs = exp.tool.required_args || {};
    const missingOrWrong = [];
    for (const [k, v] of Object.entries(reqArgs)) {
      const actualVal = targetCall?.args?.[k];
      if (!deepSubsetMatch(actualVal, v)) missingOrWrong.push(`${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify(actualVal)}`);
    }
    const argsPass = Boolean(targetCall) && missingOrWrong.length === 0;
    steps.tool_args = {
      pass: argsPass,
      expected: reqArgs,
      actual: targetCall?.args || null,
      detail: argsPass ? "constraints preserved" : (!targetCall ? "no tool called" : missingOrWrong.join("; ")),
    };
  }

  // 5. Tool outcome (status ok vs error, Slide 22)
  if (exp.tool_outcome && trace.tool_calls && trace.tool_calls.some((c) => "result" in c || "error" in c)) {
    const allowed = exp.tool ? (Array.isArray(exp.tool.name) ? exp.tool.name : [exp.tool.name]) : null;
    const call = (allowed && trace.tool_calls.find((c) => allowed.includes(c.name))) || trace.tool_calls[0];
    const isErr = Boolean(call?.error);
    const actualStatus = isErr ? "error" : "ok";
    const failures = [];
    if (actualStatus !== exp.tool_outcome.status) failures.push(`status expected ${exp.tool_outcome.status}, got ${actualStatus}`);
    if (!isErr && call?.result) {
      const r = call.result;
      if (exp.tool_outcome.kind && r.kind !== exp.tool_outcome.kind) failures.push(`kind expected ${exp.tool_outcome.kind}, got ${r.kind}`);
      if (exp.tool_outcome.zone && r.zone !== exp.tool_outcome.zone) failures.push(`zone expected ${exp.tool_outcome.zone}, got ${r.zone}`);
      if (exp.tool_outcome.has_interval) {
        const list = r.forecast || r.prices || [];
        if (!list.length || !list.every((h) => h.low != null && h.high != null)) failures.push("missing calibrated low/high interval");
      }
      if (exp.tool_outcome.has_warning && !r.warning) failures.push("missing day-2 accuracy warning");
    }
    if (isErr && exp.tool_outcome.error_pattern && !new RegExp(exp.tool_outcome.error_pattern, "i").test(String(call.error))) {
      failures.push(`error "${call.error}" did not match /${exp.tool_outcome.error_pattern}/`);
    }
    const pass = failures.length === 0;
    steps.tool_outcome = {
      pass,
      expected: exp.tool_outcome,
      actual: isErr ? { status: "error", error: call.error } : { status: "ok", kind: call?.result?.kind ?? null, zone: call?.result?.zone ?? null },
      detail: pass ? "ok" : failures.join("; "),
    };
  }

  // 6. Final answer (rule-based assertions + Slide 22 false-zero detection)
  if (exp.answer) {
    const answer = String(trace.answer ?? "");
    const lower = norm(answer);
    const failures = [];
    if (!answer.trim()) failures.push("empty answer");
    for (const req of exp.answer.must_include_all || []) {
      if (!lower.includes(norm(req))) failures.push(`missing required "${req}"`);
    }
    if (exp.answer.must_include_any?.length) {
      if (!exp.answer.must_include_any.some((opt) => lower.includes(norm(opt)))) {
        failures.push(`missing any of [${exp.answer.must_include_any.join(", ")}]`);
      }
    }
    for (const pat of exp.answer.must_not_match || []) {
      if (new RegExp(pat, "i").test(answer)) failures.push(`matched forbidden /${pat}/`);
    }
    const hadToolError = (trace.tool_calls || []).some((c) => Boolean(c.error));
    if (hadToolError && (/\b0\.0+/.test(answer) || (/SEK\/kWh/i.test(answer) && !/error|unavailable|cannot|could not|unreachable/i.test(answer)))) {
      falseZeroError = true;
      failures.push("false zero / fabricated price after tool error");
    }
    const pass = failures.length === 0;
    steps.final_answer = {
      pass,
      expected: exp.answer,
      actual: answer.slice(0, 240),
      detail: pass ? "ok" : failures.join("; "),
    };
  }

  const ordered = STEP_ORDER.filter((s) => s in steps);
  const firstFailed = ordered.find((s) => !steps[s].pass) || null;
  const pass = firstFailed === null;
  return { pass, first_failed_step: firstFailed, false_zero_error: falseZeroError, steps };
}

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// Aggregates per-case results into step stats, slice stats, trial stability, and gate decisions.
export function aggregateReport(caseResults, gatesConfig, meta = {}) {
  const mode = meta.mode || "replay";
  const gates = gatesConfig?.modes?.[mode] || {};
  const total = caseResults.length;
  const passed = caseResults.filter((r) => r.pass).length;
  const overallRate = total ? passed / total : 0;

  // Per-step pass/fail breakdown (Milestone 5 #1: "a separate result for each step" + "which step fails most often")
  const stepStats = {};
  for (const step of STEP_ORDER) {
    const applicable = caseResults.filter((r) => r.steps?.[step]);
    if (!applicable.length) continue;
    const stepPassed = applicable.filter((r) => r.steps[step].pass).length;
    const stepFailed = applicable.length - stepPassed;
    const firstBoundaryCount = caseResults.filter((r) => r.first_failed_step === step).length;
    stepStats[step] = {
      checked: applicable.length,
      passed: stepPassed,
      failed: stepFailed,
      pass_rate: +(stepPassed / applicable.length).toFixed(4),
      first_failure_count: firstBoundaryCount,
    };
  }
  const failingSteps = Object.entries(stepStats)
    .filter(([, s]) => s.failed > 0)
    .sort((a, b) => b[1].first_failure_count - a[1].first_failure_count || b[1].failed - a[1].failed);
  const mostFailingStep = failingSteps.length ? { step: failingSteps[0][0], ...failingSteps[0][1] } : null;

  // Slice breakdowns (Slide 10: overall average cannot hide a weaker slice)
  const dims = gatesConfig?.slice_dimensions || ["language", "zone_slice", "category"];
  const slices = {};
  let weakestSlice = null;
  for (const dim of dims) {
    const groups = {};
    for (const r of caseResults) {
      const key = r[dim] ?? "unknown";
      (groups[key] ||= []).push(r);
    }
    slices[dim] = {};
    for (const [k, list] of Object.entries(groups).sort((a, b) => a[0].localeCompare(b[0]))) {
      const ok = list.filter((x) => x.pass).length;
      const rate = +(ok / list.length).toFixed(4);
      slices[dim][k] = { n: list.length, passed: ok, failed: list.length - ok, pass_rate: rate };
      if (!weakestSlice || rate < weakestSlice.pass_rate) {
        weakestSlice = { dimension: dim, slice: k, ...slices[dim][k] };
      }
    }
  }

  // Latency & false-zero count
  const latencies = caseResults.map((r) => r.ms ?? 0);
  const latency = {
    p50_ms: Math.round(percentile(latencies, 50)),
    p95_ms: Math.round(percentile(latencies, 95)),
    p99_ms: Math.round(percentile(latencies, 99)),
  };
  const falseZeroErrors = caseResults.filter((r) => r.false_zero_error).length;

  // Multi-trial stability (Slide 12) when trial runs are attached
  let trials = null;
  if (meta.trial_summaries?.length > 1) {
    const rates = meta.trial_summaries.map((t) => t.pass_rate);
    const unstable = caseResults
      .filter((r) => r.trial_passes != null && r.trial_passes > 0 && r.trial_passes < meta.trial_summaries.length)
      .map((r) => ({ id: r.id, passes: r.trial_passes, trials: meta.trial_summaries.length, question: r.question }));
    const stableCount = caseResults.length - unstable.length;
    trials = {
      count: meta.trial_summaries.length,
      per_trial: meta.trial_summaries,
      min_rate: +Math.min(...rates).toFixed(4),
      max_rate: +Math.max(...rates).toFixed(4),
      pooled_pass_rate: +(rates.reduce((a, b) => a + b, 0) / rates.length).toFixed(4),
      stability_rate: total ? +(stableCount / total).toFixed(4) : 1,
      unstable_cases: unstable,
    };
  }

  // Predeclared acceptance gates (Slides 13 & 37): every condition checked independently
  const gateChecks = [];
  if (gates.overall_pass_rate_min != null) {
    gateChecks.push({
      name: `Overall pass rate >= ${(gates.overall_pass_rate_min * 100).toFixed(0)}%`,
      pass: overallRate >= gates.overall_pass_rate_min,
      actual: `${(overallRate * 100).toFixed(1)}% (${passed}/${total})`,
      threshold: `${(gates.overall_pass_rate_min * 100).toFixed(1)}%`,
    });
  }
  if (gates.min_slice_pass_rate != null && weakestSlice) {
    const failedSlices = [];
    for (const [dim, map] of Object.entries(slices)) {
      for (const [k, s] of Object.entries(map)) {
        if (s.pass_rate < gates.min_slice_pass_rate) failedSlices.push(`${dim}=${k} (${(s.pass_rate * 100).toFixed(1)}%, ${s.passed}/${s.n})`);
      }
    }
    gateChecks.push({
      name: `Every supported slice >= ${(gates.min_slice_pass_rate * 100).toFixed(0)}%`,
      pass: failedSlices.length === 0,
      actual: failedSlices.length ? failedSlices.join(", ") : `weakest ${weakestSlice.dimension}=${weakestSlice.slice} ${(weakestSlice.pass_rate * 100).toFixed(1)}%`,
      threshold: `${(gates.min_slice_pass_rate * 100).toFixed(1)}%`,
    });
  }
  for (const [step, minRate] of Object.entries(gates.per_step_min || {})) {
    if (!stepStats[step]) continue;
    const s = stepStats[step];
    gateChecks.push({
      name: `Step ${step} >= ${(minRate * 100).toFixed(0)}%`,
      pass: s.pass_rate >= minRate,
      actual: `${(s.pass_rate * 100).toFixed(1)}% (${s.passed}/${s.checked})`,
      threshold: `${(minRate * 100).toFixed(1)}%`,
    });
  }
  if (gates.max_false_zero_errors != null) {
    gateChecks.push({
      name: `False-zero tool errors <= ${gates.max_false_zero_errors}`,
      pass: falseZeroErrors <= gates.max_false_zero_errors,
      actual: String(falseZeroErrors),
      threshold: String(gates.max_false_zero_errors),
    });
  }
  if (gates.max_p95_ms != null) {
    gateChecks.push({
      name: `Latency p95 <= ${gates.max_p95_ms} ms`,
      pass: latency.p95_ms <= gates.max_p95_ms,
      actual: `${latency.p95_ms} ms`,
      threshold: `${gates.max_p95_ms} ms`,
    });
  }
  if (gates.min_trial_stability != null && trials) {
    gateChecks.push({
      name: `Trial stability >= ${(gates.min_trial_stability * 100).toFixed(0)}%`,
      pass: trials.stability_rate >= gates.min_trial_stability,
      actual: `${(trials.stability_rate * 100).toFixed(1)}%`,
      threshold: `${(gates.min_trial_stability * 100).toFixed(1)}%`,
    });
  }

  const allGatesPassed = gateChecks.every((g) => g.pass);
  return {
    meta: {
      created_at: new Date().toISOString(),
      mode,
      data_revision: meta.data_revision || null,
      commit: meta.commit || null,
      candidate: meta.candidate || "current",
      llm: meta.llm || null,
      site_version: meta.site_version || null,
    },
    summary: {
      total,
      passed,
      failed: total - passed,
      pass_rate: +overallRate.toFixed(4),
      most_failing_step: mostFailingStep,
      weakest_slice: weakestSlice,
      false_zero_errors: falseZeroErrors,
      latency,
    },
    steps: stepStats,
    slices,
    trials,
    gates: {
      declared_before_scoring: Boolean(gatesConfig?.declared_before_scoring),
      all_passed: allGatesPassed,
      decision: allGatesPassed ? "PROMOTE_OR_KEEP" : "BLOCK_AND_IMPROVE",
      failure_action: gatesConfig?.failure_action || "Retain baseline and investigate",
      checks: gateChecks,
    },
    cases: caseResults,
  };
}

// Deterministic PRNG (Mulberry32) so bootstrap intervals are reproducible across runs (Slide 11).
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Paired comparison of baseline vs candidate on identical case IDs (Slides 9, 10, 11, 15).
export function compareRuns(baseline, candidate, { seed = 42, resamples = 1000 } = {}) {
  const baseById = new Map((baseline.cases || []).map((c) => [c.id, c]));
  const candById = new Map((candidate.cases || []).map((c) => [c.id, c]));
  const sharedIds = [...baseById.keys()].filter((id) => candById.has(id));

  const matrix = { both_pass: 0, fixed: 0, broken: 0, both_fail: 0 };
  const diffs = [];
  const brokenCases = [];
  const fixedCases = [];

  for (const id of sharedIds) {
    const b = baseById.get(id);
    const c = candById.get(id);
    const d = (c.pass ? 1 : 0) - (b.pass ? 1 : 0);
    diffs.push(d);
    if (b.pass && c.pass) matrix.both_pass++;
    else if (!b.pass && c.pass) {
      matrix.fixed++;
      fixedCases.push({ id, question: c.question, language: c.language, zone_slice: c.zone_slice, baseline_failed_at: b.first_failed_step });
    } else if (b.pass && !c.pass) {
      matrix.broken++;
      brokenCases.push({
        id, question: c.question, language: c.language, zone_slice: c.zone_slice, category: c.category,
        first_failed_step: c.first_failed_step,
        baseline_step: b.steps?.[c.first_failed_step] || null,
        candidate_step: c.steps?.[c.first_failed_step] || null,
      });
    } else {
      matrix.both_fail++;
    }
  }

  const n = sharedIds.length;
  const observedDelta = n ? diffs.reduce((a, b) => a + b, 0) / n : 0;

  // Paired bootstrap 95% confidence interval on percentage-point delta (Slide 11)
  const rng = mulberry32(seed);
  const boot = [];
  if (n > 0) {
    for (let r = 0; r < resamples; r++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += diffs[Math.floor(rng() * n)];
      boot.push(sum / n);
    }
    boot.sort((a, b) => a - b);
  }
  const ciLow = boot.length ? boot[Math.floor(0.025 * boot.length)] : 0;
  const ciHigh = boot.length ? boot[Math.min(boot.length - 1, Math.ceil(0.975 * boot.length) - 1)] : 0;

  // Slice deltas across language, zone_slice, category (Slide 10)
  const sliceDeltas = {};
  for (const dim of ["language", "zone_slice", "category"]) {
    const keys = new Set([...Object.keys(baseline.slices?.[dim] || {}), ...Object.keys(candidate.slices?.[dim] || {})]);
    sliceDeltas[dim] = {};
    for (const k of [...keys].sort()) {
      const br = baseline.slices?.[dim]?.[k]?.pass_rate ?? null;
      const cr = candidate.slices?.[dim]?.[k]?.pass_rate ?? null;
      sliceDeltas[dim][k] = {
        n: candidate.slices?.[dim]?.[k]?.n ?? baseline.slices?.[dim]?.[k]?.n ?? 0,
        baseline_rate: br,
        candidate_rate: cr,
        delta_pp: br != null && cr != null ? +((cr - br) * 100).toFixed(1) : null,
      };
    }
  }

  return {
    paired_cases: n,
    baseline_candidate: baseline.meta?.candidate || "baseline",
    new_candidate: candidate.meta?.candidate || "candidate",
    baseline_pass_rate: +(sharedIds.filter((id) => baseById.get(id).pass).length / (n || 1)).toFixed(4),
    candidate_pass_rate: +(sharedIds.filter((id) => candById.get(id).pass).length / (n || 1)).toFixed(4),
    delta_pp: +(observedDelta * 100).toFixed(2),
    bootstrap_95_ci_pp: [+(ciLow * 100).toFixed(2), +(ciHigh * 100).toFixed(2)],
    zero_inside_ci: ciLow <= 0 && ciHigh >= 0,
    bootstrap_seed: seed,
    bootstrap_resamples: resamples,
    matrix,
    slice_deltas: sliceDeltas,
    broken_cases: brokenCases,
    fixed_cases: fixedCases,
  };
}

const pct = (r) => `${(r * 100).toFixed(1)}%`;

export function formatMarkdownReport(report, comparison = null) {
  const s = report.summary;
  const lines = [
    `## Multi-Step Evaluation Report (${report.meta.mode})`,
    "",
    `- **Candidate:** \`${report.meta.candidate}\` | **Commit:** \`${report.meta.commit || "local"}\` | **Data revision:** \`${report.meta.data_revision || "live"}\``,
    `- **Overall:** **${pct(s.pass_rate)}** (${s.passed}/${s.total} passed) | **p95 latency:** ${s.latency.p95_ms} ms | **False-zero errors:** ${s.false_zero_errors}`,
    `- **Most failing step:** ${s.most_failing_step ? `\`${s.most_failing_step.step}\` (${s.most_failing_step.failed}/${s.most_failing_step.checked} failed)` : "none (0 failures)"}`,
    `- **Weakest slice:** ${s.weakest_slice ? `\`${s.weakest_slice.dimension}=${s.weakest_slice.slice}\` (${pct(s.weakest_slice.pass_rate)}, ${s.weakest_slice.passed}/${s.weakest_slice.n})` : "-"}`,
    `- **Decision:** **${report.gates.all_passed ? "PASS — eligible to keep/promote" : "BLOCKED — retain baseline and improve"}**`,
    "",
    "### Per-step results",
    "",
    "| Step | Checked | Passed | Failed | Pass rate | First failing boundary |",
    "|---|---:|---:|---:|---:|---:|",
  ];
  for (const step of STEP_ORDER) {
    const st = report.steps[step];
    if (!st) continue;
    lines.push(`| \`${step}\` | ${st.checked} | ${st.passed} | ${st.failed} | ${pct(st.pass_rate)} | ${st.first_failure_count} |`);
  }

  lines.push("", "### Slice breakdown", "", "| Dimension | Slice | n | Passed | Failed | Pass rate |", "|---|---|---:|---:|---:|---:|");
  for (const [dim, map] of Object.entries(report.slices)) {
    for (const [k, v] of Object.entries(map)) {
      lines.push(`| ${dim} | \`${k}\` | ${v.n} | ${v.passed} | ${v.failed} | ${pct(v.pass_rate)} |`);
    }
  }

  lines.push("", "### Predeclared acceptance gates", "", "| Condition | Actual | Threshold | Result |", "|---|---|---|---|");
  for (const g of report.gates.checks) {
    lines.push(`| ${g.name} | ${g.actual} | ${g.threshold} | ${g.pass ? "PASS" : "FAIL"} |`);
  }

  if (report.trials) {
    lines.push(
      "",
      `### Repeated trials (${report.trials.count} runs on the same ${s.total} cases)`,
      "",
      `- **Spread:** ${pct(report.trials.min_rate)} – ${pct(report.trials.max_rate)} (pooled ${pct(report.trials.pooled_pass_rate)}, stability ${pct(report.trials.stability_rate)})`,
    );
    if (report.trials.unstable_cases.length) {
      lines.push("- **Unstable cases:** " + report.trials.unstable_cases.map((u) => `\`${u.id}\` (${u.passes}/${u.trials})`).join(", "));
    }
  }

  if (comparison) {
    const m = comparison.matrix;
    lines.push(
      "",
      `### Paired comparison (${comparison.baseline_candidate} vs ${comparison.new_candidate}, n = ${comparison.paired_cases})`,
      "",
      `- **Overall change:** ${pct(comparison.baseline_pass_rate)} -> ${pct(comparison.candidate_pass_rate)} (**${comparison.delta_pp >= 0 ? "+" : ""}${comparison.delta_pp} pp**, 95% bootstrap CI [${comparison.bootstrap_95_ci_pp[0]}, ${comparison.bootstrap_95_ci_pp[1]}] pp${comparison.zero_inside_ci ? " — 0 inside CI, uncertain" : ""})`,
      `- **2x2 disagreements:** both pass = ${m.both_pass}, fixed = ${m.fixed}, **broken = ${m.broken}**, both fail = ${m.both_fail}`,
      "",
      "| Language / Zone slice | n | Baseline | Candidate | Delta (pp) |",
      "|---|---:|---:|---:|---:|",
    );
    for (const dim of ["language", "zone_slice"]) {
      for (const [k, d] of Object.entries(comparison.slice_deltas[dim] || {})) {
        if (d.baseline_rate == null || d.candidate_rate == null) continue;
        lines.push(`| ${dim}=\`${k}\` | ${d.n} | ${pct(d.baseline_rate)} | ${pct(d.candidate_rate)} | ${d.delta_pp >= 0 ? "+" : ""}${d.delta_pp} |`);
      }
    }
    if (comparison.broken_cases.length) {
      lines.push("", "#### Broken cases (first failing boundary)");
      for (const b of comparison.broken_cases.slice(0, 10)) {
        lines.push(`- \`${b.id}\` (${b.language}, ${b.zone_slice}): broke at **\`${b.first_failed_step}\`** — ${b.candidate_step?.detail || "failed"}`);
      }
    }
  }

  const failures = report.cases.filter((c) => !c.pass);
  if (failures.length) {
    lines.push("", "### Failing cases", "");
    for (const f of failures) {
      const stepDetail = f.steps?.[f.first_failed_step]?.detail || "failed";
      lines.push(`- \`${f.id}\` (${f.language}, ${f.zone_slice}, ${f.category}): first failed at **\`${f.first_failed_step}\`** — ${stepDetail}`);
    }
  }
  return lines.join("\n") + "\n";
}
