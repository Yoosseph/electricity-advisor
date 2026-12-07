// The chat page's animated night sky, a canvas behind everything: twinkling stars joined into a power grid with pulses
// of current running along it, a grid floor moving towards you, a lightning strike every few seconds and, in December,
// falling snow. The chat calls zap(element) to strike an element, such as the wizard of a new answer.
// Only one still frame is drawn when the browser asks for reduced motion.
export const SKY = `<canvas id="sky" aria-hidden="true"></canvas>
<script>
(() => {
  const canvas = document.getElementById("sky"), ctx = canvas.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches, snowing = document.documentElement.classList.contains("xmas");
  const LINK = 120;  // stars closer than this (px) are joined
  const rand = (a, b) => a + Math.random() * (b - a);
  let w = 0, h = 0, stars = [], flakes = [], pulses = [], bolts = [], nextStrike = performance.now() + 2500, last = performance.now();

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    stars = Array.from({ length: Math.round(w * h / 11000) }, () =>
      ({ x: rand(0, w), y: rand(0, h * .75), r: rand(.4, 1.6), phase: rand(0, 7), vx: rand(-.05, .05), vy: rand(-.03, .03) }));
    flakes = snowing ? Array.from({ length: Math.round(w / 12) }, () => ({ x: rand(0, w), y: rand(0, h), r: rand(.7, 2.6), fall: rand(.25, .9), phase: rand(0, 7) })) : [];
    if (still) draw(performance.now());
  }

  // A jagged line from a to b: the middle of each segment is pushed sideways, six times over.
  function jagged(x1, y1, x2, y2, rough) {
    let pts = [[x1, y1], [x2, y2]];
    for (let round = 0; round < 6; round++) {
      const out = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i], len = Math.hypot(bx - ax, by - ay) || 1, off = rand(-1, 1) * len * rough;
        out.push([(ax + bx) / 2 + (ay - by) / len * off, (ay + by) / 2 + (bx - ax) / len * off], pts[i]);
      }
      pts = out;
    }
    return pts;
  }
  // A bolt from a to b with a few forks: power 0.45 is a faint arc between stars, 1 a full strike with a flash.
  // A bolt aimed at an element moves with it, e.g. when the chat scrolls.
  function strike(x1, y1, x2, y2, power, el) {
    const main = jagged(x1, y1, x2, y2, .2), paths = [main], angle = Math.atan2(y2 - y1, x2 - x1);
    for (let i = 0; i < 1 + power * 3; i++) {
      const [fx, fy] = main[Math.floor(rand(.15, .75) * main.length)], a = angle + rand(-1, 1), len = rand(25, 90) * power;
      paths.push(jagged(fx, fy, fx + Math.cos(a) * len, fy + Math.sin(a) * len, .3));
    }
    bolts.push({ paths, end: [x2, y2], el, born: performance.now(), life: 350 + power * 350, power });
  }
  const middle = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  window.zap = (el) => {
    if (still || !el) return;
    const [x, y] = middle(el);
    strike(x + rand(-200, 200), -10, x, y, 1, el);
  };

  const path = (pts) => { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (const p of pts) ctx.lineTo(p[0], p[1]); ctx.stroke(); };

  // The floor: lines running to the horizon, and cross lines moving towards you.
  function floor(now) {
    const horizon = h * .68, cx = w / 2, fade = ctx.createLinearGradient(0, horizon, 0, h);
    fade.addColorStop(0, "rgba(92, 225, 255, 0)");
    fade.addColorStop(1, "rgba(92, 225, 255, .2)");
    ctx.strokeStyle = fade;
    ctx.lineWidth = 1;
    for (let k = -14; k <= 14; k++) path([[cx + k * 24, horizon], [cx + k * w / 7, h]]);
    const shift = still ? 0 : (now / 2200) % 1;
    for (let i = 0; i < 10; i++) {
      const d = (i + shift) / 10, y = horizon + (h - horizon) * d * d;
      path([[0, y], [w, y]]);
    }
  }

  function draw(now) {
    const dt = Math.min(now - last, 50) / 16.7;
    last = now;
    ctx.clearRect(0, 0, w, h);
    floor(now);
    if (!still) for (const s of stars) { s.x = (s.x + s.vx * dt + w) % w; s.y = (s.y + s.vy * dt + h) % h; }
    ctx.lineWidth = .6;
    for (let i = 0; i < stars.length; i++) for (let j = i + 1; j < stars.length; j++) {
      const a = stars[i], b = stars[j], d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < LINK) { ctx.strokeStyle = "rgba(150, 160, 255, " + (1 - d / LINK) * .16 + ")"; path([[a.x, a.y], [b.x, b.y]]); }
    }
    if (!still && Math.random() < .04 * dt) {  // a pulse of current from a star to a neighbour
      const a = stars[Math.floor(rand(0, stars.length))], near = stars.filter((b) => b !== a && Math.hypot(a.x - b.x, a.y - b.y) < LINK);
      if (near.length) pulses.push({ a, b: near[Math.floor(rand(0, near.length))], t: 0 });
    }
    pulses = pulses.filter((p) => (p.t += .025 * dt) < 1);
    for (const p of pulses) {
      const x = p.a.x + (p.b.x - p.a.x) * p.t, y = p.a.y + (p.b.y - p.a.y) * p.t, glow = ctx.createRadialGradient(x, y, 0, x, y, 6);
      glow.addColorStop(0, "rgba(170, 245, 255, .9)");
      glow.addColorStop(1, "rgba(92, 225, 255, 0)");
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(x, y, 6, 0, 7); ctx.fill();
    }
    for (const s of stars) {
      ctx.fillStyle = "rgba(225, 232, 255, " + (.5 + .4 * Math.sin(now / 900 + s.phase)) + ")";
      ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, 7); ctx.fill();
    }
    if (!still && now > nextStrike && stars.length > 1) {  // now and then: a strike from the sky, or an arc between two stars
      nextStrike = now + rand(3500, 8000);
      const a = stars[Math.floor(rand(0, stars.length))], b = stars[Math.floor(rand(0, stars.length))];
      if (Math.random() < .35) strike(rand(0, w), -10, rand(w * .1, w * .9), rand(h * .15, h * .55), .8);
      else if (Math.hypot(a.x - b.x, a.y - b.y) < 360) strike(a.x, a.y, b.x, b.y, .45);
    }
    bolts = bolts.filter((b) => now - b.born < b.life);
    for (const b of bolts) {
      const age = (now - b.born) / b.life, alpha = (1 - age) * rand(.55, 1);
      if (b.power >= .8 && age < .2) { ctx.fillStyle = "rgba(120, 200, 255, " + .08 * (1 - age / .2) + ")"; ctx.fillRect(0, 0, w, h); }
      ctx.save();
      if (b.el) { const [x, y] = middle(b.el); ctx.translate(x - b.end[0], y - b.end[1]); }
      if (b.power >= 1) {  // a glow where it hits
        const [x, y] = b.end, r = 60 * (1 - age) + 10, glow = ctx.createRadialGradient(x, y, 0, x, y, r);
        glow.addColorStop(0, "rgba(200, 248, 255, " + .7 * (1 - age) + ")");
        glow.addColorStop(1, "rgba(92, 225, 255, 0)");
        ctx.fillStyle = glow;
        ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
      }
      ctx.shadowColor = "#5ce1ff";
      ctx.shadowBlur = 14 + 12 * b.power;
      b.paths.forEach((pts, i) => {
        ctx.strokeStyle = "rgba(170, 235, 255, " + alpha * (i ? .6 : 1) + ")";
        ctx.lineWidth = (i ? 1.2 : 3) * b.power + .3;
        path(pts);
      });
      ctx.shadowBlur = 0;
      ctx.strokeStyle = "rgba(255, 255, 255, " + alpha + ")";
      ctx.lineWidth = .9 * b.power;
      path(b.paths[0]);
      ctx.restore();
    }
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

  function loop(now) { draw(now); requestAnimationFrame(loop); }
  addEventListener("resize", resize);
  resize();
  if (!still) requestAnimationFrame(loop);
})();
</script>`;
