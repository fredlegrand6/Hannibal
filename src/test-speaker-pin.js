// node src/test-speaker-pin.js
// Pin Hannibal's desk speaker (2 Dec 2026): his voice kept "recovering" onto
// the MacBook speakers Fred can't hear. Pinned = that speaker or nothing (on
// screen); "which speaker are you on?"; device changes carried on mid-sentence
// (voice helper side, tested on the Mac); gaps > 300 ms between sentences logged.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const VP = require('./voice-player');
const { createSpeakerPref, matchSpeaker, describe } = require('../electron/services/speaker-pin');
const { createVoiceIO } = require('../electron/services/voice-io');
const { createVoiceDropLog } = require('../electron/services/voice-drops');

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('✓', name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'spk-'));

// Fred's desk on 2 Dec 2026, as the voice helper reports it.
const DESK = [
  { uid: '4C2DCE73-0000-0000-2223-0103808C2878', name: 'Odyssey G95NC', transport: 'screen', default: false },
  { uid: 'AppleUSBAudioEngine:Generic:USB Audio:200901010001:2,3', name: 'Realtek USB2.0 Audio', transport: 'USB', default: false },
  { uid: 'BuiltInSpeakerDevice', name: 'MacBook Pro luidsprekers', transport: 'built-in', default: true },
];

// A fake voice helper process: records what the app sends, lets the test answer.
function fakeHelper() {
  const sent = [];
  let child = null, args = null;
  const spawnFn = (_bin, a) => {
    args = a;
    child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.stdin = { on() {}, write: (l) => { sent.push(JSON.parse(l)); } };
    child.kill = () => {};
    return child;
  };
  const say = (o) => child.stdout.emit('data', JSON.stringify(o) + '\n');
  return { spawnFn, say, sent, get args() { return args; } };
}
async function startIO({ pref, onResumed } = {}) {
  const h = fakeHelper(); const sent = [];
  const io = createVoiceIO({ send: (ch, d) => sent.push({ ch, d }), pref, onResumed, spawnFn: h.spawnFn, buildFn: async () => {}, platform: 'darwin' });
  await io.start();
  h.say({ ev: 'ready' });
  return { io, h, toPage: sent };
}

