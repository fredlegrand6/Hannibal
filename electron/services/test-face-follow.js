// TEST — follow-me controller (faces in, gimbal speeds out). Offline.
// Run: node electron/services/test-face-follow.js
'use strict';
const assert = require('assert');
const { createFollowController } = require('./face-follow');

let n = 0;
const t = (name, fn) => { try { fn(); n++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}\n${e.stack}`); process.exitCode = 1; } };
const face = (cx, cy, s = 0.16) => ({ x: cx - s / 2, y: cy - s / 2, w: s, h: s });
const opts = { smooth: 1 };

t('centred face: no movement', () => {
  const c = createFollowController(opts);
  assert.deepStrictEqual(c.step([face(0.5, 0.38)]), []);
});

t('face on the right: turn right; face low: tilt down', () => {
  const c = createFollowController(opts);
  const out = c.step([face(0.8, 0.7)]);
  assert.deepStrictEqual(out.map((o) => o.dir), ['right', 'down']);
  assert.ok(out.every((o) => o.speed > 0));
});

t('slows down near the target, stops inside it (hysteresis)', () => {
  const c = createFollowController(opts);
  c.step([face(0.8, 0.38)]);
  const slower = c.step([face(0.58, 0.38)]);
  assert.strictEqual(slower.length, 1, 'still outside the stop band: keeps going, slower');
  assert.ok(slower[0].dir === 'right' && slower[0].speed > 0);
  assert.deepStrictEqual(c.step([face(0.53, 0.38)]), [{ dir: 'right', speed: 0 }]);
});

t('switching sides stops the old direction first', () => {
  const c = createFollowController(opts);
  c.step([face(0.8, 0.38)]);
  const out = c.step([face(0.2, 0.38)]);
  assert.deepStrictEqual(out[0], { dir: 'right', speed: 0 });
  assert.strictEqual(out[1].dir, 'left');
});

t('speed is capped', () => {
  const c = createFollowController({ ...opts, maxSpeed: 20 });
  assert.ok(c.step([face(1, 0.38)]).every((o) => o.speed <= 20));
});

t('face lost mid-picture: keeps going briefly, then stops everything', () => {
  const c = createFollowController(opts);
  c.step([face(0.75, 0.7)], 1000);
  assert.deepStrictEqual(c.step([], 1300), []);
  const out = c.step([], 2000);
  assert.deepStrictEqual(out.map((o) => o.speed), [0, 0]);
  assert.deepStrictEqual(c.step([], 3000), []);
});

t('follows the biggest (closest) face', () => {
  const c = createFollowController(opts);
  const out = c.step([face(0.1, 0.38, 0.05), face(0.85, 0.38, 0.3)]);
  assert.strictEqual(out[0].dir, 'right');
});

t('halt zeroes whatever is moving', () => {
  const c = createFollowController(opts);
  c.step([face(0.9, 0.9)]);
  assert.deepStrictEqual(c.halt().map((o) => o.speed), [0, 0]);
  assert.deepStrictEqual(c.halt(), []);
});

t('standing up: no face but a body high in frame → tilt up toward the head', () => {
  const c = createFollowController(opts);
  const out = c.step([], 1000, [{ x: 0.35, y: 0.0, w: 0.3, h: 0.9 }]);
  assert.deepStrictEqual(out.map((o) => o.dir), ['up']);
});

t('left over the top edge: keeps turning to search, then gives up', () => {
  const c = createFollowController(opts);
  c.step([face(0.5, 0.08)], 1000);           // at the top edge, tilting up
  assert.deepStrictEqual(c.step([], 2200), [], 'still searching after 1.2s');
  assert.deepStrictEqual(c.step([], 3600).map((o) => o.speed), [0]);
});

console.log(`\n${n} passed`);

// Fell back to the MacBook camera at start-up (the OBSBOT was slow to show up):
// once the OBSBOT is listed, the face finder is reopened on it (21 Dec).
(async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createFaceFollow } = require('./face-follow');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  const dir = path.join(root, 'native', 'face-follow'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'FaceFollow.swift'), '');
  const flag = path.join(root, 'obsbot-there');
  const bin = path.join(dir, 'face-follow');
  fs.writeFileSync(bin, `#!/bin/sh\nif [ -f "${flag}" ]; then echo "camera: OBSBOT Tiny 3 StreamCamera" >&2; else echo "camera: Camera MacBook Pro" >&2; fi\nwhile true; do echo '{"faces":[],"bodies":[]}'; sleep 0.05; done\n`);
  fs.chmodSync(bin, 0o755);
  const logs = [];
  let listed = ['Camera MacBook Pro'];
  const ff = createFaceFollow({ oscMessage: () => Buffer.alloc(0), root, log: (...a) => logs.push(a.join(' ')),
    listCameras: async () => listed, recheckMs: 200, stallMs: 60000 });
  await ff.start();
  await new Promise((r) => setTimeout(r, 500));
  assert.strictEqual(ff.camera(), 'Camera MacBook Pro');
  assert.ok(logs.some((l) => /no OBSBOT yet/.test(l)), 'says it is on a fallback');
  listed = ['Camera MacBook Pro', 'OBSBOT Tiny 3 StreamCamera']; fs.writeFileSync(flag, '');
  await new Promise((r) => setTimeout(r, 6000));   // re-check + 5 s restart
  assert.strictEqual(ff.camera(), 'OBSBOT Tiny 3 StreamCamera');
  ff.stop();
  console.log('  ✓ moves back to the OBSBOT once it shows up');
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(`  ✗ moves back to the OBSBOT\n${e.stack}`); process.exitCode = 1; process.exit(1); });
