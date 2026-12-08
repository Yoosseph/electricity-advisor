// Electrosave's mascot, an electric mage drawn in SVG in an anime style, and the magic circle he stands in on the chat's
// welcome screen. The chat page's CSS animates his parts by class: his coat tails and hair blow in the wind, his eyes glow,
// the LEDs on his hat band charge, the plasma orb in his hand and the coil on his staff crackle, and current runs along the
// circuit traces on his coat. The parts with class xmas-only (a red scarf, snow and holly on his hat, white fur on his robe,
// which turns red then, and an ice staff with a snowflake) show in December.
// The gradients are in DEFS, once per page, so a page can hold any number of mages.

export const DEFS = `<svg width="0" height="0" style="position: absolute" aria-hidden="true"><defs>
  <linearGradient id="wz-hat" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6a58f0"/><stop offset=".5" stop-color="#2e2290"/><stop offset="1" stop-color="#150e48"/></linearGradient>
  <linearGradient id="wz-ice" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#bfe8ff"/><stop offset=".5" stop-color="#f4fbff"/><stop offset="1" stop-color="#7fc4f0"/></linearGradient>
  <linearGradient id="wz-coat" x1="0" y1="0" x2=".6" y2="1"><stop offset="0" stop-color="#4a3ad0"/><stop offset=".45" stop-color="#271b80"/><stop offset="1" stop-color="#110b3a"/></linearGradient>
  <linearGradient id="wz-gold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff0b3"/><stop offset=".5" stop-color="#f5b83d"/><stop offset="1" stop-color="#b97a12"/></linearGradient>
  <linearGradient id="wz-hair" x1="1" y1="0" x2="0" y2=".4"><stop offset="0" stop-color="#fff"/><stop offset=".5" stop-color="#e2eaff"/><stop offset="1" stop-color="#8eefff"/></linearGradient>
  <linearGradient id="wz-metal" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#2a2c5e"/><stop offset=".45" stop-color="#c9cdf5"/><stop offset="1" stop-color="#3b3f80"/></linearGradient>
  <linearGradient id="wz-skin" x1="0" y1="0" x2=".4" y2="1"><stop offset="0" stop-color="#ffe3cc"/><stop offset="1" stop-color="#eab28f"/></linearGradient>
  <radialGradient id="wz-orb" cx=".4" cy=".35" r=".65"><stop offset="0" stop-color="#fff"/><stop offset=".3" stop-color="#b9f6ff"/><stop offset=".7" stop-color="#5ce1ff"/><stop offset="1" stop-color="#1b8fb8"/></radialGradient>
  <radialGradient id="wz-halo"><stop offset="0" stop-color="#5ce1ff" stop-opacity=".7"/><stop offset="1" stop-color="#5ce1ff" stop-opacity="0"/></radialGradient>
  <radialGradient id="mc-floor"><stop offset="0" stop-color="#a78bfa" stop-opacity=".6"/><stop offset="1" stop-color="#a78bfa" stop-opacity="0"/></radialGradient>
  <filter id="wz-glow" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="1.6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
</defs></svg>`;

