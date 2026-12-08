# Multi-Step Evaluation Suite

Fixed evaluation cases, per-boundary scoring, slice breakdowns, paired candidate comparisons (with 95% paired bootstrap CI), repeated-trial stability, and predeclared acceptance gates for `electricity-advisor` (Lecture 6 & Milestone 5).

## Files

| Path | Purpose |
|---|---|
| `eval/cases.json` | 32 fixed test cases (`data_revision: D1-2026-11-26`) with expected results declared before scoring across English & Swedish, `SE1`–`SE4`, confirmed prices, forecasts (day-1 interval + day-2 warning), history, weather, pre-filter guards, the cross-encoder check (same meaning, opposite via its link, unsure, timeout), honest abstention, clarification, and DB outage handling. |
| `eval/gates.json` | Predeclared acceptance conditions (overall pass rate, minimum per-slice pass rate, per-step minimums, zero false-zero tool errors, p95 latency, trial stability). |
| `eval/fixture.mjs` | Deterministic D1 + Workers AI snapshot backing the real `worker/src/scope.js`, `prefilter.js`, and `mcp.js`, the cross-encoder's real scores for the `cross_encoder` cases (recorded from ce-check, so no network or key in CI), plus optional regression simulators (`drop_zone_sv`, `wrong_tool`, `drop_interval`, `false_zero`). |
| `eval/scoring.mjs` | Pure scoring, per-step failure attribution, slice aggregation, paired 2×2 disagreement matrix, seeded paired bootstrap 95% CI, multi-trial stability, and Markdown report formatting. |
| `eval/run.mjs` | CLI runner for offline replay (`--mode replay`, default) and live end-to-end chat runs (`--mode live`). |

## Commands

Run the deterministic CI replay gate (exits `1` if any declared gate fails):

```bash
node eval/run.mjs --out eval/reports/baseline.json --markdown eval/reports/baseline.md
```

Demonstrate a paired comparison & blocked regression (e.g., Swedish zone filter dropped — Lecture 6 slides 10, 11, 15, 30):

```bash
node eval/run.mjs --simulate-bug drop_zone_sv --compare eval/reports/baseline.json --out eval/reports/broken.json
```

Other built-in bug simulations for demos: `wrong_tool`, `drop_interval`, `false_zero`.

Run live end-to-end evaluation against a deployed Worker across 3 trials (Slide 12):

```bash
node eval/run.mjs --mode live --url https://<your-site>.workers.dev --llm nemotron --trials 3 --out eval/reports/live.json
```
