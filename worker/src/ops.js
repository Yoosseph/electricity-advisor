// Operational endpoints used by the CD pipeline (.github/workflows/deploy.yml) to verify a release, and by
// scripts/load.mjs to measure latency. Kept out of index.js so the unit tests can import them without bundling.
//   GET /health   200 {ok: true} when the Worker runs and D1 answers, else 503 with the failing check
//   GET /version  which revision is serving: git commit, Cloudflare Worker version, config, data and model revisions
//
// GIT_SHA is set at deploy time (wrangler deploy --var GIT_SHA:<commit>); CF_VERSION_METADATA is the Worker version
// binding in wrangler.toml. Neither needs a secret, and nothing here reads one.

const nowIso = () => new Date().toISOString();

// Runs `fn`, and returns its error message instead of throwing, so one missing table never breaks /version.
async function safe(fn) {
  try {
    return await fn();
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function commitOf(env) {
  return env.GIT_SHA || "dev";
}

export function workerVersionOf(env) {
  const meta = env.CF_VERSION_METADATA;
  return meta ? { id: meta.id ?? null, tag: meta.tag || null, timestamp: meta.timestamp ?? null } : null;
}

// Cheap liveness + readiness check: the bindings exist and D1 answers a trivial query within 2 s.
export async function health(env) {
  const started = Date.now();
  const checks = {
    db_binding: Boolean(env.DB),
    ai_binding: Boolean(env.AI),
  };
  if (env.DB) {
    const db = await safe(() => withTimeout(env.DB.prepare("SELECT 1 AS ok").first(), 2000, "D1"));
    checks.db = db?.ok === 1 ? true : (db?.error || "unexpected reply");
  } else {
    checks.db = "no DB binding";
  }
  const ok = Object.values(checks).every((v) => v === true);
  return {
    status: ok ? 200 : 503,
    body: { ok, checks, commit: commitOf(env), worker_version: workerVersionOf(env)?.id ?? null, ms: Date.now() - started, at: nowIso() },
  };
}

// What this deployment serves. `bundle` holds revisions known at build time (see index.js): hashes of the bundled
// common questions and intent vectors. Data and model revisions come from D1, each query cheap and isolated.
export async function version(env, bundle = {}) {
  const db = env.DB;
  const data = db ? await safe(async () => {
    const row = await db.prepare(
      'SELECT time_utc AS last_hour, updated_at FROM hourly WHERE "SEK_per_kWh" IS NOT NULL ORDER BY time_utc DESC LIMIT 1'
    ).first();
    return { last_price_hour: row?.last_hour ?? null, updated_at: row?.updated_at ?? null };
  }) : { error: "no DB binding" };
  const models = db ? await safe(async () => {
    const { results } = await db.prepare(
      "SELECT model, MAX(version) AS version, MAX(created_at) AS released_at FROM forecasts GROUP BY model ORDER BY model"
    ).all();
    return results;
  }) : { error: "no DB binding" };
  const answers = db ? await safe(async () => {
    const row = await db.prepare("SELECT MAX(hour) AS hour, MAX(updated_at) AS updated_at FROM common_answers").first();
    return { hour: row?.hour ?? null, updated_at: row?.updated_at ?? null };
  }) : { error: "no DB binding" };
  return {
    service: "electricity-advisor",
    commit: commitOf(env),
    worker_version: workerVersionOf(env),
    config: bundle,
    data,
    models,
    common_answers: answers,
    at: nowIso(),
  };
}