const INK = 'stroke="#0a0820" stroke-linejoin="round"';  // the outline of the anime style
const PARTS = `<g class="bob">
  <path class="locks" d="M100 86C90 100 76 112 50 120l18 4c-10 12-22 20-38 26l26 2c-6 10-14 18-26 24l34-6c14-10 26-30 40-58z" fill="url(#wz-hair)" ${INK} stroke-width="1.2"/>
  <path class="locks" d="M140 88c6 16 10 30 22 46l-12-2c4 12 8 20 16 28l-20-10c-4-18-6-40-8-54z" fill="url(#wz-hair)" ${INK} stroke-width="1.2"/>
  <path class="locks" d="M96 96c-10 10-24 18-40 24M98 108c-12 14-26 24-46 32M100 120c-10 14-20 26-34 34" fill="none" stroke="#a9b6e8" stroke-width="1" stroke-linecap="round" opacity=".8"/>
  <path class="tails" d="M66 206 20 250h26l-22 34 46-16 22 24 4-42z" fill="url(#wz-coat)" ${INK} stroke-width="1.4"/>
  <path d="M86 136c-12 24-20 60-24 94l-6 40 28 22 36-8 36 10 16-24 12 16-6-50c-6-40-12-76-22-100z" fill="url(#wz-coat)" ${INK} stroke-width="1.4"/>
  <path d="M146 140c10 26 18 60 24 100l2 30-16 24-10-16c0-42 0-92 0-138z" fill="#0f0a34" opacity=".55"/>
  <path class="rim" d="M84 140c-10 22-17 56-21 88l-5 40" fill="none" stroke="#7fe9ff" stroke-width="1.6" stroke-linecap="round" opacity=".7"/>
  <path d="M100 200l-6 84M140 200l6 86" stroke="#0a0820" stroke-width="1" opacity=".45"/>
  <path d="M112 132h16l10 152-18-2-18 2z" fill="#0c0928"/>
  <path d="M112 132 102 284M128 132l10 152M62 270l22 22 36-8 36 10 16-24" fill="none" stroke="url(#wz-gold)" stroke-width="2.6" stroke-linejoin="round"/>
  <g class="xmas-only" fill="none"><path d="M112 142 103 282M128 142l9 140" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><path d="M112 142 103 282M128 142l9 140" stroke="#c9d8f2" stroke-width="7" stroke-dasharray="1 4" stroke-linecap="round" stroke-linejoin="round"/><path d="M62 272l22 21 36-8 36 10 16-23" stroke="#fff" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/><path d="M62 272l22 21 36-8 36 10 16-23" stroke="#c9d8f2" stroke-width="8" stroke-dasharray="1 4" stroke-linecap="round" stroke-linejoin="round"/></g>
  <g class="traces" fill="none" stroke="#f5b83d" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
    <path d="M100 204 88 216v30"/><path d="M98 230 80 248v14"/><path d="M140 204l12 12v28"/><path d="M142 232l18 18v12"/></g>
  <g class="nodes" fill="#5ce1ff"><circle cx="88" cy="246" r="2.2"/><circle cx="80" cy="262" r="2.2"/><circle cx="152" cy="244" r="2.2"/><circle cx="160" cy="262" r="2.2"/></g>
  <path d="M103 186h34l1 9h-36z" fill="#2b2290" ${INK}/><circle cx="120" cy="190.5" r="6" fill="#0c0928" stroke="url(#wz-gold)" stroke-width="1.5"/>
  <path class="led" d="M121.5 186.5 117.5 191h3l-2 4 4.5-5.5h-3z" fill="#8ff6ff" filter="url(#wz-glow)"/>
  <g class="staff"><path d="M186 66h6l6 232h-6z" fill="url(#wz-metal)" ${INK}/><path d="M186.5 150h8M189 232h8" stroke="url(#wz-gold)" stroke-width="4"/>
    <path d="M189 64V40" stroke="#cfd6ff" stroke-width="2"/><ellipse cx="189" cy="58" rx="15" ry="5.5" fill="url(#wz-metal)" stroke="url(#wz-gold)" stroke-width="1.2"/>
    <circle class="halo" cx="189" cy="38" r="12" fill="url(#wz-halo)"/><circle class="tip" cx="189" cy="38" r="4" fill="#e8fdff" filter="url(#wz-glow)"/>
    <g class="coil" fill="none" stroke="#c9f7ff" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" filter="url(#wz-glow)">
      <path d="M174 57l-8-6 5-1-9-8"/><path d="M204 57l7-7-4-1 8-9"/><path d="M189 33l-3-9 4 1-2-10"/></g>
    <g class="xmas-only"><path d="M186 66h6l6 232h-6z" fill="url(#wz-ice)" stroke="#5aa8d8" stroke-width=".8"/><path d="M188 80l7 30M189 130l7 30M190 180l7 30M191 230l6 30" stroke="#fff" stroke-width="1.4" opacity=".8"/>
      <g stroke="#e8f7ff" stroke-width="2.2" stroke-linecap="round" filter="url(#wz-glow)"><path d="M189 20v36M173.4 29l31.2 18M173.4 47l31.2-18"/>
      <path d="M185 23l4 4 4-4M185 53l4-4 4 4M176 34l5 0-1 5M202 34l-5 0 1 5M176 42l5 0-1-5M202 42l-5 0 1-5"/></g></g></g>
  <path d="M150 138c14 8 26 18 34 26l12-4 2 16-14 6c-10-6-22-14-38-22z" fill="url(#wz-coat)" ${INK} stroke-width="1.3"/>
  <path d="M196 160l2 16" stroke="url(#wz-gold)" stroke-width="3"/>
  <ellipse cx="190" cy="172" rx="7" ry="8.5" fill="url(#wz-skin)" ${INK}/><path d="M184 170h12M184 174h12" stroke="#b9826a" stroke-width=".7"/>
  <path d="M90 138c-14 10-26 22-34 34l-16 8 10 12 20-6c8-10 18-20 30-28z" fill="url(#wz-coat)" ${INK} stroke-width="1.3"/>
  <path d="M40 180l10 12" stroke="url(#wz-gold)" stroke-width="3"/>
  <g class="xmas-only" fill="none"><path d="M194 159l3 18" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><path d="M194 159l3 18" stroke="#c9d8f2" stroke-width="7" stroke-dasharray="1 4" stroke-linecap="round" stroke-linejoin="round"/><path d="M40 179l10 12" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><path d="M40 179l10 12" stroke="#c9d8f2" stroke-width="7" stroke-dasharray="1 4" stroke-linecap="round" stroke-linejoin="round"/></g><path class="rim" d="M88 141c-13 9-24 20-32 31" fill="none" stroke="#7fe9ff" stroke-width="1.5" stroke-linecap="round" opacity=".7"/>
  <path d="M34 172c4-6 14-8 24-4-2 6-10 10-18 10z" fill="url(#wz-skin)" ${INK}/>
  <path d="M36 170l-3-7M41 167l-1-7M47 166l1-7M53 167l3-6" stroke="#0a0820" stroke-width="4.4" stroke-linecap="round"/>
  <path d="M36 170l-3-7M41 167l-1-7M47 166l1-7M53 167l3-6" stroke="#f3c6a6" stroke-width="2.8" stroke-linecap="round"/>
  <path d="M92 138 86 104l18 12 16-6 16 6 18-14-6 36z" fill="#1c1560" ${INK} stroke-width="1.3"/>
  <path d="M96 132l-4-20 14 8 14-6 14 6 14-10-4 22z" fill="#3a2c9e"/>
  <path d="M86 104l18 12 16-6 16 6 18-14" fill="none" stroke="url(#wz-gold)" stroke-width="2.2" stroke-linejoin="round"/>
  <path d="M112 118h16l-1 16h-14z" fill="url(#wz-skin)" ${INK}/><path d="M112 118h16v8c-6 2-10 2-16 0z" fill="#c58f73" opacity=".5"/>
  <path class="led" d="M120 135l-4 6h3l-2 6 6-8h-3l2-4z" fill="#8ff6ff" filter="url(#wz-glow)"/>
  <path d="M101 84c0 16 6 29 15 37q4 3.5 8 0c9-8 15-21 15-37z" fill="url(#wz-skin)" ${INK} stroke-width="1.2"/>
  <path d="M131 104c-1 8-5 14-8 17l4-4c4-5 6-9 7-15z" fill="#d9a184" opacity=".6"/>
  <path d="M101 84h38v13c-9 4-29 4-38 0z" fill="#2a1b5a" opacity=".5"/>
  <path d="M104 91l11-2.5M125 88.5l11 2.5" stroke="#e8eeff" stroke-width="1.6" stroke-linecap="round"/>
  <g class="eyes" fill="#9ff7ff" filter="url(#wz-glow)"><path d="m105.5 95.5 9.5-2.7 1 3.2-9.5 1.6z"/><path d="m124 96 1-3.2 9.5 2.7-1 2.1z"/></g>
  <path d="M120.5 101 118.8 107.5l2.2.5" fill="none" stroke="#b77e65" stroke-width="1"/>
  <path class="mouth" d="M115.5 114q4 1.6 9-.6" fill="none" stroke="#7a4636" stroke-width="1.4" stroke-linecap="round"/>
  <path d="M102 84 94 118l6-6-2 14 8-22-2-18zM138 84l8 34-6-6 2 14-8-22 2-18zM115 84l5 15 5-15z" fill="url(#wz-hair)" ${INK}/>
  <g class="xmas-only"><path class="scarf" d="M106 132c-16 6-34 4-56-4l6 12c18 6 36 6 50 0z" fill="#e11d48" ${INK}/>
    <path class="scarf" d="M104 138c-12 12-24 18-42 22l8 8c16-4 28-12 38-24z" fill="#be123c" ${INK}/>
    <path d="M54 131l5 11M66 136l4 9M66 161l6 6" stroke="#fff" stroke-width="3"/>
    <path d="M106 126c6 6 22 6 30-2l2 10c-10 8-26 8-34 2z" fill="#e11d48" ${INK}/><path d="M108 129c8 4 18 4 26-1" stroke="#fff" stroke-width="2.5" fill="none"/></g>
  <g class="hat"><g transform="translate(0 -6)"><ellipse cx="120" cy="84" rx="62" ry="11" transform="rotate(-5 120 84)" fill="#150f48" ${INK} stroke-width="1.4"/>
    <path d="M62 88q58-22 116-10" fill="none" stroke="#6a5df0" stroke-width="1.4" opacity=".7"/>
    <path d="M84 82c8-20 18-36 28-46-12-8-28-14-46-20 26-8 52-4 66 8 10 18 18 36 24 54z" fill="url(#wz-hat)" ${INK} stroke-width="1.4"/>
    <path d="M132 24c10 18 18 36 24 54l-14 2c-2-18-8-38-16-50z" fill="#0d0933" opacity=".55"/>
    <path d="M86 76c22-6 48-6 68-4l2 8c-22-3-48-2-72 4z" fill="url(#wz-gold)" ${INK} stroke-width=".8"/>
    <g class="leds" fill="#5ce1ff" filter="url(#wz-glow)"><circle class="led" cx="97" cy="78.4" r="1.7"/><circle class="led" cx="107" cy="76.9" r="1.7"/><circle class="led" cx="117" cy="76.2" r="1.7"/>
      <circle class="led" cx="127" cy="76" r="1.7"/><circle class="led" cx="137" cy="76.3" r="1.7"/></g>
    <path class="emblem" d="M121 40 111 57h7l-3 13 11-18h-7z" fill="url(#wz-gold)" filter="url(#wz-glow)"/>
    <g class="xmas-only"><path d="M60 86c8-6 18-4 26-7 10-3 18 0 26-2 8-2 16 0 24-2 10-2 20 0 30-1 6 0 12 2 14 5-20 1-60 3-120 9z" fill="#fff"/>
      <g transform="translate(92 81)"><path d="M0 0c-6-6-14-4-16 2 6-2 12 1 16-2zM0 0c2-7 10-10 15-6-6 2-10 5-15 6z" fill="#2f9e5b"/>
        <circle cx="-1" cy="-3" r="2.6" fill="#ff3b5c"/><circle cx="3" cy="-1" r="2.4" fill="#ff3b5c"/><circle cx="0" cy="2" r="2.3" fill="#e2183f"/></g></g></g></g>
  <g class="orb"><circle class="halo" cx="44" cy="152" r="30" fill="url(#wz-halo)"/><circle class="core" cx="44" cy="152" r="13" fill="url(#wz-orb)"/>
    <g class="arcs" fill="none" stroke="#f2fdff" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" filter="url(#wz-glow)">
      <path d="M38 146l5 4-4 3 6 4"/><path d="M51 144l-3 6 3 2-4 6"/><path d="M37 158l6-2 2 3 6-2"/><path d="M44 165l-2 5 3 1-1 4"/></g></g>
</g>`;

