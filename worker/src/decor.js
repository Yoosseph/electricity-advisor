// The chat page's navigation bar art, all inline SVG: a wizard hat and a wand for New chat, a scroll for Docs, gold
// filigree corners for the gilt buttons, a blue magic swirl under the name, brass gears at the right end and, in
// December, the Christmas layer: a Santa-wizard emblem, snow and icicles, pine boughs with holly, and ornaments.
// Strings used in CSS are data: URLs (url()); the others are markup.

const url = (svg) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
const f = (n) => +n.toFixed(1);

// A small seeded random, so the art comes out the same on every page.
let seed = 7;
const rnd = (a, b) => { seed = (seed * 16807) % 2147483647; return a + (seed / 2147483647) * (b - a); };

// A pine twig from (x1, y1) to (x2, y2): pairs of needles slanting forwards, shorter towards the tip.
function twig(x1, y1, x2, y2, len) {
  const n = Math.floor(Math.hypot(x2 - x1, y2 - y1) / 3.2), a = Math.atan2(y2 - y1, x2 - x1);
  let d = `M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}`;
  for (let i = 1; i < n; i++) {
    const t = i / n, x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t, l = len * (1 - t * .55);
    for (const s of [-1, 1]) {
      const b = a + s * rnd(.55, .8);
      d += `M${f(x)} ${f(y)}l${f(Math.cos(b) * l)} ${f(Math.sin(b) * l)}`;
    }
  }
  return d;
}
// A bough: a main twig with side twigs, dark needles with lighter ones on top, and snow along its upper side.
function bough(x1, y1, x2, y2, len = 13) {
  const twigs = [[x1, y1, x2, y2, len]];
  for (const t of [.3, .55, .78]) {
    const x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t, a = Math.atan2(y2 - y1, x2 - x1) + (t * 10 % 2 > 1 ? .6 : -.6), l = 40 * (1 - t * .5);
    twigs.push([x, y, x + Math.cos(a) * l, y + Math.sin(a) * l, len * .75]);
  }
  const d = twigs.map((t) => twig(...t)).join("");
  const snow = twigs.map(([a, b, c, e]) => {
    const n = 3, out = [];
    for (let i = 0; i < n; i++) { const t = (i + .5) / n, x = a + (c - a) * t, y = b + (e - b) * t - 3; out.push(`<ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(rnd(5, 9))}" ry="${f(rnd(2.2, 3.4))}"/>`); }
    return out.join("");
  }).join("");
  return `<path d="${d}" stroke="#123d2a" stroke-width="2.6"/><path d="${d}" stroke="#2f7a4e" stroke-width="1.3"/><g fill="url(#dc-snow)">${snow}</g>`;
}
// Holly: two spiky leaves and three berries.
const leaf = (x, y, r) => `<path transform="translate(${x} ${y}) rotate(${r})" d="M0 0q4-3 6-1q3-3 5 0q3-2 5 1q3-1 4 2q-2 2-4 1q-2 3-5 1q-2 3-5 0q-3 2-5-1q-3 0-1-3z"/>`;
const holly = (x, y) => `<g fill="#1e6b3a" stroke="#0f3d21" stroke-width=".6">${leaf(x, y, -20)}${leaf(x + 2, y + 3, 150)}</g>` +
  [[0, 0], [5, -2], [3, 4]].map(([a, b]) => `<circle cx="${x + 2 + a}" cy="${y + 1 + b}" r="3" fill="url(#dc-berry)"/>`).join("");

