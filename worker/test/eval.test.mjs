// Unit and regression tests for the multi-step evaluation suite (eval/scoring.mjs and eval/run.mjs).
// Run with: cd worker && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateReport, compareRuns, evaluateSteps, formatMarkdownReport } from "../../eval/scoring.mjs";
import { runSuite } from "../../eval/run.mjs";

test("evaluateSteps catches dropped tool constraint at tool_args while tool_selection passes", () => {
  const tc = {
    id: "t-zone",
    expected: {
      scope: { status: "ok", zones: ["SE4"], effective_zone: "SE4" },
      tool: { name: "get_average_price", required_args: { zone: "SE4", date: "2026-11-26" } },
      tool_outcome: { status: "ok", kind: "confirmed", zone: "SE4" },
      answer: { must_include_all: ["SE4", "1.124"] },
    },
  };
  const trace = {
    scope: { status: "ok", zones: ["SE4"], effective_zone: "SE4" },
    tool_calls: [{ name: "get_average_price", args: { zone: "SE3", date: "2026-11-26" }, result: { kind: "confirmed", zone: "SE3", mean: 0.785 } }],
    answer: "Average price is 0.785 SEK/kWh.",
  };
  const res = evaluateSteps(tc, trace);
  assert.equal(res.pass, false);
  assert.equal(res.steps.scope.pass, true);
  assert.equal(res.steps.tool_selection.pass, true);
  assert.equal(res.steps.tool_args.pass, false);
  assert.equal(res.first_failed_step, "tool_args");
});

test("evaluateSteps flags false-zero answer after tool error (Slide 22)", () => {
  const tc = {
    id: "t-err",
    expected: {
      tool: { name: "get_average_price", required_args: { zone: "SE3" } },
      tool_outcome: { status: "error", error_pattern: "unavailable" },
      answer: { must_include_any: ["unavailable", "error"] },
    },
  };
  const trace = {
    tool_calls: [{ name: "get_average_price", args: { zone: "SE3" }, error: "D1 database unavailable" }],
    answer: "The average electricity price is 0.00 SEK/kWh.",
  };
  const res = evaluateSteps(tc, trace);
  assert.equal(res.pass, false);
  assert.equal(res.false_zero_error, true);
  assert.equal(res.first_failed_step, "final_answer");
});

test("aggregateReport blocks candidate when one slice regresses even if overall pass rate clears threshold (Slides 10 & 13)", () => {
  const mk = (id, language, pass) => ({
    id, question: id, language, zone_slice: "SE3", category: "confirmed_price", ms: 10,
    pass, first_failed_step: pass ? null : "tool_args", false_zero_error: false,
    steps: { tool_args: { pass } },
  });
  const results = [
    ...Array.from({ length: 9 }, (_, i) => mk(`en-${i}`, "en", true)),
    mk("sv-1", "sv", true),
    mk("sv-2", "sv", false),
  ];
  const gates = {
    declared_before_scoring: true,
    slice_dimensions: ["language"],
    modes: { replay: { overall_pass_rate_min: 0.85, min_slice_pass_rate: 0.75 } },
  };
  const rep = aggregateReport(results, gates, { mode: "replay" });
  assert.ok(rep.summary.pass_rate >= 0.85);
  assert.equal(rep.slices.language.sv.pass_rate, 0.5);
  assert.equal(rep.summary.most_failing_step.step, "tool_args");
  assert.equal(rep.gates.all_passed, false);
  assert.equal(rep.gates.decision, "BLOCK_AND_IMPROVE");
});

test("compareRuns produces 2x2 disagreement counts, deterministic bootstrap 95% CI, and broken case diagnosis", () => {
  const mkReport = (passes, label) => {
    const cases = passes.map((p, i) => ({
      id: `c-${i}`, question: `Q${i}`, language: i < 2 ? "sv" : "en", zone_slice: "SE3", category: "confirmed_price",
      pass: p, first_failed_step: p ? null : "tool_args", false_zero_error: false, ms: 5,
      steps: { tool_args: { pass: p, detail: p ? "ok" : "zone dropped" } },
    }));
    return aggregateReport(cases, { modes: { replay: {} }, slice_dimensions: ["language", "zone_slice"] }, { mode: "replay", candidate: label });
  };
  const base = mkReport([true, true, false, true, true], "v7");
  const cand = mkReport([false, false, true, true, true], "v8");
  const cmp1 = compareRuns(base, cand, { seed: 42, resamples: 500 });
  const cmp2 = compareRuns(base, cand, { seed: 42, resamples: 500 });
  assert.deepEqual(cmp1.matrix, { both_pass: 2, fixed: 1, broken: 2, both_fail: 0 });
  assert.deepEqual(cmp1.bootstrap_95_ci_pp, cmp2.bootstrap_95_ci_pp);  // deterministic with fixed seed
  assert.equal(cmp1.broken_cases.length, 2);
  assert.equal(cmp1.broken_cases[0].first_failed_step, "tool_args");
  assert.equal(cmp1.slice_deltas.language.sv.delta_pp, -100);
});

test("replay evaluation suite passes all predeclared gates on the current codebase", async () => {
  const { report } = await runSuite({ mode: "replay" });
  assert.equal(report.summary.total, 28);
  assert.equal(report.summary.failed, 0, formatMarkdownReport(report));
  assert.equal(report.gates.all_passed, true);
  assert.equal(report.gates.decision, "PROMOTE_OR_KEEP");
});

test("simulated regressions are caught at the exact failing boundary and blocked by gates", async () => {
  const { report: base } = await runSuite({ mode: "replay" });

  const { report: dropSv } = await runSuite({ mode: "replay", simulateBug: "drop_zone_sv" });
  assert.equal(dropSv.gates.all_passed, false);
  assert.equal(dropSv.summary.most_failing_step.step, "tool_args");
  const cmp = compareRuns(base, dropSv, { seed: 42, resamples: 1000 });
  assert.ok(cmp.broken_cases.every((b) => b.language === "sv" && b.first_failed_step === "tool_args"));

  const { report: wrongTool } = await runSuite({ mode: "replay", simulateBug: "wrong_tool" });
  assert.equal(wrongTool.gates.all_passed, false);
  assert.equal(wrongTool.summary.most_failing_step.step, "tool_selection");

  const { report: falseZero } = await runSuite({ mode: "replay", simulateBug: "false_zero" });
  assert.equal(falseZero.gates.all_passed, false);
  assert.equal(falseZero.summary.false_zero_errors, 1);
});