// The whole mage (kind "full"), or his head and hat for the chat's avatars (kind "head").
export const wizard = (kind) => `<svg class="wizard ${kind}" viewBox="${kind === "head" ? "74 42 92 92" : "0 0 240 300"}" aria-hidden="true">${PARTS}</svg>`;

// Ticks round the magic circle, in an outer ring and a smaller gold one, that read as runes and as circuitry: bars, crosses,
// x's and diamonds.
const GLYPHS = ["M-1.5-4h3v8h-3z", "M0-5v10M-3 0h6", "M-3-3l6 6M3-3l-6 6", "M0-5l4 5-4 5-4-5z", "M-3-4h6M-3 4h6"];
const ticks = Array.from({ length: 48 }, (_, i) => `<path d="${GLYPHS[(i * 7) % GLYPHS.length]}" transform="rotate(${i * 7.5}) translate(0 -126)"/>`).join("");
const ticks2 = Array.from({ length: 32 }, (_, i) => `<path d="${GLYPHS[(i * 3) % GLYPHS.length]}" transform="rotate(${i * 11.25}) translate(0 -100) scale(.8)"/>`).join("");
// Crackling arcs round the circle: zigzags running outwards from the inner rings, at six angles.
const zigzag = (deg) => [118, 126, 133, 141, 150].map((r, i) => {
  const a = (deg + (i % 2 ? 4 : -4)) * Math.PI / 180;
  return `${(Math.cos(a) * r).toFixed(1)} ${(Math.sin(a) * r).toFixed(1)}`;
}).join("L");
const crackle = [20, 75, 140, 200, 255, 320].map((deg) => `<path d="M${zigzag(deg)}"/>`).join("");
// Two electrons on tilted orbits, moved by SVG animation (SMIL).
const orbit = (tilt, seconds, path) => `<g transform="rotate(${tilt})"><ellipse class="orbit" rx="122" ry="34"/>` +
  `<circle class="electron" r="3.4"><animateMotion dur="${seconds}s" repeatCount="indefinite" path="${path}"/></circle></g>`;

