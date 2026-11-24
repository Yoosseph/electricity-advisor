// Small load measurement: sends N requests with C at a time to a few read-only paths and reports p50/p95/p99 latency,
// throughput and the error rate. It never calls the LLM chat, so it costs nothing beyond a few D1 reads.
// Usage: node scripts/load.mjs <base url> [--requests 200] [--concurrency 10] [--paths /health,/api/latest,/]
//        [--max-p95 1500] [--max-errors 0.01]   (exit 1 when a limit is exceeded, so CI can gate on it)
// Cloudflare's own numbers (all real traffic, wall and CPU time percentiles, errors) are in the dashboard:
// Workers & Pages > electricity-advisor > Metrics / Observability.

const args = process.argv.slice(2);
const base = args[0]?.replace(/\/$/, "");
const opt = (name, def) => { const i = args.indexOf("--" + name); return i > 0 ? args[i + 1] : def; };
if (!base) { console.error("usage: node scripts/load.mjs <base url> [--requests N] [--concurrency C] [--paths a,b]"); process.exit(2); }

const total = Number(opt("requests", 200));
const concurrency = Number(opt("concurrency", 10));
const paths = opt("paths", "/health,/api/latest,/").split(",");
const maxP95 = Number(opt("max-p95", Infinity));
const maxErrors = Number(opt("max-errors", 1));

const percentile = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : NaN;

const samples = [];
let next = 0;
async function worker() {
  while (next < total) {
    const path = paths[next++ % paths.length];
    const started = performance.now();
    let status = 0;
    try {
      const r = await fetch(base + path, { headers: { "user-agent": "electricity-advisor-load" } });
      await r.arrayBuffer();
      status = r.status;
    } catch { status = 0; }
    samples.push({ path, status, ms: performance.now() - started });
  }
}

const t0 = performance.now();
await Promise.all(Array.from({ length: concurrency }, worker));
const seconds = (performance.now() - t0) / 1000;

function summarize(list) {
  const ms = list.map((s) => s.ms).sort((a, b) => a - b);
  const errors = list.filter((s) => s.status === 0 || s.status >= 500).length;
  return { n: list.length, p50: percentile(ms, 50), p95: percentile(ms, 95), p99: percentile(ms, 99), errors, error_rate: errors / list.length };
}
const all = summarize(samples);
const row = (name, s) => `| ${name} | ${s.n} | ${s.p50.toFixed(0)} | ${s.p95.toFixed(0)} | ${s.p99.toFixed(0)} | ${(100 * s.error_rate).toFixed(1)}% |`;
const report = [
  `Load test of ${base}: ${total} requests, ${concurrency} concurrent, ${seconds.toFixed(1)} s, ${(total / seconds).toFixed(1)} req/s`,
  "",
  "| path | requests | p50 ms | p95 ms | p99 ms | errors |",
  "|---|---|---|---|---|---|",
  ...paths.map((p) => row(p, summarize(samples.filter((s) => s.path === p)))),
  row("**all**", all),
].join("\n");
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) (await import("node:fs")).appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n");

const failed = [];
if (all.p95 > maxP95) failed.push(`p95 ${all.p95.toFixed(0)} ms > ${maxP95} ms`);
if (all.error_rate > maxErrors) failed.push(`error rate ${(100 * all.error_rate).toFixed(1)}% > ${100 * maxErrors}%`);
if (failed.length) { console.error("Load limits exceeded: " + failed.join(", ")); process.exit(1); }
