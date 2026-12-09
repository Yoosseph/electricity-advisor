// What everyday things cost: a catalogue of household actions (toast, bake bread, sauna, charge the car, ...) with the
// energy one use takes, and the arithmetic that turns hourly spot prices into the cost of doing it at a given time.
// The catalogue is stored in D1 (table appliances, schema.sql) and seeded from DEFAULTS below on first use, so new actions
// can be added with POST /api/appliances without a deploy. Used by the get_action_cost MCP tool (mcp.js), the chat and
// the /costs page (GET /api/costs).

// What a household pays per kWh, roughly (the same as the chat page's allIn): the spot price plus energy tax (36.0 öre
// in 2026, Skatteverket), about 30 öre for the grid company's per-kWh fee and the supplier's mark-up (both differ between
// companies), and 25% VAT on it all. Prices here are in SEK/kWh.
export const FEES = { energy_tax: 0.36, grid_and_supplier: 0.30, vat: 0.25 };
export const allIn = (spot) => (spot + FEES.energy_tax + FEES.grid_and_supplier) * (1 + FEES.vat);
export const FEES_TEXT = "Costs include energy tax (36 öre/kWh), about 30 öre/kWh for the grid fee and the supplier's mark-up, and 25% VAT; " +
  "spot_cost is the spot price alone. Fixed monthly fees are left out, and real grid fees differ between companies.";

