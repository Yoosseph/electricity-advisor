// The chat page's animated sky, behind everything: a glowing nebula and a swirling vortex at the top (each drawn once into
// a canvas of its own and moved by CSS), then on a canvas redrawn every frame: current crackling round the vortex, magic
// circles turning slowly, twinkling stars joined into a power grid with pulses of current, sparks rising and lightning now
// and then. In December it is a winter night in the navy of the painted bar: blue and icy glows, a soft icy light for the
// vortex, ice and gold instead of violet and magenta, falling snow and now and then Santa's sleigh (fly() below). It
// answers the pointer: the sky shifts a little as it moves, electricity jumps from the nearest stars to it, and a click on
// the background casts a spell (lightning from the vortex, a magic circle opening and a burst of sparks). The chat calls
// zap(element) to strike an element, such as the mage of a new answer, and beam(element) for a beam of light from the
// vortex to an element while it is in view.
// Only one still frame is drawn when the browser asks for reduced motion. A computer that cannot keep up (under 40 frames a
// second a few seconds after the page opens) gets the lite page: see slow() below.
export const SKY = `<canvas id="nebula" aria-hidden="true"></canvas><canvas id="vortex" aria-hidden="true"></canvas><canvas id="sky" aria-hidden="true"></canvas>
<script>
(() => {
  const canvas = document.getElementById("sky"), ctx = canvas.getContext("2d"), nebula = document.getElementById("nebula"), vortex = document.getElementById("vortex");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches, snowing = document.documentElement.classList.contains("xmas");
  const LINK = 120, REACH = 170;  // stars closer than LINK (px) are joined; electricity reaches the pointer from REACH
  const COLORS = snowing ? ["92, 225, 255", "170, 210, 255", "235, 245, 255"] : ["92, 225, 255", "192, 132, 252", "255, 107, 214"];  // lightning
  const HUES = snowing ? [45, 190, 210] : [45, 190, 300];  // sparks: gold, cyan and ice blue or magenta
  const rand = (a, b) => a + Math.random() * (b - a), pick = (list) => list[Math.floor(Math.random() * list.length)];
  let w = 0, h = 0, stars = [], sparks = [], flakes = [], pulses = [], bolts = [], spells = [], bits = [], circles = [], target = null;
  let pointer = null, moved = 0, shift = [0, 0], nextStrike = performance.now() + 2500, last = performance.now(), lite = false;

  // Drawn once into a canvas of its own (a new one, or the page's), so a frame only copies or moves it.
  function layer(width, height, paint, c = document.createElement("canvas")) {
    c.width = width; c.height = height;
    c.style.width = width + "px"; c.style.height = height + "px";
    paint(c.getContext("2d"));
    return c;
  }
  // A magic circle: two pairs of rings with ticks between them, a triangle with a ring at each corner, and runes.
  const circle = (size, rgb) => layer(size, size, (g) => {
    const r = size / 2 - 8, at = (a, k) => [Math.cos(a) * r * k, Math.sin(a) * r * k];
    g.translate(size / 2, size / 2);
    g.strokeStyle = "rgb(" + rgb + ")";
    g.shadowColor = "rgb(" + rgb + ")";
    g.shadowBlur = 6;
    g.lineWidth = 1.4;
    for (const k of [1, .9, .5, .42]) { g.beginPath(); g.arc(0, 0, r * k, 0, 7); g.stroke(); }
    for (let i = 0; i < 72; i++) { const a = i * Math.PI / 36; g.beginPath(); g.moveTo(...at(a, .9)); g.lineTo(...at(a, i % 2 ? .94 : .97)); g.stroke(); }
    g.beginPath();
    for (let i = 0; i <= 3; i++) g.lineTo(...at(-Math.PI / 2 + i * 2.094, .9));
    g.stroke();
    for (let i = 0; i < 3; i++) { g.beginPath(); g.arc(...at(-Math.PI / 2 + i * 2.094, .9), r * .07, 0, 7); g.stroke(); }
    for (let i = 0; i < 16; i++) {
      const [x, y] = at(i * Math.PI / 8, .46), s = r * .025;
      g.beginPath();
      if (i % 3 === 0) { g.moveTo(x - s, y - s); g.lineTo(x + s, y + s); g.moveTo(x + s, y - s); g.lineTo(x - s, y + s); }
      else if (i % 3 === 1) { g.moveTo(x, y - s * 1.4); g.lineTo(x, y + s * 1.4); g.moveTo(x - s, y); g.lineTo(x + s, y); }
      else g.arc(x, y, s, 0, 7);
      g.stroke();
    }
  });
  const spark = (y) => ({ x: rand(0, w), y: y ?? rand(0, h), rise: rand(.15, .5), r: rand(.6, 1.8), hue: pick(HUES), phase: rand(0, 7) });

  function resize() {
    const dpr = lite ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    stars = Array.from({ length: Math.round(w * h / (lite ? 22000 : 11000)) }, () =>
      ({ x: rand(0, w), y: rand(0, h * .75), r: rand(.4, 1.6), phase: rand(0, 7), vx: rand(-.05, .05), vy: rand(-.03, .03) }));
    sparks = Array.from({ length: Math.round(w / (lite ? 80 : 40)) }, () => spark());
    flakes = snowing ? Array.from({ length: Math.round(w / 12) }, () => ({ x: rand(0, w), y: rand(0, h), r: rand(.7, 2.6), fall: rand(.25, .9), phase: rand(0, 7) })) : [];
    // Magic circles at the sides: violet (December: ice) on the left, gold and green (ice) on the right.
    circles = [[.07, .42, 240, snowing ? "150, 200, 255" : "192, 132, 252", 1], [.93, .26, 280, "245, 184, 61", -1], [.9, .8, 200, snowing ? "150, 200, 255" : "74, 222, 128", 1]]
      .map(([x, y, size, rgb, turn]) => ({ x, y, turn, img: circle(Math.round(size * Math.min(1, w / 1200)), rgb) }));
    // The nebula: violet, magenta and cyan glows above, an orange glow low at the sides (December: blues and ice).
    const glows = snowing ? [[.12, .08, .6, "60, 92, 200", .22], [.88, .04, .55, "84, 130, 230", .16], [.5, 0, .45, "150, 200, 255", .1],
      [-.05, .8, .45, "70, 110, 200", .12], [1.05, .75, .45, "70, 110, 200", .1]] : [[.12, .08, .6, "124, 58, 237", .32], [.88, .04, .55, "255, 63, 216", .26],
      [.5, 0, .45, "92, 225, 255", .16], [-.05, .8, .45, "255, 122, 47", .16], [1.05, .75, .45, "255, 122, 47", .14]];
    layer(w + 60, h + 60, (g) => {
      for (const [x, y, r, rgb, a] of glows) {
        const glow = g.createRadialGradient(x * w + 30, y * h + 30, 0, x * w + 30, y * h + 30, r * Math.max(w, h));
        glow.addColorStop(0, "rgba(" + rgb + ", " + a + ")");
        glow.addColorStop(1, "rgba(" + rgb + ", 0)");
        g.fillStyle = glow;
        g.fillRect(0, 0, w + 60, h + 60);
      }
    }, nebula);
    // The vortex: three spiral arms of glowing dots (each with a faint halo), magenta at the core to cyan at the rim, round a
    // glowing eye, kept soft so that text scrolling over it stays readable. In December only a soft icy light.
    const size = Math.round(Math.min(Math.max(w, h) * .8, 1400)), half = size / 2;
    layer(size, size, (g) => {
      g.translate(half, half);
      const core = g.createRadialGradient(0, 0, 0, 0, 0, half);
      for (const [at, rgba] of snowing ? [[0, "225, 242, 255, .4"], [.05, "180, 220, 255, .22"], [.25, "120, 165, 255, .08"], [1, "120, 165, 255, 0"]]
        : [[0, "220, 248, 255, .6"], [.05, "150, 230, 255, .42"], [.18, "192, 132, 252, .3"], [.5, "255, 63, 216, .12"], [1, "255, 63, 216, 0"]]) core.addColorStop(at, "rgba(" + rgba + ")");
      g.fillStyle = core;
      g.beginPath(); g.arc(0, 0, half, 0, 7); g.fill();
      g.globalCompositeOperation = "lighter";
      if (!snowing) for (let arm = 0; arm < 3; arm++) for (let i = 0; i < 1400; i++) {
        const t = i / 1400, a = arm * 2.09 + t * 10 + rand(-.25, .25), d = half * (.03 + .95 * t) + rand(-12, 12) * (.3 + t);
        const x = Math.cos(a) * d, y = Math.sin(a) * d, r = rand(.8, 2.8) * (1 - t * .4), alpha = .6 * (1 - t) ** .7;
        for (const [k, glow] of [[4, .12], [1, 1]]) {
          g.fillStyle = "hsla(" + (310 - t * 135) + ", 100%, " + (72 - t * 20) + "%, " + alpha * glow + ")";
          g.beginPath(); g.arc(x, y, r * k, 0, 7); g.fill();
        }
      }
    }, vortex);
    vortex.style.margin = -half + "px";  // its middle where the page puts its top left corner
    if (still) draw(performance.now());
  }

  // A jagged line from a to b: the middle of each segment is pushed sideways, a few times over.
  function jagged(x1, y1, x2, y2, rough, rounds = 6) {
    let pts = [[x1, y1], [x2, y2]];
    for (let round = 0; round < rounds; round++) {
      const out = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i], len = Math.hypot(bx - ax, by - ay) || 1, off = rand(-1, 1) * len * rough;
        out.push([(ax + bx) / 2 + (ay - by) / len * off, (ay + by) / 2 + (bx - ax) / len * off], pts[i]);
      }
      pts = out;
    }
    return pts;
  }
  // A bolt from a to b with a few forks: power 0.3 is a crackle, 0.5 a faint arc between stars, 1 a full strike with a flash.
  // A bolt aimed at an element moves with it, e.g. when the chat scrolls.
  function strike(x1, y1, x2, y2, power, el, rgb = pick(COLORS)) {
    const main = jagged(x1, y1, x2, y2, .2), paths = [main], angle = Math.atan2(y2 - y1, x2 - x1);
    for (let i = 0; i < 1 + power * 4; i++) {
      const [fx, fy] = main[Math.floor(rand(.15, .75) * main.length)], a = angle + rand(-1, 1), len = rand(30, 110) * power;
      paths.push(jagged(fx, fy, fx + Math.cos(a) * len, fy + Math.sin(a) * len, .3));
    }
    bolts.push({ paths, end: [x2, y2], el, rgb, born: performance.now(), life: 380 + power * 380, power });
  }
  const middle = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const inView = (el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < h; };
  window.zap = (el) => {
    if (still || !el) return;
    const [x, y] = middle(el);
    strike(x + rand(-200, 200), -10, x, y, 1.1, el, COLORS[0]);
  };
  window.beam = (el) => { target = el; };

  // A spell where the background is clicked: lightning from the vortex, a magic circle opening and a burst of sparks.
  function cast(x, y) {
    strike(...middle(vortex), x, y, 1, null);
    spells.push({ x, y, born: performance.now(), img: pick(circles).img });
    for (let i = 0; i < 18; i++) { const a = rand(0, 7), v = rand(1, 4.5); bits.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1, hue: pick(HUES) }); }
  }
  if (!still) {
    addEventListener("pointermove", (e) => { pointer = [e.clientX, e.clientY]; moved = performance.now(); });
    addEventListener("pointerdown", (e) => {
      if (!e.target.closest("button, a, input, textarea, select, label, dialog, header, footer, aside, .bot, .user, .notice, .today, .chips")) cast(e.clientX, e.clientY);
    });
  }

  const path = (pts) => { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (const p of pts) ctx.lineTo(p[0], p[1]); ctx.stroke(); };

  // Draws many lines or dots in four brightness steps, one stroke or fill per step instead of one per line or dot.
  function batched(items, level, draw, style) {
    const steps = [[], [], [], []];
    for (const item of items) { const k = level(item); if (k >= 0) steps[Math.min(3, Math.floor(k * 4))].push(item); }
    steps.forEach((step, k) => {
      if (!step.length) return;
      ctx.beginPath();
      for (const item of step) draw(item);
      style((k + .5) / 4);
    });
  }

  // December: now and then Santa's sleigh and four reindeer fly across the sky, each way in turn, on a gentle arc: the
  // reindeer gallop one after another (leaping as they rise, tucked as they fall), golden reins run from Santa's hands
  // through their collars, the lantern flickers and gold dust trails behind. The first flight is 8 s after the page opens,
  // then one 2 to 5 s after the last; the pictures load 3 s after the page opens. Lengths are in picture pixels
  // (art/sleigh.webp, deer-leap.webp and deer-tuck.webp share one scale) times k; HOLD is where each is held: the sleigh by
  // its middle, a reindeer by its collar.
  const HOLD = [[180, 141], [200, 142], [164, 144]], GAP = 200, TEAM = 1200;  // collar to collar; lead's nose to sleigh's back
  let pics = null, ride = null, nextRide = performance.now() + 8000, rideDir = -1, dust = [];
  function fly(now, dt) {
    if (!pics) {
      if (now > nextRide - 5000) pics = ["sleigh", "deer-leap", "deer-tuck"].map((name) => Object.assign(new Image(), { src: "/art/" + name + ".webp" }));
      return;
    }
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    dust = dust.filter((d) => (d.life -= .012 * dt) > 0);
    for (const d of dust) {
      d.x += d.vx * dt; d.y += d.vy * dt;
      ctx.fillStyle = "hsla(" + d.hue + ", 100%, 75%, " + .9 * d.life + ")";
      ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, 7); ctx.fill();
    }
    ctx.restore();
    if (!ride) {
      if (now < nextRide || !pics.every((p) => p.naturalWidth)) return;
      const k = .3 * Math.min(1, Math.max(.6, w / 1920));
      ride = { born: now, dir: rideDir = -rideDir, k, y: h * rand(.2, .34), life: 6000 + (w + TEAM * k) * 3 };
    }
    const { born, dir, k, y, life } = ride, t = (now - born) / life;
    if (t > 1) { ride = null; nextRide = now + rand(2000, 5000); return; }
    const lead = dir > 0 ? (w + TEAM * k) * t - 60 * k : w + 60 * k - (w + TEAM * k) * t;  // the lead reindeer's collar
    const lift = (x) => y - h * .05 * Math.sin(Math.PI * Math.min(1, Math.max(0, x / w))) + 30 * k * Math.sin(x / 160);
    // Where a picture held lag behind the lead goes: x, y (raised by bob) and its tilt along the arc.
    const at = (lag, bob) => { const x = lead - dir * lag * k; return [x, lift(x) - bob * k, Math.atan((lift(x + 1) - lift(x - 1)) / 2 * dir) * .8]; };
    const spot = ([hx, hy], [x, yy, a], px, py) => {  // a point of a placed picture, on the page
      const u = (px - hx) * k, v = (py - hy) * k;
      return [x + dir * (u * Math.cos(a) - v * Math.sin(a)), yy + u * Math.sin(a) + v * Math.cos(a)];
    };
    const put = (i, [x, yy, a]) => {
      ctx.save();
      ctx.translate(x, yy); ctx.scale(dir, 1); ctx.rotate(a);
      ctx.drawImage(pics[i], -HOLD[i][0] * k, -HOLD[i][1] * k, pics[i].naturalWidth * k, pics[i].naturalHeight * k);
      ctx.restore();
    };
    // The reindeer from the back one to the lead, each with its pose and place; then the sleigh, Santa's hands and the lantern.
    const deer = [3, 2, 1, 0].map((i) => { const up = Math.sin(now / 100 - i * 1.3); return [up > 0 ? 1 : 2, at(GAP * i, 6 * up)]; });
    const sled = at(3 * GAP + 340, 3 * Math.sin(now / 500)), hands = spot(HOLD[0], sled, 243, 103), lamp = spot(HOLD[0], sled, 330, 168);
    for (let i = 0; i < 2; i++) {  // gold dust off the runners
      const [x, yy] = spot(HOLD[0], sled, rand(20, 200), 268);
      dust.push({ x, y: yy, vx: rand(-.3, .3), vy: rand(.1, .5), r: rand(.6, 1.6), life: 1, hue: pick([45, 50, 200]) });
    }
    ctx.strokeStyle = "rgba(230, 190, 110, .75)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(...hands);
    let from = hands;
    for (const [, [x, yy]] of deer) { ctx.quadraticCurveTo((from[0] + x) / 2, (from[1] + yy) / 2 + 12 * k, x, yy); from = [x, yy]; }
    ctx.stroke();
    put(0, sled);
    for (const [pose, place] of deer) put(pose, place);
    const flicker = .75 + .25 * Math.sin(now / 70) * Math.sin(now / 23), glow = ctx.createRadialGradient(...lamp, 0, ...lamp, 34 * k);
    glow.addColorStop(0, "rgba(255, 214, 140, " + .55 * flicker + ")");
    glow.addColorStop(1, "rgba(255, 214, 140, 0)");
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(...lamp, 34 * k, 0, 7); ctx.fill();
    ctx.restore();
  }

  function draw(now) {
    const dt = Math.min(now - last, 50) / 16.7;
    last = now;
    if (pointer) {  // the sky shifts a little towards the pointer, eased; the far layers least
      shift[0] += ((pointer[0] / w - .5) - shift[0]) * .04 * dt;
      shift[1] += ((pointer[1] / h - .5) - shift[1]) * .04 * dt;
      nebula.style.translate = shift[0] * 6 + "px " + shift[1] * 6 + "px";
      vortex.style.translate = shift[0] * 8 + "px " + shift[1] * 8 + "px";
    }
    const [sx, sy] = [shift[0] * 18, shift[1] * 18], top = middle(vortex);
    ctx.clearRect(0, 0, w, h);
    circles.forEach((c, i) => {  // the magic circles, turning slowly
      ctx.save();
      ctx.globalAlpha = .22 + .08 * Math.sin(now / 1700 + i * 2);
      ctx.translate(c.x * w + shift[0] * 12, c.y * h + shift[1] * 12);
      ctx.rotate(c.turn * now / 26000);
      ctx.drawImage(c.img, -c.img.width / 2, -c.img.height / 2);
      ctx.restore();
    });
    if (!still) for (const s of stars) { s.x = (s.x + s.vx * dt + w) % w; s.y = (s.y + s.vy * dt + h) % h; }
    ctx.save();
    ctx.translate(sx, sy);  // the stars sit nearest, so they shift the most
    ctx.lineWidth = .6;
    const links = [];
    for (let i = 0; i < stars.length; i++) for (let j = i + 1; j < stars.length; j++) {
      const a = stars[i], b = stars[j], d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < LINK) links.push([a, b, 1 - d / LINK]);
    }
    batched(links, (l) => l[2], ([a, b]) => { ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); },
      (k) => { ctx.strokeStyle = "rgba(150, 160, 255, " + k * .18 + ")"; ctx.stroke(); });
    if (!still && Math.random() < .05 * dt) {  // a pulse of current from a star to a neighbour
      const a = pick(stars), near = stars.filter((b) => b !== a && Math.hypot(a.x - b.x, a.y - b.y) < LINK);
      if (near.length) pulses.push({ a, b: pick(near), t: 0 });
    }
    pulses = pulses.filter((p) => (p.t += .025 * dt) < 1);
    for (const p of pulses) {
      const x = p.a.x + (p.b.x - p.a.x) * p.t, y = p.a.y + (p.b.y - p.a.y) * p.t, glow = ctx.createRadialGradient(x, y, 0, x, y, 7);
      glow.addColorStop(0, "rgba(170, 245, 255, .95)");
      glow.addColorStop(1, "rgba(92, 225, 255, 0)");
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(x, y, 7, 0, 7); ctx.fill();
    }
    batched(stars, (s) => .5 + .5 * Math.sin(now / 900 + s.phase), (s) => { ctx.moveTo(s.x + s.r, s.y); ctx.arc(s.x, s.y, s.r, 0, 7); },
      (k) => { ctx.fillStyle = "rgba(225, 232, 255, " + (.1 + .8 * k) + ")"; ctx.fill(); });
    ctx.restore();
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const s of sparks) {  // sparks rising from below, fading as they climb
      if (!still) {
        s.y -= s.rise * dt;
        s.x += Math.sin(now / 900 + s.phase) * .3 * dt;
        if (s.y < -10) Object.assign(s, spark(h + 10));
      }
      ctx.fillStyle = "hsla(" + s.hue + ", 100%, 70%, " + .8 * Math.min(1, s.y / h * 1.5) + ")";
      ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, 7); ctx.fill();
    }
    const fade = pointer && !still ? 1 - (now - moved) / 2500 : 0;
    if (fade > 0) {  // electricity jumping from the nearest stars to the pointer
      const [px, py] = pointer, near = stars.map((s) => [Math.hypot(s.x + sx - px, s.y + sy - py), s]).filter(([d]) => d < REACH).sort((a, b) => a[0] - b[0]).slice(0, 3);
      ctx.shadowColor = "#5ce1ff";
      ctx.shadowBlur = lite ? 0 : 8;
      ctx.lineWidth = 1.1;
      for (const [d, s] of near) { ctx.strokeStyle = "rgba(170, 240, 255, " + (1 - d / REACH) * .85 * fade + ")"; path(jagged(s.x + sx, s.y + sy, px, py, .18, 4)); }
      ctx.shadowBlur = 0;
      const glow = ctx.createRadialGradient(px, py, 0, px, py, 28);
      glow.addColorStop(0, "rgba(170, 240, 255, " + .3 * fade + ")");
      glow.addColorStop(1, "rgba(92, 225, 255, 0)");
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(px, py, 28, 0, 7); ctx.fill();
    }
    if (target && inView(target)) {  // the beam from the vortex, flickering
      const [x, y] = middle(target), flicker = still ? 1 : .7 + .3 * Math.sin(now / 90) * Math.sin(now / 37), light = ctx.createLinearGradient(top[0], top[1], x, y);
      light.addColorStop(0, "rgba(255, 255, 255, 0)");
      light.addColorStop(.35, "rgba(160, 240, 255, " + .35 * flicker + ")");
      light.addColorStop(1, "rgba(210, 250, 255, " + .9 * flicker + ")");
      ctx.strokeStyle = light;
      ctx.lineCap = "round";
      for (const [width, alpha] of [[14, .18], [6, .4], [2, 1]]) { ctx.lineWidth = width; ctx.globalAlpha = alpha; path([top, [x, y]]); }
      ctx.globalAlpha = 1;
    }
    spells = spells.filter((s) => now - s.born < 1100);
    for (const s of spells) {  // a magic circle opening where a spell was cast
      const t = (now - s.born) / 1100, size = s.img.width * (.25 + .75 * Math.sqrt(t)) * .7;
      ctx.save();
      ctx.globalAlpha = 1 - t;
      ctx.translate(s.x, s.y);
      ctx.rotate(t * 2);
      ctx.drawImage(s.img, -size / 2, -size / 2, size, size);
      ctx.restore();
    }
    bits = bits.filter((b) => (b.life -= .025 * dt) > 0);
    for (const b of bits) {
      b.x += b.vx * dt; b.y += b.vy * dt; b.vx *= .96; b.vy = b.vy * .96 + .04 * dt;
      ctx.fillStyle = "hsla(" + b.hue + ", 100%, 72%, " + b.life + ")";
      ctx.beginPath(); ctx.arc(b.x, b.y, 2.2 * b.life + .5, 0, 7); ctx.fill();
    }
    ctx.restore();
    if (!still && now > nextStrike && stars.length > 1) {  // now and then: a strike from the sky, or an arc between two stars
      nextStrike = now + rand(4000, 9000);
      const a = pick(stars), b = pick(stars);
      if (Math.random() < .5) {
        const x = rand(w * .05, w * .95), y = rand(h * .2, h * .6);
        strike(x + rand(-150, 150), -10, x, y, rand(.75, .95));
      } else if (Math.hypot(a.x - b.x, a.y - b.y) < 380) strike(a.x + sx, a.y + sy, b.x + sx, b.y + sy, .5);
    }
    if (!still && Math.random() < .008 * dt) {  // current crackling out of the vortex
      const a = rand(.2, 2.9);
      strike(...top, top[0] + Math.cos(a) * rand(60, 220), top[1] + Math.sin(a) * rand(20, 90), .3);
    }
    bolts = bolts.filter((b) => now - b.born < b.life);
    for (const b of bolts) {
      const age = (now - b.born) / b.life, alpha = (1 - age) * rand(.55, 1);
      if (b.power >= 1 && age < .2) { ctx.fillStyle = "rgba(" + b.rgb + ", " + .1 * (1 - age / .2) + ")"; ctx.fillRect(0, 0, w, h); }  // a flash for strong strikes
      ctx.save();
      if (b.el) { const [x, y] = middle(b.el); ctx.translate(x - b.end[0], y - b.end[1]); }
      if (b.power >= 1) {  // a glow where it hits
        const [x, y] = b.end, r = 70 * (1 - age) + 10, glow = ctx.createRadialGradient(x, y, 0, x, y, r);
        glow.addColorStop(0, "rgba(220, 250, 255, " + .8 * (1 - age) + ")");
        glow.addColorStop(1, "rgba(" + b.rgb + ", 0)");
        ctx.fillStyle = glow;
        ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
      }
      ctx.shadowColor = "rgb(" + b.rgb + ")";
      ctx.shadowBlur = lite ? 0 : 16 + 14 * b.power;
      b.paths.forEach((pts, i) => {
        ctx.strokeStyle = "rgba(" + b.rgb + ", " + alpha * (i ? .65 : 1) + ")";
        ctx.lineWidth = (i ? 1.4 : 3.6) * b.power + .4;
        path(pts);
      });
      ctx.shadowBlur = 0;
      ctx.strokeStyle = "rgba(255, 255, 255, " + alpha + ")";
      ctx.lineWidth = 1.1 * b.power;
      path(b.paths[0]);
      ctx.restore();
    }
    if (snowing && !still) fly(now, dt);
    ctx.fillStyle = "#fff";
    for (const f of flakes) {
      if (!still) {
        f.y += f.fall * dt;
        f.x += Math.sin(now / 1400 + f.phase) * .35 * dt;
        if (f.y > h + 4) { f.y = -4; f.x = rand(0, w); }
      }
      ctx.globalAlpha = .4 + f.r / 5;
      ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, 7); ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // The lite page: half the stars and sparks, no glow round lightning, a canvas at one pixel per CSS pixel, 30 frames a
  // second, and class lite on the page, which stops the CSS animations that repaint every frame.
  function slow() { lite = true; document.documentElement.classList.add("lite"); resize(); }
  // The frame rate is measured once, for 2.5 s from 1.5 s after the page opens (the start is busy anyway), while it is shown.
  const begun = performance.now();
  let since = 0, frames = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    if (lite && frames++ % 2) return;
    if (!lite && since >= 0) {
      if (document.hidden) since = 0;
      else if (!since) { if (now - begun > 1500) since = now, frames = 0; }
      else if (++frames && now - since > 2500) { if (frames * 1000 / (now - since) < 40) slow(); since = -1; }
    }
    draw(now);
  }
  addEventListener("resize", resize);
  resize();
  if (!still) requestAnimationFrame(loop);
})();
</script>`;
