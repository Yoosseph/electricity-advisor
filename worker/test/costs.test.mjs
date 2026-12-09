// Unit tests of what everyday actions cost (src/appliances.js) and the get_action_cost MCP tool. Run with: cd worker && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s, c, next) { const r = await next(s, c); return r.url.endsWith('.json') ? { ...r, importAttributes: { type: 'json' } } : r; }"));
const { DEFAULTS, allIn, costAt, findAction, hourShares, normalize, parseStart, plan } = await import("../src/appliances.js");
const { TOOLS, callTool } = await import("../src/mcp.js");

const catalogue = DEFAULTS.map(normalize);
const toast = findAction(catalogue, "toast"), ev = findAction(catalogue, "ev_charge"), bread = findAction(catalogue, "Baka bröd");
// A day where 03:00 is cheap (0.10 SEK/kWh) and the price otherwise rises through the day; the next day 0.50 every hour.
const hours = [...Array.from({ length: 24 }, (_, h) => ({ price: h === 3 ? 0.1 : 0.5 + h / 20, kind: "confirmed" })),
  ...Array.from({ length: 24 }, () => ({ price: 0.5, kind: "forecast", low: 0.4, high: 0.6 }))];

test("findAction matches ids, names and Swedish names", () => {
  assert.equal(toast.id, "toast");
  assert.equal(bread.id, "bread");
  assert.equal(findAction(catalogue, "julskinkan").id, "christmas_ham");
  assert.equal(findAction(catalogue, "Charging the electric car").id, "ev_charge");
  assert.equal(findAction(catalogue, "unicorn grooming"), null);
});

test("parseStart reads times of day", () => {
  assert.equal(parseStart("07:00"), 420);
  assert.equal(parseStart("7"), 420);
  assert.equal(parseStart("19.30"), 1170);
  assert.equal(parseStart(""), null);
  assert.throws(() => parseStart("25:00"));
});

test("hourShares spreads the energy over the clock hours it touches", () => {
  assert.deepEqual(hourShares(450, 60), [[7, 0.5], [8, 0.5]]);
  assert.deepEqual(hourShares(23 * 60, 120), [[23, 0.5], [24, 0.5]]);  // past midnight: hour 24 is the next day's 00
});

test("costAt prices one use with tax and fees", () => {
  const c = costAt(toast, hours, "2030-01-10", 7 * 60);
  const expected = 0.05 * allIn(0.5 + 7 / 20);
  assert.equal(c.cost_sek, Math.round(expected * 100) / 100);
  assert.equal(c.cost_ore, Math.round(expected * 1000) / 10);
  assert.equal(c.start, "2030-01-10 07:00");
  assert.equal(c.kind, "confirmed");
});

test("plan finds the cheapest start and the saving, inside the action's hours", () => {
  const p = plan(bread, hours, "2030-01-10", { startMin: 18 * 60 });
  assert.equal(p.cheapest.start, "2030-01-10 07:00");  // 03:00 is cheaper, but nobody bakes bread at 03:00
  assert.ok(p.saving_vs_requested.sek > 0);
  assert.ok(p.options.every((o) => o.start >= "2030-01-10 07:00" && o.start <= "2030-01-10 20:45"));
});

test("a flexible action may run overnight into the next day's (forecast) prices", () => {
  const p = plan(ev, hours, "2030-01-10", { startMin: 22 * 60 });
  assert.equal(p.requested.end, "2030-01-11 02:00");
  assert.equal(p.requested.kind, "forecast");
  assert.equal(p.cheapest.start, "2030-01-10 00:00");
});

test("today, starts that have passed are not offered", () => {
  const p = plan(toast, hours, "2030-01-10", { nowMin: 14 * 60 + 20 });
  assert.ok(p.options.every((o) => o.start >= "2030-01-10 14:00"));
});

// A D1 stand-in with confirmed prices for every day: hour h costs 0.2 + h/10 SEK/kWh, except -0.50 at 04:00 (a negative price). No appliances table.
function fakeDb() {
  return {
    prepare(sql) {
      let args = [];
      const rows = () => {
        if (!sql.includes('SELECT "Time", "SEK_per_kWh"')) return [];
        const day = args[1].slice(0, 10);
        return Array.from({ length: 24 }, (_, h) => ({ Time: `${day}T${String(h).padStart(2, "0")}:00:00+01:00`, SEK_per_kWh: h === 4 ? -0.5 : 0.2 + h / 10 }));
      };
      const st = { bind: (...v) => { args = v; return st; }, first: async () => rows()[0] ?? null, all: async () => ({ results: rows() }) };
      return st;
    },
  };
}

test("get_action_cost: toasting bread at 7 on a given day", async () => {
  const r = await callTool({ DB: fakeDb() }, "get_action_cost", { action: "toast", date: "2030-01-10", start: "07:00" });
  assert.equal(r.kind, "confirmed");
  assert.equal(r.date, "2030-01-10");
  assert.equal(r.requested.start, "2030-01-10 07:00");
  assert.equal(r.cheapest.start, "2030-01-10 05:00");  // toast is made from 05:00, so not at 04:00
  assert.ok(r.saving_vs_requested.ore > 0);
  assert.equal(r.options, undefined);
  assert.match(r.fees, /VAT/);
});

test("get_action_cost: an unlisted action with its own kWh, and the list without an action", async () => {
  const r = await callTool({ DB: fakeDb() }, "get_action_cost", { action: "heating the greenhouse", kwh: 5, minutes: 120, date: "2030-01-10" });
  assert.equal(r.action.kwh, 5);
  assert.equal(r.cheapest.start, "2030-01-10 03:00");  // 03:00-05:00 takes in the cheap 04:00
  const list = await callTool({ DB: fakeDb() }, "get_action_cost", {});
  assert.ok(list.actions.some((a) => a.id === "christmas_ham"));
  await assert.rejects(callTool({ DB: fakeDb() }, "get_action_cost", { action: "unicorn grooming" }), /Unknown action/);
});

test("get_action_cost is offered to the chat and /mcp with every built-in action named", () => {
  const t = TOOLS.find((x) => x.name === "get_action_cost");
  assert.ok(t && DEFAULTS.every((a) => t.description.includes(a.id)));
  assert.ok(t.inputSchema.properties.zone);
});

test("the scope gate lets Christmas questions through (holiday words are not places)", async () => {
  const { checkScope } = await import("../src/scope.js");
  for (const q of ["How much does it cost to roast the Christmas ham on Christmas Eve?", "What does toasting bread at 7 am cost?",
    "Vad kostar det att baka bröd imorgon?"]) assert.equal(checkScope(q).reply, null, q);
  assert.deepEqual(checkScope("What does the sauna cost tonight in Malmö?").zones, ["SE4"]);
});
