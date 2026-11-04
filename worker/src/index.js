// Dashboard + API for the hourly SE3 data in D1.
//   GET  /                                     dashboard
//   GET  /api/hourly?from=&to=&format=csv|json  rows with from <= time_utc < to (default: last 7 days onward)
//   GET  /api/latest                            first hour stored, last hour with data and missing hours (7 days) per column
//   POST /api/ingest                            upsert rows, needs "Authorization: Bearer <INGEST_TOKEN>"

const COLS = ["SEK_per_kWh", "Temperature", "Wind Speed", "Cloud Coverage", "Demand_MW", "Radiation", "Sunshine"];
const ALL = ["time_utc", "Time", ...COLS];
const q = (c) => `"${c}"`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/api/hourly") return hourly(url, env);
      if (url.pathname === "/api/latest") return latest(env);
      if (url.pathname === "/api/ingest" && req.method === "POST") return ingest(req, env);
      return new Response("Not found", { status: 404 });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  },
};

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "access-control-allow-origin": "*" } });
}

function daysAgo(n) {
  return new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
}

async function hourly(url, env) {
  const from = url.searchParams.get("from") || daysAgo(7);
  const to = url.searchParams.get("to") || "9999";
  const { results } = await env.DB.prepare(
    `SELECT ${ALL.map(q).join(", ")} FROM hourly WHERE time_utc >= ?1 AND time_utc < ?2 ORDER BY time_utc`
  ).bind(from, to).all();
  if (url.searchParams.get("format") !== "csv") return json(results);
  const csv = [ALL.join(","), ...results.map((r) => ALL.map((c) => r[c] ?? "").join(","))].join("\n");
  return new Response(csv + "\n", {
    headers: { "content-type": "text/csv", "access-control-allow-origin": "*" },
  });
}

async function latest(env) {
  const now = new Date().toISOString().slice(0, 13) + ":00:00Z";
  const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 13) + ":00:00Z";
  // Only the last 30 days are scanned, to stay far below D1's free read quota.
  const row = await env.DB.prepare(
    `SELECT (SELECT MIN(time_utc) FROM hourly) AS first_hour, MAX(updated_at) AS updated_at, ` +
      COLS.map((c, i) => `MAX(CASE WHEN ${q(c)} IS NOT NULL THEN time_utc END) AS l${i}, ` +
        `SUM(${q(c)} IS NOT NULL AND time_utc >= ?1 AND time_utc < ?2) AS n${i}`).join(", ") +
      ` FROM hourly WHERE time_utc >= ?3`
  ).bind(since, now, daysAgo(30)).first();
  const columns = Object.fromEntries(COLS.map((c, i) => [c, { last: row[`l${i}`], missing_7d: 168 - (row[`n${i}`] || 0) }]));
  return json({ first_hour: row.first_hour, updated_at: row.updated_at, columns });
}

