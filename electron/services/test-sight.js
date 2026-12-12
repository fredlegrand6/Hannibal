// node electron/services/test-sight.js — constant sight: describe → diary → moments → attention → judge.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('./sight');

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`  ok  ${name}`); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sight-'));
const MIN = 60000;
const T0 = new Date(2026, 11, 12, 10, 0, 0).getTime();   // a Saturday, 10:00 local

const look = (o = {}) => JSON.stringify({ people: 1, activity: 'computer', posture: 'leaning in', expression: 'focused', holding: '', objects: [], change: '', summary: 'The person is typing at the computer.', ...o });

(async () => {
  await t('parseScene: cleans the model JSON, nothing visible = away', async () => {
    const s = S.parseScene(look({ holding: 'nothing', activity: 'Computer' }));
    assert.strictEqual(s.activity, 'computer'); assert.strictEqual(s.holding, ''); assert.strictEqual(s.people, 1);
    const a = S.parseScene('```json\n{"people":0,"activity":"computer"}\n```');
    assert.strictEqual(a.activity, 'away');
    assert.strictEqual(S.parseScene('garbage').activity, 'away');
    assert.strictEqual(S.parseScene(look({ activity: 'dancing' })).activity, 'other');
    assert.deepStrictEqual(S.parseScene(look({ objects: ['a decorative box', 'a lamp', 'coffee mug', 'ornate wooden box', 'parcel'] })).objects, ['coffee mug', 'parcel']);
  });

  await t('fuse: face finder + zone + keyboard decide who and how focused', async () => {
    const sc = S.parseScene(look());
    assert.strictEqual(S.fuse(sc, { people: { count: 1, fred: true }, idleS: 3 }).focus, 'working');
    assert.strictEqual(S.fuse(sc, { people: { count: 1, fred: true }, zone: { zone: true, why: 'deep in Cursor' } }).focus, 'deep');
    assert.strictEqual(S.fuse(sc, { zone: { zone: true, why: 'on a call' } }).focus, 'call');
    const two = S.fuse(sc, { people: { count: 2, fred: true } });
    assert.strictEqual(two.focus, 'with someone'); assert.match(two.who, /Fred and someone else/);
    assert.strictEqual(S.fuse(S.parseScene(look({ posture: 'leaning back' })), { idleS: 200 }).focus, 'relaxed');
    assert.strictEqual(S.fuse(S.parseScene(look({ people: 0 })), {}).focus, 'away');
    assert.match(S.fuse(sc, {}).who, /probably/);
  });

  await t('diary: same state extends one entry, a change starts a new one, saved and read back', async () => {
    const dir = tmp(); let clock = T0;
    const tl = S.createTimeline({ dir, now: () => clock, writeEveryMs: 0 });
    const f = (o, at) => S.fuse(S.parseScene(look(o)), { people: { count: o.people === 0 ? 0 : 1, fred: true }, idleS: 2, at });
    assert.strictEqual(tl.add(f({}, clock)).isNew, true);
    clock += MIN; assert.strictEqual(tl.add(f({}, clock)).isNew, false);
    clock += MIN; assert.strictEqual(tl.add(f({ holding: 'a cardboard box', objects: ['cardboard box'] }, clock)).isNew, true);
    clock += 10 * MIN; assert.strictEqual(tl.add(f({ people: 0, activity: 'away' }, clock)).isNew, true);
    assert.strictEqual(tl.entries().length, 3);
    tl.flush();
    const again = S.createTimeline({ dir, now: () => clock });
    assert.strictEqual(again.entries().length, 3);
    assert.match(S.describeEntry(again.entries()[0]), /^10:00-10:01 Fred, at the computer/);
    // "where did I leave the box?"
    const hits = again.search('the box');
    assert.ok(hits.length >= 1); assert.match(hits[0].holding, /box/);
    // "what was I doing at 10:02?"
    assert.match(again.at(T0 + 2 * MIN).entry.holding, /box/);
  });

  await t('diary: sittingSince counts from when he sat down, a short absence does not break it', async () => {
    const dir = tmp(); let clock = T0;
    const tl = S.createTimeline({ dir, now: () => clock, writeEveryMs: 1e9 });
    const at = (o) => tl.add(S.fuse(S.parseScene(look(o)), { idleS: 2, at: clock }));
    at({ people: 0 }); clock += 20 * MIN;           // away (a real break, 20 min)
    at({ people: 0 });
    clock += MIN; at({});                            // sits down 10:21
    const sat = clock;
    for (let k = 0; k < 20; k++) { clock += 3 * MIN; at({}); }   // a look every few minutes
    at({ holding: 'coffee' });
    clock += MIN; at({ people: 0 }); clock += MIN;   // 1 minute away: not a break
    at({});
    assert.strictEqual(tl.sittingSince(clock), sat);
    // no looks for 3 hours (presence off): not "3 hours without a break"
    clock += 180 * MIN; at({ holding: 'a pen' });
    assert.strictEqual(tl.sittingSince(clock), clock);
  });

  await t('moments: someone comes in, picks something up, a pause, tired, long sitting, late', async () => {
    const base = S.fuse(S.parseScene(look()), { people: { count: 1, fred: true }, idleS: 2, at: T0 });
    const keys = (prev, cur, o = {}) => S.detectMoments(prev, cur, { now: T0, ...o }).map((m) => m.key);
    assert.deepStrictEqual(keys(base, S.fuse(S.parseScene(look()), { people: { count: 2, fred: true }, at: T0 })), ['someone-new']);
    assert.ok(keys(base, S.fuse(S.parseScene(look({ holding: 'a cardboard box' })), { idleS: 2, at: T0 }))[0].startsWith('holding:'));
    assert.ok(keys(base, S.fuse(S.parseScene(look({ posture: 'leaning back', activity: 'relaxing' })), { idleS: 200, at: T0 })).includes('pause'));
    assert.ok(keys(base, S.fuse(S.parseScene(look({ expression: 'yawning' })), { idleS: 2, at: T0 }))[0].startsWith('mood:'));
    assert.ok(keys(null, base, { sittingSince: T0 - 120 * MIN })[0].startsWith('sitting:'));
    assert.deepStrictEqual(keys(null, base, { sittingSince: T0 - 30 * MIN }), []);
    const late = new Date(2026, 11, 12, 23, 30).getTime();
    assert.ok(S.detectMoments(null, base, { now: late }).some((m) => m.key.startsWith('late:')));
    assert.deepStrictEqual(S.detectMoments(base, S.fuse(S.parseScene(look({ people: 0 })), {}), { now: T0 }), [], 'nobody there: nothing');
  });

  await t('attention: never in deep work / on a call / with someone; budget; cooldown; calm moment = a chance', async () => {
    let clock = T0;
    const a = S.createAttention({ file: path.join(tmp(), 'a.json'), now: () => clock, env: {} });
    const cur = (focus) => ({ present: true, focus });
    const m = [{ kind: 'wellbeing', key: 'sitting:1', what: 'long sitting', importance: 0.6 }];
    assert.strictEqual(a.gate(m, cur('deep')).go, false);
    assert.strictEqual(a.gate(m, cur('call')).go, false);
    assert.strictEqual(a.gate(m, cur('with someone')).go, false);
    assert.strictEqual(a.gate(m, cur('relaxed'), { muted: true }).go, false);
    const g = a.gate(m, cur('relaxed'));
    assert.strictEqual(g.go, true); a.judged(g.moment);
    assert.strictEqual(a.gate(m, cur('relaxed')).go, false, 'same moment never twice');
    clock += 60000;
    assert.match(a.gate([{ kind: 'moment', key: 'x', what: 'x', importance: 0.6 }], cur('relaxed')).why, /judged a moment ago/);
    // nothing happening, calm, 25 min later → a chance to connect something
    clock += 30 * MIN;
    const c = a.gate([], cur('resting'));
    assert.strictEqual(c.go, true); assert.strictEqual(c.moment.kind, 'context');
    // a context line was just said: no calm-moment chance until its cooldown ends
    const k = S.createAttention({ file: path.join(tmp(), 'k.json'), now: () => clock, env: {} });
    k.spoke('context');
    clock += 10 * MIN;
    assert.strictEqual(k.gate([], cur('resting')).go, false);
    clock += 11 * MIN;
    assert.strictEqual(k.gate([], cur('resting')).go, true);
    // budget: 6 an hour
    for (let i = 0; i < 6; i++) { a.judged({ key: `k${i}` }); }
    clock += 4 * MIN;
    assert.match(a.gate([{ kind: 'wellbeing', key: 'new', what: 'y', importance: 0.9 }], cur('relaxed')).why, /budget/);
    // outside hours
    const night = S.createAttention({ file: path.join(tmp(), 'n.json'), now: () => new Date(2026, 11, 12, 3, 0).getTime(), env: {} });
    assert.strictEqual(night.gate(m, cur('relaxed')).why, 'outside hours');
  });

  await t('learning: "not now" lowers a kind, "good catch" raises it, two no\'s = quieter today; the dial', async () => {
    let clock = T0;
    const file = path.join(tmp(), 'a.json');
    const a = S.createAttention({ file, now: () => clock, env: {} });
    const log = console.log; console.log = () => {};
    try {
      a.feedback('moment', -1); const w1 = a.taste().weights.moment;
      assert.ok(w1 < 0.7);
      a.feedback('context', 1); assert.ok(a.taste().weights.context > 1);
      a.feedback('moment', -1);
      assert.ok(a.dial() < 1, 'two hard no\'s in half an hour → quieter today');
    } finally { console.log = log; }
    // persisted
    assert.ok(S.createAttention({ file, now: () => clock, env: {} }).taste().weights.moment < 0.7);
    // dial: today only
    assert.strictEqual(a.setDial('more').level, 1.6);
    assert.strictEqual(a.dial(), 1.6);
    clock += 24 * 60 * MIN;
    assert.strictEqual(a.dial(), 1, 'back to normal tomorrow');
    a.setDial('silent', 'always');
    assert.strictEqual(a.gate([{ kind: 'wellbeing', key: 'z', what: 'z', importance: 1 }], { present: true, focus: 'relaxed' }).why, 'dial at silent');
    assert.strictEqual(a.setDial('loud').ok, false);
    // a waved-off kind falls under the bar
    const b = S.createAttention({ file: path.join(tmp(), 'b.json'), now: () => T0, env: {} });
    console.log = () => {}; try { for (let i = 0; i < 4; i++) b.feedback('mood', -1); } finally { console.log = log; }
    assert.match(b.gate([{ kind: 'mood', key: 'smile', what: 'he smiles', importance: 0.25 }], { present: true, focus: 'relaxed' }).why, /not worth it/);
    assert.deepStrictEqual(b.taste().disliked, ['mood']);
    assert.strictEqual(a.prefer("don't comment when I'm eating").prefs.length, 1);
    assert.strictEqual(a.prefer("don't comment when I'm eating", true).prefs.length, 0);
  });

  await t('classifyFeedback: his words right after a remark (EN/NL/FR/ES)', async () => {
    assert.strictEqual(S.classifyFeedback('not now'), -1);
    assert.strictEqual(S.classifyFeedback('niet nu Hannibal'), -1);
    assert.strictEqual(S.classifyFeedback('Laat maar.'), -1);
    assert.strictEqual(S.classifyFeedback('good catch'), 1);
    assert.strictEqual(S.classifyFeedback('goed gezien, dank je'), 1);
    assert.strictEqual(S.classifyFeedback('bien vu'), 1);
    assert.strictEqual(S.classifyFeedback('yeah I should take a break, what time is my next call?'), 0.5);
    assert.strictEqual(S.classifyFeedback(''), null);
  });

  await t('judge: the prompt carries scene, diary, calendar, taste; the answer is checked', async () => {
    const cur = S.fuse(S.parseScene(look({ posture: 'leaning back', activity: 'relaxing', holding: 'coffee' })), { people: { count: 1, fred: true }, idleS: 200, at: T0 });
    const p = S.judgePrompt({ cur, moment: { kind: 'context', what: 'he just stopped working (a natural pause)' },
      timeline: [{ at: T0 - 40 * MIN, until: T0 - 2 * MIN, present: true, who: 'Fred', activity: 'computer', focus: 'deep', objects: [] }],
      events: [{ ts: T0 + 45 * MIN, title: 'HTS call' }, { ts: T0 + 9 * 60 * MIN, title: 'far away' }],
      threads: [{ title: 'Revalis Housing launch' }], recentRemarks: [{ text: 'Coffee time?' }],
      taste: { liked: ['context'], disliked: ['mood'], prefs: ['no comments while eating'], dial: 0.5 }, now: T0 });
    assert.match(p, /10:45 HTS call/); assert.doesNotMatch(p, /far away/);
    assert.match(p, /holding coffee/); assert.match(p, /Revalis Housing launch/); assert.match(p, /Coffee time\?/);
    assert.match(p, /welcomes context/); assert.match(p, /waves off mood/); assert.match(p, /quieter today/); assert.match(p, /no comments while eating/);
    assert.deepStrictEqual(S.parseJudge('{"say":"","kind":"context","why":"nothing"}').say, '');
    assert.strictEqual(S.parseJudge('{"say":"HTS in 45, want the notes?","kind":"context"}').say, 'HTS in 45, want the notes?');
    assert.strictEqual(S.parseJudge('{"say":"I can see you have a lamp","kind":"moment"}').say, '', 'never "I can see"');
    assert.strictEqual(S.parseJudge('Sure: {"say":"Break?","kind":"weird"}').kind, 'moment');
  });

  await t('sceneLine: fresh scene + earlier today for the brain; stale = nothing', async () => {
    const dir = tmp(); let clock = T0;
    const tl = S.createTimeline({ dir, now: () => clock, writeEveryMs: 1e9 });
    tl.add(S.fuse(S.parseScene(look({ activity: 'phone', holding: 'phone' })), { people: { count: 1, fred: true }, at: clock }));
    clock += 10 * MIN;
    const cur = S.fuse(S.parseScene(look({ objects: ['mug'] })), { people: { count: 1, fred: true }, idleS: 2, at: clock });
    tl.add(cur);
    const line = S.sceneLine(cur, tl, { now: clock + 8000 });
    assert.match(line, /right now \(8 s ago\): Fred, at the computer/);
    assert.match(line, /In view: mug/);
    assert.match(line, /Earlier today \(camera\): 10:00 Fred, on his phone/);
    assert.strictEqual(S.sceneLine(cur, tl, { now: clock + 5 * MIN }), '');
  });

  await t('presence sight cycle: describes, keeps the diary, judges a moment, speaks once, learns from "not now"', async () => {
    process.env.HANNIBAL_SIGHT_DIR = tmp();
    const { createPresence } = require('./agent/presence');
    let clock = new Date(2026, 11, 12, 14, 0).getTime();
    const looks = [
      look({ posture: 'leaning in' }),
      look({ posture: 'leaning back', activity: 'relaxing', expression: 'tired' }),
      look({ posture: 'leaning back', activity: 'relaxing', expression: 'tired' }),
    ];
    let i = 0, idle = 2, judged = [];
    const sent = [];
    const p = createPresence({
      ollamaUrl: 'http://x', now: () => clock,
      emit: (ch, d) => { if (ch === 'presence:remark') sent.push(d); },
      invoke: async () => ({ ok: true, b64: 'AAAA' }),
      sight: {
        dir: process.env.HANNIBAL_SIGHT_DIR,
        describe: async () => looks[Math.min(i++, looks.length - 1)],
        people: () => ({ count: 1, fred: true }),
        zone: () => ({ zone: false }),
        idle: () => idle,
        events: () => ({ ok: true, events: [{ ts: clock + 40 * MIN, title: 'HTS meeting' }] }),
        threads: () => [],
        judge: async (sys, user) => { judged.push(user); return JSON.stringify({ say: 'HTS in 40 minutes. Quick break before?', kind: 'context', why: 'pause before a meeting' }); },
      },
    });
    const quiet = console.log; console.log = () => {};
    try {
      await p.start();                        // the loop's first look: working → diary, no judge
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(judged.length, 0);
      clock += 40000; idle = 200;
      await p.tick();                         // leans back, tired → a moment → judge → remark
      assert.strictEqual(judged.length, 1);
      assert.match(judged[0], /HTS meeting/);
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].kind, 'context');
      assert.match(sent[0].why, /camera showed/);
      // the brain gets the scene with every turn
      assert.match(p.sceneLine(), /Fred, relaxing/);
      // he really said it, Fred waves it off
      p.spoke({ kind: 'context', text: sent[0].text });
      clock += 5000;
      p.heard('not now');
      assert.ok(p.sightTaste().weights.context < 1);
      // nothing new right after: quiet
      clock += 40000;
      await p.tick();
      assert.strictEqual(sent.length, 1);
      // the tools
      assert.strictEqual(p.sightNow().ok, true);
      const tlr = p.sightTimeline({ from: '14:00' });
      assert.strictEqual(tlr.ok, true); assert.match(tlr.entry, /^14:00/);
      assert.strictEqual(p.sightTimeline({}).count, 2);
      // on a call per the camera → nudges wait
      assert.strictEqual(p.sightZone().zone, false);
      p.stop();
    } finally { console.log = quiet; }
  });

  console.log(`sight: ${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
