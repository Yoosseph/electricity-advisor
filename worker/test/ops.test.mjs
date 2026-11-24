// Unit tests of GET /health and GET /version (src/ops.js) with a mocked D1. Run with: cd worker && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { health, version } from "../src/ops.js";

// A tiny D1 stand-in: each SQL statement is matched by a substring and answered with `first` / `all` results.
function fakeDb(answers = {}, { fail = [] } = {}) {
  return {
    prepare(sql) {
      const key = Object.keys(answers).find((k) => sql.includes(k));
      const broken = fail.find((k) => sql.includes(k));
      return {
        first: async () => { if (broken) throw new Error(`no such table: ${broken}`); return answers[key] ?? null; },
        all: async () => { if (broken) throw new Error(`no such table: ${broken}`); return { results: answers[key] ?? [] }; },
      };
    },
  };
}
const META = { id: "1111-2222", tag: "", timestamp: "2026-11-23T12:00:00Z" };

test("health is 200 when the bindings exist and D1 answers", async () => {
  const h = await health({ DB: fakeDb({ "SELECT 1": { ok: 1 } }), AI: {}, GIT_SHA: "abc123", CF_VERSION_METADATA: META });
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);
  assert.equal(h.body.commit, "abc123");
  assert.equal(h.body.worker_version, "1111-2222");
});

test("health is 503 and names the failing check when D1 fails", async () => {
  const h = await health({ DB: fakeDb({}, { fail: ["SELECT 1"] }), AI: {} });
  assert.equal(h.status, 503);
  assert.equal(h.body.ok, false);
  assert.match(String(h.body.checks.db), /no such table/);
});

test("health is 503 without a D1 binding", async () => {
  const h = await health({ AI: {} });
  assert.equal(h.status, 503);
  assert.equal(h.body.checks.db_binding, false);
});

test("version reports commit, Worker version, data, model and answer revisions", async () => {
  const db = fakeDb({
    "FROM hourly": { last_hour: "2026-11-24T22:00:00Z", updated_at: "2026-11-23T12:17:00Z" },
    "FROM forecasts": [{ model: "chronos2", version: "v3", released_at: "2026-11-23T13:50:00Z" }],
    "FROM common_answers": { hour: "2026-11-23T12:00:00Z", updated_at: "2026-11-23T12:02:00Z" },
  });
  const v = await version({ DB: db, GIT_SHA: "abc123", CF_VERSION_METADATA: META }, { common_questions: { hash: "x" } });
  assert.equal(v.commit, "abc123");
  assert.deepEqual(v.worker_version, { id: "1111-2222", tag: null, timestamp: "2026-11-23T12:00:00Z" });
  assert.equal(v.data.last_price_hour, "2026-11-24T22:00:00Z");
  assert.equal(v.models[0].model, "chronos2");
  assert.equal(v.common_answers.hour, "2026-11-23T12:00:00Z");
  assert.deepEqual(v.config, { common_questions: { hash: "x" } });
});

test("version still answers when a table is missing, and says which", async () => {
  const v = await version({ DB: fakeDb({}, { fail: ["common_answers"] }) });
  assert.equal(v.commit, "dev");
  assert.equal(v.worker_version, null);
  assert.match(v.common_answers.error, /common_answers/);
  assert.deepEqual(v.data, { last_price_hour: null, updated_at: null });
});
