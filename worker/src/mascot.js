// Electrosave's mascot, an electric wizard drawn in SVG, and the magic circle he stands in on the chat's welcome screen.
// The chat page's CSS animates his parts by class: the eyes blink, the LEDs on his hat band charge, the orb on his staff
// crackles, current runs along the circuit traces on his robe and the plug at the end of his beard swings. The parts with
// class xmas-only (pompom, snow, holly, a bauble for the orb) show in December. The gradients are in DEFS, once per page,
// so a page can hold any number of wizards.

export const DEFS = `<svg width="0" height="0" style="position: absolute" aria-hidden="true"><defs>
  <linearGradient id="wz-hat" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5a48e0"/><stop offset=".55" stop-color="#2c2085"/><stop offset="1" stop-color="#170f4d"/></linearGradient>
  <linearGradient id="wz-robe" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3d2fae"/><stop offset="1" stop-color="#150e47"/></linearGradient>
  <linearGradient id="wz-gold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff0b3"/><stop offset=".5" stop-color="#f5b83d"/><stop offset="1" stop-color="#b97a12"/></linearGradient>
  <linearGradient id="wz-beard" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#cfcaf2"/></linearGradient>
  <radialGradient id="wz-skin" cx=".45" cy=".4" r=".7"><stop offset="0" stop-color="#ffdcc0"/><stop offset="1" stop-color="#eeb28a"/></radialGradient>
  <radialGradient id="wz-orb" cx=".4" cy=".35" r=".65"><stop offset="0" stop-color="#fff"/><stop offset=".3" stop-color="#b9f6ff"/><stop offset=".7" stop-color="#5ce1ff"/><stop offset="1" stop-color="#1b8fb8"/></radialGradient>
  <radialGradient id="wz-bauble" cx=".38" cy=".35" r=".7"><stop offset="0" stop-color="#ffd0d8"/><stop offset=".35" stop-color="#ff4d6d"/><stop offset="1" stop-color="#9c0f2e"/></radialGradient>
  <radialGradient id="wz-halo"><stop offset="0" stop-color="#5ce1ff" stop-opacity=".6"/><stop offset="1" stop-color="#5ce1ff" stop-opacity="0"/></radialGradient>
  <radialGradient id="mc-floor"><stop offset="0" stop-color="#a78bfa" stop-opacity=".6"/><stop offset="1" stop-color="#a78bfa" stop-opacity="0"/></radialGradient>
</defs></svg>`;

