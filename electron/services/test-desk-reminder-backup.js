// Desk reminders still go off when the Mac sleeps (8 Dec: two fired ~20 h late).
// Run: node electron/services/test-desk-reminder-backup.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReminderTools, createReminderFirer } = require('./proactive');
const { createDeskReminderBackup } = require('./desk-reminder-backup');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hannibal-deskbackup-'));
let seq = 0;
const tmp = (n) => path.join(TMP, `${n}${seq++}.json`);
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n      ${e.stack || e.message}`); process.exitCode = 1; }
}
const tick = () => new Promise((res) => setTimeout(res, 15));
const quietly = async (fn) => { const l = console.log; const w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };

// One clock for the desk, the server and the firer.
function world() {
  let t = Date.parse('2026-12-07T07:53:00');
  const clock = { now: () => t, set: (iso) => { t = Date.parse(iso); }, add: (ms) => { t += ms; } };
  const desk = createReminderTools({ filePath: tmp('desk'), now: clock.now });
  const server = createDeskReminderBackup({ filePath: tmp('server'), now: clock.now });
  const link = { up: true };
  const said = []; const phone = [];
  const fire = createReminderFirer({
    reminders: desk, now: clock.now,
    banner: (_t, body) => said.push(body), toRenderer: () => {}, onReminder: async (m) => { phone.push(m); return true; },
    backup: {
      configured: () => true,
      linked: () => link.up,
      claim: async (r) => { if (!link.up) throw new Error('brain not connected'); return server.claim(r.id); },
    },
  });
  const sync = () => { const r = server.sync(desk.forBackup()); for (const x of r.serverFired) desk.markFiredElsewhere(x.id, x.firedTs, x.delivered); };
  return { clock, desk, server, link, said, phone, fire, sync };
}

(async () => {
  console.log('Desk reminders kept safe on the server');

  await test('8 Dec replay: Mac shut at 09:31, the 09:40 reminder goes out from the server by 09:41, not the next morning', async () => {
    const w = world();
    const a = w.desk.add('Appointment Caddy Alok', '2026-12-08T09:40');
    assert(a.ok, a.error);
    w.sync();                                         // desk → server copy
    w.clock.set('2026-12-08T09:31:00'); w.link.up = false;   // lid closed: desk timers frozen, link gone
    w.clock.set('2026-12-08T09:40:30');
    assert.strictEqual(w.server.takeDue().length, 0, 'not before the grace minute');
    w.clock.set('2026-12-08T09:41:05');
    const sent = w.server.takeDue();
    assert.deepStrictEqual(sent.map((r) => r.message), ['Appointment Caddy Alok']);
    w.server.markDelivered(sent[0].id, true);
    assert.strictEqual(w.server.takeDue().length, 0, 'only once');
    // Next morning the Mac wakes; its timer runs before the link is back.
    w.clock.set('2026-12-09T05:26:00');
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 0, 'late + no link: waits for the server instead of firing');
    w.link.up = true;                                 // link back: on ready the desk syncs
    w.sync();
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 0, 'never said twice');
    assert.strictEqual(w.phone.length, 0);
    const rec = w.desk.recent(48);
    assert.strictEqual(rec.wentOff.length, 1, JSON.stringify(rec));
    assert.strictEqual(rec.missed.length, 0);
    assert(/09:41/.test(rec.wentOff[0].wentOff), rec.wentOff[0].wentOff);
  });

  await test('Mac awake and linked: the desk fires it and the server stays quiet', async () => {
    const w = world();
    w.desk.add('ID card appointment', '2026-12-08T14:25'); w.sync();
    w.clock.set('2026-12-08T14:25:10');
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 1);
    assert.strictEqual(w.phone.length, 1);
    w.clock.set('2026-12-08T14:30:00');
    assert.strictEqual(w.server.takeDue().length, 0, 'claimed by the desk');
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 1, 'once');
  });

  await test('Mac wakes late but the server never had it (set while offline): fired after the hold, marked late', async () => {
    const w = world();
    w.desk.add('call Jay', '2026-12-08T10:00');     // never synced
    w.link.up = false;
    w.clock.set('2026-12-08T12:00:00');
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 0, 'held');
    w.link.up = true; w.sync();
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 1, 'server says it has not sent it → desk fires');
    assert(/I missed it/.test(w.said[0]), w.said[0]);
  });

  await test('no link for the whole hold: a late one still fires at the desk', async () => {
    const w = world();
    w.desk.add('pay the 570 euros', '2026-12-08T10:00');
    w.link.up = false;
    w.clock.set('2026-12-08T12:00:00');
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 0);
    w.clock.add(3 * 60 * 1000 + 1000);
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 1);
  });

  await test('on time with no link: fires at the desk at once', async () => {
    const w = world();
    w.desk.add('stand up', '2026-12-08T10:00');
    w.link.up = false;
    w.clock.set('2026-12-08T10:00:15');
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 1);
  });

  await test('cancelled or moved at the desk: the server copy follows', async () => {
    const w = world();
    w.desk.add('dentist', '2026-12-08T10:00');
    const b = w.desk.add('gym', '2026-12-08T11:00');
    w.sync();
    w.desk.cancel('dentist');
    w.desk.retime(b.id, Date.parse('2026-12-08T18:00'));
    w.sync();
    assert.deepStrictEqual(w.server.upcoming().map((r) => r.message), ['gym']);
    w.clock.set('2026-12-08T12:00:00');
    assert.strictEqual(w.server.takeDue().length, 0, 'moved to 18:00, dentist gone');
    w.clock.set('2026-12-08T18:01:30');
    assert.deepStrictEqual(w.server.takeDue().map((r) => r.message), ['gym']);
  });

  await test('the server tells "did it go off?" about the ones it sent while the Mac was away', () => {
    const w = world();
    w.desk.add('Doctor', '2026-12-08T15:35'); w.sync();
    w.clock.set('2026-12-08T15:40:00');
    const [r] = w.server.takeDue(); w.server.markDelivered(r.id, true);
    const rec = w.server.recent(24);
    assert.strictEqual(rec.wentOff.length, 1);
    assert.strictEqual(rec.wentOff[0].message, 'Doctor');
  });

  await test('server could not deliver (no phone, Telegram down): it retries, and the desk still says it on wake', async () => {
    const w = world();
    w.desk.add('Appointment', '2026-12-08T09:40'); w.sync();
    w.link.up = false;
    w.clock.set('2026-12-08T09:41:05');
    const [r] = w.server.takeDue();
    w.server.markDelivered(r.id, false, 'telegram down');
    w.clock.add(30000);
    assert.strictEqual(w.server.takeDue().length, 1, 'back in the queue');
    for (let i = 0; i < 9; i++) { w.server.markDelivered(r.id, false, 'telegram down'); w.server.takeDue(); }
    assert.strictEqual(w.server.takeDue().length, 0, 'gave up after 10 tries');
    assert.strictEqual(w.server.recent(24).missed.length, 1);
    w.clock.set('2026-12-08T12:00:00'); w.link.up = true; w.sync();
    await quietly(async () => { w.fire(); await tick(); });
    assert.strictEqual(w.said.length, 1, 'the desk says it when it wakes');
  });

  await test('reminder moved while the desk was asking the server: it waits for its new time', async () => {
    const w = world();
    const a = w.desk.add('call before the meeting', '2026-12-08T10:00'); w.sync();
    w.clock.set('2026-12-08T10:00:10');
    let release;
    const desk = w.desk;
    const fire = createReminderFirer({ reminders: desk, now: w.clock.now, banner: (_t, b) => w.said.push(b),
      backup: { configured: () => true, linked: () => true, claim: (r) => new Promise((res) => { release = () => res(w.server.claim(r.id)); }) } });
    await quietly(async () => { fire(); await tick(); });
    desk.retime(a.id, Date.parse('2026-12-08T16:00'));   // its event moved
    release(); await quietly(tick);
    assert.strictEqual(w.said.length, 0, 'not said at the old time');
    assert.deepStrictEqual(desk.upcoming().reminders.map((x) => x.message), ['call before the meeting']);
  });

  await test('without a server (no body link) the desk works exactly as before', async () => {
    let t = Date.parse('2026-12-08T09:00');
    const desk = createReminderTools({ filePath: tmp('solo'), now: () => t });
    desk.add('x', '2026-12-08T09:30');
    t = Date.parse('2026-12-08T09:30:05');
    const said = [];
    const fire = createReminderFirer({ reminders: desk, now: () => t, banner: (_a, b) => said.push(b), backup: { configured: () => false } });
    await quietly(async () => { assert.strictEqual(fire().length, 1); assert.strictEqual(fire().length, 0); });
    assert.strictEqual(said.length, 1);
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
})();
