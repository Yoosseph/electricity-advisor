// Post-deploy verification, run by .github/workflows/deploy.yml right after `wrangler deploy`. Exits 1 when the live
// Worker is not the release we just shipped or does not work; the workflow then rolls back to the previous version.
//   1. GET /health   is 200 and ok (Worker runs, D1 answers)
//   2. GET /version  reports the expected commit (proves the new version serves traffic, not the old one)
//   3. smoke request a real question through the chat's pre-filter (GET /api/prefilter?q=...): 200 and a decision,
//                    no LLM call, so it costs nothing and needs no key
//   4. GET /         the chat page renders
// Usage: node scripts/verify.mjs <base url> [expected commit]
// Retries for up to VERIFY_TIMEOUT_S (default 90 s), since a new version takes a few seconds to reach every Cloudflare location.

const [base, expected] = [process.argv[2]?.replace(/\/$/, ""), process.argv[3]];
if (!base) { console.error("usage: node scripts/verify.mjs <base url> [expected commit]"); process.exit(2); }

const SMOKE_QUESTION = "When is electricity cheapest tonight?";

async function get(path) {
  const started = performance.now();
  const r = await fetch(base + path, { headers: { "cache-control": "no-cache", "user-agent": "electricity-advisor-verify" } });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* HTML page */ }
  return { status: r.status, body, text, ms: Math.round(performance.now() - started) };
}

const checks = [
  ["health", async () => {
    const r = await get("/health");
    if (r.status !== 200 || r.body?.ok !== true) throw new Error(`/health returned ${r.status}: ${r.text.slice(0, 300)}`);
    return `200 in ${r.ms} ms`;
  }],
  ["version", async () => {
    const r = await get("/version");
    if (r.status !== 200) throw new Error(`/version returned ${r.status}`);
    if (expected && r.body?.commit !== expected) throw new Error(`/version serves commit ${r.body?.commit}, expected ${expected}`);
    return `commit ${r.body.commit}, Worker version ${r.body.worker_version?.id ?? "?"}, data up to ${r.body.data?.last_price_hour ?? "?"}`;
  }],
  ["smoke: pre-filter answers a question", async () => {
    const r = await get("/api/prefilter?q=" + encodeURIComponent(SMOKE_QUESTION));
    if (r.status !== 200 || !r.body || typeof r.body !== "object") throw new Error(`/api/prefilter returned ${r.status}: ${r.text.slice(0, 300)}`);
    return `200 in ${r.ms} ms`;
  }],
  ["chat page", async () => {
    const r = await get("/");
    if (r.status !== 200 || !r.text.includes("<html")) throw new Error(`/ returned ${r.status}`);
    return `200 in ${r.ms} ms`;
  }],
];

async function attempt() {
  const results = [];
  for (const [name, fn] of checks) {
    try {
      results.push({ name, ok: true, detail: await fn() });
    } catch (e) {
      results.push({ name, ok: false, detail: e.message });
      return results;  // later checks depend on the earlier ones
    }
  }
  return results;
}

const deadline = Date.now() + 1000 * Number(process.env.VERIFY_TIMEOUT_S || 90);
let results;
for (let i = 1; ; i++) {
  results = await attempt();
  if (results.every((r) => r.ok) || Date.now() > deadline) break;
  console.log(`attempt ${i}: ${results.at(-1).name} failed (${results.at(-1).detail}), retrying in 10 s`);
  await new Promise((r) => setTimeout(r, 10_000));
}
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}: ${r.detail}`);
const ok = results.length === checks.length && results.every((r) => r.ok);
console.log(ok ? `Verified ${base}` : `Verification of ${base} FAILED`);
process.exit(ok ? 0 : 1);
