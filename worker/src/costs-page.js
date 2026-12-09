// GET /costs: what everyday things cost, in the chat page's night-sky theme with its Christmas extras in December
// (garland, snow, the mage, Santa's sleigh). Every number comes from GET /api/costs, the same arithmetic as the
// get_action_cost MCP tool (appliances.js), so the page and the chat never disagree.
import { DEFAULT_ZONE, ZONE_IDS } from "./zones.js";

// Line drawings of the actions, 48x48, in the page's gold and cyan; an action without its own gets the bolt.
const I = (body) => `<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
export const ICONS = {
  toast: I('<path d="M15 14c0-4 3-6 5-6s5 2 5 6M24 14c0-4 3-6 5-6s5 2 5 6" stroke="#f5b83d"/><rect x="8" y="16" width="32" height="22" rx="7" fill="rgba(92,225,255,.08)"/><path d="M14 22h20M38 24h4M12 38v3M36 38v3"/><circle cx="16" cy="31" r="2" fill="#5ce1ff" stroke="none"/>'),
  kettle: I('<path d="M12 40h24l-2-20a10 10 0 0 0-20 0z" fill="rgba(92,225,255,.08)"/><path d="M34 22c5 0 6 4 6 7s-2 6-6 7M12 26 6 20M20 10h8"/><path d="M19 6c0 2 2 2 2 4M27 4c0 2 2 2 2 4" stroke="#f5b83d"/><path d="M22 28l-2 5h4l-2 5" stroke="#5ce1ff"/>'),
  coffee: I('<path d="M10 20h24v10a10 10 0 0 1-10 10h-4a10 10 0 0 1-10-10z" fill="rgba(245,184,61,.12)"/><path d="M34 23h3a4 4 0 0 1 0 8h-3M17 8c0 3 3 3 3 6M25 8c0 3 3 3 3 6" stroke="#f5b83d"/><path d="M8 43h28"/>'),
  bread: I('<path d="M8 30c0-10 7-16 16-16s16 6 16 16v6a3 3 0 0 1-3 3H11a3 3 0 0 1-3-3z" fill="rgba(245,184,61,.18)" stroke="#f5b83d"/><path d="M16 22l4 6M23 20l4 6M30 21l4 6"/>'),
  air_fryer: I('<rect x="11" y="8" width="26" height="32" rx="9" fill="rgba(92,225,255,.08)"/><rect x="15" y="24" width="18" height="11" rx="3"/><circle cx="24" cy="16" r="3" stroke="#f5b83d"/><path d="M19 29h10"/>'),
  dinner_stove: I('<path d="M10 22h28v4a12 12 0 0 1-12 12h-4a12 12 0 0 1-12-12z" fill="rgba(245,184,61,.12)"/><path d="M6 22h36M20 18h8"/><path d="M18 42c1-2 3-2 4 0s3 2 4 0 3-2 4 0" stroke="#ff6b8b"/><path d="M19 10c0 2 2 2 2 4M27 10c0 2 2 2 2 4" stroke="#5ce1ff"/>'),
  dishwasher: I('<rect x="9" y="6" width="30" height="36" rx="4" fill="rgba(92,225,255,.08)"/><path d="M9 14h30"/><circle cx="15" cy="10" r="1.2" fill="currentColor"/><circle cx="20" cy="10" r="1.2" fill="currentColor"/><ellipse cx="18" cy="28" rx="4" ry="8" stroke="#f5b83d"/><ellipse cx="30" cy="28" rx="4" ry="8" stroke="#5ce1ff"/>'),
  washing: I('<rect x="9" y="6" width="30" height="36" rx="4" fill="rgba(92,225,255,.08)"/><path d="M9 13h30"/><circle cx="24" cy="27" r="10"/><path d="M16 28c3-3 5 2 8-1s5 2 8-1" stroke="#5ce1ff"/><circle cx="33" cy="9.5" r="1.5" stroke="#f5b83d"/>'),
  dryer: I('<rect x="9" y="6" width="30" height="36" rx="4" fill="rgba(245,184,61,.08)"/><path d="M9 13h30"/><circle cx="24" cy="27" r="10"/><path d="M20 23c2 2 2 6 0 8M24 22c2 2 2 8 0 10M28 23c2 2 2 6 0 8" stroke="#f5b83d"/>'),
  hot_water: I('<rect x="14" y="5" width="20" height="36" rx="10" fill="rgba(255,107,139,.1)"/><path d="M18 41v3M30 41v3M24 14v16" /><circle cx="24" cy="32" r="4" stroke="#ff6b8b"/><path d="M34 14h6M34 20h4" stroke="#5ce1ff"/>'),
  shower: I('<path d="M10 42V12a6 6 0 0 1 12 0v2"/><path d="M14 18h16a2 2 0 0 0-8-6" stroke="#f5b83d"/><path d="M17 24v3M22 24v5M27 24v3M19 32v3M25 32v4M30 28v3" stroke="#5ce1ff"/>'),
  radiator: I('<path d="M8 12v26M40 12v26M8 16h32M8 34h32"/><rect x="12" y="12" width="5" height="26" rx="2.5" fill="rgba(255,107,139,.12)"/><rect x="21.5" y="12" width="5" height="26" rx="2.5" fill="rgba(255,107,139,.12)"/><rect x="31" y="12" width="5" height="26" rx="2.5" fill="rgba(255,107,139,.12)"/><path d="M15 6c0 2 2 2 2 4M24 6c0 2 2 2 2 4M33 6c0 2 2 2 2 4" stroke="#ff6b8b"/>'),
  vacuum: I('<path d="M30 6 20 34"/><path d="M8 40h18a3 3 0 0 0 0-6H14a6 6 0 0 0-6 6z" fill="rgba(92,225,255,.1)"/><circle cx="35" cy="34" r="7" fill="rgba(245,184,61,.12)" stroke="#f5b83d"/><path d="M30 6h6"/>'),
  sauna: I('<path d="M6 20 24 8l18 12" stroke="#f5b83d"/><path d="M10 18v24h28V18" fill="rgba(245,184,61,.08)"/><path d="M14 32h20M14 37h20"/><path d="M18 22c0 2 2 2 2 4M24 21c0 2 2 2 2 4M30 22c0 2 2 2 2 4" stroke="#ff6b8b"/>'),
  tv: I('<rect x="5" y="10" width="38" height="24" rx="3" fill="rgba(92,225,255,.08)"/><path d="M18 42h12M24 34v8"/><path d="M20 17v10l8-5z" fill="#f5b83d" stroke="#f5b83d"/>'),
  ev_charge: I('<path d="M6 30v-6l5-9h20l6 9h3a2 2 0 0 1 2 2v4z" fill="rgba(92,225,255,.1)"/><circle cx="14" cy="32" r="4"/><circle cx="34" cy="32" r="4"/><path d="M12 22h22"/><path d="M24 4l-3 6h5l-3 6" stroke="#f5b83d"/>'),
  ebike: I('<circle cx="12" cy="32" r="7"/><circle cx="36" cy="32" r="7"/><path d="M12 32l8-14h12l4 14M20 18l6 14h-6M30 12h5"/><rect x="21" y="21" width="8" height="5" rx="1.5" stroke="#f5b83d"/>'),
  christmas_ham: I('<path d="M8 30c0-9 8-16 18-16 7 0 14 4 14 12 0 9-8 14-18 14-8 0-14-4-14-10z" fill="rgba(255,107,139,.18)" stroke="#ff6b8b"/><path d="M13 24c4-6 14-8 21-4" stroke="#f5b83d"/><path d="M38 22l5-5M41 15l4 4"/><circle cx="20" cy="30" r="1.5" fill="#f5b83d" stroke="none"/><circle cx="28" cy="28" r="1.5" fill="#f5b83d" stroke="none"/>'),
  gingerbread: I('<circle cx="24" cy="11" r="6" fill="rgba(201,138,26,.35)" stroke="#e8a64a"/><path d="M18 20h12l9 3a3 3 0 0 1-1 6l-6-1v4l5 8a3 3 0 0 1-5 3l-6-7-6 7a3 3 0 0 1-5-3l5-8v-4l-6 1a3 3 0 0 1-1-6z" fill="rgba(201,138,26,.35)" stroke="#e8a64a"/><circle cx="22" cy="10" r="1" fill="#fff" stroke="none"/><circle cx="26" cy="10" r="1" fill="#fff" stroke="none"/><circle cx="24" cy="24" r="1.2" fill="#ff6b8b" stroke="none"/><circle cx="24" cy="29" r="1.2" fill="#4ade80" stroke="none"/>'),
  saffron_buns: I('<path d="M14 18c0-6 9-8 11-2s-2 10-1 16 11 4 11-2" stroke="#f5b83d" stroke-width="5" opacity=".9"/><circle cx="14" cy="18" r="2.4" fill="#2a1a10" stroke="none"/><circle cx="35" cy="30" r="2.4" fill="#2a1a10" stroke="none"/>'),
  rice_porridge: I('<path d="M6 22h36a18 14 0 0 1-36 0z" fill="rgba(236,234,255,.12)"/><path d="M14 22c2-3 6-3 8 0M26 22c2-3 6-3 8 0" stroke="#f5b83d"/><circle cx="31" cy="18" r="2.6" stroke="#f5b83d"/><path d="M18 8c0 3 3 3 3 6M27 8c0 3 3 3 3 6" stroke="#5ce1ff"/>'),
  mulled_wine: I('<path d="M14 14h20l-2 22a4 4 0 0 1-4 4h-8a4 4 0 0 1-4-4z" fill="rgba(255,107,139,.25)" stroke="#ff6b8b"/><path d="M34 20h3a4 4 0 0 1 0 8h-4"/><path d="M19 6c0 3 3 3 3 6M26 6c0 3 3 3 3 6" stroke="#f5b83d"/><circle cx="24" cy="22" r="3" stroke="#f5b83d"/>'),
  christmas_lights: I('<path d="M3 12c7 8 14 8 21 0s14-8 21 0" stroke="#7a8a6a"/><path d="M9 17v3M18 18v3M30 18v3M39 17v3"/><ellipse cx="9" cy="24" rx="3" ry="4.5" fill="#ff6b8b" stroke="none"/><ellipse cx="18" cy="25" rx="3" ry="4.5" fill="#f5b83d" stroke="none"/><ellipse cx="30" cy="25" rx="3" ry="4.5" fill="#5ce1ff" stroke="none"/><ellipse cx="39" cy="24" rx="3" ry="4.5" fill="#4ade80" stroke="none"/><path d="M24 30l2 5h5l-4 3 2 6-5-4-5 4 2-6-4-3h5z" fill="#f5b83d" stroke="#f5b83d" stroke-width="1"/>'),
  ev_christmas_trip: I('<path d="M6 34v-6l5-9h20l6 9h3a2 2 0 0 1 2 2v4z" fill="rgba(92,225,255,.1)"/><circle cx="14" cy="36" r="4"/><circle cx="34" cy="36" r="4"/><rect x="14" y="7" width="16" height="12" rx="1" fill="rgba(255,107,139,.3)" stroke="#ff6b8b"/><path d="M22 7v12M14 12h16" stroke="#f5b83d"/><path d="M22 7c-3-4-7-2-4 0M22 7c3-4 7-2 4 0" stroke="#f5b83d"/>'),
  bolt: I('<path d="M27 4 10 27h12l-3 17 19-25H26z" fill="rgba(245,184,61,.2)" stroke="#f5b83d"/>'),
};

export const COSTS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Electrosave · What does it cost?</title>
<meta name="description" content="What toasting bread, baking, the sauna, charging the car or roasting the Christmas ham costs in electricity right now in Sweden, and the cheapest time to do it.">
<meta name="theme-color" content="#0b0a1f">
<script>if (new Date().getMonth() === 11) document.documentElement.classList.add("xmas");  // Christmas extras in December</script>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cinzel:wght@600;700&family=Inter:wght@400;500;600;700&family=Rajdhani:wght@500;600;700&display=swap" rel="stylesheet">
<style>
  :root { color-scheme: dark; --bg: #0b0a1f; --card: #17143a; --line: #3a3478; --text: #eceaff; --muted: #a6a1d4; --edge: rgba(167, 139, 250, .24);
    --gold: #f5b83d; --spark: #5ce1ff; --arcane: #a78bfa; --green: #4ade80; --rose: #ff6b8b; }
  * { box-sizing: border-box; }
  html:not(.xmas) .xmas-only { display: none !important; }
  body { margin: 0; min-height: 100dvh; color: var(--text); font: 15px/1.5 Inter, system-ui, sans-serif; padding-bottom: 120px;
    background: radial-gradient(ellipse 80% 50% at 50% -10%, rgba(124, 92, 255, .3), transparent 70%),
      radial-gradient(ellipse 60% 40% at 0 100%, rgba(92, 225, 255, .1), transparent 70%), var(--bg); background-attachment: fixed; }
  .xmas body { background: linear-gradient(#151a37, #0f1331 55%, #121737) fixed; }
  a { color: var(--spark); }
  #snow { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 0; }
  .ground { position: fixed; inset: auto 0 0; z-index: 0; height: 96px; pointer-events: none; background: url(/art/ground.webp) 0 100% / auto 100% repeat-x; }
  .trees { position: fixed; bottom: 50px; width: 230px; z-index: 0; pointer-events: none; filter: brightness(.5) saturate(.9); }
  .trees.l { left: -40px; transform: scaleX(-1); } .trees.r { right: -40px; }
  @media (max-width: 1250px) { .trees { display: none; } }
  /* Header: a midnight band between double gold lines, the garland hanging under it in December. */
  header { position: relative; z-index: 3; background: linear-gradient(90deg, #b8862d, #f3d06b 50%, #b8862d) 0 2px / 100% 2px no-repeat,
    linear-gradient(90deg, #b8862d, #f3d06b 50%, #b8862d) 0 calc(100% - 2px) / 100% 2px no-repeat, linear-gradient(#1f2a55, #141a40); box-shadow: 0 8px 26px rgba(0, 0, 0, .45); }
  header .in { max-width: 1100px; margin: 0 auto; padding: 0 16px; height: 64px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .name { font: 700 24px/1 Cinzel, serif; letter-spacing: .08em; color: transparent; -webkit-background-clip: text; background-clip: text;
    background-image: linear-gradient(#f8e08e, #e8c568 45%, #b8862d); text-decoration: none; }
  .gilt { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 14px; border: 1px solid rgba(243, 208, 107, .55); border-radius: 10px;
    background: rgba(23, 20, 58, .7); color: #f3d06b; font: 600 14px Rajdhani, Inter, sans-serif; letter-spacing: .08em; text-transform: uppercase; text-decoration: none; }
  .gilt:hover { border-color: var(--spark); color: #fff; box-shadow: 0 0 18px rgba(92, 225, 255, .25); }
  .lights { position: absolute; left: 0; right: 0; top: calc(100% - 12px); height: 52px; pointer-events: none; background: url(/art/garland.webp) 0 0 / auto 100% repeat-x; }
  main { position: relative; z-index: 1; max-width: 1100px; margin: 0 auto; padding: 48px 16px 0; }
  /* Hero: the title and the controls, the mage and Santa's sleigh crossing the sky. */
  .hero { display: grid; grid-template-columns: 1fr 260px; gap: 24px; align-items: end; }
  h1 { margin: 0; font: 700 clamp(30px, 5vw, 48px)/1.1 Cinzel, serif; color: transparent; -webkit-background-clip: text; background-clip: text;
    background-image: linear-gradient(100deg, #fff1c7 20%, var(--gold) 42%, #fff 50%, var(--gold) 58%, #c98a1a 80%); background-size: 250% 100%; animation: shine 7s ease-in-out infinite; }
  @keyframes shine { 50% { background-position: 100% 0; } }
  .lead { color: var(--muted); font-size: 17px; max-width: 620px; margin: 12px 0 20px; }
  .mage { height: 260px; justify-self: center; filter: drop-shadow(0 0 14px rgba(92, 225, 255, .35)); }
  html:not(.xmas) .mage { display: none; }
  .sleigh { position: fixed; top: 90px; left: -320px; z-index: 0; width: 300px; height: 110px; pointer-events: none; animation: fly 38s linear infinite 3s; }
  .sleigh img { position: absolute; bottom: 0; }
  .sleigh .s { width: 130px; left: 0; } .sleigh .d1 { width: 74px; left: 132px; bottom: 26px; } .sleigh .d2 { width: 70px; left: 205px; bottom: 40px; }
  .sleigh::before { content: ""; position: absolute; left: 70px; bottom: 54px; width: 150px; border-top: 1px solid rgba(243, 208, 107, .6); transform: rotate(-9deg); }
  @keyframes fly { 0% { transform: translate(0, 40px) rotate(-4deg); } 50% { transform: translate(calc(50vw + 160px), 0) rotate(-6deg); } 100% { transform: translate(calc(100vw + 340px), 30px) rotate(-3deg); } }
  @media (prefers-reduced-motion: reduce) { .sleigh, h1 { animation: none; } .sleigh { display: none; } }
  .controls { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; }
  .seg { display: inline-flex; padding: 3px; gap: 3px; border: 1px solid var(--edge); border-radius: 12px; background: rgba(23, 20, 58, .7); }
  .seg button { border: 0; border-radius: 9px; padding: 6px 14px; background: none; color: var(--muted); cursor: pointer; font: 600 15px Rajdhani, Inter, sans-serif; letter-spacing: .06em; }
  .seg button.on { background: linear-gradient(#2c2290, #1d1760); color: #fff; box-shadow: inset 0 0 0 1px rgba(245, 184, 61, .5); }
  .status { color: var(--muted); font-size: 13px; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 99px; font: 600 12px Rajdhani, Inter, sans-serif; letter-spacing: .08em; text-transform: uppercase; }
  .badge.forecast { background: rgba(167, 139, 250, .18); color: #cdbcff; border: 1px solid rgba(167, 139, 250, .5); }
  .badge.confirmed { background: rgba(74, 222, 128, .12); color: var(--green); border: 1px solid rgba(74, 222, 128, .4); }
  /* Headline numbers. */
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin: 30px 0 10px; }
  .stat { position: relative; padding: 16px 18px; border: 1px solid var(--edge); border-radius: 16px; background: rgba(20, 17, 52, .72); backdrop-filter: blur(4px); }
  .stat .k { font: 600 13px Rajdhani, Inter, sans-serif; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); }
  .stat .v { font: 700 30px/1.15 Rajdhani, Inter, sans-serif; color: var(--gold); margin: 4px 0 2px; }
  .stat .s { font-size: 13px; color: var(--muted); }
  .xmas .stat::before { content: ""; position: absolute; left: -10px; top: -10px; width: 52px; height: 49px; background: url(/art/corner.webp) 0 0 / 100% 100% no-repeat; pointer-events: none; }
  /* The calculator: pick an action and a time. */
  .calc { margin: 26px 0 8px; padding: 20px 22px; border-radius: 18px; border: 1px solid rgba(243, 208, 107, .45);
    background: linear-gradient(135deg, rgba(44, 34, 144, .45), rgba(20, 17, 52, .85)); box-shadow: 0 0 40px rgba(124, 92, 255, .18); }
  .calc h2 { margin: 0 0 12px; font: 700 20px Cinzel, serif; color: #f3d06b; }
  .calc .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; font-size: 16px; }
  .calc select { font: inherit; padding: 6px 10px; border-radius: 10px; border: 1px solid var(--edge); background: #120f33; color: var(--text); }
  #calcOut { margin-top: 14px; font-size: 18px; line-height: 1.6; min-height: 2.6em; }
  #calcOut b.c { color: var(--green); } #calcOut b.d { color: var(--rose); } #calcOut b.g { color: var(--gold); }
  .ask { display: inline-flex; align-items: center; gap: 6px; margin-top: 10px; padding: 7px 14px; border-radius: 10px; border: 1px solid rgba(92, 225, 255, .5);
    color: var(--spark); text-decoration: none; font: 600 14px Rajdhani, Inter, sans-serif; letter-spacing: .06em; text-transform: uppercase; }
  .ask:hover { background: rgba(92, 225, 255, .1); }
  /* Sections of cards. */
  h2.sec { margin: 40px 0 6px; font: 700 24px Cinzel, serif; color: #f3d06b; display: flex; align-items: center; gap: 12px; }
  h2.sec::after { content: ""; flex: 1; height: 1px; background: linear-gradient(90deg, rgba(243, 208, 107, .5), transparent); }
  .sub { color: var(--muted); margin: 0 0 14px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 14px; }
  .card { position: relative; display: flex; flex-direction: column; gap: 8px; padding: 16px; border: 1px solid var(--edge); border-radius: 16px;
    background: rgba(23, 20, 58, .78); transition: transform .25s, border-color .25s, box-shadow .25s; }
  .card:hover { transform: translateY(-3px); border-color: var(--spark); box-shadow: 0 0 24px rgba(92, 225, 255, .18); }
  .xmas .card.christmas { border-color: rgba(255, 107, 139, .45); background: linear-gradient(160deg, rgba(120, 22, 48, .35), rgba(23, 20, 58, .85) 55%); }
  .card .top { display: flex; gap: 12px; align-items: center; }
  .card .ic { width: 52px; height: 52px; flex: none; display: grid; place-items: center; border-radius: 14px; color: #dcd8ff;
    background: radial-gradient(circle at 50% 35%, #2c2290, #110d36); box-shadow: inset 0 0 0 1px rgba(245, 184, 61, .4); }
  .card .ic svg { width: 40px; height: 40px; }
  .card .top > div { padding-right: 46px; }
  .card h3 { margin: 0; font-size: 16px; line-height: 1.25; }
  .card .meta { font-size: 12.5px; color: var(--muted); }
  .card .price { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .card .price b { font: 700 28px/1 Rajdhani, Inter, sans-serif; color: var(--green); }
  .card .price span { font-size: 13px; color: var(--muted); }
  .card .vs { font-size: 13px; color: var(--muted); } .card .vs b { color: var(--rose); font-weight: 600; }
  .save { position: absolute; top: 12px; right: 12px; padding: 2px 8px; border-radius: 99px; font: 700 13px Rajdhani, Inter, sans-serif;
    color: #0b0a1f; background: linear-gradient(#ffe39a, var(--gold)); }
  .bars { display: flex; align-items: flex-end; gap: 2px; height: 44px; margin-top: 2px; }
  .bars i { flex: 1; min-width: 2px; border-radius: 2px 2px 0 0; background: rgba(167, 139, 250, .45); }
  .bars i.best { background: var(--green); box-shadow: 0 0 8px var(--green); } .bars i.worst { background: var(--rose); }
  .axis { display: flex; justify-content: space-between; font-size: 10.5px; color: var(--muted); margin-top: -4px; }
  .card .note { font-size: 12px; color: var(--muted); margin: 0; }
  .card a.mini { font-size: 13px; color: var(--spark); text-decoration: none; margin-top: auto; } .card a.mini:hover { text-decoration: underline; }
  .empty { color: var(--muted); padding: 18px; border: 1px dashed var(--edge); border-radius: 14px; }
  footer { position: relative; z-index: 1; max-width: 1100px; margin: 40px auto 0; padding: 0 16px; color: var(--muted); font-size: 13px; }
  @media (max-width: 760px) { .hero { grid-template-columns: 1fr; } .mage { display: none; } .stats { grid-template-columns: 1fr; } header .gilt span { display: none; } }
</style>
</head>
<body>
<canvas id="snow" class="xmas-only" aria-hidden="true"></canvas>
<div class="ground xmas-only" aria-hidden="true"></div>
<img class="trees l xmas-only" src="/art/trees-right.webp" alt="" aria-hidden="true"><img class="trees r xmas-only" src="/art/trees-right.webp" alt="" aria-hidden="true">
<div class="sleigh xmas-only" aria-hidden="true"><img class="s" src="/art/sleigh.webp" alt=""><img class="d1" src="/art/deer-tuck.webp" alt=""><img class="d2" src="/art/deer-leap.webp" alt=""></div>
<header><div class="in">
  <a class="name" href="/">Electrosave</a>
  <nav><a class="gilt" href="/">&#8592; <span>Ask the wizard</span></a></nav>
</div><div class="lights xmas-only" aria-hidden="true"></div></header>
<main>
  <section class="hero">
    <div>
      <h1>What does it cost?</h1>
      <p class="lead">Every kilowatt-hour has a price, and it changes every hour. Here is what everyday things cost in electricity
        <span id="dayWord">today</span> in <b id="zoneWord">${DEFAULT_ZONE}</b>, with tax and fees, and when the wizard would do them.</p>
      <div class="controls">
        <div class="seg" id="zones" role="group" aria-label="Bidding zone"></div>
        <div class="seg" id="days" role="group" aria-label="Day"><button data-day="today" class="on">Today</button><button data-day="tomorrow">Tomorrow</button></div>
        <span class="status" id="status">Loading prices…</span>
      </div>
    </div>
    <img class="mage" src="/art/mage.webp" alt="The electric mage in his Christmas robe">
  </section>

  <section class="stats" id="stats" aria-live="polite"></section>

  <section class="calc">
    <h2>Ask the price of anything</h2>
    <div class="row">What does <select id="cAction" aria-label="Action"></select> cost if I start at <select id="cHour" aria-label="Start time"></select>?</div>
    <div id="calcOut"></div>
    <a class="ask" id="cAsk" href="/">&#10022; Ask the wizard in the chat</a>
  </section>

  <div id="sections"></div>
</main>
<footer>
  <p id="fees"></p>
  <p>Energy per use is a typical figure for a Swedish home (appliance labels, Energimyndigheten's guidance); your own appliances may use more or less.
    The same numbers are in the chat and in the <code>get_action_cost</code> tool of <a href="/settings/docs#mcp">/mcp</a>.
    Prices: Nord Pool day-ahead (elprisetjustnu.se), and the released forecast for hours not yet published.</p>
</footer>
<script>
const ZONES = {ZONES}, ICONS = {ICONS};
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const params = new URLSearchParams(location.search);
let zone = ZONES.includes((params.get("zone") || "").toUpperCase()) ? params.get("zone").toUpperCase() : {DEFAULT};
let day = params.get("date") === "tomorrow" ? "tomorrow" : "today";
let data = null;

// "6 öre" under 1 kr, otherwise "4.20 kr" (under 10 kr) or "23 kr".
const money = (sek) => sek == null ? "–" : Math.abs(sek) < 1 ? Math.round(sek * 100) + " öre" : (Math.abs(sek) < 10 ? sek.toFixed(2) : Math.round(sek)) + " kr";
const time = (s) => s.slice(11, 16);
const dur = (m) => m < 60 ? m + " min" : (m % 60 ? (m / 60).toFixed(1).replace(".0", "") : m / 60) + " h";
const askUrl = (q) => "/?ask=" + encodeURIComponent(q);

ZONES.forEach((z) => {
  const b = Object.assign(document.createElement("button"), { textContent: z, className: z === zone ? "on" : "" });
  b.onclick = () => { zone = z; load(); };
  $("zones").append(b);
});
document.querySelectorAll("#days button").forEach((b) => b.onclick = () => { day = b.dataset.day; load(); });

async function load() {
  document.querySelectorAll("#zones button").forEach((b) => b.classList.toggle("on", b.textContent === zone));
  document.querySelectorAll("#days button").forEach((b) => b.classList.toggle("on", b.dataset.day === day));
  history.replaceState(null, "", "/costs?zone=" + zone + (day === "tomorrow" ? "&date=tomorrow" : ""));
  $("zoneWord").textContent = zone; $("dayWord").textContent = day;
  $("status").textContent = "Loading prices…";
  try {
    const r = await fetch("/api/costs?zone=" + zone + "&date=" + day);
    data = await r.json();
    if (!r.ok) throw new Error(data.error || r.status);
  } catch (e) {
    data = null;
    $("status").textContent = "Could not load prices: " + e.message;
    return;
  }
  render();
}

function render() {
  const forecast = data.actions.some((a) => a.cheapest?.kind === "forecast");
  $("status").innerHTML = data.date + " · " + (data.prices.length ? '<span class="badge ' + (forecast ? "forecast" : "confirmed") + '">' +
    (forecast ? "Forecast" : "Confirmed prices") + "</span>" : "no prices yet");
  $("fees").textContent = data.fees;
  const ok = data.actions.filter((a) => a.cheapest);
  if (!ok.length) {
    $("stats").innerHTML = "";
    $("sections").innerHTML = '<p class="empty">' + (day === "tomorrow" ? "Tomorrow's prices are published around 13:00 and the forecast around 13:45. Check back then, or look at today."
      : "No prices for the rest of today yet.") + "</p>";
    fillCalc();
    return;
  }
  // Headline numbers: the biggest saving, the Christmas dinner, the cheapest hour.
  const big = ok.reduce((a, b) => ((b.saving_vs_most_expensive?.sek || 0) > (a.saving_vs_most_expensive?.sek || 0) ? b : a));
  const xmas = ok.filter((a) => a.christmas && ["christmas_ham", "rice_porridge", "mulled_wine", "christmas_lights", "gingerbread"].includes(a.id));
  const sum = (list, k) => list.reduce((s, a) => s + a[k].cost_sek, 0);
  // Today: only the hours still ahead (the current one included).
  const nowHour = +new Date().toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit" });
  const ahead = data.date === data.today ? data.prices.filter((p) => p.hour >= nowHour) : data.prices;
  const hoursLeft = ahead.length ? ahead : data.prices;
  const cheapHour = hoursLeft.reduce((a, b) => (b.price < a.price ? b : a), hoursLeft[0]);
  const dearHour = hoursLeft.reduce((a, b) => (b.price > a.price ? b : a), hoursLeft[0]);
  $("stats").innerHTML =
    stat("Biggest saving", money(big.saving_vs_most_expensive.sek), esc(big.name) + " at " + time(big.cheapest.start) + " instead of " + time(big.most_expensive.start)) +
    (xmas.length ? stat("Christmas Eve, the electric part", money(sum(xmas, "cheapest")), "Ham, porridge, glögg, gingerbread and lights at their cheapest times; " + money(sum(xmas, "most_expensive")) + " at the dearest")
      : "") +
    stat(data.date === data.today ? "Cheapest hour left today" : "Cheapest hour", String(cheapHour.hour).padStart(2, "0") + ":00", "Spot " + Math.round(cheapHour.price * 100) + " öre/kWh, against " + Math.round(dearHour.price * 100) +
      " öre at " + String(dearHour.hour).padStart(2, "0") + ":00");
  // Cards per category, Christmas first in December.
  const order = Object.keys(data.categories).sort((a, b) => (b === "christmas") - (a === "christmas"));
  const intro = { christmas: "The Christmas table and the lights, in kilowatt-hours.", kitchen: "Breakfast, baking and dinner.",
    home: "The big ones are worth moving to a cheap hour.", car: "Overnight charging is where the money is." };
  $("sections").innerHTML = order.map((c) => {
    const list = data.actions.filter((a) => a.category === c);
    if (!list.length) return "";
    return '<h2 class="sec">' + esc(data.categories[c]) + '</h2><p class="sub">' + (intro[c] || "") + '</p><div class="grid">' + list.map(card).join("") + "</div>";
  }).join("");
  fillCalc();
}

const stat = (k, v, s) => '<div class="stat"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div><div class="s">' + s + "</div></div>";

function card(a) {
  const head = '<div class="top"><span class="ic">' + (ICONS[a.id] || ICONS.bolt) + '</span><div><h3>' + esc(a.name) + '</h3><div class="meta">' +
    a.kwh + " kWh · " + dur(a.minutes) + (a.flexible ? " · any time" : " · " + String(a.earliest).padStart(2, "0") + "–" + String(a.latest).padStart(2, "0")) + "</div></div></div>";
  if (!a.cheapest) return '<article class="card' + (a.christmas ? " christmas" : "") + '">' + head + '<p class="note">No time left ' + esc(day) + " to do this.</p></article>";
  const pct = a.saving_vs_most_expensive?.percent;
  const costs = a.options.map((o) => o.cost_sek), max = Math.max(...costs), min = Math.min(...costs, 0);
  const bars = a.options.map((o) => '<i class="' + (o.start === a.cheapest.start ? "best" : o.start === a.most_expensive.start ? "worst" : "") +
    '" style="height:' + Math.max(6, ((o.cost_sek - min) / ((max - min) || 1)) * 100) + '%" title="' + time(o.start) + ": " + money(o.cost_sek) + '"></i>').join("");
  const q = "What does " + a.name.charAt(0).toLowerCase() + a.name.slice(1) + " cost " + day + (data.zone !== {DEFAULT} ? " in " + data.zone : "") + ", and when is it cheapest?";
  return '<article class="card' + (a.christmas ? " christmas" : "") + '">' + (pct >= 5 ? '<span class="save">−' + pct + "%</span>" : "") + head +
    '<div class="price"><b>' + money(a.cheapest.cost_sek) + "</b><span>at " + time(a.cheapest.start) + "</span></div>" +
    '<div class="vs">' + (a.most_expensive.start !== a.cheapest.start ? "<b>" + money(a.most_expensive.cost_sek) + "</b> at " + time(a.most_expensive.start) + " · " : "") +
    "average " + money(a.average_cost_sek) + "</div>" +
    '<div class="bars" aria-label="Cost per start time">' + bars + '</div><div class="axis"><span>' + time(a.options[0].start) + "</span><span>" + time(a.options.at(-1).start) + "</span></div>" +
    (a.note ? '<p class="note">' + esc(a.note) + "</p>" : "") + '<a class="mini" href="' + askUrl(q) + '">Ask the wizard &#8594;</a></article>';
}

// The calculator: the chosen action at the chosen hour against its cheapest time.
function fillCalc() {
  const sel = $("cAction"), keep = sel.value || "toast";
  sel.innerHTML = (data?.actions || []).map((a) => '<option value="' + esc(a.id) + '">' + esc(a.name.charAt(0).toLowerCase() + a.name.slice(1)) + "</option>").join("");
  sel.value = [...sel.options].some((o) => o.value === keep) ? keep : sel.options[0]?.value;
  hours();
}
function hours() {
  const a = data?.actions.find((x) => x.id === $("cAction").value), sel = $("cHour"), keep = sel.value || "07:00";
  sel.innerHTML = (a?.options || []).map((o) => "<option>" + time(o.start) + "</option>").join("");
  sel.value = [...sel.options].some((o) => o.value === keep) ? keep : (a?.most_expensive ? time(a.most_expensive.start) : "");
  calc();
}
function calc() {
  const a = data?.actions.find((x) => x.id === $("cAction").value);
  const o = a?.options.find((x) => time(x.start) === $("cHour").value);
  if (!a || !o) { $("calcOut").textContent = a ? "No time left " + day + " for this." : ""; return; }
  const name = a.name.charAt(0).toUpperCase() + a.name.slice(1), save = o.cost_sek - a.cheapest.cost_sek;
  $("calcOut").innerHTML = esc(name) + " at <b class=g>" + time(o.start) + "</b> costs <b class=" + (save > 0.005 ? "d" : "c") + ">" + money(o.cost_sek) + "</b>" +
    (o.kind === "forecast" ? ' <span class="badge forecast">forecast</span>' : "") + ". " +
    (save > 0.005 ? "At <b class=c>" + time(a.cheapest.start) + "</b> it would cost <b class=c>" + money(a.cheapest.cost_sek) + "</b>, saving <b class=g>" + money(save) + "</b>" +
      (a.flexible || a.minutes >= 60 ? " (" + money(save * 52) + " a year if you do it once a week)" : "") + "."
      : "That is already the cheapest time " + day + ".");
  $("cAsk").href = askUrl("How much does " + a.name.charAt(0).toLowerCase() + a.name.slice(1) + " cost at " + time(o.start) + " " + day + (zone !== {DEFAULT} ? " in " + zone : "") + "?");
}
$("cAction").onchange = hours;
$("cHour").onchange = calc;

// Falling snow in December (none when the browser asks for reduced motion).
if (document.documentElement.classList.contains("xmas") && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const c = $("snow"), g = c.getContext("2d");
  let flakes = [];
  const size = () => { c.width = innerWidth; c.height = innerHeight;
    flakes = Array.from({ length: Math.min(140, innerWidth / 9) }, () => ({ x: Math.random() * c.width, y: Math.random() * c.height, r: 0.6 + Math.random() * 2.2, s: 0.3 + Math.random() * 0.9, w: Math.random() * 6 })); };
  size(); addEventListener("resize", size);
  (function tick(t) {
    g.clearRect(0, 0, c.width, c.height); g.fillStyle = "rgba(255,255,255,.8)";
    for (const f of flakes) {
      f.y += f.s; f.x += Math.sin(t / 1600 + f.w) * 0.35;
      if (f.y > c.height) { f.y = -4; f.x = Math.random() * c.width; }
      g.beginPath(); g.arc(f.x, f.y, f.r, 0, 7); g.fill();
    }
    requestAnimationFrame(tick);
  })(0);
}
load();
</script>
</body>
</html>`
  .replaceAll("{ZONES}", JSON.stringify(ZONE_IDS))
  .replaceAll("{ICONS}", JSON.stringify(ICONS))
  .replaceAll("{DEFAULT}", JSON.stringify(DEFAULT_ZONE));
