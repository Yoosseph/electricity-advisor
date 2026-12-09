// Scope gate, the same rules as evidence/scope.py: decided in code before the model runs, and it fails closed.
// Kept in its own module so both index.js and the evaluation/test suites run the exact same gate.
import ZONES from "../../evidence/config/zones.json";
import { DEFAULT_ZONE, ZONE_IDS } from "./zones.js";

const PLACES = { ...ZONES.municipalities, ...ZONES.extra_places, ...Object.fromEntries(ZONES.countries.map((c) => [c, "country"])) };
// Capitalized words that are not places (model names, days, months, holidays), as evidence/scope.py.
const NOT_PLACES = new Set(["Chronos", "Naive", "Nord", "Pool", "Open", "Meteo", "Monday", "Tuesday", "Wednesday", "Thursday",
  "Friday", "Saturday", "Sunday", "January", "February", "March", "April", "May", "June", "July", "August", "September",
  "October", "November", "December", "Christmas", "Xmas", "Santa", "Advent", "Lucia", "Eve", "New", "Year", "Easter", "Midsummer"]);

export const COVERED = ZONE_IDS.length > 1 ? ZONE_IDS.slice(0, -1).join(", ") + " and " + ZONE_IDS.at(-1) : ZONE_IDS[0];
export const ZONE_WORD = ZONE_IDS.length > 1 ? "bidding zones" : "bidding zone";
export const ABSTAIN = `I can only answer questions about electricity prices in the ${COVERED} ${ZONE_WORD} of Sweden, so I can't answer this one.`;
export const CLARIFY = `Which municipality or city do you live in? I can only answer for the ${COVERED} ${ZONE_WORD} and need to check which one you are in.`;
export const CLARIFY_AGAIN = "Which municipality do you live in?";  // when the chat has already asked once

const whole = (name, flags) => new RegExp(`(?<![\\p{L}\\d_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\d_])`, flags);
// "SE4", "SE 4", "elområde 4", "zone 4" -> SE4
const ZONE_NAMES = /(?<![\p{L}\d_])(?:se\s?|elområde\s|elomrade\s|zone\s)([1-4])(?![\p{L}\d_])/giu;
// a and b differ by at most one letter (added, removed or changed)
const oneEdit = (a, b) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return [a.slice(i + 1) === b.slice(i + 1), a.slice(i) === b.slice(i + 1), a.slice(i + 1) === b.slice(i)].some(Boolean);
};
// A misspelled place ("Yönköping") counts as the place one letter away from it ("Jönköping").
const startsSentence = (text, index) => { const before = text.slice(0, index).trimEnd(); return !before || ".!?".includes(before.at(-1)); };
// Towns and districts (ZONES.extra_places) can also be ordinary words ("Vad", "Bro", "Lit"), so they only count when
// capitalized, and a short one at the start of a sentence only when it is the whole message.
const MATCHERS = Object.keys(PLACES).map((name) => [name, name.toLowerCase(), name in ZONES.extra_places, whole(name, name in ZONES.extra_places ? "gu" : "giu")]);
const placesIn = (q) => MATCHERS.filter(([name, lower, town, re]) => q.toLowerCase().includes(lower) && [...q.matchAll(re)].some((m) =>
  !town || name.length >= 5 || !startsSentence(q, m.index) || q.trim().replace(/[.!?]+$/, "") === name)).map(([name]) => name);
const nearPlace = (word) => word.length >= 5 ? Object.keys(PLACES).find((name) => oneEdit(word.toLowerCase(), name.toLowerCase())) : undefined;

// {reply}: a fixed reply instead of an answer; {note}: added after the answer; {zones}: covered zones found.
export function checkScope(question) {
  const known = placesIn(question);
  const rest = known.reduce((q, name) => q.replace(whole(name, "giu"), " "), question);
  const unknown = [...rest.matchAll(/(?<![\p{L}\d_])[A-ZÅÄÖ][a-zåäöé]+(?![\p{L}\d_])/gu)].filter((m) => {
    if (startsSentence(rest, m.index) || NOT_PLACES.has(m[0])) return false;  // the first word of a sentence is capitalized anyway
    const near = nearPlace(m[0]);
    if (near && !known.includes(near)) known.push(near);
    return !near;
  });
  const named = [...question.matchAll(ZONE_NAMES)].map((m) => "SE" + m[1]);
  const single = known.filter((name) => !PLACES[name].includes("/")).map((name) => PLACES[name]);
  if ([...single, ...named].some((z) => !ZONE_IDS.includes(z))) return { reply: ABSTAIN, zones: [] };
  const split = known.find((name) => PLACES[name].includes("/"));
  let note;
  if (split && !named.length) {
    const [a, b] = PLACES[split].split("/");
    const covered = [a, b].filter((z) => ZONE_IDS.includes(z));
    if (covered.length === 2)
      return { reply: `${split} is split between the bidding zones ${a} and ${b}. Your electricity bill shows which one you are in. Tell me which, and I'll answer for it.`, zones: [] };
    if (!covered.length)
      return { reply: `${split} is split between the bidding zones ${a} and ${b}, neither of them covered. I can only answer for ${COVERED}.`, zones: [] };
    // Only one side covered: answer for it, with a note to check the bidding zone on the electricity bill.
    const [zone] = covered, other = a === zone ? b : a;
    single.push(zone);
    note = `> **${split} is split between the bidding zones ${zone} and ${other}.** These are ${zone} prices: if you `
      + `are not in ${zone}, check the bidding zone on your electricity bill, since ${other} prices can differ.`;
  }
  if (unknown.length) return { reply: CLARIFY, zones: [] };
  // no zone named: the zone of an earlier message, else SE3
  return { reply: null, zones: [...new Set([...single, ...named])], ...(note ? { note } : {}) };
}

// The zone a chat answer is for: the one zone the latest message names (place or "SE4"), else the latest earlier user
// message that names exactly one, else SE3. null when the latest message names several (the model picks per tool call).
export function chatZone(messages, scope) {
  if (scope.zones.length) return scope.zones.length === 1 ? scope.zones[0] : null;
  for (const m of messages.slice(0, -1).reverse()) {
    if (m.role !== "user") continue;
    const earlier = checkScope(String(m.content || ""));
    if (!earlier.reply && earlier.zones.length === 1) return earlier.zones[0];
  }
  return DEFAULT_ZONE;
}

export function scopeStatus(scope) {
  if (!scope.reply) return "ok";
  return scope.reply === ABSTAIN || scope.reply.includes("neither of them covered") ? "abstain" : "clarify";
}