// A gear with n teeth, its rim, spokes and hub, in brass.
function gear(cx, cy, r, n, spokes) {
  const pts = [];
  for (let i = 0; i < n * 4; i++) {
    const a = (i / (n * 4)) * Math.PI * 2, rr = i % 4 < 2 ? r : r * .84;
    pts.push(`${f(cx + Math.cos(a) * rr)} ${f(cy + Math.sin(a) * rr)}`);
  }
  const sp = Array.from({ length: spokes }, (_, i) => {
    const a = (i / spokes) * Math.PI * 2;
    return `M${f(cx + Math.cos(a) * r * .2)} ${f(cy + Math.sin(a) * r * .2)}L${f(cx + Math.cos(a) * r * .62)} ${f(cy + Math.sin(a) * r * .62)}`;
  }).join("");
  return `<path d="M${pts.join("L")}z" fill="url(#dc-brass)" stroke="#6e4f14" stroke-width="1.2"/>` +
    `<circle cx="${cx}" cy="${cy}" r="${f(r * .66)}" fill="#10173d" stroke="#6e4f14" stroke-width="1.2"/>` +
    `<path d="${sp}" stroke="url(#dc-brass)" stroke-width="${f(r * .1)}" stroke-linecap="round"/>` +
    `<circle cx="${cx}" cy="${cy}" r="${f(r * .2)}" fill="url(#dc-brass)" stroke="#6e4f14"/>`;
}
// A snowflake: six arms with small branches.
const flake = (x, y, r) => `<g transform="translate(${x} ${y})" stroke="#cfe3ff" stroke-width="1" stroke-linecap="round" opacity=".8">` +
  [0, 60, 120].map((a) => `<path transform="rotate(${a})" d="M0 ${-r}V${r}M-2.5 ${-r + 3}l2.5 2.5 2.5-2.5M-2.5 ${r - 3}l2.5-2.5 2.5 2.5"/>`).join("") + "</g>";

const DEFS = `<defs>
  <linearGradient id="dc-snow" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#bfd8f5"/></linearGradient>
  <radialGradient id="dc-berry" cx=".35" cy=".35"><stop offset="0" stop-color="#ff8a8a"/><stop offset=".5" stop-color="#d1162c"/><stop offset="1" stop-color="#7a0614"/></radialGradient>
  <linearGradient id="dc-brass" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f6d77e"/><stop offset=".45" stop-color="#c8962e"/><stop offset="1" stop-color="#7d5716"/></linearGradient>
  <linearGradient id="dc-gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f8e08e"/><stop offset="1" stop-color="#b8862d"/></linearGradient>
  <radialGradient id="dc-glass" cx=".35" cy=".3"><stop offset="0" stop-color="#fff"/><stop offset=".25" stop-color="#9fd8ff"/><stop offset=".7" stop-color="#6c5ce7"/><stop offset="1" stop-color="#2a2170"/></radialGradient>
</defs>`;
const svg = (cls, box, body) => `<svg class="${cls}" viewBox="${box}" fill="none" aria-hidden="true">${DEFS}${body}</svg>`;

// The left end: pine boughs with snow and holly, behind New chat.
seed = 7;
export const PINE_LEFT = svg("pine left xmas-only", "0 0 300 96",
  bough(-10, 18, 120, 6) + bough(-6, 52, 150, 40, 14) + bough(4, 86, 96, 64, 11) + bough(200, 2, 286, 14, 10) + holly(22, 34) + holly(58, 64) + holly(250, 8));

// The right end: two brass gears with a snowflake, pine and holly round them in December.
seed = 11;
export const GEARS = svg("gears", "0 0 220 110",
  `<g class="xmas-only">${bough(10, 8, 120, 2, 11)}${bough(40, 70, 130, 90, 10)}${holly(96, 12)}</g>` +
  gear(122, 38, 30, 14, 6) + gear(176, 60, 46, 18, 8) + flake(176, 60, 14) + flake(205, 102, 7));