// Typical energy per use in a Swedish home. kwh: energy for one use; minutes: how long it draws power; earliest and
// latest: the hours of the day it can run in (a start at or after earliest, finished by latest; latest 24 is midnight),
// so the cheapest time is never 03:00 for baking bread; flexible: it can run at any hour, also across midnight (a car
// charging overnight). Values are rounded typical figures (appliance labels, Energimyndigheten's guidance), not measurements.
export const DEFAULTS = [
  // In the kitchen
  { id: "toast", name: "Toasting bread", name_sv: "Rosta bröd", kwh: 0.05, minutes: 4, earliest: 5, latest: 24, category: "kitchen",
    note: "Two slices in a 900 W toaster for about 3-4 minutes." },
  { id: "kettle", name: "Boiling a litre of water", name_sv: "Koka vatten", kwh: 0.11, minutes: 3, earliest: 5, latest: 24, category: "kitchen",
    note: "A 2 kW kettle, one litre from tap temperature." },
  { id: "coffee", name: "Brewing a pot of coffee", name_sv: "Koka kaffe", kwh: 0.1, minutes: 10, earliest: 5, latest: 24, category: "kitchen",
    note: "A drip coffee maker, 10 cups." },
  { id: "bread", name: "Baking bread", name_sv: "Baka bröd", kwh: 1.3, minutes: 75, earliest: 7, latest: 22, category: "kitchen",
    note: "Oven at 225°C: about 15 minutes to heat up and an hour of baking." },
  { id: "air_fryer", name: "Cooking in the air fryer", name_sv: "Laga mat i airfryer", kwh: 0.4, minutes: 25, earliest: 7, latest: 22, category: "kitchen",
    note: "A 1.5 kW air fryer for 20-25 minutes." },
  { id: "dinner_stove", name: "Cooking dinner on the stove", name_sv: "Laga middag på spisen", kwh: 1, minutes: 45, earliest: 10, latest: 22, category: "kitchen",
    note: "Two hot plates for about 45 minutes." },
  { id: "dishwasher", name: "Running the dishwasher", name_sv: "Köra diskmaskinen", kwh: 1, minutes: 120, flexible: true, category: "kitchen",
    note: "A normal programme; eco programmes use less but take longer." },
  // Laundry and home
  { id: "washing", name: "A wash at 40°", name_sv: "Tvätta på 40°", kwh: 0.8, minutes: 120, flexible: true, category: "home",
    note: "A full machine of 7 kg." },
  { id: "dryer", name: "Drying a load in the tumble dryer", name_sv: "Torktumla", kwh: 2.5, minutes: 120, flexible: true, category: "home",
    note: "A condenser dryer; a heat pump dryer uses about half." },
  { id: "hot_water", name: "Heating 100 litres of hot water", name_sv: "Värma 100 liter varmvatten", kwh: 6, minutes: 120, flexible: true, category: "home",
    note: "An electric water heater from 10°C to 60°C, about four showers." },
  { id: "shower", name: "A 10-minute shower", name_sv: "Duscha 10 minuter", kwh: 2.5, minutes: 10, earliest: 5, latest: 24, category: "home",
    note: "About 60 litres at 40°C from an electric water heater." },
  { id: "radiator", name: "A 1 kW radiator for 4 hours", name_sv: "Ett 1 kW element i 4 timmar", kwh: 4, minutes: 240, flexible: true, category: "home",
    note: "Warming one room." },
  { id: "vacuum", name: "Vacuuming the home", name_sv: "Dammsuga", kwh: 0.4, minutes: 30, earliest: 7, latest: 22, category: "home",
    note: "A 800 W vacuum cleaner for half an hour." },
  { id: "sauna", name: "An evening in the sauna", name_sv: "Bastu en kväll", kwh: 9, minutes: 120, earliest: 8, latest: 24, category: "home",
    note: "A 6 kW heater: an hour to heat up and an hour of bathing." },
  { id: "tv", name: "Watching TV for 3 hours", name_sv: "Titta på tv i 3 timmar", kwh: 0.3, minutes: 180, earliest: 7, latest: 24, category: "home",
    note: "A 55-inch TV at about 100 W." },
  // On the road
  { id: "ev_charge", name: "Charging the electric car", name_sv: "Ladda elbilen", kwh: 40, minutes: 240, flexible: true, category: "car",
    note: "40 kWh, about 250 km, on an 11 kW home charger." },
  { id: "ebike", name: "Charging an e-bike", name_sv: "Ladda elcykeln", kwh: 0.5, minutes: 180, flexible: true, category: "car",
    note: "A 500 Wh battery from empty." },
  // Christmas
  { id: "christmas_ham", name: "Roasting the Christmas ham", name_sv: "Griljera julskinkan", kwh: 3, minutes: 180, earliest: 7, latest: 23, category: "christmas",
    christmas: true, note: "A 3-4 kg ham in the oven at 125°C for about 3 hours." },
  { id: "gingerbread", name: "Baking gingerbread", name_sv: "Baka pepparkakor", kwh: 1.2, minutes: 60, earliest: 7, latest: 23, category: "christmas",
    christmas: true, note: "Three trays in the oven at 200°C, with heating up." },
  { id: "saffron_buns", name: "Baking saffron buns", name_sv: "Baka lussekatter", kwh: 1, minutes: 50, earliest: 5, latest: 23, category: "christmas",
    christmas: true, note: "Two trays in the oven at 225°C, with heating up." },
  { id: "rice_porridge", name: "Cooking rice porridge", name_sv: "Koka risgrynsgröt", kwh: 0.6, minutes: 60, earliest: 6, latest: 23, category: "christmas",
    christmas: true, note: "A large pot simmering for about an hour." },
  { id: "mulled_wine", name: "Warming mulled wine", name_sv: "Värma glögg", kwh: 0.2, minutes: 15, earliest: 10, latest: 24, category: "christmas",
    christmas: true, note: "A litre of glögg on the stove." },
  { id: "christmas_lights", name: "Christmas lights for an evening", name_sv: "Julbelysning en kväll", kwh: 0.25, minutes: 360, earliest: 14, latest: 24,
    category: "christmas", christmas: true, note: "LED lights on the tree, an Advent star and candlesticks in the windows, about 40 W for 6 hours." },
  { id: "ev_christmas_trip", name: "Charging the car for the Christmas trip", name_sv: "Ladda bilen inför julresan", kwh: 60, minutes: 360, flexible: true,
    category: "christmas", christmas: true, note: "60 kWh, about 400 km, on an 11 kW home charger." },
];

export const CATEGORIES = { kitchen: "In the kitchen", home: "Laundry and home", car: "On the road", christmas: "Christmas" };