const STAR = "M0 -4 1 -1 4 0 1 1 0 4 -1 1 -4 0 -1 -1z";  // a four-pointed star around 0,0
const PARTS = `<g class="bob">
  <g class="staff"><rect x="155" y="92" width="6" height="160" rx="3" fill="url(#wz-gold)"/>
    <path d="M149 97c-4-12 0-25 9-30 9 5 13 18 9 30" fill="none" stroke="url(#wz-gold)" stroke-width="3" stroke-linecap="round"/></g>
  <path d="M72 154c12-8 44-8 56 0 12 26 22 62 30 94q-58 14-116 0c8-32 18-68 30-94z" fill="url(#wz-robe)"/>
  <path d="M44 241q56 16 112 0" fill="none" stroke="url(#wz-gold)" stroke-width="5" stroke-linecap="round"/>
  <g class="traces" fill="none" stroke="#f5b83d" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
    <path d="M62 238v-12l10-10"/><path d="M138 238v-14l-10-10"/><path d="M82 245v-13"/><path d="M118 245v-15l-6-6"/></g>
  <g class="nodes" fill="#5ce1ff"><circle cx="72" cy="216" r="2.2"/><circle cx="128" cy="214" r="2.2"/><circle cx="82" cy="232" r="2.2"/><circle cx="112" cy="224" r="2.2"/></g>
  <path d="M74 158c-12 14-18 32-18 46 7 4 15 2 20-4 0-14 2-28 6-38z" fill="#2a2088"/><circle cx="60" cy="207" r="7" fill="url(#wz-skin)"/>
  <path d="M126 158c12 4 22 10 28 16-2 8-8 12-14 10-6-8-12-14-18-18z" fill="#2a2088"/><circle cx="156" cy="177" r="7" fill="url(#wz-skin)"/>
  <g class="braid"><path d="M100 208c-1 12-5 20-11 27" fill="none" stroke="#e4e0fb" stroke-width="6" stroke-linecap="round"/>
    <path d="M100 208c-1 12-5 20-11 27" fill="none" stroke="#bdb6ee" stroke-width="6" stroke-dasharray="2 3"/>
    <g transform="translate(89 236) rotate(35)"><rect x="-6" y="-1" width="12" height="9" rx="2" fill="#d9d6f2" stroke="#8f88c9"/>
      <rect x="-4" y="8" width="2.4" height="6" rx="1.2" fill="url(#wz-gold)"/><rect x="1.6" y="8" width="2.4" height="6" rx="1.2" fill="url(#wz-gold)"/></g></g>
  <ellipse cx="100" cy="120" rx="25" ry="23" fill="url(#wz-skin)"/>
  <circle cx="83" cy="128" r="5" fill="#ff8f9c" opacity=".45"/><circle cx="117" cy="128" r="5" fill="#ff8f9c" opacity=".45"/>
  <g class="eyes"><ellipse cx="91" cy="118" rx="3.2" ry="4.2" fill="#1b1440"/><ellipse cx="109" cy="118" rx="3.2" ry="4.2" fill="#1b1440"/>
    <circle cx="92.2" cy="116.6" r="1.1" fill="#fff"/><circle cx="110.2" cy="116.6" r="1.1" fill="#fff"/></g>
  <path d="M83 111q7-6 13-1M104 110q6-5 13 1" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round"/>
  <path d="M70 128c-8 20-6 42 2 58 6 14 18 24 28 28 10-4 22-14 28-28 8-16 10-38 2-58-6 10-18 14-30 14s-24-4-30-14z" fill="url(#wz-beard)"/>
  <path d="M84 160q4 14 10 22M116 160q-4 14-10 22M100 170v20" fill="none" stroke="#d9d4f7" stroke-width="1.6" stroke-linecap="round"/>
  <path class="mustache" d="M100 130c-6-2-16-1-22 6 8 4 16 3 22-2 6 5 14 6 22 2-6-7-16-8-22-6z" fill="#fff"/>
  <ellipse cx="100" cy="126" rx="5" ry="4.2" fill="#eaa57f"/>
  <g class="hat"><ellipse cx="100" cy="97" rx="52" ry="10" fill="#1d155c"/><path d="M50 96q50-12 100 0" fill="none" stroke="#6a5df0" stroke-width="1.5" opacity=".6"/>
    <path d="M66 96c6-24 14-44 26-62 7-11 18-21 34-26-5 9-9 20-9 32 1 20 10 38 17 56z" fill="url(#wz-hat)"/>
    <path d="M68 88q32-8 64 0l1.5 6q-33-7-67 0z" fill="url(#wz-gold)"/>
    <g class="leds" fill="#5ce1ff"><circle class="led" cx="84" cy="90.5" r="1.7"/><circle class="led" cx="92" cy="89.6" r="1.7"/><circle class="led" cx="100" cy="89.3" r="1.7"/>
      <circle class="led" cx="108" cy="89.6" r="1.7"/><circle class="led" cx="116" cy="90.5" r="1.7"/></g>
    <path class="emblem" d="M104 44 94 62h7l-3 14 11-20h-7z" fill="url(#wz-gold)"/>
    <path class="twinkle" d="${STAR}" transform="translate(84 74) scale(1.1)" fill="#bfe8ff"/><path class="twinkle" d="${STAR}" transform="translate(113 31) scale(.8)" fill="#bfe8ff"/>
    <g class="xmas-only"><path d="M48 97c1-5 5-8 10-8 3-3 7-3 9 0v3c-6 1-13 3-19 5zM152 97c-1-5-5-8-10-8-3-3-7-3-9 0v3c6 1 13 3 19 5z" fill="#fff"/>
      <circle cx="126" cy="9" r="6.5" fill="#fff"/>
      <g transform="translate(76 89)"><path d="M0 0c-6-6-14-4-16 2 6-2 12 1 16-2zM0 0c2-7 10-10 15-6-6 2-10 5-15 6z" fill="#2f9e5b"/>
        <circle cx="-1" cy="-3" r="2.6" fill="#ff3b5c"/><circle cx="3" cy="-1" r="2.4" fill="#ff3b5c"/><circle cx="0" cy="2" r="2.3" fill="#e2183f"/></g></g></g>
  <g class="orb"><circle class="halo" cx="158" cy="80" r="26" fill="url(#wz-halo)"/><circle class="core" cx="158" cy="80" r="12.5" fill="url(#wz-orb)"/>
    <g class="arcs" fill="none" stroke="#f2fdff" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
      <path d="M152 74l4 4-3 3 5 4"/><path d="M165 73l-3 5 3 2-4 5"/><path d="M151 86l5-2 2 3 5-2"/></g>
    <g class="xmas-only"><circle cx="158" cy="81" r="12" fill="url(#wz-bauble)"/><rect x="154" y="66" width="8" height="5" rx="1.5" fill="url(#wz-gold)"/>
      <ellipse cx="153.5" cy="76" rx="3" ry="4.5" fill="#fff" opacity=".55" transform="rotate(25 153.5 76)"/></g></g>
</g>`;