export const CIRCLE = `<svg class="circle" viewBox="-160 -160 320 320" aria-hidden="true">
  <ellipse class="floor" cy="122" rx="96" ry="15" fill="url(#mc-floor)"/>
  <g class="floorring"><ellipse cy="126" rx="120" ry="22"/><ellipse class="dash" cy="126" rx="100" ry="18" stroke-dasharray="3 8"/></g>
  <g class="spin slow"><circle class="ring gold" r="148" stroke-dasharray="1 7"/></g>
  <circle class="ring faint" r="138"/>
  <g class="spin back glyphs">${ticks}</g>
  <g class="spin back2 glyphs2">${ticks2}</g>
  <g class="spin mid"><circle class="ring arcane" r="112" stroke-dasharray="18 10 2 10"/></g>
  <g class="spin fast"><path class="ring spark" d="M0-148A148 148 0 0 1 104.6-104.6M0 148A148 148 0 0 1-104.6 104.6"/></g>
  <g class="crackle">${crackle}</g>
  ${orbit(-24, 4.8, "M122 0A122 34 0 1 1-122 0A122 34 0 1 1 122 0")}${orbit(30, 6.2, "M-122 0A122 34 0 1 1 122 0A122 34 0 1 1-122 0")}
</svg>`;

// The wizard's hat with a bolt, for the header's logo.
export const HAT = `<svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true"><path d="M7 26c2-8 5-16 10-21 2-2 5-3 9-2.5-3 2.5-4.5 5.5-4.5 9.5 0 5 1.5 10 3.5 14z" fill="#6a5df0"/>` +
  `<ellipse cx="16" cy="26" rx="13" ry="3.6" fill="#3d2fae" stroke="#f5b83d" stroke-width=".8"/><path d="M17.5 10 14 17h3l-1.5 5.5 5-8h-3z" fill="#f5b83d"/></svg>`;
