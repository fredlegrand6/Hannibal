// ─────────────────────────────────────────────────────────────────────────
// TEST: the nightly reflection (reflection.js). Offline, temp files only.
// Run:  node electron/services/test-reflection.js
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { createReflector, makeGatherer, calibrate, briefNote, wall, localToMs } = require('./reflection');
const { createNudger } = require('./nudges');
const catalog = require('./agent/catalog');

const TZ = 'Europe/Amsterdam';
const H = 3600000;
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n`, e); process.exitCode = 1; }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hannibal-reflect-'));

// 9 Dec 2026, 03:05 Amsterdam (02:05 UTC)
const NOW = Date.UTC(2026, 11, 9, 2, 5);
const INPUT = {
  diary: [{ id: 'ep-1', start: '2026-12-08T09:00:00Z', end: '2026-12-08T09:20:00Z', title: 'Brief fires twice', summary: 'Fred said the brief came twice again.', open: ['Hannibal promised to check the brief timer'] }],
  threads: [{ id: 't-aaa111', title: 'Morning brief once a day', status: 'open', createdAt: NOW - 9 * 24 * H, updatedAt: NOW - 8 * 24 * H, history: [] }],
  facts: [{ id: 'f1', category: 'person', text: 'Jay is Fred\'s son.' }],
  events: [{ ts: NOW + 10 * H, title: 'HTS meeting', time: '13:00', day: 'today' }],
  reminders: [{ id: 'r-1', state: 'MISSED', message: 'Call Jay', when: 'due Mon' }],
  mail: [{ uid: 'AAMk1', from: 'Jean-Marc', from_email: 'jm@hts.example', subject: 'Contract HTS', waiting: true, age_hours: 80 }],
  gaps: [],
};
const MODEL_JSON = {
  headline: 'The HTS meeting at 13:00 has no place and Jean-Marc is still waiting on the contract.',
  items: [
    { kind: 'opinion', text: 'Answer Jean-Marc before the HTS meeting.', why: 'He waits 3 days and you meet him today.', proposal: 'Want me to draft a reply?',
      evidence: [{ type: 'mail', ref: 'AAMk1' }, { type: 'event', ref: 'HTS meeting' }], basis: 'inferred', confidence: 0.95, priority: 1, watch: { until: '2026-12-09 12:00' } },
    { kind: 'pattern', text: 'The brief fired twice again; third time this week.', evidence: [{ type: 'conversation', ref: 'ep-1' }, { type: 'thread', ref: 't-zzz999' }],
      basis: 'observed', confidence: 0.9, priority: 2, watch: { words: ['brief twice'] } },
    { kind: 'opinion', text: 'Fred seems stressed about HTS.', about_fred: true, basis: 'guessed', confidence: 0.7, priority: 1, evidence: [] },
    { kind: 'stale', text: 'Made-up thing.', evidence: [{ type: 'thread', ref: 't-nope00' }], basis: 'observed', confidence: 0.9, priority: 3 },
  ],
  recheck: [],
};

(async () => {
  console.log('reflection');

  await t('calibrate: unknown refs struck, no evidence → guessed ≤0.4, guess about Fred → question', () => {
    const c = calibrate(MODEL_JSON, INPUT, { dayId: '2026-12-09' });
    assert.strictEqual(c.items.length, 4);
    const [a, b, fred, stale] = c.items;
    assert.strictEqual(a.id, '261209-1');
    assert.strictEqual(a.basis, 'inferred'); assert.ok(a.confidence <= 0.85, 'inferred is capped');
    assert.strictEqual(a.evidence.length, 2);
    assert.strictEqual(a.watch.until, '2026-12-09T12:00');
    assert.strictEqual(b.evidence.length, 1); assert.strictEqual(b.struck, 1); assert.strictEqual(b.basis, 'inferred', 'observed with a made-up ref is downgraded');
    assert.strictEqual(fred.kind, 'question'); assert.ok(/\?$/.test(fred.text), fred.text); assert.ok(fred.confidence <= 0.4);
    assert.strictEqual(stale.basis, 'guessed'); assert.ok(stale.confidence <= 0.4);
  });

  const dir = tmp();
  const stored = []; const forgotten = [];
  let prompts = [];
  let reply = MODEL_JSON;
  let clock = NOW;
  const env = { HANNIBAL_REFLECT: '0' };
  const r = createReflector({
    dir, env, now: () => clock, tz: () => TZ, log: () => {},
    gather: async () => JSON.parse(JSON.stringify(INPUT)),
    think: async (system, user) => { prompts.push({ system, user }); return { text: '```json\n' + JSON.stringify(reply) + '\n```', model: 'claude-opus-test' }; },
    memory: { store: async (text, meta) => { stored.push({ text, meta }); return true; }, forget: async (f) => { forgotten.push(f); return true; } },
  });

  await t('dry run writes nothing', async () => {
    const res = await r.run({ dry: true });
    assert.ok(res.ok && res.dry);
    assert.ok(/Hannibal's reflection, 2026-12-09/.test(res.markdown));
    assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f !== 'state.json'), []);
    assert.strictEqual(stored.length, 0);
  });

  await t('system prompt: read-only, evidence, questions about Fred', () => {
    const s = prompts[0].system;
    assert.ok(/read-only/i.test(s) && /never fix anything yourself/i.test(s) && /is that right\?/i.test(s));
    assert.ok(/MAIL/.test(prompts[0].user) && /uid AAMk1/.test(prompts[0].user) && /\[t-aaa111\]/.test(prompts[0].user));
  });

  await t('run writes dated .json + .md and a Qdrant point per item tagged reflection', async () => {
    const res = await r.run({ reason: 'nightly' });
    assert.ok(res.ok, res.error);
    assert.ok(fs.existsSync(path.join(dir, '2026-12-09.json')) && fs.existsSync(path.join(dir, '2026-12-09.md')));
    const md = fs.readFileSync(path.join(dir, '2026-12-09.md'), 'utf8');
    assert.ok(/evidence: mail AAMk1/.test(md) && /inferred, confidence/.test(md) && /Questions for you/.test(md), md);
    await new Promise((x) => setImmediate(x));
    assert.strictEqual(stored.length, 4);
    assert.ok(stored.every((s) => s.meta.type === 'reflection' && s.meta.reflection_id && /not confirmed by Fred/.test(s.text)));
  });

  await t('latest lists open items with ids, basis and evidence', () => {
    const l = r.latest();
    assert.strictEqual(l.day, '2026-12-09');
    assert.strictEqual(l.items[0].priority, undefined);
    assert.ok(l.items.some((i) => i.id === '261209-1' && i.evidence.includes('mail AAMk1')));
  });

  await t('brief: top 1-2 (not questions) + one question, ids for dismiss', () => {
    const b = r.forBrief();
    assert.ok(b.top.length >= 1 && b.top.length <= 2);
    assert.ok(b.top.every((i) => i.id !== '261209-3'));
    assert.strictEqual(b.question.id, '261209-3');
    const note = briefNote(b);
    assert.ok(/LAST NIGHT/.test(note) && /\[261209-1\]/.test(note) && /never say them/.test(note) && /no lists/i.test(note));
    assert.strictEqual(briefNote(null), '');
  });

  await t('"that was wrong" (no id) hits the item mentioned first; kept as a lesson; Qdrant point removed', async () => {
    const d = r.dismiss({ item: 'that', wrong: true, why: 'I already answered him by phone' });
    assert.ok(d.ok && d.verified, JSON.stringify(d));
    assert.strictEqual(d.status, 'wrong');
    assert.deepStrictEqual(forgotten[0], { key: 'reflection_id', value: d.id });
    assert.ok(!r.latest().items.some((i) => i.id === d.id));
    prompts = [];
    reply = { headline: 'x', items: [{ kind: 'opinion', text: 'Second thought.', evidence: [{ type: 'fact', ref: 'f1' }], basis: 'observed', confidence: 0.8 }],
      recheck: [{ id: '261209-2', verdict: 'resolved', why: 'brief fired once today' }] };
    clock = NOW + 60000;
    const res = await r.run({ reason: 'asked' });
    assert.ok(res.ok);
    assert.ok(/LESSONS[^]*already answered him by phone/.test(prompts[0].user), 'the wrong one comes back as a lesson');
    assert.ok(/YOUR OPEN EARLIER ITEMS[^]*\[261209-2\]/.test(prompts[0].user));
    assert.ok(fs.existsSync(path.join(dir, '2026-12-09-2.json')), 'a second run that day gets its own file');
    assert.strictEqual(res.reflection.items[0].id, '2612092-1');
    const first = JSON.parse(fs.readFileSync(path.join(dir, '2026-12-09.json'), 'utf8'));
    assert.strictEqual(first.items.find((i) => i.id === '261209-2').status, 'resolved', 're-check retires the earlier item');
  });

  await t('"drop that one" by words; no match → list of open items', () => {
    const d = r.dismiss({ item: 'second thought' });
    assert.ok(d.ok && d.status === 'dropped');
    const miss = r.dismiss({ item: 'nothing like this' });
    assert.ok(!miss.ok && Array.isArray(miss.open));
  });

  await t('nudges: a flagged deadline under 6 h away; a pattern word said again', () => {
    const dir2 = tmp();
    const stamp = { day: '2026-12-09', file: '2026-12-09', at: NOW, items: [
      { id: 'a-1', kind: 'unprepared', text: 'HTS meeting has no place.', status: 'open', priority: 1, evidence: [], basis: 'observed', confidence: 0.9, watch: { until: new Date(NOW + 3 * H).toISOString().slice(0, 16) } },
      { id: 'a-2', kind: 'pattern', text: 'Brief fires twice.', status: 'open', priority: 2, evidence: [], basis: 'observed', confidence: 0.9, watch: { words: ['brief'] } },
      { id: 'a-3', kind: 'stale', text: 'Dropped one.', status: 'dropped', priority: 2, evidence: [], basis: 'observed', confidence: 0.9, watch: { words: ['brief'] } },
    ] };
    fs.writeFileSync(path.join(dir2, '2026-12-09.json'), JSON.stringify(stamp));
    const r2 = createReflector({ dir: dir2, now: () => NOW, tz: () => 'UTC', gather: async () => ({}), think: async () => ({}), log: () => {} });
    const n = r2.nudgeCandidates({ recentTexts: ['Fred: the brief came twice again'] });
    assert.deepStrictEqual(n.map((x) => x.key).sort(), ['refl:a-1:due', 'refl:a-2:again']);
    assert.ok(n.every((x) => /do not act/.test(x.prompt) && /one or two sentences/.test(x.prompt)));
    assert.deepStrictEqual(r2.nudgeCandidates({ recentTexts: ['nothing related'] }).map((x) => x.key), ['refl:a-1:due']);
  });

  await t('nudger takes reflection nudges, inside the same daily cap and hours', async () => {
    const said = [];
    const nudger = createNudger({
      statePath: path.join(tmp(), 'n.json'), now: () => new Date(2026, 11, 9, 10, 0), env: {},
      getEvents: () => ({ events: [] }), getMail: () => ({ messages: [] }),
      extra: () => [{ key: 'refl:x-1:due', rank: 2, text: 'X', prompt: 'P' }],
      deliver: async (x) => { said.push(x.key); return true; },
    });
    assert.strictEqual(await nudger.tick({ force: true }), 'said');
    assert.deepStrictEqual(said, ['refl:x-1:due']);
    assert.strictEqual(await nudger.tick({ force: true }), 'nothing', 'said once only');
    const late = createNudger({ statePath: path.join(tmp(), 'n.json'), now: () => new Date(2026, 11, 9, 22, 0), env: {},
      getEvents: () => ({}), getMail: () => ({}), extra: () => [{ key: 'k', rank: 0, text: 'X', prompt: 'P' }], deliver: async () => true });
    assert.strictEqual(await late.tick({ force: true }), 'outside-hours');
  });

  await t('schedule: on by default, HANNIBAL_REFLECT=0 off; once a night from 03:00 Fred time', async () => {
    let runs = 0;
    const e = { HANNIBAL_REFLECT: '0' };
    let c = Date.UTC(2026, 11, 10, 1, 30);       // 02:30 Amsterdam
    const r3 = createReflector({ dir: tmp(), env: e, now: () => c, tz: () => TZ, log: () => {},
      gather: async () => INPUT, think: async () => { runs += 1; return { text: JSON.stringify(MODEL_JSON) }; } });
    assert.strictEqual(r3.tick(), 'disabled');
    delete e.HANNIBAL_REFLECT;
    assert.strictEqual(r3.tick(), 'too-early');
    c = Date.UTC(2026, 11, 10, 2, 1);           // 03:01
    assert.strictEqual(r3.tick(), 'started');
    await new Promise((x) => setTimeout(x, 20));
    assert.strictEqual(r3.tick(), 'done-today');
    assert.strictEqual(runs, 1);
    assert.strictEqual(wall(c, TZ).day, '2026-12-10');
    assert.strictEqual(localToMs('2026-12-10T03:01', TZ), Date.UTC(2026, 11, 10, 2, 1), 'Fred-time watch dates read in his zone');
    assert.strictEqual(localToMs('2026-07-10T03:01', TZ), Date.UTC(2026, 6, 10, 1, 1), 'summer time too');
  });

  await t('a failed night is tried again after 30 min, at most 3 times', async () => {
    let c = Date.UTC(2026, 11, 10, 2, 1);
    const r4 = createReflector({ dir: tmp(), env: { HANNIBAL_REFLECT: '1' }, now: () => c, tz: () => TZ, log: () => {},
      gather: async () => INPUT, think: async () => ({ text: 'not json' }) });
    assert.strictEqual(r4.tick(), 'started'); await new Promise((x) => setTimeout(x, 20));
    assert.strictEqual(r4.tick(), 'waiting');
    c += 31 * 60000; assert.strictEqual(r4.tick(), 'started'); await new Promise((x) => setTimeout(x, 20));
    c += 31 * 60000; assert.strictEqual(r4.tick(), 'started'); await new Promise((x) => setTimeout(x, 20));
    c += 31 * 60000; assert.strictEqual(r4.tick(), 'waiting');
  });

  await t('gatherer: read-only sources, failures become gaps', async () => {
    const g = makeGatherer({
      journal: { all: () => [{ id: 'e1', start: new Date(NOW - H).toISOString(), end: new Date(NOW - H).toISOString(), title: 'T', summary: 'S' },
        { id: 'old', start: new Date(NOW - 9 * 24 * H).toISOString(), title: 'Old', summary: 'S' }] },
      threads: { all: () => [{ id: 't1', title: 'A', status: 'done', updatedAt: NOW - 20 * 24 * H }, { id: 't2', title: 'B', status: 'open', updatedAt: NOW - 20 * 24 * H }] },
      facts: { all: () => [] },
      calendar: async () => { throw new Error('iCloud down'); },
      reminders: { recent: async () => ({ wentOff: [], missed: [{ id: 'r1', message: 'Call', due: 'Mon', why: 'never fired' }] }), upcoming: async () => ({ reminders: [] }), deskNote: () => 'desk reminders not reachable' },
      mail: { triage: async () => ({ ok: true, messages: [{ uid: 'u1', subject: 'a' }, { uid: 'u2', newsletter: true }] }), waiting: async () => ({ messages: [{ uid: 'u1', age_hours: 60 }] }) },
      now: () => NOW, tz: () => TZ,
    });
    const x = await g();
    assert.deepStrictEqual(x.diary.map((e) => e.id), ['e1']);
    assert.deepStrictEqual(x.threads.map((e) => e.id), ['t2']);
    assert.deepStrictEqual(x.mail.map((m) => [m.uid, m.waiting]), [['u1', true]]);
    assert.strictEqual(x.reminders[0].state, 'MISSED');
    assert.ok(x.gaps.some((g2) => /iCloud down/.test(g2)) && x.gaps.some((g2) => /desk reminders/.test(g2)));
  });

  await t('catalog: latest/run are reads, dismiss is an ungated housekeeping write', () => {
    assert.strictEqual(catalog.getTool('reflections.latest').side_effect, 'read');
    assert.strictEqual(catalog.getTool('reflections.run').side_effect, 'read');
    assert.strictEqual(catalog.getTool('reflections.dismiss').confirm, false);
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
})();