async function ingest(req, env) {
  if (!env.INGEST_TOKEN || req.headers.get("authorization") !== `Bearer ${env.INGEST_TOKEN}`)
    return json({ error: "unauthorized" }, 401);
  const rows = await req.json();
  if (!Array.isArray(rows) || rows.some((r) => !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(r.time_utc) || !r.Time))
    return json({ error: "expected an array of rows with time_utc and Time" }, 400);
  // Upsert all rows in one statement. A null never overwrites an existing value.
  await env.DB.prepare(
    `INSERT INTO hourly (${ALL.map(q).join(", ")}, updated_at) ` +
      `SELECT ${ALL.map((c) => `json_extract(value, '$."${c}"')`).join(", ")}, ?2 FROM json_each(?1) WHERE true ` +
      `ON CONFLICT(time_utc) DO UPDATE SET ` +
      COLS.map((c) => `${q(c)} = COALESCE(excluded.${q(c)}, ${q(c)})`).join(", ") +
      `, updated_at = excluded.updated_at`
  ).bind(JSON.stringify(rows), new Date().toISOString()).run();
  return json({ upserted: rows.length });
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SE3 Electricity Data</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<style>
  :root { --bg: #f7f7f5; --card: #fff; --text: #1d1d1b; --muted: #6b6b66; --line: #e3e3de; --accent: #2a6fdb; }
  @media (prefers-color-scheme: dark) { :root { --bg: #161615; --card: #1f1f1d; --text: #ececea; --muted: #9a9a94; --line: #33332f; --accent: #6ea0ff; } }
  body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding: 24px 16px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  p { color: var(--muted); margin: 0 0 20px; }
  a { color: var(--accent); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin-bottom: 16px; }
  .card h2 { font-size: 15px; margin: 0 0 8px; }
  .chart { position: relative; height: 260px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  td.warn { color: #d9822b; }
  .range button { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 6px; padding: 4px 10px; cursor: pointer; }
  .range button.on { border-color: var(--accent); color: var(--accent); }
  .overflow { overflow-x: auto; }
</style>
</head>
<body>
<main>
  <h1>SE3 electricity data</h1>
  <p>Hourly spot price (elprisetjustnu.se), load forecast (ENTSO-E) and weather (SMHI). Updated every hour.
     API: <a href="/api/hourly?format=csv">/api/hourly</a> · <a href="/api/latest">/api/latest</a></p>
  <div class="card overflow"><h2>Data status</h2><table id="status"></table></div>
  <div class="range card">Show
    <button data-d="2">2 days</button> <button data-d="7" class="on">7 days</button>
    <button data-d="30">30 days</button> <button data-d="365">1 year</button>
  </div>
  <div class="card"><h2>Spot price (SEK/kWh, excl. VAT and fees)</h2><div class="chart"><canvas id="price"></canvas></div></div>
  <div class="card"><h2>Load forecast (MW)</h2><div class="chart"><canvas id="demand"></canvas></div></div>
  <div class="card"><h2>Temperature (°C) and wind speed (m/s)</h2><div class="chart"><canvas id="weather"></canvas></div></div>
  <div class="card"><h2>Radiation (W/m²) and cloud coverage (%)</h2><div class="chart"><canvas id="sun"></canvas></div></div>
</main>
<script>
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const fmt = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" });
const charts = {};

function draw(id, rows, series) {
  charts[id]?.destroy();
  charts[id] = new Chart(document.getElementById(id), {
    type: "line",
    data: { datasets: series.map(([col, color, axis]) => ({
      label: col, borderColor: color, backgroundColor: color, yAxisID: axis || "y",
      data: rows.map((r) => ({ x: Date.parse(r.time_utc), y: r[col] })),
      pointRadius: 0, borderWidth: 1.5, stepped: col === "SEK_per_kWh", spanGaps: false })) },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: series.length > 1, labels: { color: css("--muted") } },
                 tooltip: { callbacks: { title: (i) => fmt(i[0].parsed.x) } } },
      scales: {
        x: { type: "linear", min: Date.parse(rows[0]?.time_utc), max: Date.parse(rows.at(-1)?.time_utc), ticks: { color: css("--muted"), maxTicksLimit: 8, callback: (v) => fmt(v) }, grid: { color: css("--line") } },
        y: { ticks: { color: css("--muted") }, grid: { color: css("--line") } },
        y2: { display: series.some((s) => s[2]), position: "right", ticks: { color: css("--muted") }, grid: { display: false } },
      },
    },
  });
}

async function load(days) {
  const from = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const rows = await (await fetch("/api/hourly?from=" + from)).json();
  const blue = css("--accent");
  draw("price", rows, [["SEK_per_kWh", blue]]);
  draw("demand", rows, [["Demand_MW", "#7a5cc7"]]);
  draw("weather", rows, [["Temperature", "#d9532b"], ["Wind Speed", "#2a9d8f", "y2"]]);
  draw("sun", rows, [["Radiation", "#e0a400"], ["Cloud Coverage", "#8a8a85", "y2"]]);
}

async function status() {
  const s = await (await fetch("/api/latest")).json();
  document.getElementById("status").innerHTML =
    "<tr><th>Column</th><th>Latest hour with data</th><th>Missing hours, last 7 days</th></tr>" +
    Object.entries(s.columns).map(([c, v]) =>
      "<tr><td>" + c + "</td><td>" + (v.last ? fmt(v.last) : "–") + "</td><td class=" + (v.missing_7d ? "warn" : "") + ">" + v.missing_7d + "</td></tr>").join("") +
    "<tr><td colspan=3>Data from " + (s.first_hour ? fmt(s.first_hour) : "–") + ", last upload " + (s.updated_at ? fmt(s.updated_at) : "–") + "</td></tr>";
}

document.querySelectorAll(".range button").forEach((b) => b.onclick = () => {
  document.querySelectorAll(".range button").forEach((x) => x.classList.toggle("on", x === b));
  load(+b.dataset.d);
});
status();
load(7);
</script>
</body>
</html>`;
