// ─────────────────────────────────────────────────────────────────────────
// TEST: Apple Calendar over CalDAV (caldav.js + info-handlers calendar IPC).
// Offline: a fake iCloud answers. Run:  node electron/services/test-caldav.js
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const assert = require('assert');
const { createCalendarAccount, parseCalendars } = require('./caldav');

const ms = (inner) => `<?xml version="1.0"?><multistatus xmlns="DAV:">${inner}</multistatus>`;
const HOME_LIST = ms(`
<response><href>/123/calendars/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response>
<response><href>/123/calendars/home/</href><propstat><prop><displayname>Home</displayname><resourcetype><collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype><supported-calendar-component-set xmlns="urn:ietf:params:xml:ns:caldav"><comp name="VEVENT"/></supported-calendar-component-set></prop></propstat></response>
<response><href>/123/calendars/work/</href><propstat><prop><displayname>Work &amp; Revalis</displayname><resourcetype><collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype><supported-calendar-component-set xmlns="urn:ietf:params:xml:ns:caldav"><comp name="VEVENT"/><comp name="VTODO"/></supported-calendar-component-set></prop></propstat></response>
<response><href>/123/calendars/tasks/</href><propstat><prop><displayname>Reminders</displayname><resourcetype><collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype><supported-calendar-component-set xmlns="urn:ietf:params:xml:ns:caldav"><comp name="VTODO"/></supported-calendar-component-set></prop></propstat></response>
<response><href>/123/calendars/inbox/</href><propstat><prop><resourcetype><collection/><schedule-inbox xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype></prop></propstat></response>`);

function fakeIcloud({ status = 207 } = {}) {
  const calls = [];
  const res = (text, st = 207, url) => ({ status: st, ok: st >= 200 && st < 300, url, text: async () => text });
  const impl = async (url, o) => {
    calls.push({ url, method: o.method, depth: o.headers.Depth, auth: o.headers.Authorization });
    if (status !== 207) return res('', status);
    if (url === 'https://caldav.icloud.com/') return res(ms('<response><href>/</href><propstat><prop><current-user-principal><href>/123/principal/</href></current-user-principal></prop></propstat></response>'), 207, 'https://p42-caldav.icloud.com/');
    if (url === 'https://p42-caldav.icloud.com/123/principal/') return res(ms('<response><href>/123/principal/</href><propstat><prop><C:calendar-home-set xmlns:C="urn:ietf:params:xml:ns:caldav"><href>https://p42-caldav.icloud.com/123/calendars/</href></C:calendar-home-set></prop></propstat></response>'));
    if (url === 'https://p42-caldav.icloud.com/123/calendars/') return res(HOME_LIST);
    return res('', 404);
  };
  return { impl, calls };
}

