'use strict';
// Thread checker (thread-checker.js): threads follow GitHub, sent mail and the
// calendar by themselves; Fred's word wins; every change logged with its source.
// Run: node electron/services/test-thread-checker.js
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { createThreadStore, registerThreads } = require('./threads');
const { createThreadChecker, isReplySubject } = require('./thread-checker');
const { parseMerges } = require('./self-update');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-check-'));
let seq = 0;
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n      ${e.stack || e.message}`); process.exitCode = 1; }
}
const DAY = 86400000;
const T0 = Date.parse('2026-12-15T05:00:00Z');

function setup({ think, mail, calendar, clock } = {}) {
  const dir = path.join(TMP, `s${seq++}`);
  fs.mkdirSync(dir);
  const time = clock || { t: T0 };
  const threads = createThreadStore({ filePath: path.join(dir, 'threads.json'), now: () => time.t, log: () => {} });
  const calls = [];
  const checker = createThreadChecker({
    threads, now: () => time.t, tz: () => 'Europe/Amsterdam', log: () => {}, env: {},
    think: async (system, user) => { calls.push(user); return typeof think === 'function' ? think(user) : JSON.stringify({ changes: [] }); },
    mail: mail || { sentSince: async () => ({ ok: true, messages: [] }) },
    calendar: calendar || (async () => ({ ok: true, events: [] })),
    statePath: path.join(dir, 'thread-check.json'),
  });
  return { threads, checker, calls, time, dir };
}
const gh = (pr, stage = 'live', when = T0) => ({ id: `gh:#${pr}:${stage}`, kind: 'github', stage, canClose: stage === 'live', source: `github #${pr}`, when,
  text: `GitHub PR #${pr} "Camera-assisted speaker check" is merged and ${stage === 'live' ? 'LIVE' : 'NOT live yet'}` });