// Ornaments hanging in the bar in December: a crescent moon and stars left of the name, a glass bauble, a gift and a
// star right of it. Each hangs on a thread from the top.
const thread = (x, y) => `<path d="M${x} 0V${y}" stroke="#d4af37" stroke-width=".8" opacity=".7"/>`;
const star5 = (x, y, r) => {
  const p = Array.from({ length: 10 }, (_, i) => { const a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r * .45 : r; return `${f(x + Math.cos(a) * rr)} ${f(y + Math.sin(a) * rr)}`; });
  return `<path d="M${p.join("L")}z" fill="url(#dc-gold)" stroke="#8a6418" stroke-width=".6"/>`;
};
const sparkle = (x, y, r) => `<path class="tw" d="M${x} ${y - r}Q${x + r * .18} ${y - r * .18} ${x + r} ${y}Q${x + r * .18} ${y + r * .18} ${x} ${y + r}Q${x - r * .18} ${y + r * .18} ${x - r} ${y}Q${x - r * .18} ${y - r * .18} ${x} ${y - r}z" fill="#fff3c4"/>`;
export const ORNAMENTS_LEFT = svg("orn left xmas-only", "0 0 150 64",
  thread(20, 22) + `<path d="M28 23a12 12 0 1 0 4 20a10 10 0 1 1-4-20z" fill="url(#dc-gold)" stroke="#8a6418" stroke-width=".6"/>` +
  thread(78, 34) + star5(78, 42, 9) + sparkle(112, 30, 7) + sparkle(136, 48, 4) + sparkle(54, 16, 4));
export const ORNAMENTS_RIGHT = svg("orn right xmas-only", "0 0 150 64",
  sparkle(14, 46, 4) + thread(40, 26) + `<rect x="36" y="22" width="8" height="5" rx="1" fill="url(#dc-brass)"/><circle cx="40" cy="38" r="12" fill="url(#dc-glass)" stroke="#9fd8ff" stroke-width=".6"/>` +
  `<path d="M33 33q5-4 12-1" stroke="#fff" stroke-width="1.4" stroke-linecap="round" opacity=".8"/>` +
  thread(86, 30) + `<rect x="76" y="32" width="20" height="18" rx="1.5" fill="url(#dc-gold)" stroke="#8a6418" stroke-width=".6"/><path d="M86 32v18M76 40h20" stroke="#c8102e" stroke-width="3"/>` +
  `<path d="M86 32q-8-8-9-1q2 3 9 1q8-8 9-1q-2 3-9 1" fill="#c8102e"/>` + thread(126, 26) + star5(126, 36, 10));

// The Santa-wizard emblem: a bearded wizard in a red Santa hat, a wand with a star, and sparkles.
export const SANTA = svg("emblem xmas-only", "0 0 64 64",
  `<circle cx="34" cy="32" r="27" fill="#4fb6ff" opacity=".12"/>` +
  `<path d="M9 60 19 18" stroke="url(#dc-gold)" stroke-width="2.4" stroke-linecap="round"/>` + star5(19, 15, 6) +
  `<path d="M22 32q-1 14 6 24q4 6 6 7q2-1 6-7q7-10 6-24q-6 5-12 5t-12-5z" fill="#f4f7ff" stroke="#b9c6e6" stroke-width=".8"/>` +
  `<path d="M26 47q4 4 8 3M34 50q4 1 8-3M28 40q3 6 6 8" stroke="#c9d4ee" stroke-width=".8"/>` +
  `<circle cx="34" cy="30" r="9" fill="#f6c9a3"/><path d="M29 29q2 1.6 4 0M35 29q2 1.6 4 0" stroke="#7a4b2e" stroke-width="1.2" stroke-linecap="round"/>` +
  `<path d="M27 35q3.5-3 7-1q3.5-2 7 1q-3.5 2.4-7 .6q-3.5 1.8-7-.6z" fill="#fff" stroke="#c9d4ee" stroke-width=".6"/>` +
  `<path d="M23 24q2-15 15-17q10 1 14 11q-6-5-12-3q-8 2-17 9z" fill="#d61f2c" stroke="#8a0d18" stroke-width=".8"/>` +
  `<path d="M22 25q12-6 24-3" stroke="#fff" stroke-width="5" stroke-linecap="round"/><circle cx="52" cy="19" r="4" fill="#fff"/>` +
  sparkle(8, 26, 4) + sparkle(56, 40, 3) + sparkle(48, 8, 3));

