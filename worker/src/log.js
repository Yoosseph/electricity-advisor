// Structured logs: one JSON object per line. Workers Logs ([observability] in wrangler.toml) indexes every field, so in the
// Cloudflare dashboard (Workers & Pages > electricity-advisor > Logs) they can be filtered and grouped, e.g. event = "chat"
// and outcome = "model", or event = "request" and status >= 500. `npx wrangler tail` shows them live.
// Events: request (every HTTP request), chat (one per chat answer), mcp_tool (each /mcp tool call), cron (each scheduled
// run), and error (with where it happened). The chat's own pre-filter logs {prefilter: ...} lines (prefilter.js).
// Questions and answers are not logged, only their lengths.

export function log(event, fields = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}

export function logError(where, error, fields = {}) {
  console.error(JSON.stringify({ event: "error", where, ...fields, error: String(error?.message ?? error), stack: error?.stack }));
}
