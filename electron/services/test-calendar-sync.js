// node electron/services/test-calendar-sync.js — two-way iCloud ⇄ Outlook calendar sync (calendar-sync.js) with fake calendars.
'use strict';
const assert = require('assert');
const { createCalendarSync, copyUid, PREFIX, MAX_DELETES } = require('./calendar-sync');
const { copyIcs } = require('./calendar-sync-adapters');

const H = 3600000, D = 24 * H;
const NOW = Date.UTC(2026, 11, 7, 6, 0);
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

// Fake iCloud + Outlook that behave like the adapters.
function world() {
  const ic = new Map();   // href → { id, uid, occurrence, ts, endTs, allDay, title, location, calendar }
  const ol = new Map();   // id → { id, key, ts, endTs, allDay, title, location, marker, plain, cancelled, declined }
  let n = 0;
  const icloud = {
    partial: false, moved: [], deletedOriginals: [],
    async list() { return { ok: true, partial: this.partial, events: [...ic.values()].map((e) => ({ ...e })) }; },
    async create(ev, { uid }) { const href = `/cal/werk/${uid}.ics`; ic.set(href, { id: href, uid, ts: ev.ts, endTs: ev.endTs, allDay: ev.allDay, title: ev.title, location: ev.location, calendar: 'Werk' }); return { ok: true, href }; },
    async update(href, ev, { uid }) { if (!ic.has(href)) return { ok: false, error: '404' }; ic.set(href, { ...ic.get(href), uid, ts: ev.ts, endTs: ev.endTs, allDay: ev.allDay, title: ev.title, location: ev.location }); return { ok: true }; },
    async remove(href) { assert.ok(href.includes(PREFIX), 'only copies are removed this way'); ic.delete(href); return { ok: true }; },
    async exists(href) { return ic.has(href); },
    async moveOriginal(src, to) { this.moved.push(src.title); const e = ic.get(src.id); ic.set(src.id, { ...e, ts: to.ts, endTs: to.endTs }); return { ok: true }; },
    async deleteOriginal(src) { this.deletedOriginals.push(src.title); ic.delete(src.id); return { ok: true }; },
  };
  const outlook = {
    removed: [], patchedOriginals: [],
    async list() { return [...ol.values()].map((e) => ({ ...e })); },
    async create(src, marker) { const id = `o${++n}`; const e = { id, key: `copy-${id}|`, ts: src.ts, endTs: src.endTs, allDay: src.allDay, title: src.title, location: src.location || '', marker, plain: true }; ol.set(id, e); return { ...e }; },
    async update(id, ev, { original } = {}) { if (original) this.patchedOriginals.push(ev.title); const e = { ...ol.get(id), ts: ev.ts, endTs: ev.endTs, allDay: ev.allDay, ...(original ? {} : { title: ev.title, location: ev.location || '' }) }; ol.set(id, e); return { ...e }; },
    async remove(id) { this.removed.push(id); ol.delete(id); return { ok: true }; },
    async get(id) { return ol.has(id) ? { ...ol.get(id) } : null; },
  };
  let state = { links: {} };
  const store = { load: () => JSON.parse(JSON.stringify(state)), save: (s) => { state = JSON.parse(JSON.stringify(s)); } };
  const sync = createCalendarSync({ icloud, outlook, store, now: () => NOW, startOfToday: () => NOW - 6 * H, log: () => {} });
  return { ic, ol, icloud, outlook, sync, state: () => state };
}
const at = (h, d = 0) => NOW + d * D + h * H;