// The blue magic swirl with sparkles under the name.
export const SWIRL = `<svg class="swirl" viewBox="0 0 200 22" fill="none" aria-hidden="true"><path d="M4 16c30-10 52 6 84 0s48-14 74-6 26 6 34-2" stroke="#9fe1ff" stroke-width="1.6" stroke-linecap="round"/>` +
  `<path d="M60 18c26 2 54-10 86-6" stroke="#fff" stroke-width=".8" stroke-linecap="round" opacity=".7"/>` +
  [[30, 10], [96, 6], [150, 16], [184, 4]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.4" fill="#fff"/>`).join("") + "</svg>";

// Button icons: a purple wizard hat with a gold band for New chat, a wand with a glowing star, and a scroll for Docs.
export const HAT_ICON = `<svg class="ic" viewBox="0 0 28 24" aria-hidden="true"><path d="M5 19c3-1 5-10 9-15c2-2 5-3 7-1c-3 0-4 3-4 6l2 10z" fill="#8f5bdc" stroke="#4b2a8c" stroke-width="1"/>` +
  `<ellipse cx="13" cy="19.5" rx="11" ry="3" fill="#6d3fc0" stroke="#4b2a8c"/><path d="M7 17.4q6 1.6 12 0" stroke="#e6b84a" stroke-width="2.2"/><rect x="11.5" y="16" width="3" height="3" fill="none" stroke="#fff1b0" stroke-width=".8"/></svg>`;
export const WAND = `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 21 14 10" stroke="#3a2418" stroke-width="2.6" stroke-linecap="round"/><path d="M3 21l2-2" stroke="#e6b84a" stroke-width="2.6" stroke-linecap="round"/>` +
  `<circle cx="16.5" cy="7.5" r="6" fill="#ffd76a" opacity=".25"/><path d="M16.5 2.5l1.3 3.4 3.6.2-2.8 2.3.9 3.5-3-2-3 2 .9-3.5-2.8-2.3 3.6-.2z" fill="#ffe28a" stroke="#c8962e" stroke-width=".6"/></svg>`;
export const SCROLL = `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h11a3 3 0 0 1 0 6h-2v10a3 3 0 0 1-3 3H6a3 3 0 0 1 0-6h1z" fill="#f1dca0" stroke="#a07a24" stroke-width="1.2"/>` +
  `<path d="M16 9V6a3 3 0 0 0-3-3M7 16v3a3 3 0 0 0 3 3M10 8h4M10 11h4M10 14h3" stroke="#a07a24" stroke-width="1.1" stroke-linecap="round"/></svg>`;

// CSS backgrounds: a snow cap for buttons, snow with icicles hanging from the bar's top and bottom edges, and the
// filigree corners of the gilt buttons.
export const CAP = url(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 14" preserveAspectRatio="none"><path d="M0 9q4-7 12-6q5-4 13-2q6-3 13 0q7-4 14-1q7-3 15 0q6-4 14-1q8-3 14 1q6-2 9 2q4 1 2 4q-2 3-6 1q-3 3-7 1q-2 4-5 0q-4 2-9 0q-5 3-9 0q-4 2-8-1q-3 3-6 0q-5 2-10 0q-3 3-6 0q-5 2-9-1q-3 2-6-1q-4 2-7-1z" fill="#fff"/><path d="M0 9q4 2 8 1q6 2 12 0q8 2 14 0q8 2 16 0q8 2 16 0q8 2 16 0q8 2 14 0q8 2 14 0q6 1 10-1" stroke="#b9d3f2" stroke-width="1.2" fill="none"/></svg>`);
const icicles = (w, list) => list.map(([x, l]) => `<path d="M${x - 3} 0q3 ${l} 3 ${l}q0 0 3-${l}z" fill="url(#i)"/>`).join("");
const ICE = `<defs><linearGradient id="i" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#9ecbff" stop-opacity=".2"/></linearGradient></defs>`;
export const SNOW_TOP = url(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 40">${ICE}` +
  `<g transform="translate(0 6)">${icicles(520, [[66, 24], [78, 14], [92, 30], [104, 12], [330, 18], [342, 28], [356, 12]])}</g>` +
  `<path d="M40 7q8-8 22-5q10-5 22-1q12-4 24 1q8 2 4 6q-20 3-40 2q-18 2-32 0q-4-1 0-3zM306 7q10-7 22-4q12-4 22 0q10 1 6 5q-14 2-28 1q-14 1-24 0q-2-1 2-2z" fill="#fff"/>` +
  `<path d="M40 9q36 3 72-1M306 9q26 2 50 0" stroke="#b9d3f2" stroke-width="1.2" fill="none"/></svg>`);
export const SNOW_BOTTOM = url(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 34">${ICE}` +
  `<g transform="translate(0 4)">${icicles(640, [[140, 22], [152, 12], [166, 28], [470, 14], [482, 26], [494, 10], [508, 20]])}</g>` +
  `<path d="M124 5q10-6 22-3q12-3 24 1q6 2 2 3q-24 2-46 1q-4 0-2-2zM456 5q12-6 26-3q14-3 30 1q6 2 2 3q-28 2-54 1q-6 0-4-2z" fill="#fff"/></svg>`);
const corner = `<path d="M2 2h10M2 2v10M5 5q6-1 7 4q-4 1-4-3M5 5q-1 6 4 7q1-4-3-4" stroke="#d4af37" stroke-width="1.3" fill="none" stroke-linecap="round"/>`;
export const FILIGREE = ["", "scale(-1 1) translate(-24 0)", "scale(1 -1) translate(0 -24)", "scale(-1 -1) translate(-24 -24)"]
  .map((t) => url(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="${t}">${corner}</g></svg>`)).join(", ");

// The December scenery behind the chat: a decorated Christmas tree with warm lights and a gold star, between two
// snowy pines, for each side; a brass lantern hanging from the top corners; holly and a gear-and-snowflake cluster for
// the corners of the price panel; and holly for the input box.
seed = 3;
const tier = (cx, y, w, h) => `<path d="M${cx} ${y}l${w / 2} ${h}q${-w / 4} 6 ${-w / 2} 2q${-w / 4} 4 ${-w / 2} -2z" fill="url(#dc-pine)" stroke="#0c2e1e" stroke-width="1"/>` +
  `<path d="M${f(cx - w * .32)} ${f(y + h * .72)}q${f(w * .16)} -6 ${f(w * .3)} -2q${f(w * .18)} -6 ${f(w * .34)} 0" stroke="#fff" stroke-width="3" stroke-linecap="round" fill="none" opacity=".9"/>`;
function tree(cx, base, height, decorated) {
  let d = `<rect x="${cx - 6}" y="${base - 14}" width="12" height="14" fill="#4a2b17"/>`;
  const tiers = 4, h = height / tiers * 1.25;
  for (let i = 0; i < tiers; i++) { const w = height * (.32 + i * .16), y = base - height + i * height / tiers * .92; d += tier(cx, y, w, h); }
  if (decorated) {
    // A garland of warm lights winding down, ornaments, and a star on top.
    let lights = "";
    for (let i = 0; i < 26; i++) {
      const t = i / 26, y = base - height * .9 + t * height * .82, half = height * (.1 + t * .42), x = cx + Math.sin(t * 20) * half * .8;
      lights += `<circle cx="${f(x)}" cy="${f(y)}" r="2.2" fill="#ffd27a"/><circle cx="${f(x)}" cy="${f(y)}" r="5" fill="#ffb340" opacity=".25"/>`;
    }
    const balls = ["#e0314a", "#4fb6ff", "#f0c354", "#e0314a", "#9b6cff", "#f0c354"].map((c, i) => {
      const t = .25 + i * .12, y = base - height + t * height, x = cx + (i % 2 ? 1 : -1) * height * (.08 + t * .25) * rnd(.3, .9);
      return `<circle cx="${f(x)}" cy="${f(y)}" r="4.5" fill="${c}"/><circle cx="${f(x - 1.4)}" cy="${f(y - 1.4)}" r="1.3" fill="#fff" opacity=".7"/>`;
    }).join("");
    const r = height * .07, sp = Array.from({ length: 10 }, (_, i) => { const a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r * .45 : r; return `${f(cx + Math.cos(a) * rr)} ${f(base - height - 4 + Math.sin(a) * rr)}`; });
    d += `<g class="glow">${lights}</g>${balls}<circle cx="${cx}" cy="${f(base - height - 4)}" r="${f(r * 2.2)}" fill="#ffd76a" opacity=".22"/>` +
      `<path d="M${sp.join("L")}z" fill="url(#dc-gold)" stroke="#8a6418" stroke-width="1"/>`;
  }
  return d;
}
const PINE_DEFS = `<defs><linearGradient id="dc-pine" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2f7a4e"/><stop offset="1" stop-color="#123d26"/></linearGradient></defs>`;
export const TREES = (side) => `<svg class="trees ${side} xmas-only" viewBox="0 0 300 420" fill="none" aria-hidden="true">${DEFS}${PINE_DEFS}` +
  `<g opacity=".55">${tree(side === "left" ? 60 : 240, 420, 230, false)}</g><g opacity=".7">${tree(side === "left" ? 250 : 50, 420, 190, false)}</g>` +
  `${tree(150, 420, 330, true)}<ellipse cx="150" cy="418" rx="150" ry="12" fill="#e9f1ff" opacity=".85"/></svg>`;
export const LANTERN = `<svg class="lantern xmas-only" viewBox="0 0 40 110" fill="none" aria-hidden="true">${DEFS}` +
  `<path d="M20 0v34" stroke="#8a6418" stroke-width="1.4" stroke-dasharray="3 2"/><circle cx="20" cy="66" r="26" fill="#ffb340" opacity=".18"/>` +
  `<path d="M12 40h16l-3-6h-10z" fill="url(#dc-brass)" stroke="#6e4f14"/><path d="M11 42h18v40H11z" fill="#ffd27a" opacity=".85"/>` +
  `<path d="M14 46h12v32H14z" fill="#fff3c4"/><path d="M20 50q-4 8 0 14q4-6 0-14z" fill="#ffb340"/>` +
  `<path d="M11 42h18v40H11zM20 42v40" stroke="url(#dc-brass)" stroke-width="2"/><path d="M9 82h22l-4 8H13z" fill="url(#dc-brass)" stroke="#6e4f14"/>` +
  `<path d="M14 34q6-8 12 0" stroke="url(#dc-brass)" stroke-width="2"/></svg>`;
seed = 5;
export const HOLLY_CORNER = svg("holly-corner xmas-only", "0 0 90 60", bough(0, 30, 80, 6, 9) + holly(14, 18) + holly(36, 10));
export const GEAR_CORNER = svg("gear-corner xmas-only", "0 0 90 70",
  bough(0, 12, 70, 30, 9) + gear(58, 34, 22, 12, 6) + flake(58, 34, 9) + gear(24, 50, 12, 9, 4) + holly(4, 22));

// Fairy lights along a sagging wire, red, gold, green and blue bulbs, repeated across the page under the bar.
const BULBS = ["#ff4d6d", "#f0c354", "#3ddc84", "#4fb6ff", "#ff4d6d", "#b48cff"];
export const LIGHTS = url(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 30"><path d="M0 4q60 18 120 0t120 0" stroke="#1f4d2e" stroke-width="1.6" fill="none"/>` +
  BULBS.map((c, i) => {
    const x = 20 + i * 40, y = 4 + 9 * Math.sin(Math.PI * ((x % 120) / 120)) * 1.95 / 1.95;
    return `<g transform="translate(${x} ${f(y)}) rotate(${i % 2 ? 12 : -12})"><rect x="-2.5" y="0" width="5" height="4" rx="1" fill="#2a3a2a"/>` +
      `<ellipse cx="0" cy="10" rx="8" ry="8" fill="${c}" opacity=".22"/><path d="M-3.5 4q-1 8 3.5 11q4.5-3 3.5-11z" fill="${c}"/><path d="M-1.5 6q-.5 4 1 6" stroke="#fff" stroke-width="1" opacity=".6"/></g>`;
  }).join("") + "</svg>");
