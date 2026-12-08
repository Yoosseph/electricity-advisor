// The chat page's navigation bar art, inline SVG: a wizard hat and a wand for New chat, a scroll for Docs, gold
// filigree corners for the gilt buttons, a blue magic swirl under the name, brass gears at the right end and, in
// December on narrow screens, a Santa-wizard emblem and snow. Strings used in CSS are data: URLs (url()); the others
// are markup. The painted December pictures are in art/ (ART, below).
import TREES_RIGHT from "./art/trees-right.webp";  // wrangler.toml loads .webp files as binary data
import GARLAND from "./art/garland.webp";
import ICICLES from "./art/icicles.webp";
import CORNER from "./art/corner.webp";
import MAGE from "./art/mage.webp";
import FACE from "./art/face.webp";
import NAV_LEFT from "./art/nav-left.webp";
import NAV_CENTRE from "./art/nav-centre.webp";
import NAV_RIGHT from "./art/nav-right.webp";
import NAV_FILL from "./art/nav-fill.webp";
import NAV_ORN_L from "./art/nav-orn-l.webp";
import NAV_ORN_R from "./art/nav-orn-r.webp";
import GROUND from "./art/ground.webp";
import TIP from "./art/tip.webp";
import NEXT from "./art/next.webp";
import SLEIGH from "./art/sleigh.webp";
import DEER_LEAP from "./art/deer-leap.webp";
import DEER_TUCK from "./art/deer-tuck.webp";

const url = (svg) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
const f = (n) => +n.toFixed(1);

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
  <linearGradient id="dc-brass" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f6d77e"/><stop offset=".45" stop-color="#c8962e"/><stop offset="1" stop-color="#7d5716"/></linearGradient>
  <linearGradient id="dc-gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f8e08e"/><stop offset="1" stop-color="#b8862d"/></linearGradient>
</defs>`;
const svg = (cls, box, body) => `<svg class="${cls}" viewBox="${box}" fill="none" aria-hidden="true">${DEFS}${body}</svg>`;

// The right end: two brass gears with a snowflake.
export const GEARS = svg("gears", "0 0 220 110",
  gear(122, 38, 30, 14, 6) + gear(176, 60, 46, 18, 8) + flake(176, 60, 14) + flake(205, 102, 7));

// A gold star and a sparkle, for the emblem.
const star5 = (x, y, r) => {
  const p = Array.from({ length: 10 }, (_, i) => { const a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r * .45 : r; return `${f(x + Math.cos(a) * rr)} ${f(y + Math.sin(a) * rr)}`; });
  return `<path d="M${p.join("L")}z" fill="url(#dc-gold)" stroke="#8a6418" stroke-width=".6"/>`;
};
const sparkle = (x, y, r) => `<path class="tw" d="M${x} ${y - r}Q${x + r * .18} ${y - r * .18} ${x + r} ${y}Q${x + r * .18} ${y + r * .18} ${x} ${y + r}Q${x - r * .18} ${y + r * .18} ${x - r} ${y}Q${x - r * .18} ${y - r * .18} ${x} ${y - r}z" fill="#fff3c4"/>`;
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

// CSS backgrounds: a snow cap for buttons, snow with icicles on the bar's top edge, and the
// filigree corners of the gilt buttons.
export const CAP = url(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 14" preserveAspectRatio="none"><path d="M0 9q4-7 12-6q5-4 13-2q6-3 13 0q7-4 14-1q7-3 15 0q6-4 14-1q8-3 14 1q6-2 9 2q4 1 2 4q-2 3-6 1q-3 3-7 1q-2 4-5 0q-4 2-9 0q-5 3-9 0q-4 2-8-1q-3 3-6 0q-5 2-10 0q-3 3-6 0q-5 2-9-1q-3 2-6-1q-4 2-7-1z" fill="#fff"/><path d="M0 9q4 2 8 1q6 2 12 0q8 2 14 0q8 2 16 0q8 2 16 0q8 2 16 0q8 2 14 0q8 2 14 0q6 1 10-1" stroke="#b9d3f2" stroke-width="1.2" fill="none"/></svg>`);
const icicles = (w, list) => list.map(([x, l]) => `<path d="M${x - 3} 0q3 ${l} 3 ${l}q0 0 3-${l}z" fill="url(#i)"/>`).join("");
const ICE = `<defs><linearGradient id="i" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#9ecbff" stop-opacity=".2"/></linearGradient></defs>`;
export const SNOW_TOP = url(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 40">${ICE}` +
  `<g transform="translate(0 6)">${icicles(520, [[66, 24], [78, 14], [92, 30], [104, 12], [330, 18], [342, 28], [356, 12]])}</g>` +
  `<path d="M40 7q8-8 22-5q10-5 22-1q12-4 24 1q8 2 4 6q-20 3-40 2q-18 2-32 0q-4-1 0-3zM306 7q10-7 22-4q12-4 22 0q10 1 6 5q-14 2-28 1q-14 1-24 0q-2-1 2-2z" fill="#fff"/>` +
  `<path d="M40 9q36 3 72-1M306 9q26 2 50 0" stroke="#b9d3f2" stroke-width="1.2" fill="none"/></svg>`);
const corner = `<path d="M2 2h10M2 2v10M5 5q6-1 7 4q-4 1-4-3M5 5q-1 6 4 7q1-4-3-4" stroke="#d4af37" stroke-width="1.3" fill="none" stroke-linecap="round"/>`;
export const FILIGREE = ["", "scale(-1 1) translate(-24 0)", "scale(1 -1) translate(0 -24)", "scale(-1 -1) translate(-24 -24)"]
  .map((t) => url(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="${t}">${corner}</g></svg>`)).join(", ");

// The December scenery, painted pictures: on wide screens the navigation bar (its two ends and the name, joined by the
// frame with a garland of lights, and ornaments hanging in the gaps), snowy pines with fairy lights by the Santa wizard
// and in the chat list's corner, snowy ground, a garland under the bar on phones, icicles and a gilt frame corner for the
// price panel, the Santa wizard, and his speech bubble with its Next tip button. Santa's sleigh and a reindeer in two
// poses fly across the sky now and then (sky.js).
export const ART = { "nav-left.webp": NAV_LEFT, "nav-centre.webp": NAV_CENTRE, "nav-right.webp": NAV_RIGHT, "nav-fill.webp": NAV_FILL,
  "nav-orn-l.webp": NAV_ORN_L, "nav-orn-r.webp": NAV_ORN_R, "ground.webp": GROUND, "tip.webp": TIP, "next.webp": NEXT,
  "trees-right.webp": TREES_RIGHT, "garland.webp": GARLAND, "icicles.webp": ICICLES, "corner.webp": CORNER,
  "mage.webp": MAGE, "face.webp": FACE, "sleigh.webp": SLEIGH, "deer-leap.webp": DEER_LEAP, "deer-tuck.webp": DEER_TUCK };
