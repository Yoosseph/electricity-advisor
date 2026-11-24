// Static setup checks for the Worker, run in CI and before every deploy (no network, no secrets needed):
//   - wrangler.toml declares every binding and var in deploy-requirements.json, and has a D1 database id
//   - every env.X the Worker code reads is declared as a binding, var, secret or optional secret
//   - the cron triggers in wrangler.toml match the SCHEDULE in src/index.js (a cron without a workflow does nothing)
//   - the JSON files bundled into the Worker parse and have the fields the code relies on
// Usage: node scripts/check-config.mjs   (exit 1 and a list of problems when something is wrong)
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");

// The few wrangler.toml facts we need, without a TOML dependency.
export function parseWrangler(toml) {
  const sections = {};
  let current = "";
  for (const raw of toml.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const head = line.match(/^\[\[?([^\]]+)\]\]?$/);
    if (head) { current = head[1]; (sections[current] ||= []).push({}); continue; }
    const kv = line.match(/^([A-Za-z_][\w-]*)\s*=\s*(.+)$/);
    if (kv) ((sections[current] ||= [{}]).at(-1))[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
  }
  const one = (name) => sections[name]?.[0] || {};
  const crons = (toml.match(/crons\s*=\s*\[([^\]]*)\]/)?.[1] || "").match(/"[^"]+"/g)?.map((s) => s.slice(1, -1)) || [];
  return {
    name: one("").name,
    main: one("").main,
    bindings: [...(sections.d1_databases || []).map((d) => d.binding), one("ai").binding, one("version_metadata").binding].filter(Boolean),
    d1: sections.d1_databases || [],
    vars: Object.keys(one("vars")),
    crons,
  };
}

export function scheduleKeys(indexJs) {
  const block = indexJs.match(/const SCHEDULE = \{([\s\S]*?)\n\};/)?.[1] || "";
  return [...block.matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]);
}

export function envReads(sources) {
  return [...new Set(sources.flatMap((s) => [...s.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1])))].sort();
}

export function checkConfig() {
  const problems = [];
  const req = JSON.parse(read("deploy-requirements.json"));
  const w = parseWrangler(read("wrangler.toml"));
  const indexJs = read("src/index.js");
  const sources = readdirSync(new URL("src/", root)).filter((f) => f.endsWith(".js")).map((f) => read("src/" + f));

  if (w.name !== req.worker_name) problems.push(`wrangler.toml name is "${w.name}", expected "${req.worker_name}"`);
  if (w.main !== "src/index.js") problems.push(`wrangler.toml main is "${w.main}", expected "src/index.js"`);
  for (const d of w.d1) if (!/^[0-9a-f-]{36}$/.test(d.database_id || "")) problems.push(`D1 binding ${d.binding} has no valid database_id`);
  for (const b of req.bindings) if (!w.bindings.includes(b)) problems.push(`binding ${b} missing from wrangler.toml`);
  for (const v of req.vars) if (!w.vars.includes(v)) problems.push(`var ${v} missing from wrangler.toml [vars]`);

  const declared = new Set([...w.bindings, ...w.vars, ...req.secrets, ...req.optional_secrets]);
  for (const name of envReads(sources)) if (!declared.has(name)) problems.push(`the code reads env.${name}, which is not a binding, var or listed secret`);

  const schedule = scheduleKeys(indexJs);
  for (const c of w.crons) if (!schedule.includes(c)) problems.push(`cron "${c}" has no entry in SCHEDULE (src/index.js)`);
  for (const c of schedule) if (!w.crons.includes(c)) problems.push(`SCHEDULE entry "${c}" has no cron trigger in wrangler.toml`);

  const common = JSON.parse(read("../pipeline/common_questions.json"));
  const ids = common.questions.map((q) => q.id);
  if (new Set(ids).size !== ids.length) problems.push("pipeline/common_questions.json has duplicate question ids");
  for (const q of common.questions) if (!q.examples?.length) problems.push(`common question ${q.id} has no examples`);
  const zones = JSON.parse(read("../evidence/config/zones.json"));
  if (zones.zone !== "SE3") problems.push(`evidence/config/zones.json zone is "${zones.zone}", the Worker answers for SE3`);
  if (!Object.keys(zones.municipalities || {}).length) problems.push("evidence/config/zones.json has no municipalities");
  const vectors = JSON.parse(read("src/intent-vectors.json"));
  if (!Array.isArray(vectors.vectors)) problems.push("src/intent-vectors.json has no vectors array");
  JSON.parse(read("src/se-zones.json"));
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = checkConfig();
  if (problems.length) {
    console.error("Config check failed:\n" + problems.map((p) => "  - " + p).join("\n"));
    process.exit(1);
  }
  console.log("Config check passed.");
}