// The whole wizard (kind "full"), or his head and hat for the chat's avatars (kind "head").
export const wizard = (kind) => `<svg class="wizard ${kind}" viewBox="${kind === "head" ? "54 50 92 92" : "0 0 200 260"}" aria-hidden="true">${PARTS}</svg>`;

// Ticks around the magic circle that read as runes and as circuitry: bars, crosses, x's and diamonds.
const GLYPHS = ["M-1.5-4h3v8h-3z", "M0-5v10M-3 0h6", "M-3-3l6 6M3-3l-6 6", "M0-5l4 5-4 5-4-5z", "M-3-4h6M-3 4h6"];
const ticks = Array.from({ length: 48 }, (_, i) => `<path d="${GLYPHS[(i * 7) % GLYPHS.length]}" transform="rotate(${i * 7.5}) translate(0 -126)"/>`).join("");
// Two electrons on tilted orbits, moved by SVG animation (SMIL).
const orbit = (tilt, seconds, path) => `<g transform="rotate(${tilt})"><ellipse class="orbit" rx="122" ry="34"/>` +
  `<circle class="electron" r="3.4"><animateMotion dur="${seconds}s" repeatCount="indefinite" path="${path}"/></circle></g>`;

export const CIRCLE = `<svg class="circle" viewBox="-160 -160 320 320" aria-hidden="true">
  <ellipse class="floor" cy="122" rx="96" ry="15" fill="url(#mc-floor)"/>
  <g class="spin slow"><circle class="ring gold" r="148" stroke-dasharray="1 7"/></g>
  <circle class="ring faint" r="138"/>
  <g class="spin back glyphs">${ticks}</g>
  <g class="spin mid"><circle class="ring arcane" r="112" stroke-dasharray="18 10 2 10"/></g>
  <g class="spin fast"><path class="ring spark" d="M0-148A148 148 0 0 1 104.6-104.6M0 148A148 148 0 0 1-104.6 104.6"/></g>
  ${orbit(-24, 4.8, "M122 0A122 34 0 1 1-122 0A122 34 0 1 1 122 0")}${orbit(30, 6.2, "M-122 0A122 34 0 1 1 122 0A122 34 0 1 1-122 0")}
</svg>`;

// The wizard's hat with a bolt, for the header's logo.
export const HAT = `<svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true"><path d="M7 26c2-8 5-16 10-21 2-2 5-3 9-2.5-3 2.5-4.5 5.5-4.5 9.5 0 5 1.5 10 3.5 14z" fill="#6a5df0"/>` +
  `<ellipse cx="16" cy="26" rx="13" ry="3.6" fill="#3d2fae" stroke="#f5b83d" stroke-width=".8"/><path d="M17.5 10 14 17h3l-1.5 5.5 5-8h-3z" fill="#f5b83d"/></svg>`;