(async () => {
  console.log('thread checker');

  await test('15 Dec case: a merged + live PR closes the thread, logged with the PR number', async () => {
    const s = setup({ think: (u) => JSON.stringify({ changes: [{ thread: u.match(/"id":"(t-[^"]+)"/)[1], evidence: ['gh:#109:live'], action: 'done', sure: true, note: 'camera speaker check shipped in PR #109' }] }) });
    await s.threads.upsert({ title: 'Camera-assisted speaker check', status: 'open', source: 'hannibal' });
    s.checker.addEvidence([gh(109)]);
    const r = await s.checker.run();
    assert.ok(r.ok);
    const t = s.threads.all()[0];
    assert.strictEqual(t.status, 'done');
    assert.strictEqual(t.history.at(-1).source, 'github #109');
    assert.deepStrictEqual(t.autoEvidence, ['gh:#109:live']);
    const log = s.checker.changes({ query: '109' });
    assert.strictEqual(log.count, 1);
    assert.strictEqual(log.changes[0].change, 'closed');
    assert.strictEqual(log.changes[0].source, 'github #109');
    // not in the open list any more
    assert.ok(!/Camera-assisted/.test(s.threads.renderForPrompt({ closed: false }).split('OPEN:')[1] || ''));
  });

  await test('not sure → flagged, not closed; the brief asks once, never again', async () => {
    const s = setup({ think: (u) => JSON.stringify({ changes: [{ thread: u.match(/"id":"(t-[^"]+)"/)[1], evidence: ['gh:#110:live'], action: 'done', sure: false, note: 'PR #110 may cover the confirmation step', question: 'Is the confirmation step done? PR #110 looks like it.' }] }) });
    await s.threads.upsert({ title: 'Confirmation step for bookings', status: 'in_progress' });
    s.checker.addEvidence([gh(110)]);
    await s.checker.run();
    let t = s.threads.all()[0];
    assert.strictEqual(t.status, 'in_progress');
    assert.ok(t.flag && /confirmation step done/i.test(t.flag.question));
    assert.match(s.threads.renderForPrompt({ closed: false, latest: false }), /UNSURE, may be finished/);
    const note1 = await s.checker.forBrief();
    assert.match(note1, /Ask Fred about these ONCE[\s\S]*confirmation step done/);
    const again = await s.checker.forBrief();                 // same morning (desk + phone): same brief
    assert.match(again, /confirmation step done/);
    s.time.t += DAY;                                          // next morning: never again
    const note2 = await s.checker.forBrief();
    assert.ok(!/confirmation step done/.test(note2));
    t = s.threads.all()[0];
    assert.strictEqual(t.flag.askedDay, '2026-12-15');
  });

  await test("Fred's answer clears the flag (his word wins)", async () => {
    const s = setup({ think: (u) => JSON.stringify({ changes: [{ thread: u.match(/"id":"(t-[^"]+)"/)[1], evidence: ['gh:#111:live'], action: 'flag', note: 'maybe', question: 'Done?' }] }) });
    await s.threads.upsert({ title: 'Speaker pin', status: 'open' });
    s.checker.addEvidence([gh(111)]);
    await s.checker.run();
    await s.threads.upsert({ id: s.threads.all()[0].id, status: 'done', note: 'Fred: yes, done', source: 'fred' });
    const t = s.threads.all()[0];
    assert.strictEqual(t.status, 'done');
    assert.strictEqual(t.flag, null);
  });

  await test('merged but not live yet: a note only, even when Claude says done', async () => {
    const s = setup({ think: (u) => JSON.stringify({ changes: [{ thread: u.match(/"id":"(t-[^"]+)"/)[1], evidence: ['gh:#112:merged'], action: 'done', sure: true, note: 'merged, live after the desk restart' }] }) });
    await s.threads.upsert({ title: 'Constant camera sight', status: 'in_progress' });
    s.checker.addEvidence([gh(112, 'merged')]);
    await s.checker.run();
    const t = s.threads.all()[0];
    assert.strictEqual(t.status, 'in_progress');
    assert.match(t.history.at(-1).event, /merged, live after the desk restart/);
    assert.strictEqual(s.checker.changes({}).changes[0].change, 'note added');
  });

  await test("Fred spoke about the thread after the evidence → no change, logged why", async () => {
    const s = setup({ think: (u) => JSON.stringify({ changes: [{ thread: u.match(/"id":"(t-[^"]+)"/)[1], evidence: ['gh:#113:live'], action: 'done', sure: true, note: 'x' }] }) });
    s.time.t = T0 + 3600000;
    await s.threads.upsert({ title: 'Lessons in the evening', status: 'in_progress', note: 'Fred: still needs a voice test', source: 'fred' });
    s.checker.addEvidence([gh(113, 'live', T0)]);            // evidence older than Fred's word
    await s.checker.run();
    assert.strictEqual(s.threads.all()[0].status, 'in_progress');
    assert.match(s.checker.changes({}).changes[0].change, /not changed: Fred said something about it after/);
  });

  await test('Fred reopens an auto-closed thread → that evidence never closes it again', async () => {
    const s = setup();
    await s.threads.upsert({ title: 'Barge-in fix', status: 'open' });
    const id = s.threads.all()[0].id;
    s.time.t += 1000;
    assert.ok(s.threads.autoChange({ id, action: 'done', note: 'PR #81', source: 'github #81', evidence: [{ id: 'gh:#81:live', when: s.time.t }] }).applied);
    s.time.t += 1000;
    const ipc = { h: {}, handle(n, f) { this.h[n] = f; } };
    registerThreads(ipc, s.threads);
    await ipc.h['threads:update'](null, id, 'open', 'not done, still cuts me off');
    assert.strictEqual(s.threads.all()[0].status, 'open');
    s.time.t += 1000;
    const r = s.threads.autoChange({ id, action: 'done', note: 'PR #81', source: 'github #81', evidence: [{ id: 'gh:#81:live', when: s.time.t }] });
    assert.match(r.skipped, /Fred reopened it/);
    assert.strictEqual(s.threads.all()[0].status, 'open');
  });

  await test('sent mail: a reply in the conversation can close; a new mail to the same person only flags', async () => {
    const mail = { sentSince: async () => ({ ok: true, messages: [
      { id: 'A1', subject: 'RE: Offer Abcoude', sent: '2026-12-15T04:00:00Z', to: [{ name: 'Jan', address: 'jan@x.nl' }], preview: 'Thanks Jan' },
      { id: 'B2', subject: 'Dinner Friday', sent: '2026-12-15T04:10:00Z', to: [{ name: 'Kim', address: 'kim@x.nl' }], preview: 'Hi Kim' },
    ] }) };
    const s = setup({ mail, think: (u) => {
      const ids = [...u.matchAll(/"id":"(t-[^"]+)","title":"([^"]+)"/g)].map((m) => ({ id: m[1], title: m[2] }));
      const jan = ids.find((x) => /Jan/.test(x.title)); const kim = ids.find((x) => /Kim/.test(x.title));
      assert.match(u, /\[mail:A1\] \(mail; CAN CLOSE: yes\)/);
      assert.match(u, /\[mail:B2\] \(mail; CAN CLOSE: no\)/);
      return JSON.stringify({ changes: [
        { thread: jan.id, evidence: ['mail:A1'], action: 'done', sure: true, note: 'Fred replied to Jan' },
        { thread: kim.id, evidence: ['mail:B2'], action: 'done', sure: true, note: 'Fred mailed Kim', question: 'Did that settle the reply to Kim?' },
      ] });
    } });
    await s.threads.upsert({ title: 'Decide whether to reply to Jan about the offer', status: 'open', people: ['Jan'] });
    await s.threads.upsert({ title: 'Decide whether to reply to Kim about the contract', status: 'open', people: ['Kim'] });
    await s.checker.run();
    const [jan, kim] = s.threads.all();
    assert.strictEqual(jan.status, 'done');
    assert.match(jan.history.at(-1).source, /^mail 15 Dec/);
    assert.strictEqual(kim.status, 'open');
    assert.ok(kim.flag);
    // read once: the same mail is not offered again
    s.calls.length = 0;
    await s.checker.run();
    assert.strictEqual(s.calls.length, 0);
  });

  await test('calendar: first look is a snapshot; then booked, moved, happened and removed', async () => {
    const cal = { events: [
      { uid: 'u1', title: 'Meeting Kim', ts: T0 + 2 * 3600000, endTs: T0 + 3 * 3600000 },
      { uid: 'u2', title: 'Viewing Abcoude', ts: T0 + 2 * DAY },
      { uid: 'u3', title: 'Dentist', ts: T0 + 3 * DAY },
      { uid: 'u9', title: 'Stand-up', ts: T0 + 3600000, repeats: true },
    ], partial: false };
    let seen = '';
    const s = setup({ calendar: async () => ({ ok: true, ...cal }), think: (u) => { seen = u; return '{"changes":[]}'; } });
    await s.threads.upsert({ title: 'Book a viewing', status: 'open' });
    await s.checker.run();
    assert.strictEqual(s.calls.length, 0, 'first run only takes a snapshot');
    s.time.t = T0 + 4 * 3600000;                              // meeting Kim and the stand-up are over
    cal.events = [
      { uid: 'u2', title: 'Viewing Abcoude', ts: T0 + 2 * DAY + 3600000 },     // moved
      { uid: 'u4', title: 'Notary Revalis', ts: T0 + 5 * DAY },               // booked
      { uid: 'u5', title: 'Far away', ts: T0 + 14 * DAY + 3 * 3600000 },      // only came into view
      { uid: 'u9', title: 'Stand-up', ts: T0 + DAY + 3600000, repeats: true },
    ];
    await s.checker.run();
    assert.match(seen, /\[cal:happened:u1\|\d+\] \(calendar; CAN CLOSE: no\) Calendar: "Meeting Kim" took place/);
    assert.match(seen, /\[cal:moved:u2\|\d+\] \(calendar; CAN CLOSE: yes\)/);
    assert.match(seen, /\[cal:booked:u4\] \(calendar; CAN CLOSE: yes\) Calendar: new event booked: "Notary Revalis"/);
    assert.match(seen, /"Dentist".*removed or cancelled/);
    assert.ok(!/Far away|Stand-up/.test(seen));
  });

  await test('an incomplete calendar is never read as deletions', async () => {
    const out = { ok: true, events: [{ uid: 'u1', title: 'A', ts: T0 + DAY }] };
    const s = setup({ calendar: async () => out });
    await s.threads.upsert({ title: 'Something', status: 'open' });
    await s.checker.run();
    out.events = []; out.partial = true;
    await s.checker.run();
    assert.strictEqual(s.calls.length, 0);
  });

  await test('calendar: an event that only came into view past midnight is not a new booking (Codex)', async () => {
    const until = T0 + 14 * DAY - 6 * 3600000;                // the last look read up to local midnight
    const out = { ok: true, until, events: [{ uid: 'a', title: 'A', ts: T0 + DAY }] };
    let seen = '';
    const s = setup({ calendar: async () => out, think: (u) => { seen = u; return '{"changes":[]}'; } });
    await s.threads.upsert({ title: 'Book the notary', status: 'open' });
    await s.checker.run();
    s.time.t += 10 * 60000;
    out.until = until + DAY;
    out.events = [{ uid: 'a', title: 'A', ts: T0 + DAY }, { uid: 'old', title: 'Long-standing appointment', ts: until + 3 * 3600000 }, { uid: 'new', title: 'Notary', ts: T0 + 3 * DAY }];
    await s.checker.run();
    assert.match(seen, /booked: "Notary"/);
    assert.ok(!/Long-standing/.test(seen));
  });

  await test('sent mail: a long list is read on from the last one, nothing skipped (Codex)', async () => {
    const asked = [];
    const mail = { sentSince: async (iso) => { asked.push(iso); return asked.length === 1
      ? { ok: true, more: true, messages: [{ id: 'm1', subject: 'RE: a', sent: '2026-12-13T08:00:00Z', to: [] }] }
      : { ok: true, messages: [] }; } };
    const s = setup({ mail });
    await s.threads.upsert({ title: 'x', status: 'open' });
    await s.checker.run();
    await s.checker.run();
    assert.strictEqual(asked[1], new Date(Date.parse('2026-12-13T08:00:00Z') - 60000).toISOString());
  });

  await test('the Claude pass fails → evidence waits for the next run (3 tries)', async () => {
    let fail = true;
    const s = setup({ think: (u) => { if (fail) throw new Error('overloaded'); return JSON.stringify({ changes: [{ thread: u.match(/"id":"(t-[^"]+)"/)[1], evidence: ['gh:#120:live'], action: 'done', sure: true, note: 'ok' }] }); } });
    await s.threads.upsert({ title: 'Token cut', status: 'open' });
    s.checker.addEvidence([gh(120)]);
    assert.strictEqual((await s.checker.run()).ok, false);
    fail = false;
    await s.checker.run();
    assert.strictEqual(s.threads.all()[0].status, 'done');
  });

  await test('the brief hears what closed by itself since the last brief', async () => {
    const s = setup({ think: (u) => JSON.stringify({ changes: [{ thread: u.match(/"id":"(t-[^"]+)"/)[1], evidence: ['gh:#121:live'], action: 'done', sure: true, note: 'shipped' }] }) });
    await s.checker.forBrief();                                // yesterday's brief
    s.time.t += DAY - 3600000;
    await s.threads.upsert({ title: 'Wake word mishearings', status: 'open' });
    s.checker.addEvidence([gh(121)]);
    const note = await s.checker.forBrief();                   // checks first, then tells
    assert.match(note, /Closed by themselves since the last brief[\s\S]*Wake word mishearings \(github #121\)/);
    assert.match(note, /Never present a closed one/);
  });

  await test('evidence about no thread changes nothing; unknown ids from the model are ignored', async () => {
    const s = setup({ think: () => JSON.stringify({ changes: [{ thread: 't-nope', evidence: ['gh:#122:live'], action: 'done', sure: true }, { thread: 'x', evidence: ['made-up'], action: 'done', sure: true }] }) });
    await s.threads.upsert({ title: 'Something else', status: 'open' });
    s.checker.addEvidence([gh(122)]);
    const r = await s.checker.run();
    assert.ok(r.ok);
    assert.strictEqual(s.threads.all()[0].status, 'open');
  });

  await test('off switch HANNIBAL_THREAD_CHECK=0', async () => {
    const threads = createThreadStore({ filePath: path.join(TMP, 'off.json'), log: () => {} });
    const c = createThreadChecker({ threads, env: { HANNIBAL_THREAD_CHECK: '0' }, think: async () => { throw new Error('should not run'); }, log: () => {} });
    assert.strictEqual((await c.run()).ok, false);
    assert.strictEqual(await c.forBrief(), '');
  });

  await test('reply subjects; merges from git log', () => {
    assert.ok(isReplySubject('RE: offer') && isReplySubject('Antw: offerte') && isReplySubject('AW: x'));
    assert.ok(!isReplySubject('Offer') && !isReplySubject('FW: offer') && !isReplySubject('Fwd: x'));
    const m = parseMerges('abc\u001f1765700000\u001fMerge pull request #112 from fred/x\n\nConstant sight\u001e\ndef\u001f1765700001\u001fMerge branch main\u001e');
    assert.deepStrictEqual(m, [{ sha: 'abc', at: 1765700000000, pr: 112, title: 'Constant sight' }]);
  });

  console.log(`${passed} passed`);
})();
