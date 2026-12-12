// ─────────────────────────────────────────────────────────────────────────
// TEST: Hannibal learns from his mistakes (lessons.js). Offline, temp files only.
// Run:  node electron/services/test-lessons.js
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { createLessonStore, createLessonKeeper, sameLesson, SEED } = require('./lessons');
const { createReflector } = require('./reflection');
const catalog = require('./agent/catalog');

const TZ = 'Europe/Amsterdam';
const H = 3600000;
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n`, e); process.exitCode = 1; }
}
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hannibal-lessons-')), 'lessons.json');
// 12 Dec 2026, 20:05 Amsterdam (19:05 UTC)
const EVENING = Date.UTC(2026, 11, 12, 19, 5);
const clock = (start) => { let now = start; return { now: () => now, add: (ms) => { now += ms; } }; };
const store = (c, extra = {}) => createLessonStore({ file: extra.file || tmp(), now: c.now, tz: () => TZ, env: {}, ...extra });

(async () => {
  console.log('lessons:');

  await t('the two lessons from Fred\'s spec are seeded, active and in the prompt from the start', () => {
    const c = clock(EVENING);
    const s = store(c);
    const l = s.list().lessons;
    assert.strictEqual(l.length, 2);
    assert.ok(l.every((x) => x.status === 'active'));
    const p = s.renderForPrompt();
    assert.ok(/LESSONS YOU LEARNED/.test(p));
    assert.ok(p.includes('treat it as possible and don\'t deny it'));
    assert.ok(p.includes('rare, short and never when guests are around'));
    assert.ok(/never change them yourself/.test(p));
    // seeded once: a restart (or a deleted seed) doesn't bring them back
    const s2 = store(c, { file: s.file });
    s2.forget('L1');
    assert.strictEqual(store(c, { file: s.file }).list().lessons.length, 1);
    // the desk's copy never seeds
    assert.strictEqual(store(c, { seed: false }).list().lessons.length, 0);
  });

  await t('a note in the day keeps nothing; the evening lines wait for Fred\'s OK', () => {
    const c = clock(EVENING);
    const s = store(c);
    assert.ok(s.note('When Fred says the meeting is at 3, I don\'t argue with the calendar', 'correction').ok);
    assert.ok(s.note('When Fred says the meeting is at 3, I don\'t argue with the calendar', 'correction').duplicate);
    assert.strictEqual(s.list().lessons.length, 2);          // still only the seeds
    const added = s.addPending([
      { kind: 'correction', text: 'When Fred gives a time, I trust it over the calendar and ask before correcting him.' },
      { kind: 'worked', text: 'Short answers on the phone worked well while Fred was driving.' },
    ]);
    assert.strictEqual(added.length, 2);
    assert.strictEqual(s.list().lessons.length, 2);          // nothing kept without a yes
    const p = s.renderForPrompt();
    assert.ok(/WAITING FOR FRED'S OK/.test(p) && /not lessons yet/.test(p));
    const n = s.askNudge();
    assert.ok(n && /May I keep them\?/.test(n.text) && /1\. When Fred gives a time/.test(n.text) && /2\. Short answers/.test(n.text));
    assert.ok(/Keep nothing until he answers/.test(n.prompt));
    assert.strictEqual(n.rank, 3);
  });

  await t('"keep 1" keeps that one, "no" throws the other away and it isn\'t asked again', () => {
    const c = clock(EVENING);
    const s = store(c);
    s.addPending([{ kind: 'correction', text: 'When Fred gives a time, I trust it over the calendar.' }, { kind: 'worked', text: 'Short answers while Fred drives worked.' }]);
    const k = s.keep({ items: '1' });
    assert.ok(k.ok && k.verified && k.kept.length === 1 && /trust it over the calendar/.test(k.kept[0].text));
    assert.strictEqual(s.list().lessons.find((l) => /calendar/.test(l.text)).status, 'kept (loaded from tomorrow)');
    // kept but not active yet: not in tonight's prompt
    assert.ok(!s.renderForPrompt().includes('trust it over the calendar'));
    const no = s.skip({ items: 'all' });
    assert.ok(no.ok && no.skipped.length === 1);
    assert.strictEqual(s.askNudge(), null);
    // declined: the same line next evening is not asked again
    assert.strictEqual(s.addPending([{ kind: 'worked', text: 'Short answers while Fred drives worked.' }]).length, 0);
    // a wrong pick asks which, keeps nothing
    s.addPending([{ kind: 'went_wrong', text: 'I booked in Privé instead of Werk.' }]);
    const bad = s.keep({ items: '7' });
    assert.ok(!bad.ok && bad.waiting.length === 1);
  });

  await t('unanswered lines expire after 3 days, unkept', () => {
    const c = clock(EVENING);
    const s = store(c);
    s.addPending([{ kind: 'went_wrong', text: 'I read the whole mail aloud when Fred asked for the gist.' }]);
    c.add(3 * 24 * H + 1);
    assert.strictEqual(s.askNudge(), null);
    assert.strictEqual(s.list().waiting_for_ok.length, 0);
    assert.strictEqual(s.list().lessons.length, 2);
  });

  await t('a lesson that happens again is asked as "again", and on yes counts another day', () => {
    const c = clock(EVENING);
    const s = store(c);
    const [p] = s.addPending([{ kind: 'correction', text: 'When Fred says I saw something, I treat it as possible and don\'t deny it.' }]);
    assert.strictEqual(p.type, 'again'); assert.strictEqual(p.lesson, 'L1');
    assert.ok(/happened again: same as lesson L1/.test(s.askNudge().text));
    c.add(24 * H);
    const k = s.keep({ items: 'all' });
    assert.ok(k.ok && k.again.length === 1 && !k.kept.length);
    assert.strictEqual(s.list().lessons.length, 2);           // no duplicate line
  });

  await t('nightly pass: duplicates out (older wording stays), recurring marked, kept ones switched on', () => {
    const c = clock(EVENING);
    const s = store(c);
    s.addPending([{ kind: 'correction', text: 'When Fred gives a time, I trust it over the calendar.' }]);
    s.keep({ items: 'all' });
    c.add(24 * H);   // next evening, the same lesson again (other words: only the reflection can tell)
    s.keep({ text: 'If Fred names a meeting time I go with his time, not the calendar.' });
    assert.strictEqual(s.list().lessons.length, 4);
    // the 03:00 pass, with the reflection's duplicate group
    c.add(7 * H);
    const r = s.nightly({ duplicates: [['L4', 'L3'], ['L99', 'L1']] });
    assert.ok(r.ok);
    assert.strictEqual(r.merged, 1); assert.strictEqual(r.activated, 1); assert.strictEqual(r.recurring_marked, 1);
    const l = s.list().lessons;
    assert.strictEqual(l.length, 3);
    const cal = l.find((x) => x.id === 'L3');
    assert.strictEqual(cal.text, 'When Fred gives a time, I trust it over the calendar.');   // older wording, untouched
    assert.ok(cal.recurring); assert.strictEqual(cal.status, 'active');
    const p = s.renderForPrompt();
    assert.ok(p.indexOf('[L3] (keeps happening)') > -1 && p.indexOf('[L3]') < p.indexOf('[L1]'));   // recurring first
  });

  await t('Hannibal never changes a rule himself: a proposal only waits for Fred\'s yes', () => {
    const c = clock(EVENING);
    const s = store(c);
    const before = s.list().lessons.find((l) => l.id === 'L2').text;
    const pr = s.propose({ lesson: 'L2', text: 'Looking through the camera unasked: at most a few times a day, one sentence, never with guests.', why: 'Fred wanted it rare' });
    assert.ok(pr.ok);
    assert.strictEqual(s.list().lessons.find((l) => l.id === 'L2').text, before);
    assert.ok(/I'd like to change one of my lessons/.test(s.askNudge().text));
    // the reflection's proposals are only asked too
    const r = s.nightly({ proposals: [{ lesson: 'L1', text: 'When Fred says I did something, I believe him.', why: 'x' }, { lesson: 'L77', text: 'nonsense' }] });
    assert.strictEqual(r.proposed, 1);
    assert.ok(s.list().lessons.find((l) => l.id === 'L1').text.includes('treat it as possible'));
    // Fred: "yes, change the camera one" → applied, old wording kept in history
    const k = s.keep({ items: 'camera' });
    assert.ok(k.ok && k.changed.length === 1 && /at most a few times a day/.test(k.changed[0].text));
    s.skip({ items: 'all' });
    assert.ok(s.list().lessons.find((l) => l.id === 'L1').text.includes('treat it as possible'));
    // a change Fred said no to isn't proposed again (by Hannibal or the reflection)
    const again = s.propose({ lesson: 'L1', text: 'When Fred says I did something, I believe him.' });
    assert.ok(!again.ok);
    assert.strictEqual(s.nightly({ proposals: [{ lesson: 'L1', text: 'When Fred says I did something, I believe him.' }] }).proposed, 0);
    // no change to an unknown lesson
    assert.ok(!s.propose({ lesson: 'L42', text: 'whatever' }).ok);
  });

  await t('evening write-down: today\'s diary + notes → lines waiting for Fred, once a day, at 20:00', async () => {
    const c = clock(Date.UTC(2026, 11, 12, 18, 30));   // 19:30
    const s = store(c);
    s.note('Fred said I did see the coffee cup; I denied it', 'correction');
    let asked = null;
    const keeper = createLessonKeeper({
      store: s, now: c.now, tz: () => TZ, env: {}, log: () => {},
      diaryFor: (day) => (day === '2026-12-12' ? [{ id: 'ep-9', title: 'Camera', summary: 'Hannibal remarked on the cup unprompted; Fred liked it.' }] : []),
      write: async (system, user) => { asked = { system, user }; return JSON.stringify({ lessons: [
        { kind: 'correction', text: 'When Fred says I saw something, I treat it as possible and don\'t deny it.', again: 'L1' },
        { kind: 'worked', text: 'A one-line camera remark when Fred is alone was welcome.' },
      ] }); },
    });
    assert.strictEqual(keeper.tick(), 'nightly');              // that morning's pass hadn't run yet
    assert.strictEqual(keeper.tick(), 'waiting');              // 19:30: too early to write down
    c.add(31 * 60000);
    assert.strictEqual(keeper.tick(), 'started');
    await new Promise((r) => setImmediate(r));
    assert.ok(/ONE short line/.test(asked.system) && /never change a lesson yourself/.test(asked.system));
    assert.ok(asked.user.includes('ep-9') && asked.user.includes('coffee cup') && asked.user.includes('[L1]'));
    const w = s.list().waiting_for_ok;
    assert.strictEqual(w.length, 2);
    assert.ok(/same as lesson L1/.test(w[0].line));
    assert.strictEqual(keeper.tick(), 'waiting');              // once a day
  });

  await t('the nightly pass runs on its own if the reflection didn\'t (04:00)', () => {
    const c = clock(Date.UTC(2026, 11, 13, 3, 30));   // 04:30 Amsterdam
    const s = store(c);
    s.keep({ text: 'When Fred is on a call I stay quiet.' });
    const keeper = createLessonKeeper({ store: s, now: c.now, tz: () => TZ, env: {}, log: () => {}, diaryFor: () => [], write: async () => '' });
    assert.strictEqual(keeper.tick(), 'nightly');
    assert.ok(s.renderForPrompt().includes('When Fred is on a call I stay quiet.'));
    assert.strictEqual(keeper.tick(), 'waiting');
  });

  await t('the 03:00 reflection reads the lessons and runs the pass with its duplicates and proposals', async () => {
    const c = clock(Date.UTC(2026, 11, 13, 2, 5));
    const s = store(c);
    s.keep({ text: 'When Fred gives a time I trust it.' });
    s.keep({ text: 'If Fred names a time I go with his time, not the calendar.' });
    let prompt = '';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hannibal-refl-'));
    const r = createReflector({
      dir, now: c.now, tz: () => TZ, log: () => {},
      gather: async () => ({ diary: [], threads: [], facts: [], events: [], reminders: [], mail: [], gaps: [] }),
      think: async (sys, user) => { prompt = sys + user; return { text: JSON.stringify({ headline: 'h', items: [{ kind: 'opinion', text: 'x', evidence: [], basis: 'guessed', confidence: 0.2 }], recheck: [],
        lessons: { duplicates: [['L3', 'L4']], proposals: [{ lesson: 'L2', text: 'Camera remarks: rare, one line, never with guests.', why: 'shorter' }] } }), model: 'm' }; },
      lessons: { forReflection: () => s.forReflection(), nightly: (o) => s.nightly(o) },
    });
    const res = await r.run({});
    assert.ok(res.ok);
    assert.ok(prompt.includes('YOUR LESSONS (kept with Fred\'s OK') && prompt.includes('[L4]') && /never change a lesson yourself/.test(prompt));
    assert.strictEqual(res.reflection.lessons.merged, 1);
    assert.strictEqual(s.list().lessons.length, 3);
    assert.strictEqual(s.list().waiting_for_ok.length, 1);
    assert.ok(s.list().lessons.every((l) => l.status === 'active'));
  });

  await t('the desk\'s copy shows what the server has; HANNIBAL_LESSONS=0 loads nothing', () => {
    const c = clock(EVENING);
    const server = store(c);
    const desk = store(c, { seed: false });
    assert.ok(desk.replaceAll(server.snapshot()).ok);
    assert.strictEqual(desk.renderForPrompt(), server.renderForPrompt());
    const off = createLessonStore({ file: tmp(), now: c.now, tz: () => TZ, env: { HANNIBAL_LESSONS: '0' } });
    assert.strictEqual(off.renderForPrompt(), '');
    assert.strictEqual(off.askNudge(), null);
  });

  await t('sameLesson: same rule in near-same words, not different rules', () => {
    assert.ok(sameLesson(SEED[0].text, 'When Fred says I did or saw something, I treat it as possible and do not deny it.'));
    assert.ok(!sameLesson(SEED[0].text, SEED[1].text));
    // a negation flips the rule: never the same lesson
    assert.ok(!sameLesson('When Fred is driving, I never read his incoming messages aloud.', 'When Fred is driving, I read his incoming messages aloud.'));
    assert.ok(!sameLesson('I don\'t deny what Fred says I saw.', 'I deny what Fred says I saw.'));
    assert.ok(sameLesson('I don\'t deny what Fred says I saw.', 'I do not ever deny what Fred says I saw.'));
    const c = clock(EVENING);
    const s = store(c);
    s.keep({ text: 'When Fred is driving, I read his incoming messages aloud.' });
    const k = s.keep({ text: 'When Fred is driving, I never read his incoming messages aloud.' });
    assert.ok(k.kept && !k.again);
    s.nightly({});
    assert.strictEqual(s.list().lessons.length, 4);
  });

  await t('catalog: note/keep/skip/propose/forget are ungated housekeeping writes, list is a read', () => {
    for (const n of ['lessons.note', 'lessons.keep', 'lessons.skip', 'lessons.propose', 'lessons.forget']) {
      const tool = catalog.getTool(n);
      assert.ok(tool, n); assert.strictEqual(tool.side_effect, catalog.SIDE_EFFECT.WRITE); assert.strictEqual(tool.confirm, false);
    }
    assert.strictEqual(catalog.getTool('lessons.list').side_effect, catalog.SIDE_EFFECT.READ);
    assert.ok(/ONLY after Fred said yes/.test(catalog.getTool('lessons.keep').description));
  });

  console.log(`\n${passed} passed`);
})();
