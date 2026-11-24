// Pre-deploy check: the production Worker has every secret in deploy-requirements.json. Only secret NAMES are read
// (wrangler secret list never returns values). A missing secret blocks the release before anything is deployed.
// Usage: npx wrangler secret list --format json > secrets.json && node scripts/check-secrets.mjs secrets.json
import { readFileSync } from "node:fs";

export function missingSecrets(listed, required) {
  const names = new Set(listed.map((s) => s.name));
  return required.filter((name) => !names.has(name));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const req = JSON.parse(readFileSync(new URL("../deploy-requirements.json", import.meta.url), "utf8"));
  const listed = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const missing = missingSecrets(listed, req.secrets);
  const optional = missingSecrets(listed, req.optional_secrets);
  if (optional.length) console.log(`Optional secrets not set (features stay off): ${optional.join(", ")}`);
  if (missing.length) {
    console.error(`Release blocked: the Worker is missing required secrets: ${missing.join(", ")}. ` +
      "Set them with `npx wrangler secret put <NAME>` and run the deploy again.");
    process.exit(1);
  }
  console.log(`All ${req.secrets.length} required secrets are set.`);
}
