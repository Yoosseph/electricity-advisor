// Setup checks of the Worker (scripts/check-config.mjs, scripts/check-secrets.mjs), plus the release gate demo.
// Run with: cd worker && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkConfig, envReads, parseWrangler, scheduleKeys } from "../scripts/check-config.mjs";
import { missingSecrets } from "../scripts/check-secrets.mjs";

test("the Worker's configuration passes every setup check", () => {
  assert.deepEqual(checkConfig(), []);
});

test("parseWrangler reads bindings, vars and crons", () => {
  const w = parseWrangler(`name = "x"\nmain = "src/index.js"\n[[d1_databases]]\nbinding = "DB"\ndatabase_id = "abc"\n` +
    `[ai]\nbinding = "AI"\n[triggers]\ncrons = ["0 * * * *", "5 1 * * *"]\n[vars]\nA = "1"  # note\nB = "2"\n`);
  assert.deepEqual(w.bindings, ["DB", "AI"]);
  assert.deepEqual(w.vars, ["A", "B"]);
  assert.deepEqual(w.crons, ["0 * * * *", "5 1 * * *"]);
});

test("scheduleKeys and envReads find what the code uses", () => {
  assert.deepEqual(scheduleKeys('const SCHEDULE = {\n  "0 * * * *": [],\n  // x\n  "5 1 * * *": [],\n};'), ["0 * * * *", "5 1 * * *"]);
  assert.deepEqual(envReads(["env.DB.prepare(env.GIT_SHA)", "env.NEW_SECRET"]), ["DB", "GIT_SHA", "NEW_SECRET"]);
});

test("a missing required secret is reported", () => {
  assert.deepEqual(missingSecrets([{ name: "INGEST_TOKEN" }], ["INGEST_TOKEN", "GITHUB_TOKEN"]), ["GITHUB_TOKEN"]);
  assert.deepEqual(missingSecrets([{ name: "A" }, { name: "B" }], ["A", "B"]), []);
});

// Presentation demo of a blocked release: Actions > deploy > Run workflow with "block_release" ticked sets
// BLOCK_RELEASE=1, this test fails, `npm test` exits 1, and the deploy job never starts, so production is untouched.
test("release gate (demo): fails when BLOCK_RELEASE is set", () => {
  assert.ok(!process.env.BLOCK_RELEASE, "BLOCK_RELEASE is set: this release is blocked on purpose (demo of a failing check)");
});