// One catalogue row as the tools and the page use it (D1 stores booleans as 0/1 and may leave fields empty).
export function normalize(row) {
  const flexible = Boolean(row.flexible);
  return {
    id: String(row.id), name: String(row.name), name_sv: row.name_sv || null, kwh: Number(row.kwh), minutes: Math.max(1, Math.round(Number(row.minutes) || 60)),
    earliest: flexible ? 0 : clampHour(row.earliest, 0), latest: flexible ? 24 : clampHour(row.latest, 24), flexible,
    category: row.category in CATEGORIES ? row.category : "home", christmas: Boolean(row.christmas), note: row.note || null,
  };
}
const clampHour = (v, fallback) => (v == null || v === "" || !Number.isFinite(Number(v)) ? fallback : Math.min(Math.max(Math.round(Number(v)), 0), 24));

// The action an argument names: an id, or a name / Swedish name / id-ish word that matches one ("toast", "julskinka").
export function findAction(catalogue, wanted) {
  const w = String(wanted || "").trim().toLowerCase();
  if (!w) return null;
  const plain = (s) => String(s || "").toLowerCase().replace(/[_-]/g, " ");
  return catalogue.find((a) => a.id === w) || catalogue.find((a) => plain(a.id) === plain(w))
    || catalogue.find((a) => [a.name, a.name_sv].some((n) => plain(n) === plain(w)))
    || catalogue.find((a) => [a.id, a.name, a.name_sv].some((n) => plain(n).includes(plain(w)) || plain(w).includes(plain(n))))
    || null;
}

// "07:00", "7", "7:30", "19" -> minutes after midnight; null if empty, an Error if it is not a time.
export function parseStart(value) {
  if (value == null || value === "") return null;
  const m = String(value).trim().match(/^(\d{1,2})(?:[:.](\d{2}))?$/);
  if (!m || +m[1] > 23 || +(m[2] || 0) > 59) throw new Error('start must be a Swedish time of day like "07:00"');
  return +m[1] * 60 + +(m[2] || 0);
}

// How the energy of one use is spread over the clock hours: [hour index from the day's midnight, share of the kWh].
// startMin: minutes after midnight of the day; the use may run past midnight (indexes 24 and up are the next day).
export function hourShares(startMin, minutes) {
  const out = [];
  for (let t = startMin, end = startMin + minutes; t < end;) {
    const hour = Math.floor(t / 60), next = Math.min((hour + 1) * 60, end);
    out.push([hour, (next - t) / minutes]);
    t = next;
  }
  return out;
}

const round = (v, d) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
const hhmm = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// The cost of one use of `action` starting startMin minutes after midnight of `date`. hours: the price of each clock hour
// from that midnight on (index 0-23 the day, 24-47 the next day), each { price, low?, high?, kind }. null if a price is missing.
export function costAt(action, hours, date, startMin) {
  const shares = hourShares(startMin, action.minutes);
  if (shares.some(([h]) => !hours[h])) return null;
  const sum = (f) => shares.reduce((s, [h, share]) => s + action.kwh * share * f(hours[h]), 0);
  const cost = sum((p) => allIn(p.price)), spot = sum((p) => p.price);
  const ranged = shares.every(([h]) => hours[h].low != null && hours[h].high != null);
  const endMin = startMin + action.minutes;
  return {
    start: `${dayAfter(date, Math.floor(startMin / 1440))} ${hhmm(startMin % 1440)}`,
    end: `${dayAfter(date, Math.floor(endMin / 1440))} ${hhmm(endMin % 1440)}`,
    cost_sek: round(cost, 2), cost_ore: round(cost * 100, 1), spot_cost_sek: round(spot, 3),
    price_sek_per_kwh: round(cost / action.kwh, 4),
    kind: shares.some(([h]) => hours[h].kind !== "confirmed") ? "forecast" : "confirmed",
    ...(ranged ? { cost_low_sek: round(sum((p) => allIn(p.low)), 2), cost_high_sek: round(sum((p) => allIn(p.high)), 2) } : {}),
  };
}