(async () => {
  // ── the choice is kept ──
  await t('pinned speaker is saved and read back; unpin removes it', () => {
    const file = path.join(tmp(), 'speaker.json');
    const p = createSpeakerPref({ file });
    assert.strictEqual(p.get(), null);
    p.set(DESK[1].uid, DESK[1].name);
    assert.deepStrictEqual({ ...createSpeakerPref({ file }).get(), at: null }, { uid: DESK[1].uid, name: 'Realtek USB2.0 Audio', at: null });
    p.set('', '');
    assert.strictEqual(p.get(), null);
  });

  // ── "use the … speaker" ──
  await t('the speaker Fred means: by name, by kind, "default" unpins, unclear asks', () => {
    assert.strictEqual(matchSpeaker(DESK, 'Realtek').device.name, 'Realtek USB2.0 Audio');
    assert.strictEqual(matchSpeaker(DESK, 'the desk speakers').device.name, 'Realtek USB2.0 Audio');
    assert.strictEqual(matchSpeaker(DESK, 'my monitor').device.name, 'Odyssey G95NC');
    assert.strictEqual(matchSpeaker(DESK, 'het scherm').device.name, 'Odyssey G95NC');
    assert.strictEqual(matchSpeaker(DESK, 'the MacBook').device.name, 'MacBook Pro luidsprekers');
    assert.strictEqual(matchSpeaker(DESK, 'Odyssey G95NC').device.uid, DESK[0].uid);
    assert.ok(matchSpeaker(DESK, 'default').follow);
    assert.ok(matchSpeaker(DESK, 'follow the Mac').follow);
    const none = matchSpeaker(DESK, 'AirPods');
    assert.ok(!none.device && none.options.length === 3);
  });

  // ── "Hannibal, which speaker are you on?" ──
  await t('"which speaker are you on?" answers in plain words for pinned / gone / not pinned', () => {
    const base = { helper: true, macDefault: 'MacBook Pro luidsprekers', outputs: DESK };
    const a = describe({ ...base, pinned: DESK[1].uid, pinnedName: 'Realtek USB2.0 Audio', pinnedPresent: true });
    assert.match(a.summary, /^I'm on Realtek USB2.0 Audio\. It's pinned.*the Mac itself is on MacBook Pro luidsprekers/);
    const b = describe({ ...base, outputs: DESK.slice(0, 1), pinned: DESK[1].uid, pinnedName: 'Realtek USB2.0 Audio', pinnedPresent: false });
    assert.match(b.summary, /Realtek USB2.0 Audio, is not connected, so I'm showing my words on screen/);
    const c = describe({ ...base, pinned: '' });
    assert.match(c.summary, /^I'm on MacBook Pro luidsprekers: no speaker is pinned/);
    assert.match(c.summary, /Speakers I can see: Odyssey G95NC, Realtek USB2.0 Audio, MacBook Pro luidsprekers\./);
    assert.match(describe({ helper: false, macDefault: 'X' }).summary, /helper is not running/);
  });

  await t('voice.speaker and voice.pinSpeaker are tools Claude can use', () => {
    const catalog = require('../electron/services/agent/catalog');
    assert.strictEqual(catalog.getTool('voice.speaker').via.channel, 'voice:speaker');
    const pin = catalog.getTool('voice.pinSpeaker');
    assert.strictEqual(pin.via.channel, 'voice:pin-speaker');
    assert.strictEqual(pin.confirm, false);
    assert.deepStrictEqual(pin.params.map((p) => p.name), ['name']);
  });

  // ── the main side of the voice helper ──
  await t('the helper starts on the pinned speaker, and a new pin is saved and sent to it', async () => {
    const pref = createSpeakerPref({ file: path.join(tmp(), 'speaker.json') });
    pref.set(DESK[1].uid, DESK[1].name);
    const { io, h, toPage } = await startIO({ pref });
    assert.deepStrictEqual(h.args, ['--pin', DESK[1].uid, 'Realtek USB2.0 Audio']);
    const r = io.pin(DESK[0].uid, 'Odyssey G95NC');
    assert.strictEqual(pref.get().uid, DESK[0].uid);
    assert.deepStrictEqual(h.sent.pop(), { cmd: 'pin', uid: DESK[0].uid, name: 'Odyssey G95NC' });
    assert.strictEqual(r.pinnedName, 'Odyssey G95NC');
    assert.ok(toPage.find((m) => m.ch === 'vio:speakers'));
    io.pin('', '');
    assert.strictEqual(pref.get(), null);
    assert.deepStrictEqual(h.sent.pop(), { cmd: 'pin', uid: '', name: '' });
  });

  await t('speakers coming and going reach the page; the pinned one missing is flagged', async () => {
    const pref = createSpeakerPref({ file: path.join(tmp(), 'speaker.json') });
    pref.set(DESK[1].uid, DESK[1].name);
    const { io, h, toPage } = await startIO({ pref });
    h.say({ ev: 'outputs', pinned: DESK[1].uid, pinnedName: 'Realtek USB2.0 Audio', pinnedPresent: true, macDefault: 'MacBook Pro luidsprekers', outputs: DESK });
    assert.strictEqual(io.status().pinnedPresent, true);
    h.say({ ev: 'outputs', pinned: DESK[1].uid, pinnedName: 'Realtek USB2.0 Audio', pinnedPresent: false, macDefault: 'MacBook Pro luidsprekers', outputs: [DESK[0], DESK[2]] });
    const last = toPage.filter((m) => m.ch === 'vio:speakers').pop().d;
    assert.strictEqual(last.pinnedPresent, false);
    assert.strictEqual(last.pinnedName, 'Realtek USB2.0 Audio');
    assert.strictEqual(last.outputs.length, 2);
  });

  await t('a sentence for a pinned speaker that is gone comes back "missing" (no other speaker)', async () => {
    const pref = createSpeakerPref({ file: path.join(tmp(), 'speaker.json') });
    pref.set(DESK[1].uid, DESK[1].name);
    const { io, h } = await startIO({ pref });
    const handlers = {};
    io.register({ handle: (ch, f) => { handlers[ch] = f; } });
    const p = handlers['vio:play'](null, new Uint8Array([1, 2, 3]), 500);
    await sleep(5);
    const play = h.sent.find((c) => c.cmd === 'play');
    h.say({ ev: 'done', id: play.id, error: 'pinned speaker missing: Realtek USB2.0 Audio', missing: true });
    const r = await p;
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.missing, true);
  });

  await t('a device change the helper rode out is logged as "carried on", not as a lost sentence', async () => {
    const got = [];
    const { h } = await startIO({ onResumed: (j) => got.push(j) });
    h.say({ ev: 'reconfigured', why: 'audio device changed', playedS: 1.4 });
    h.say({ ev: 'resumed', at: 1.15, device: 'Realtek USB2.0 Audio' });
    assert.deepStrictEqual(got, [{ ev: 'resumed', at: 1.15, device: 'Realtek USB2.0 Audio' }]);
  });

  // ── the page side (src/voice-player.js) ──
  const ctx = () => ({
    state: 'running', destination: {}, sinks: [], t0: Date.now(),
    get currentTime() { return (Date.now() - this.t0) / 1000; },
    resume() { return Promise.resolve(); }, close() { this.state = 'closed'; return Promise.resolve(); },
    setSinkId(id) { this.sinks.push(id); return Promise.resolve(); },
    decodeAudioData() { return Promise.resolve({ duration: 0.03 }); },
    createBufferSource() { const s = { connect() {}, disconnect() {}, start() { setTimeout(() => s.onended && s.onended(), 20); }, stop() {} }; return s; },
  });
  const devices = (labels) => ({
    labels, addEventListener() {},
    enumerateDevices: async function () { return [{ kind: 'audiooutput', deviceId: 'default', label: `Default - ${this.labels[0]}` }, ...this.labels.map((l, i) => ({ kind: 'audiooutput', deviceId: `dev${i}`, label: l }))]; },
  });

  await t('page voice: pointed at the pinned speaker (setSinkId), never at the Mac default', async () => {
    const made = [];
    const out = VP.createAudioOut({ makeContext: () => { const c = ctx(); made.push(c); return c; }, mediaDevices: devices(['MacBook Pro luidsprekers (Built-in)', 'Realtek USB2.0 Audio (2b12:0001)']), sinkName: () => 'Realtek USB2.0 Audio' });
    await out.refreshDevice();
    await out.ensure();
    assert.deepStrictEqual(made[0].sinks, ['dev1']);
    assert.strictEqual(out.canReach('Realtek USB2.0 Audio'), true);
    assert.strictEqual(out.canReach('Odyssey G95NC'), false);
    assert.strictEqual(out.canReach(''), true);
    assert.match(out.device(), /^Realtek/);
  });

  await t('page voice: if the Mac refuses the pinned speaker (setSinkId fails or is missing), the page does not play', async () => {
    const labels = ['MacBook Pro luidsprekers (Built-in)', 'Realtek USB2.0 Audio (2b12:0001)'];
    const refusing = () => { const c = ctx(); c.setSinkId = () => Promise.reject(new Error('NotFoundError')); return c; };
    const out = VP.createAudioOut({ makeContext: refusing, mediaDevices: devices(labels), sinkName: () => 'Realtek USB2.0 Audio', log: () => {} });
    await out.refreshDevice();
    assert.strictEqual(out.canReach('Realtek USB2.0 Audio'), true);    // listed, not tried yet
    await out.ensure();
    assert.strictEqual(out.sinkState, 'failed');
    assert.strictEqual(out.canReach('Realtek USB2.0 Audio'), false);
    const old = () => { const c = ctx(); delete c.setSinkId; return c; };
    const out2 = VP.createAudioOut({ makeContext: old, mediaDevices: devices(labels), sinkName: () => 'Realtek USB2.0 Audio' });
    await out2.refreshDevice(); await out2.ensure();
    assert.strictEqual(out2.canReach('Realtek USB2.0 Audio'), false);
    // the speaker re-checks after preparing the output: on screen, never played
    const shown = []; let played = 0;
    const sp = VP.createSpeaker({ tts: async () => new Uint8Array([1]), decode: async () => ({ duration: 0.02 }),
      prepare: () => out.ensure(), playPage: () => { played++; return { promise: Promise.resolve({ ok: true }), stop() {} }; },
      pageAllowed: () => out.canReach('Realtek USB2.0 Audio'), onMissing: (text) => shown.push(text), ttsMs: 150, decodeMs: 100 });
    out.markDirty('test');   // a fresh output: the sink is tried again, and refused again
    assert.deepStrictEqual(await sp.speak('Hello.'), { missing: true });
    assert.strictEqual(played, 0);
    assert.deepStrictEqual(shown, ['Hello.']);
  });

  function speakerRig({ playVio, pageAllowed }) {
    const shown = [], drops = []; let pagePlays = 0;
    const sp = VP.createSpeaker({
      tts: async () => new Uint8Array([1, 2, 3]), decode: async () => ({ duration: 0.02 }),
      playVio, useVio: () => !!playVio, prepare: async () => ctx(),
      playPage: (buf, c) => { pagePlays++; return VP.playBuffer(c, buf, { startMs: 80, tickMs: 10, limitMs: 200 }); },
      onDrop: (d) => drops.push(d), pageAllowed, onMissing: (text, why) => shown.push({ text, why }), ttsMs: 150, decodeMs: 100,
    });
    return { sp, shown, drops, get pagePlays() { return pagePlays; } };
  }

  await t('pinned speaker gone: the sentence goes on screen, not to the MacBook speakers', async () => {
    const r = speakerRig({ playVio: async () => ({ ok: false, error: 'pinned speaker missing: Realtek USB2.0 Audio', missing: true }), pageAllowed: () => true });
    assert.deepStrictEqual(await r.sp.speak('Your meeting is at three.'), { missing: true });
    assert.strictEqual(r.pagePlays, 0);
    assert.deepStrictEqual(r.shown, [{ text: 'Your meeting is at three.', why: 'pinned speaker missing: Realtek USB2.0 Audio' }]);
  });

  await t('helper fails while pinned and the page cannot reach that speaker: on screen, logged as skipped', async () => {
    const r = speakerRig({ playVio: async () => ({ ok: false, error: 'no sound started within 4000 ms' }), pageAllowed: () => false });
    assert.deepStrictEqual(await r.sp.speak('Hello.'), { missing: true });
    assert.strictEqual(r.pagePlays, 0);
    assert.strictEqual(r.drops[0].recovered, false);
    assert.strictEqual(r.shown.length, 1);
    // not pinned (page allowed): the page still plays it, as before
    const r2 = speakerRig({ playVio: async () => ({ ok: false, error: 'no sound started within 4000 ms' }), pageAllowed: () => true });
    assert.strictEqual((await r2.sp.speak('Hello.')).path, 'page');
  });

  await t('a missing speaker is not retried (the helper is fine; a retry would only add delay)', async () => {
    let calls = 0;
    const r = speakerRig({ playVio: async () => { calls++; return { ok: false, error: 'pinned speaker missing: X', missing: true, retryable: true }; }, pageAllowed: () => true });
    await r.sp.speak('x');
    assert.strictEqual(calls, 1);
  });

  // ── smooth speech: gaps between sentences ──
  await t('a gap over 300 ms between two queued sentences is reported; a short one is not', async () => {
    let clock = 1000;
    const timers = { now: () => clock, setTimeout: (f, ms) => setTimeout(f, 0), clearTimeout: () => {}, setInterval, clearInterval };
    const items = [{ text: 'one', queuedAt: 1000 }, { text: 'two', queuedAt: 1000 }, { text: 'three', queuedAt: 1000 }];
    const waits = { one: 0, two: 120, three: 900 };   // how long each sentence took to start after the last ended
    const gaps = [];
    const res = await VP.runQueue({ next: () => items.shift(), more: () => false, timers, onGap: (g) => gaps.push(g),
      speak: async (it) => { clock += waits[it.text]; const startedAt = clock; clock += 2000; return { ok: true, path: 'helper', startedAt }; } });
    assert.deepStrictEqual(res, { played: 3, dropped: 0, gaps: 1 });
    assert.strictEqual(gaps.length, 1);
    assert.strictEqual(gaps[0].gapMs, 900);
    assert.strictEqual(gaps[0].text, 'three');
  });

  await t('no gap is blamed on the voice when the next sentence simply was not written yet', async () => {
    let clock = 0;
    const timers = { now: () => clock, setTimeout: (f) => setTimeout(f, 0), clearTimeout: () => {}, setInterval, clearInterval };
    const items = [{ text: 'one', queuedAt: 0 }, { text: 'two', queuedAt: 3000 }];   // Claude was still writing "two"
    const gaps = [];
    await VP.runQueue({ next: () => items.shift(), more: () => false, timers, onGap: (g) => gaps.push(g),
      speak: async (it) => { if (it.text === 'two') clock = 3100; const startedAt = clock; clock += 1000; return { ok: true, startedAt }; } });
    assert.deepStrictEqual(gaps, []);
  });

  await t('voice.dropouts reports gaps apart from dropouts', () => {
    const log = createVoiceDropLog({ file: path.join(tmp(), 'voice-dropouts.log'), log: () => {} });
    log.record({ stage: 'gap', error: '900 ms of silence before this sentence', gapMs: 900, recovered: true, text: 'three' });
    log.record({ stage: 'gap', error: '1400 ms of silence', gapMs: 1400, recovered: true });
    log.record({ stage: 'play', error: 'audio device changed — carried on at 1.2 s', device: 'Realtek USB2.0 Audio', recovered: true, path: 'helper' });
    const r = log.list();
    assert.strictEqual(r.count, 1);
    assert.strictEqual(r.gaps, 2);
    assert.strictEqual(r.gaps_list[0].gapMs, 900);
    assert.match(r.summary, /^1 voice dropout today \(1 at play\); 1 fixed themselves, 0 sentences were skipped\. 2 silent gaps between sentences \(longest 1\.4 s\)\.$/);
  });

  console.log(`\n${n} speaker tests passed`);
})().catch((e) => { console.error('✗', e); process.exit(1); });