(async () => {
  console.log('calendar sync');

  await test('iCloud events get one Outlook copy, Outlook events one iCloud copy; a second run changes nothing', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(4), endTs: at(5), title: 'Call Jay', calendar: 'Werk' });
    w.ol.set('m1', { id: 'm1', key: 'ical-1|', ts: at(6, 1), endTs: at(7, 1), title: 'HTS review', location: 'Teams', plain: false });
    const r = await w.sync.run();
    assert.ok(r.ok, r.error);
    assert.deepStrictEqual([r.toOutlook.created, r.toICloud.created], [1, 1]);
    assert.strictEqual(w.ol.size, 2); assert.strictEqual(w.ic.size, 2);
    const copy = [...w.ic.values()].find((e) => e.uid.startsWith(PREFIX));
    assert.strictEqual(copy.uid, copyUid('ical-1|'));
    assert.strictEqual(copy.title, 'HTS review');
    const r2 = await w.sync.run();
    assert.deepStrictEqual([r2.toOutlook, r2.toICloud], [{ created: 0, updated: 0, deleted: 0 }, { created: 0, updated: 0, deleted: 0 }]);
    assert.strictEqual(w.ol.size, 2); assert.strictEqual(w.ic.size, 2);
  });

  await test('copies are never copied back (no ping-pong)', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(4), endTs: at(5), title: 'Gym', calendar: 'Privé' });
    for (let i = 0; i < 3; i++) await w.sync.run();
    assert.strictEqual(w.ol.size, 1); assert.strictEqual(w.ic.size, 1);
  });

  await test('the same event already in both calendars is left alone, also after one of them is deleted', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(4), endTs: at(5), title: 'Lunch with Jay', calendar: 'Werk' });
    w.ol.set('m1', { id: 'm1', key: 'x|', ts: at(4), endTs: at(5), title: 'lunch with  Jay', plain: true });
    let r = await w.sync.run();
    assert.strictEqual(r.twins, 1);
    assert.strictEqual(w.ol.size, 1); assert.strictEqual(w.ic.size, 1);
    w.ol.delete('m1');
    r = await w.sync.run();
    assert.strictEqual(w.ol.size, 0, 'not copied back over');
  });

  await test('a change to the original updates its copy (original wins)', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(4), endTs: at(5), title: 'Call Jay', calendar: 'Werk' });
    await w.sync.run();
    w.ic.set('/cal/werk/a.ics', { ...w.ic.get('/cal/werk/a.ics'), ts: at(8), endTs: at(9), title: 'Call Jay + Gaian' });
    const r = await w.sync.run();
    assert.strictEqual(r.toOutlook.updated, 1);
    const c = [...w.ol.values()][0];
    assert.deepStrictEqual([c.ts, c.title], [at(8), 'Call Jay + Gaian']);
  });

  await test('Fred moves the Outlook copy: the iCloud original moves too', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(4), endTs: at(5), title: 'Dentist', calendar: 'Privé' });
    await w.sync.run();
    const id = [...w.ol.keys()][0];
    w.ol.set(id, { ...w.ol.get(id), ts: at(10), endTs: at(11) });
    const r = await w.sync.run();
    assert.strictEqual(r.originalsMoved, 1);
    assert.deepStrictEqual(w.icloud.moved, ['Dentist']);
    assert.strictEqual(w.ic.get('/cal/werk/a.ics').ts, at(10));
    const r2 = await w.sync.run();
    assert.strictEqual(r2.originalsMoved + r2.toOutlook.updated, 0, 'settled');
  });

  await test('Fred deletes the Outlook copy: the iCloud original is deleted', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(4), endTs: at(5), title: 'Padel', calendar: 'Privé' });
    await w.sync.run();
    w.ol.clear();
    const r = await w.sync.run();
    assert.strictEqual(r.originalsDeleted, 1);
    assert.strictEqual(w.ic.size, 0);
  });

  await test('deleted in iCloud: the Outlook copy goes too', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(4), endTs: at(5), title: 'Padel', calendar: 'Privé' });
    await w.sync.run();
    w.ic.clear();
    const r = await w.sync.run();
    assert.strictEqual(r.toOutlook.deleted, 1);
    assert.strictEqual(w.ol.size, 0);
  });

  await test('cancelled or declined in Outlook: the iCloud copy goes', async () => {
    const w = world();
    w.ol.set('m1', { id: 'm1', key: 'k1|', ts: at(6, 2), endTs: at(7, 2), title: 'Board call', plain: false });
    w.ol.set('m2', { id: 'm2', key: 'k2|', ts: at(6, 3), endTs: at(7, 3), title: 'Supplier', plain: false });
    await w.sync.run();
    assert.strictEqual(w.ic.size, 2);
    w.ol.set('m1', { ...w.ol.get('m1'), cancelled: true });
    w.ol.set('m2', { ...w.ol.get('m2'), declined: true });
    const r = await w.sync.run();
    assert.strictEqual(r.toICloud.deleted, 2);
    assert.strictEqual(w.ic.size, 0);
  });

  await test('a meeting with others is never moved or cancelled from its iCloud copy', async () => {
    const w = world();
    w.ol.set('m1', { id: 'm1', key: 'k1|', ts: at(6, 2), endTs: at(7, 2), title: 'Board call', plain: false });
    await w.sync.run();
    const href = [...w.ic.keys()][0];
    w.ic.set(href, { ...w.ic.get(href), ts: at(9, 2), endTs: at(10, 2) });
    let r = await w.sync.run();
    assert.strictEqual(r.originalsMoved, 0);
    assert.deepStrictEqual(w.outlook.patchedOriginals, []);
    assert.strictEqual(w.ic.get(href).ts, at(6, 2), 'copy put back to the meeting time');
    w.ic.delete(href);
    r = await w.sync.run();
    assert.strictEqual(r.originalsDeleted, 0);
    assert.ok(w.ol.has('m1'), 'meeting stays in Outlook');
    assert.strictEqual(w.ic.size, 0, 'and is not copied back');
  });

  await test("Fred's own Outlook appointment follows its iCloud copy (move and delete)", async () => {
    const w = world();
    w.ol.set('m1', { id: 'm1', key: 'k1|', ts: at(6, 2), endTs: at(7, 2), title: 'Haircut', plain: true });
    await w.sync.run();
    const href = [...w.ic.keys()][0];
    w.ic.set(href, { ...w.ic.get(href), ts: at(9, 2), endTs: at(10, 2) });
    let r = await w.sync.run();
    assert.strictEqual(r.originalsMoved, 1);
    assert.strictEqual(w.ol.get('m1').ts, at(9, 2));
    w.ic.delete(href);
    r = await w.sync.run();
    assert.strictEqual(r.originalsDeleted, 1);
    assert.ok(!w.ol.has('m1'));
  });

  await test('nothing changes when one iCloud calendar could not be read', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(4), endTs: at(5), title: 'Padel', calendar: 'Privé' });
    await w.sync.run();
    w.ic.clear(); w.icloud.partial = true;
    const r = await w.sync.run();
    assert.strictEqual(r.ok, false);
    assert.strictEqual(w.ol.size, 1, 'the copy is still there');
  });

  await test(`at most ${MAX_DELETES} deletions per run; the rest is held back`, async () => {
    const w = world();
    for (let i = 0; i < 10; i++) w.ic.set(`/cal/werk/e${i}.ics`, { id: `/cal/werk/e${i}.ics`, uid: `e${i}`, ts: at(4 + i), endTs: at(5 + i), title: `E${i}`, calendar: 'Werk' });
    await w.sync.run();
    assert.strictEqual(w.ol.size, 10);
    w.ic.clear();
    const r = await w.sync.run();
    assert.strictEqual(r.toOutlook.deleted, MAX_DELETES);
    assert.strictEqual(r.heldBack, 10 - MAX_DELETES);
  });

  await test('events already over are left alone (no deletes of past copies)', async () => {
    const w = world();
    w.ic.set('/cal/werk/a.ics', { id: '/cal/werk/a.ics', uid: 'a', ts: at(1), endTs: at(2), title: 'Soon', calendar: 'Werk' });
    await w.sync.run();
    // Two hours later both are over; iCloud's list no longer shows it, Outlook's view still does.
    w.ic.clear();
    const w2 = w; const r = await createCalendarSync({ icloud: w2.icloud, outlook: w2.outlook, store: { load: () => w2.state(), save: () => {} },
      now: () => NOW + 3 * H, startOfToday: () => NOW - 6 * H, log: () => {} }).run();
    assert.strictEqual(r.toOutlook.deleted + r.originalsDeleted, 0);
  });

  await test('a delete while a sync is running: one more run right after, so the Outlook copy goes now (9 Dec)', async () => {
    const w = world();
    const at = (h) => NOW + h * H;
    w.ic.set('/cal/werk/j.ics', { id: '/cal/werk/j.ics', uid: 'j', ts: at(4), endTs: at(5), title: 'Appointment with John', calendar: 'Werk' });
    await w.sync.run();
    assert.strictEqual(w.ol.size, 1);
    // A sync is busy (it already read iCloud) when Hannibal deletes the original.
    let release; const gate = new Promise((r) => { release = r; });
    const list0 = w.icloud.list.bind(w.icloud);
    let first = true;
    w.icloud.list = async function () { const r = await list0(); if (first) { first = false; await gate; } return r; };
    const p1 = w.sync.run();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(w.sync.busy(), true);
    w.ic.delete('/cal/werk/j.ics');
    const p2 = w.sync.run({ fresh: true });
    const p3 = w.sync.run({ fresh: true });          // asked twice: still one extra run
    release();
    await p1;
    const r = await p2; await p3;
    assert.strictEqual(r.toOutlook.deleted, 1, JSON.stringify(r));
    assert.strictEqual(w.ol.size, 0);
    assert.strictEqual(w.sync.busy(), false);
  });

  await test('a plain run while one is going just joins it (the 5-minute timer)', async () => {
    const w = world();
    const a = w.sync.run(); const b = w.sync.run();
    assert.strictEqual(await a, await b);
  });

  await test('iCloud copy text: all-day dates, times in UTC, a reminder like Outlook\'s', () => {
    const tz = 'Europe/Amsterdam';
    const allDay = copyIcs({ ts: Date.UTC(2026, 11, 7, 23), endTs: Date.UTC(2026, 11, 9, 23), allDay: true, title: 'Ibiza' }, { uid: 'hannibal-sync-x', tz, now: NOW });
    assert.ok(/DTSTART;VALUE=DATE:20261208/.test(allDay) && /DTEND;VALUE=DATE:20261210/.test(allDay), allDay);
    const timed = copyIcs({ ts: Date.UTC(2026, 11, 8, 9), endTs: Date.UTC(2026, 11, 8, 10), title: 'A, B; C', location: 'Teams' }, { uid: 'hannibal-sync-y', tz, now: NOW, reminder: 15 });
    assert.ok(/DTSTART:20261208T090000Z/.test(timed) && /SUMMARY:A\\, B\\; C/.test(timed) && /TRIGGER;RELATED=START:-PT15M/.test(timed), timed);
  });

  console.log(`\n${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
  if (failed) process.exitCode = 1;
})();