export const dayAfter = (date, n) => (n ? new Date(Date.parse(date + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10) : date);

// Every whole-hour start on `date` the action may run at (inside its hours, not in the past), with its cost; the cheapest,
// the dearest and the average of those, the requested start, and how much the cheapest saves.
// nowMin: minutes after midnight of `date` that have passed (today), or 0 for a later day.
export function plan(action, hours, date, { startMin = null, nowMin = 0 } = {}) {
  const options = [];
  const firstHour = Math.max(action.earliest, Math.floor(nowMin / 60));  // the current hour still counts
  for (let h = firstHour; h < 24; h++) {
    const s = h * 60;
    if (!action.flexible && s + action.minutes > action.latest * 60) break;
    const c = costAt(action, hours, date, s);
    if (c) options.push(c);
  }
  const requested = startMin == null ? null : costAt(action, hours, date, startMin);
  const by = (f) => options.length ? options.reduce((a, b) => (f(b.cost_sek, a.cost_sek) ? b : a)) : null;
  const cheapest = by((b, a) => b < a), dearest = by((b, a) => b > a);
  const average = options.length ? round(options.reduce((s, o) => s + o.cost_sek, 0) / options.length, 2) : null;
  const saving = (from, to) => from && to ? { sek: round(from.cost_sek - to.cost_sek, 2), ore: round((from.cost_sek - to.cost_sek) * 100, 1),
    percent: from.cost_sek > 0 ? round((1 - to.cost_sek / from.cost_sek) * 100, 0) : 0 } : null;
  return {
    requested, cheapest, most_expensive: dearest, average_cost_sek: average,
    ...(requested && cheapest ? { saving_vs_requested: saving(requested, cheapest) } : {}),
    saving_vs_most_expensive: saving(dearest, cheapest),
    options: options.map((o) => ({ start: o.start, cost_sek: o.cost_sek, kind: o.kind })),
  };
}

// The catalogue in D1 (created and seeded with DEFAULTS once per Worker instance). Falls back to DEFAULTS if D1 cannot
// be read, so the tool and the page work before the table exists.
const SCHEMA = `CREATE TABLE IF NOT EXISTS appliances (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_sv TEXT, kwh REAL NOT NULL,
  minutes INTEGER NOT NULL, earliest INTEGER, latest INTEGER, flexible INTEGER NOT NULL DEFAULT 0, category TEXT NOT NULL,
  christmas INTEGER NOT NULL DEFAULT 0, note TEXT, updated_at TEXT NOT NULL)`;
const COLUMNS = ["id", "name", "name_sv", "kwh", "minutes", "earliest", "latest", "flexible", "category", "christmas", "note", "updated_at"];
const upsertSql = (verb) => `${verb} INTO appliances (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((_, i) => "?" + (i + 1)).join(", ")})`;
const values = (a, now) => [a.id, a.name, a.name_sv ?? null, a.kwh, a.minutes, a.earliest ?? null, a.latest ?? null, a.flexible ? 1 : 0,
  a.category, a.christmas ? 1 : 0, a.note ?? null, now];
let seeded = false;

async function ensureCatalogue(env) {
  if (seeded || typeof env.DB.batch !== "function") return;
  const now = new Date().toISOString();
  await env.DB.batch([env.DB.prepare(SCHEMA), ...DEFAULTS.map((a) => env.DB.prepare(upsertSql("INSERT OR IGNORE")).bind(...values(a, now)))]);
  seeded = true;
}

export async function loadCatalogue(env) {
  try {
    await ensureCatalogue(env);
    const { results } = await env.DB.prepare("SELECT * FROM appliances ORDER BY rowid").all();
    if (results?.length) return results.map(normalize);
  } catch (e) {
    if (!/no such table|not a function/.test(e.message)) throw e;
  }
  return DEFAULTS.map(normalize);
}

// Adds or replaces actions (POST /api/appliances): a list of objects with the fields of DEFAULTS. Returns the ids.
export async function saveActions(env, list) {
  if (!Array.isArray(list) || !list.length) throw new Error("Send a JSON list of actions.");
  const now = new Date().toISOString();
  const rows = list.map((a) => {
    if (!/^[a-z0-9_]{2,40}$/.test(a?.id || "")) throw new Error("Each action needs an id of lowercase letters, digits and _.");
    if (!a.name || !(Number(a.kwh) > 0) || !(Number(a.minutes) > 0)) throw new Error(`${a.id}: name, kwh > 0 and minutes > 0 are required.`);
    return { ...normalize(a), name_sv: a.name_sv ?? null, note: a.note ?? null };
  });
  await ensureCatalogue(env);
  await env.DB.batch(rows.map((a) => env.DB.prepare(upsertSql("INSERT OR REPLACE")).bind(...values(a, now))));
  return rows.map((a) => a.id);
}
