// node electron/services/test-face-sight.js
'use strict';
const assert = require('assert');
const { createSight } = require('./face-sight');
let n = 0;
const t = (name, fn) => { try { fn(); n++; console.log('  ✓', name); } catch (e) { process.exitCode = 1; console.log('  ✗', name); console.log(e); } };

const face = (m, d, w = 0.2) => ({ x: 0.4, y: 0.3, w, h: w, m, ...(d != null ? { d } : {}) });

t('state: people now, null when the camera went quiet', () => {
  const s = createSight();
  s.see({ t: 100, faces: [face(0.02)], bodies: [{}] }, 100000);
  assert.strictEqual(s.state(100500).count, 1);
  assert.strictEqual(s.state(104000), null);
});

t('mouth of the BIGGEST face, in a time window', () => {
  const s = createSight();
  const ms = [0.02, 0.08, 0.03, 0.09, 0.04, 0.02];
  ms.forEach((m, i) => s.see({ t: 100 + i * 0.17, faces: [face(m, null, 0.25), face(0.02, null, 0.05)] }));
  assert.strictEqual(s.mouth(100000, 101500).moving, true);
  const q = createSight();
  ms.forEach((_, i) => q.see({ t: 100 + i * 0.17, faces: [face(0.02, null, 0.25), face(0.02 + (i % 2) * 0.08, null, 0.05)] }));
  assert.strictEqual(q.mouth(100000, 101500).moving, false, 'the small face (TV) talking does not count');
});

t('face prints: match / clear mismatch / borderline / stale / not learned', () => {
  const s = createSight();
  s.see({ t: 100, faces: [face(0.02, 0.3)], fp: { n: 8, thr: 0.5 } });
  assert.strictEqual(s.fredFace(100200).fred, true);
  s.see({ t: 101, faces: [face(0.02, 0.7)], fp: { n: 8, thr: 0.5 } });
  assert.strictEqual(s.fredFace(101200).fred, null, 'borderline is not held against him');
  s.see({ t: 102, faces: [face(0.02, 1.2)], fp: { n: 8, thr: 0.5 } });
  assert.strictEqual(s.fredFace(102200).fred, false);
  assert.strictEqual(s.fredFace(108000).fred, null, 'older than 5 s');
  const u = createSight();
  u.see({ t: 100, faces: [face(0.02, 0.3)] });
  assert.strictEqual(u.fredFace(100200).fred, null, 'face not learned');
});

t('keeps only the last 15 s', () => {
  const s = createSight();
  for (let i = 0; i < 200; i++) s.see({ t: 100 + i * 0.17, faces: [face(0.02)] });
  assert.ok(s.state((100 + 199 * 0.17) * 1000).mouth.length <= 60);
});

console.log(`${n} passed${process.exitCode ? ', some FAILED' : ''}`);
