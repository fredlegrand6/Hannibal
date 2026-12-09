// node src/test-gate-mic.js
// "book it?" (9 Dec 2026): the yes/no gate opened its own mic while Apple's echo
// cancelling still held the Mac's mic, so Fred's first answer was recorded as
// silence. The gate now waits until the voice helper has handed the mic back.
const assert = require('assert');
const { EventEmitter } = require('events');
const { createVoiceIO } = require('../electron/services/voice-io');

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('✓', name); };

function fake() {
  const sent = []; let child = null;
  const spawnFn = () => {
    child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.stdin = { on() {}, write: (l) => sent.push(JSON.parse(l)) }; child.kill = () => {};
    return child;
  };
  return { spawnFn, sent, say: (o) => child.stdout.emit('data', JSON.stringify(o) + '\n') };
}
async function io() {
  const h = fake();
  const v = createVoiceIO({ spawnFn: h.spawnFn, buildFn: async () => {}, platform: 'darwin' });
  await v.start(); h.say({ ev: 'ready' });
  return { v, h };
}

(async () => {
  await t('engine off already: no wait, no release sent', async () => {
    const { v, h } = await io();
    assert.strictEqual(await v.releaseAndWait(1000), true);
    assert.ok(!h.sent.some((c) => c.cmd === 'release'));
  });
  await t('engine on: sends release and waits for "mic handed back"', async () => {
    const { v, h } = await io();
    h.say({ ev: 'engine', on: true });
    let done = false;
    const p = v.releaseAndWait(2000).then((ok) => { done = true; return ok; });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(h.sent.some((c) => c.cmd === 'release'));
    assert.strictEqual(done, false, 'still waiting while the engine holds the mic');
    h.say({ ev: 'engine', on: false });
    assert.strictEqual(await p, true);
    assert.strictEqual(v.engineOn, false);
  });
  await t('helper never answers: gives up after the time limit', async () => {
    const { v, h } = await io();
    h.say({ ev: 'engine', on: true });
    const t0 = Date.now();
    assert.strictEqual(await v.releaseAndWait(200), false);
    assert.ok(Date.now() - t0 >= 190);
  });
  console.log(`\n${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