(async () => {
  let n = 0;
  const t = async (name, fn) => { await fn(); n += 1; console.log(`  ok  ${name}`); };

  await t('parseCalendars keeps only event calendars', () => {
    const c = parseCalendars(HOME_LIST, 'https://p42-caldav.icloud.com/123/calendars/');
    assert.deepStrictEqual(c.map((x) => x.name), ['Home', 'Work & Revalis']);
    assert.strictEqual(c[0].url, 'https://p42-caldav.icloud.com/123/calendars/home/');
  });

  await t('iCloud discovery: principal → home → calendars, bookings to ICLOUD_CALENDAR', async () => {
    const f = fakeIcloud();
    const acc = createCalendarAccount({ env: { ICLOUD_EMAIL: ' fred@example.com ', ICLOUD_APP_PW: 'abcd-efgh-ijkl-mnop', ICLOUD_CALENDAR: 'work & revalis' }, fetchImpl: f.impl });
    const a = await acc.get();
    assert.strictEqual(a.kind, 'icloud');
    assert.strictEqual(a.read.length, 2);
    assert.strictEqual(a.write.name, 'Work & Revalis');
    assert.strictEqual(a.auth, 'Basic ' + Buffer.from('fred@example.com:abcd-efgh-ijkl-mnop').toString('base64'));
    assert.deepStrictEqual(f.calls.map((c) => c.depth), ['0', '0', '1']);
    await acc.get();                                   // cached: no new calls
    assert.strictEqual(f.calls.length, 3);
  });

  await t('no ICLOUD_CALENDAR: first event calendar takes bookings', async () => {
    const a = await createCalendarAccount({ env: { ICLOUD_EMAIL: 'x@y.z', ICLOUD_APP_PW: 'p' }, fetchImpl: fakeIcloud().impl }).get();
    assert.strictEqual(a.write.name, 'Home');
  });

  await t('a read-only shared calendar is read but never takes bookings by default', () => {
    const ro = '<current-user-privilege-set><privilege><read/></privilege></current-user-privilege-set>';
    const rw = '<current-user-privilege-set><privilege><read/></privilege><privilege><write/></privilege></current-user-privilege-set>';
    const xml = HOME_LIST.replace('<displayname>Home</displayname>', `<displayname>Home</displayname>${ro}`)
      .replace('<displayname>Work &amp; Revalis</displayname>', `<displayname>Work &amp; Revalis</displayname>${rw}`);
    const c = parseCalendars(xml, 'https://p42-caldav.icloud.com/123/calendars/');
    assert.deepStrictEqual(c.map((x) => [x.name, x.writable]), [['Home', false], ['Work & Revalis', true]]);
  });

  await t('wrong password says so plainly', async () => {
    const a = await createCalendarAccount({ env: { ICLOUD_EMAIL: 'x@y.z', ICLOUD_APP_PW: 'bad' }, fetchImpl: fakeIcloud({ status: 401 }).impl }).get();
    assert.match(a.error, /Apple refused the login/);
  });

  await t('nothing set up: clear error; Nextcloud still works as a fallback', async () => {
    assert.match((await createCalendarAccount({ env: {} }).get()).error, /ICLOUD_EMAIL/);
    const a = await createCalendarAccount({ env: { NEXTCLOUD_URL: 'https://nc.example/', NEXTCLOUD_USER: 'fred', NEXTCLOUD_APP_PW: 'p' } }).get();
    assert.strictEqual(a.kind, 'nextcloud');
    assert.strictEqual(a.write.url, 'https://nc.example/remote.php/dav/calendars/fred/personal/');
  });

  await t('calendar IPC reads all calendars (expanded) and books into the chosen one', async () => {
    const handlers = {};
    const ipc = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const account = {
      get: async () => ({ kind: 'icloud', auth: 'Basic x',
        read: [{ url: 'https://c/home/', name: 'Home' }, { url: 'https://c/work/', name: 'Work' }, { url: 'https://c/notification/', name: 'notification' }],
        write: { url: 'https://c/work/', name: 'Work' } }),
      forget: () => {},
    };
    const soon = new Date(Date.now() + 3 * 3600 * 1000);
    const z = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const ev = (title, uid = title) => `<cal:calendar-data><![CDATA[BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:${z(soon)}\r\nSUMMARY:${title}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n]]></cal:calendar-data>`;
    const seen = [];
    const realFetch = global.fetch;
    const booked = {};
    global.fetch = async (url, o) => {
      seen.push({ url, method: o.method, body: o.body });
      if (o.method === 'PUT') { booked[url] = o.body; return { ok: true, status: 201, text: async () => '' }; }
      if (!o.method && booked[url]) return { ok: true, status: 200, text: async () => booked[url] };   // the read-back
      if (url.includes('notification')) return { ok: false, status: 403, text: async () => '' };   // iCloud's odd one
      const body = url.includes('home') ? ev('Dinner with Gaian') + ev('Shared invite') + ev('Appointment', 'a-home') : ev('Shared invite') + ev('Appointment', 'a-work');
      return { ok: false, status: 207, text: async () => ms(`<response><href>/e.ics</href><propstat><prop xmlns:cal="urn:ietf:params:xml:ns:caldav">${body}</prop></propstat></response>`) };
    };
    try {
      require('./info-handlers').registerInfo(ipc, { calendarAccount: account, python: 'python3' });
      const r = await handlers['calendar:events']({}, 2);
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      // the copied invite (same UID) once; two different "Appointment"s at the same time both stay
      assert.deepStrictEqual(r.events.map((e) => e.title).sort(), ['Appointment', 'Appointment', 'Dinner with Gaian', 'Shared invite']);
      assert.ok(r.events.every((e) => e.id === '/e.ics'), 'each event carries its address as id');
      assert.ok(seen.every((s) => /<c:expand /.test(s.body)), 'asks the server to expand recurring events');
      const pad = (x) => String(x).padStart(2, '0');
      const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
      const start = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}T10:00`;
      const b = await handlers['calendar:add']({}, 'Call Jean-Marc', start, 30);
      assert.strictEqual(b.ok, true, JSON.stringify(b));
      assert.strictEqual(b.verified, true, 'read back from the calendar');
      assert.strictEqual(b.calendar, 'Work');
      const put = seen.find((s) => s.method === 'PUT');
      assert.match(put.url, /^https:\/\/c\/work\/[^/]+\.ics$/);
    } finally { global.fetch = realFetch; }
  });

  await t('move rewrites only the times (keeps alarm, notes, timezone block) and keeps the length', () => {
    const { moveEvent } = require('./info-handlers');
    const ics = ['BEGIN:VCALENDAR', 'BEGIN:VTIMEZONE', 'TZID:Europe/Madrid', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'END:STANDARD', 'END:VTIMEZONE',
      'BEGIN:VEVENT', 'UID:abc', 'DTSTAMP:20261101T000000Z', 'DTSTART;TZID=Europe/Madrid:20261122T110000', 'DTEND;TZID=Europe/Madrid:20261122T113000',
      'SEQUENCE:2', 'SUMMARY:Call with Jay', 'DESCRIPTION:bring the deck', 'BEGIN:VALARM', 'TRIGGER:-PT15M', 'ACTION:DISPLAY', 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    const r = moveEvent(ics, { start: '2026-11-23T15:00', now: new Date(2026, 10, 21).getTime() });
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.when, /Monday 23 November.*15:00 \(30 min\)/);
    const lines = r.ics.split('\r\n');
    assert.strictEqual(lines.filter((l) => l.startsWith('DTSTART')).length, 2, 'the timezone block keeps its own DTSTART');
    assert.ok(lines.includes('DTSTART:19701025T030000'));
    assert.ok(lines.some((l) => /^DTSTART:20261123T\d{6}Z$/.test(l)));
    assert.ok(lines.includes('SEQUENCE:3') && lines.includes('DESCRIPTION:bring the deck') && lines.includes('TRIGGER:-PT15M'));
    assert.ok(!lines.some((l) => l.includes('TZID=Europe/Madrid:2026112')));
    assert.ok(!moveEvent(ics, { start: '2020-01-01T10:00' }).ok, 'no moving into the past');
  });

  await t('move keeps a multi-day length when no new length is given', () => {
    const { moveEvent } = require('./info-handlers');
    const now = new Date(2026, 10, 21).getTime();
    const wrap = (a, b) => ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:t', a, b, 'SUMMARY:Ibiza', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    let r = moveEvent(wrap('DTSTART:20261201T080000Z', 'DTEND:20261203T080000Z'), { start: '2026-12-10T09:00', now });
    assert.ok(r.ok, JSON.stringify(r));
    const at = (k) => r.ics.split('\r\n').find((l) => l.startsWith(k));
    const ms = (l) => { const v = l.split(':')[1]; return Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8), +v.slice(9, 11), +v.slice(11, 13)); };
    assert.strictEqual(ms(at('DTEND')) - ms(at('DTSTART')), 48 * 3600000, '48 hours stays 48 hours');
    assert.match(r.when, /\(48 hours\)/);
    r = moveEvent(wrap('DTSTART;VALUE=DATE:20261201', 'DTEND;VALUE=DATE:20261204'), { start: '2026-12-10', now });
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(r.ics.includes('DTSTART;VALUE=DATE:20261210') && r.ics.includes('DTEND;VALUE=DATE:20261213'), '3 days stays 3 days');
    assert.match(r.when, /\(3 days\)/);
    r = moveEvent(wrap('DTSTART:20261201T080000Z', 'DTEND:20261203T080000Z'), { start: '2026-12-10T09:00', minutes: 30, now });
    assert.match(r.when, /\(30 min\)/, 'an explicit length still wins');
  });

  await t('delete and move find the event by id, check the title, refuse repeating events', async () => {
    const handlers = {};
    const ipc = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const account = { get: async () => ({ kind: 'icloud', auth: 'Basic x', read: [{ url: 'https://c/werk/', name: 'Werk', writable: true }], write: { url: 'https://c/werk/', name: 'Werk' } }), forget: () => {} };
    const obj = (uid, title, extra = '') => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:20991122T100000Z\r\nDTEND:20991122T110000Z\r\nSUMMARY:${title}\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`;
    const tzObj = ['BEGIN:VCALENDAR', 'BEGIN:VTIMEZONE', 'TZID:Europe/Madrid', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'END:STANDARD', 'END:VTIMEZONE',
      'BEGIN:VEVENT', 'UID:tz', 'DTSTART:20991122T100000Z', 'DTEND:20991122T110000Z', 'SUMMARY:Stuck in Madrid', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    const store = { '/werk/stucktz.ics': tzObj, '/werk/jay.ics': obj('jay', 'Call with Jay'), '/werk/lunch.ics': obj('lunch', 'Lunch with John'), '/werk/stuck.ics': obj('stuck', 'Stuck'), '/werk/gym.ics': obj('gym', 'Gym', 'RRULE:FREQ=WEEKLY\r\n'), '/other/x.ics': obj('x', 'Secret') };
    const seen = [];
    const realFetch = global.fetch;
    global.fetch = async (url, o = {}) => {
      seen.push({ url, method: o.method || 'GET', headers: o.headers || {}, body: o.body });
      const path = new URL(url).pathname;
      if (!o.method || o.method === 'GET') return store[path] ? { ok: true, status: 200, headers: { get: () => `"e-${path}"` }, text: async () => store[path] } : { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
      // A real server: DELETE removes, PUT stores. "stuck" says yes but changes nothing.
      if (!path.startsWith('/werk/stuck')) { if (o.method === 'DELETE') delete store[path]; if (o.method === 'PUT') store[path] = o.body; }
      return { ok: true, status: 204, text: async () => '' };
    };
    try {
      require('./info-handlers').registerInfo(ipc, { calendarAccount: account, python: 'python3' });
      let r = await handlers['calendar:delete']({}, '/werk/jay.ics', 'Gym');
      assert.ok(!r.ok && /belongs to "Call with Jay"/.test(r.error), 'wrong title: nothing deleted');
      r = await handlers['calendar:delete']({}, '/werk/jay.ics', 'Call');
      assert.ok(!r.ok && /belongs to/.test(r.error), 'part of a title is not enough');
      r = await handlers['calendar:delete']({}, '/werk/jay.ics', 'Call with Jay and legal');
      assert.ok(!r.ok, 'a longer title is not enough either');
      r = await handlers['calendar:delete']({}, '/werk/gym.ics', 'Gym');
      assert.ok(!r.ok && /repeats/.test(r.error));
      r = await handlers['calendar:delete']({}, '/werk/nope.ics', 'X');
      assert.ok(!r.ok && /not in the calendar/.test(r.error));
      r = await handlers['calendar:delete']({}, '/werk/../other/x.ics', 'Secret');
      assert.ok(!r.ok, 'outside Fred\'s calendars: refused');
      assert.ok(!seen.some((x) => x.method === 'DELETE'));
      r = await handlers['calendar:delete']({}, '/werk/jay.ics', 'call with jay');
      assert.ok(r.ok && r.verified, JSON.stringify(r));
      assert.ok(!store['/werk/jay.ics']);
      const del = seen.find((x) => x.method === 'DELETE');
      assert.strictEqual(del.url, 'https://c/werk/jay.ics'); assert.strictEqual(del.headers['If-Match'], '"e-/werk/jay.ics"');
      r = await handlers['calendar:move']({}, '/werk/lunch.ics', '2099-11-23T15:00', undefined, 'Lunch with John');
      assert.ok(r.ok && r.verified, JSON.stringify(r));
      const put = seen.find((x) => x.method === 'PUT');
      assert.match(put.body, /DTSTART:2099112\dT\d{6}Z\r\nDTEND:/); assert.match(put.body, /SEQUENCE:1/);
      assert.match(r.when, /\(60 min\)/);
      // Checking his own work: the server said yes but nothing changed → Fred hears it did not work.
      r = await handlers['calendar:delete']({}, '/werk/stuck.ics', 'Stuck');
      assert.ok(!r.ok && r.verified === false && /still in the calendar/.test(r.error), JSON.stringify(r));
      r = await handlers['calendar:move']({}, '/werk/stuck.ics', '2099-11-24T09:00', 30, 'Stuck');
      assert.ok(!r.ok && r.verified === false && /old time/.test(r.error), JSON.stringify(r));
      // only the length changes (same start): an ignored change is still caught
      r = await handlers['calendar:move']({}, '/werk/stuck.ics', '2099-11-22T11:00', 30, 'Stuck');
      assert.ok(!r.ok && r.verified === false, 'length-only change ignored: ' + JSON.stringify(r));
      // a timezone block before the event must not fool the check
      r = await handlers['calendar:move']({}, '/werk/stucktz.ics', '2099-11-24T09:00', 30, 'Stuck in Madrid');
      assert.ok(!r.ok && r.verified === false, 'VTIMEZONE: ' + JSON.stringify(r));
    } finally { global.fetch = realFetch; }
  });

  await t('after a checked delete/move the Outlook copy follows at once: the desk asks the server to sync (9 Dec)', async () => {
    const handlers = {};
    const ipc = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const account = { get: async () => ({ kind: 'icloud', auth: 'Basic x', read: [{ url: 'https://c/werk/', name: 'Werk', writable: true }], write: { url: 'https://c/werk/', name: 'Werk' } }), forget: () => {} };
    const obj = (uid, title) => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:20991122T100000Z\r\nDTEND:20991122T110000Z\r\nSUMMARY:${title}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    const store = { '/werk/john.ics': obj('john', 'Appointment with John'), '/werk/lunch.ics': obj('lunch', 'Lunch') };
    const realFetch = global.fetch;
    global.fetch = async (url, o = {}) => {
      const path = new URL(url).pathname;
      if (!o.method || o.method === 'GET') return store[path] ? { ok: true, status: 200, headers: { get: () => '"e"' }, text: async () => store[path] } : { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
      if (o.method === 'DELETE') delete store[path]; if (o.method === 'PUT') store[path] = o.body;
      return { ok: true, status: 204, text: async () => '' };
    };
    let asked = 0;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      require('./info-handlers').registerInfo(ipc, { calendarAccount: account, python: 'python3', syncDelayMs: 5, onCalendarChange: async () => { asked++; return { ok: true }; } });
      let r = await handlers['calendar:delete']({}, '/werk/john.ics', 'Lunch');
      await wait(20);
      assert.strictEqual(asked, 0, 'nothing changed: no sync');
      r = await handlers['calendar:delete']({}, '/werk/john.ics', 'Appointment with John');
      assert.ok(r.ok && r.verified, JSON.stringify(r));
      await wait(20);
      assert.strictEqual(asked, 1, 'deleted → the server syncs Outlook now');
      r = await handlers['calendar:move']({}, '/werk/lunch.ics', '2099-11-23T15:00', undefined, 'Lunch');
      assert.ok(r.ok && r.verified, JSON.stringify(r));
      await wait(20);
      assert.strictEqual(asked, 2, 'moved → synced too');
      // The sync's own change (it calls the plain handler) never asks for another sync.
      store['/werk/john.ics'] = obj('john', 'Appointment with John');
      r = await handlers['calendar:delete'].raw({}, '/werk/john.ics', 'Appointment with John');
      assert.ok(r.ok && r.verified, JSON.stringify(r));
      await wait(20);
      assert.strictEqual(asked, 2, 'sync-made change: no extra sync');
    } finally { global.fetch = realFetch; }
  });

  await t('repeating events: skip or move just one repeat, or delete the whole series, each checked after', async () => {
    const handlers = {};
    const ipc = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const account = { get: async () => ({ kind: 'icloud', auth: 'Basic x', read: [{ url: 'https://c/werk/', name: 'Werk', writable: true }], write: { url: 'https://c/werk/', name: 'Werk' } }), forget: () => {} };
    const series = (uid, title) => ['BEGIN:VCALENDAR', 'BEGIN:VTIMEZONE', 'TZID:Europe/Madrid', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD', 'END:VTIMEZONE',
      'BEGIN:VEVENT', `UID:${uid}`, 'DTSTART;TZID=Europe/Madrid:20991103T090000', 'DTEND;TZID=Europe/Madrid:20991103T100000', 'RRULE:FREQ=WEEKLY;BYDAY=TU', `SUMMARY:${title}`,
      'BEGIN:VALARM', 'TRIGGER:-PT10M', 'ACTION:DISPLAY', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    const store = { '/werk/gym.ics': series('gym', 'Gym'), '/werk/yoga.ics': series('yoga', 'Yoga'), '/werk/team.ics': series('team', 'Team call'), '/werk/stuckgym.ics': series('sg', 'Stuck gym') };
    const realFetch = global.fetch;
    global.fetch = async (url, o = {}) => {
      const path = new URL(url).pathname;
      if (!o.method || o.method === 'GET') return store[path] ? { ok: true, status: 200, headers: { get: () => '"e"' }, text: async () => store[path] } : { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
      if (!path.startsWith('/werk/stuck')) { if (o.method === 'DELETE') delete store[path]; if (o.method === 'PUT') store[path] = o.body; }
      return { ok: true, status: 204, text: async () => '' };
    };
    try {
      require('./info-handlers').registerInfo(ipc, { calendarAccount: account, python: 'python3' });
      // 9:00 Madrid on Tuesday 24 Nov 2099 = 08:00 UTC, as calendar.events gives it
      let r = await handlers['calendar:delete']({}, '/werk/gym.ics', 'Gym', 'Tuesday 24 November 09:00');
      assert.ok(!r.ok && /only this one|scope/.test(r.error), 'a repeat: Hannibal must say which');
      r = await handlers['calendar:delete']({}, '/werk/gym.ics', 'Gym', 'x', '20991124T080000Z', 'this');
      assert.ok(r.ok && r.verified && r.only === 'this one', JSON.stringify(r));
      assert.ok(store['/werk/gym.ics'].includes('EXDATE;TZID=Europe/Madrid:20991124T090000'));
      assert.ok(store['/werk/gym.ics'].includes('RRULE:FREQ=WEEKLY') && store['/werk/gym.ics'].includes('TRIGGER:-PT10M'), 'the series and its alarm stay');
      r = await handlers['calendar:delete']({}, '/werk/gym.ics', 'Gym', 'x', '20991124T100000Z', 'this');
      assert.ok(!r.ok && /not one of its repeats/.test(r.error), 'a time that is not a repeat is refused');
      r = await handlers['calendar:move']({}, '/werk/yoga.ics', '2099-11-25T18:00', undefined, 'Yoga', '20991124T080000Z', 'this');
      assert.ok(r.ok && r.verified && r.only === 'this one', JSON.stringify(r));
      assert.match(store['/werk/yoga.ics'], /BEGIN:VEVENT\r\nRECURRENCE-ID;TZID=Europe\/Madrid:20991124T090000\r\nDTSTART:2099112\dT\d{6}Z\r\nDTEND:/);
      assert.strictEqual((store['/werk/yoga.ics'].match(/BEGIN:VEVENT/g) || []).length, 2);
      r = await handlers['calendar:move']({}, '/werk/yoga.ics', '2099-11-25T19:00', 30, 'Yoga', '20991124T080000Z', 'this');
      assert.ok(r.ok && (store['/werk/yoga.ics'].match(/BEGIN:VEVENT/g) || []).length === 2, 'moving it again replaces the override');
      r = await handlers['calendar:move']({}, '/werk/team.ics', '2099-11-25T18:00', undefined, 'Team call', undefined, 'all');
      assert.ok(!r.ok && /repeat rule/.test(r.error), 'a weekly-on-Tuesday series cannot be moved to a Wednesday here: ' + JSON.stringify(r));
      r = await handlers['calendar:delete']({}, '/werk/team.ics', 'Team call', 'x', undefined, 'all');
      assert.ok(r.ok && r.verified && !store['/werk/team.ics'] && r.only === 'the whole series', JSON.stringify(r));
      r = await handlers['calendar:delete']({}, '/werk/stuckgym.ics', 'Stuck gym', 'x', '20991124T080000Z', 'this');
      assert.ok(!r.ok && r.verified === false, 'server ignored the skip: ' + JSON.stringify(r));
    } finally { global.fetch = realFetch; }
  });

  await t('the questions Fred hears', () => {
    const { summarizeAction } = require('./agent/executor');
    assert.match(summarizeAction({ tool: 'calendar.delete' }, { id: 'x', title: 'Call with Jay', when: 'tomorrow 11:00' }), /Delete “Call with Jay” \(tomorrow 11:00\) from your calendar — delete it\?/);
    assert.match(summarizeAction({ tool: 'calendar.move' }, { id: 'x', title: 'Call with Jay', start: '2026-11-23T15:00' }), /Move “Call with Jay” to Monday 23 November.*15:00 — move it\?/);
    assert.match(summarizeAction({ tool: 'calendar.delete' }, { title: 'Gym', when: 'Tuesday 09:00', scope: 'this', occurrence: 'x' }), /Delete only this one “Gym” \(Tuesday 09:00\); the other repeats stay/);
    assert.match(summarizeAction({ tool: 'calendar.delete' }, { title: 'Gym', scope: 'all' }), /Delete the whole repeating “Gym”, every time it happens/);
    assert.match(summarizeAction({ tool: 'calendar.move' }, { title: 'Gym', start: '2026-11-25T18:00', scope: 'this' }), /Move “Gym” \(only this one; the other repeats stay\) to/);
  });

  console.log(`caldav: ${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
