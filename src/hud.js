// The cockpit drawing around Hannibal's brain: rings, one ring segment per product,
// beams from each product card to the brain, and the lock-on frame around the picked card.
// Money only flows along a beam when that product earns. Gold means not earning yet.
(function () {
  'use strict';
  const CY = '0,229,255', GO = '227,184,104', TAU = Math.PI * 2;
  window.initHud = function (canvas, core, getModel) {
    const ctx = canvas.getContext('2d'), stage = canvas.parentElement;
    const calm = matchMedia('(prefers-reduced-motion: reduce)');
    let raf = 0, running = false, ring = 0, last = performance.now(), t = 0, born = 0, W = 0, H = 0, D = 0, talk = 0, surge = 0, mx = 0, my = 0, px = 0, py = 0;
    const lock = { on: 0, x: 0, y: 0, w: 0, h: 0, id: null };
    const level = {};
    const onMove = (e) => { mx = e.clientX / innerWidth - 0.5; my = e.clientY / innerHeight - 0.5; };
    addEventListener('pointermove', onMove);
    const ease = (v) => 1 - Math.pow(1 - Math.max(0, Math.min(1, v)), 3);
    const arc = (x, y, r, a, b) => { ctx.beginPath(); ctx.arc(x, y, Math.max(0, r), a, b); ctx.stroke(); };
    const ink = (rgb, a) => 'rgba(' + rgb + ',' + a + ')';
    function along(path, d) {
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1], b = path[i], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (d <= l) return [a[0] + (b[0] - a[0]) * d / l, a[1] + (b[1] - a[1]) * d / l];
        d -= l;
      }
      return path[path.length - 1];
    }
    function frame(now) {
      raf = requestAnimationFrame(frame);
      const m = getModel();
      if (m.quiet && now - last < 30) return;   // nothing going on: half the frames, this runs all day
      const dt = Math.min(0.05, (now - last) / 1000) * (calm.matches ? 0.45 : 1); last = now; t += dt;
      born += dt / (calm.matches ? 0.45 : 1);
      const box = stage.getBoundingClientRect();
      if (!box.width) return;
      const k = stage.offsetWidth / box.width || 1; // in case the page is zoomed
      const w = stage.offsetWidth, h = stage.offsetHeight;
      const dpr = Math.min(devicePixelRatio || 1, 2, Math.max(1, Math.sqrt(5e6 / (w * h))));   // the wide monitor would be 12 million pixels
      if (w !== W || h !== H || dpr !== D) { D = dpr; W = w; H = h; canvas.width = (W + 24) * dpr; canvas.height = (H + 24) * dpr; }
      const rect = (el) => { const r = el.getBoundingClientRect(); return { x: (r.left - box.left) * k, y: (r.top - box.top) * k, w: r.width * k, h: r.height * k }; };
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W + 24, H + 24); ctx.translate(12, 12); // 12px spare on every side
      const c = rect(core), cx = c.x + c.w / 2, cy = c.y + c.h / 2, R = Math.min(c.w, c.h) / 2 - 6;
      talk += ((m.talking ? 1 : 0) - talk) * Math.min(1, dt * 6);
      if (m.surge !== surge) { surge = m.surge; ring = 0; }
      px += (mx - px) * Math.min(1, dt * 4); py += (my - py) * Math.min(1, dt * 4);
      const s1 = ease(born / 1.1), s2 = ease((born - 0.35) / 1.1), s3 = ease((born - 0.8) / 1);
      const ox = calm.matches ? 0 : px * 14, oy = calm.matches ? 0 : py * 14;

      // turning tick ring
      ctx.lineWidth = 1;
      for (let i = 0; i < 120 * s1; i++) {
        const a = i / 120 * TAU + t * 0.05, big = i % 10 === 0, r2 = R * 0.9;
        ctx.strokeStyle = ink(CY, big ? 0.7 : 0.25);
        ctx.beginPath(); ctx.moveTo(cx + ox * 0.5 + Math.cos(a) * r2, cy + oy * 0.5 + Math.sin(a) * r2);
        ctx.lineTo(cx + ox * 0.5 + Math.cos(a) * (r2 - (big ? 10 : 5)), cy + oy * 0.5 + Math.sin(a) * (r2 - (big ? 10 : 5))); ctx.stroke();
      }
      // three open arcs turning against each other
      ctx.lineWidth = 2;
      [[0.83, 0.5, 1.1, 0.5], [0.83, 0.5, 0.35, 0.8], [0.79, -0.32, 1.9, 0.3]].forEach(([r, sp, len, a], i) => {
        ctx.strokeStyle = ink(CY, a * s2);
        const st = t * sp + i * 2.4; arc(cx + ox, cy + oy, R * r, st, st + len * s2);
      });
      // radar sweep behind the brain
      if (ctx.createConicGradient) {
        const g = ctx.createConicGradient(t * 0.7, cx, cy);
        g.addColorStop(0, ink(CY, 0)); g.addColorStop(0.82, ink(CY, 0)); g.addColorStop(1, ink(CY, 0.13 * s2));
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, R * 0.9, 0, TAU); ctx.fill();
      }
      // his voice, as a ring of bars
      if (talk > 0.02) {
        ctx.lineWidth = 2; ctx.strokeStyle = ink(CY, 0.85 * talk);
        for (let i = 0; i < 90; i++) {
          const a = i / 90 * TAU, v = Math.abs(Math.sin(i * 0.7 + t * 9) * Math.sin(i * 0.23 - t * 5.3) * Math.sin(t * 3.1 + i * 0.05));
          const r1 = R * 0.71, r2 = r1 + 2 + v * R * 0.13 * talk;
          ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1); ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2); ctx.stroke();
        }
      }
      // shock ring when the numbers change or a product is picked
      if (ring < 1) {
        ring += dt * 1.1; ctx.lineWidth = 3 * (1 - ring) + 0.5; ctx.strokeStyle = ink(CY, Math.max(0, 0.7 * (1 - ring)));
        arc(cx, cy, R * (0.25 + ring * 1.1), 0, TAU);
      }
      // products: ring segment + beam
      const cards = {}; stage.querySelectorAll('[data-card]').forEach((el) => { cards[el.getAttribute('data-card')] = el; });
      let locked = null;
      ['left', 'right'].forEach((side) => {
        const list = m.items.filter((p) => p.side === side), n = list.length, span = 2.5 / n;
        list.forEach((p, i) => {
          const el = cards[p.id]; if (!el) return;
          const r = rect(el), left = side === 'left';
          const mid = left ? Math.PI + 1.25 - span * (i + 0.5) : -1.25 + span * (i + 0.5);
          const a0 = mid - span / 2 + 0.05, a1 = mid + span / 2 - 0.05, len = (a1 - a0) * s2;
          level[p.id] = (level[p.id] || 0) + (p.share - (level[p.id] || 0)) * Math.min(1, dt * 3);
          const lv = level[p.id], rgb = p.earning ? CY : GO;
          ctx.lineWidth = p.sel ? 9 : 6; ctx.strokeStyle = ink(rgb, p.sel ? 0.4 : 0.2); arc(cx, cy, R * 0.97, a0, a0 + len);
          if (lv > 0.01) { ctx.strokeStyle = ink(CY, 1); ctx.shadowColor = ink(CY, 1); ctx.shadowBlur = 12; if (left) arc(cx, cy, R * 0.97, a1 - len * lv, a1); else arc(cx, cy, R * 0.97, a0, a0 + len * lv); ctx.shadowBlur = 0; }
          if (p.sel) locked = { id: p.id, ...r };
          const beside = left ? r.x + r.w < cx - R : r.x > cx + R;
          if (!beside || s3 <= 0) return;
          const ex = cx + Math.cos(mid) * R * 1.0, ey = cy + Math.sin(mid) * R * 1.0;
          const sx = left ? r.x + r.w : r.x, sy = r.y + 34, bend = left ? Math.min(ex - 12, sx + 26) : Math.max(ex + 12, sx - 26);
          const path = [[sx, sy], [bend, sy], [ex, ey]];
          const total = Math.hypot(bend - sx, 0) + Math.hypot(ex - bend, ey - sy);
          ctx.lineWidth = p.sel ? 2 : 1; ctx.strokeStyle = ink(rgb, p.sel ? 0.9 : 0.45);
          if (!p.earning) { ctx.setLineDash([3, 6]); }
          ctx.beginPath(); ctx.moveTo(sx, sy);
          for (let d = 0; d <= total * s3; d += 4) { const q = along(path, d); ctx.lineTo(q[0], q[1]); }
          ctx.stroke(); ctx.setLineDash([]);
          if (p.earning) {
            const dots = 2 + Math.round(p.share * 5);
            for (let d = 0; d < dots; d++) {
              const f = (t * 0.45 + d / dots) % 1, q = along(path, f * total * s3);
              const g = ctx.createRadialGradient(q[0], q[1], 0, q[0], q[1], 9);
              g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.3, ink(CY, 0.9)); g.addColorStop(1, ink(CY, 0));
              ctx.fillStyle = g; ctx.beginPath(); ctx.arc(q[0], q[1], 9, 0, TAU); ctx.fill();
            }
          } else {
            const pulse = (t * 0.6 + i * 0.5) % 1;
            ctx.fillStyle = ink(GO, 1); ctx.beginPath(); ctx.arc(ex, ey, 4, 0, TAU); ctx.fill();
            ctx.lineWidth = 1.5; ctx.strokeStyle = ink(GO, 0.8 * (1 - pulse)); arc(ex, ey, 4 + pulse * 14, 0, TAU);
          }
        });
      });
      // lock-on frame: flies from the brain to the picked card
      if (locked) {
        if (!lock.id) Object.assign(lock, { x: cx - R, y: cy - R, w: R * 2, h: R * 2, on: 0 });
        lock.id = locked.id;
        const e = 1 - Math.pow(0.0008, dt); for (const q of ['x', 'y', 'w', 'h']) lock[q] += (locked[q] - lock[q]) * e;
      } else lock.id = null;
      lock.on += ((locked ? 1 : 0) - lock.on) * Math.min(1, dt * 7);
      if (lock.on > 0.02 && s3 > 0) {
        const g = 5, x0 = lock.x - g, y0 = lock.y - g, x1 = lock.x + lock.w + g, y1 = lock.y + lock.h + g, l = 18;
        ctx.lineWidth = 2; ctx.strokeStyle = ink(CY, lock.on * s3); ctx.beginPath();
        [[x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]].forEach(([x, y, dx, dy]) => { ctx.moveTo(x + dx * l, y); ctx.lineTo(x, y); ctx.lineTo(x, y + dy * l); });
        ctx.stroke();
      }
    }
    const start = () => { if (!running) { running = true; last = performance.now(); raf = requestAnimationFrame(frame); } };
    start();
    return {
      start,
      restart() { born = 0; ring = 0; lock.id = null; for (const q in level) level[q] = 0; },
      stop() { running = false; cancelAnimationFrame(raf); },
    };
  };
})();
