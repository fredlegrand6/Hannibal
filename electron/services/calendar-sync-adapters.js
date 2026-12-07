// ─────────────────────────────────────────────────────────────────────────
// The two calendars as calendar-sync.js sees them: iCloud over CalDAV (the
// same account and handlers Hannibal books with, info-handlers.js) and
// Outlook over Microsoft Graph (the same sign-in as the mail, outlook-mail.js).
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const assist = require('./calendar-assist');
const { PREFIX } = require('./calendar-sync');

// Hidden mark on every Outlook copy: which iCloud event it came from.
const PROP = 'String {3c2d6a3e-9f0b-4d7a-8a51-6b1d2c7e4f90} Name HannibalSyncFrom';
const DAY = 86400000;

const pad = (n) => String(n).padStart(2, '0');
const ymd8 = (d) => `${d.y}${pad(d.mo)}${pad(d.d)}`;
const isoDay = (d) => `${d.y}-${pad(d.mo)}-${pad(d.d)}`;
const utc = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const esc = (v) => String(v || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const endOf = (e) => (Number(e.endTs) > Number(e.ts) ? Number(e.endTs) : Number(e.ts) + (e.allDay ? DAY : 3600000));

// An iCloud copy of an Outlook event.
function copyIcs(ev, { uid, tz, now = Date.now(), reminder = null }) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Hannibal//Calendar sync//EN', 'BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${utc(now)}`];
  if (ev.allDay) {
    const a = assist.dayOf(ev.ts, tz); let b = assist.dayOf(endOf(ev), tz);
    if (ymd8(b) <= ymd8(a)) b = assist.addDays(a, 1);
    lines.push(`DTSTART;VALUE=DATE:${ymd8(a)}`, `DTEND;VALUE=DATE:${ymd8(b)}`);
  } else {
    lines.push(`DTSTART:${utc(ev.ts)}`, `DTEND:${utc(endOf(ev))}`);
  }
  lines.push(`SUMMARY:${esc(String(ev.title || '(no title)').slice(0, 250))}`);
  if (ev.location) lines.push(`LOCATION:${esc(ev.location)}`);
  lines.push(`DESCRIPTION:${esc('Copied from Outlook by Hannibal. Moving or deleting it here does the same in Outlook (for your own appointments).')}`, 'X-HANNIBAL-SYNC:outlook');
  const rm = Number(reminder);
  if (!ev.allDay && reminder != null && Number.isFinite(rm) && rm >= 0 && rm <= 7 * 1440) {
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(ev.title)}`, rm === 0 ? 'TRIGGER;RELATED=START:PT0M' : `TRIGGER;RELATED=START:-PT${Math.round(rm)}M`, 'END:VALARM');
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

function icloudAdapter({ fetchCalendar, calendarAccount, calendarMove, calendarDelete, tz, env = process.env, fetchFn = (...a) => fetch(...a), now = () => Date.now() }) {
  async function account() {
    const a = await calendarAccount.get();
    if (a.error) throw new Error(a.error);
    return a;
  }
  const abs = (a, href) => new URL(href, (a.write || a.read[0]).url).toString();
  async function target(a) {
    const p = assist.pickCalendar(a, undefined, { env });
    if (p.error) throw new Error(p.error);
    return p.calendar;
  }
  return {
    async list() {
      const a = await account();
      const r = await fetchCalendar(31);
      if (!r.ok) return r;
      const writable = new Map(a.read.map((c) => [c.name, c.writable !== false]));
      return { ok: true, partial: Boolean(r.partial), events: r.events.map((e) => ({ ...e, writable: writable.get(e.calendar) !== false })) };
    },
    async create(ev, { uid, reminder }) {
      const a = await account();
      const cal = await target(a);
      const url = `${cal.url.replace(/\/?$/, '/')}${encodeURIComponent(uid)}.ics`;
      const res = await fetchFn(url, { method: 'PUT', headers: { Authorization: a.auth, 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' },
        body: copyIcs(ev, { uid, tz: tz(), now: now(), reminder }), signal: AbortSignal.timeout(15000) });
      if (!res.ok && res.status !== 412) return { ok: false, error: `caldav ${res.status}` };
      return { ok: true, href: new URL(url).pathname };
    },
    async update(href, ev, { uid, reminder }) {
      if (!String(uid || '').startsWith(PREFIX)) return { ok: false, error: 'not a sync copy' };
      const a = await account();
      const res = await fetchFn(abs(a, href), { method: 'PUT', headers: { Authorization: a.auth, 'Content-Type': 'text/calendar; charset=utf-8' },
        body: copyIcs(ev, { uid, tz: tz(), now: now(), reminder }), signal: AbortSignal.timeout(15000) });
      return res.ok ? { ok: true } : { ok: false, error: `caldav ${res.status}` };
    },
    async remove(href) {
      if (!decodeURIComponent(String(href)).includes(PREFIX)) return { ok: false, error: 'refusing to delete an event that is not a sync copy' };
      const a = await account();
      const res = await fetchFn(abs(a, href), { method: 'DELETE', headers: { Authorization: a.auth }, signal: AbortSignal.timeout(15000) });
      return res.ok || res.status === 404 || res.status === 410 ? { ok: true } : { ok: false, error: `caldav ${res.status}` };
    },
    async exists(href) {
      try {
        const a = await account();
        const res = await fetchFn(abs(a, href), { method: 'GET', headers: { Authorization: a.auth }, signal: AbortSignal.timeout(15000) });
        if (res.status === 404 || res.status === 410) return false;
        return res.ok ? true : undefined;
      } catch (_) { return undefined; }
    },
    // Fred moved the Outlook copy: move the iCloud original the same way.
    moveOriginal(src, to) {
      const z = tz();
      const start = to.allDay ? isoDay(assist.dayOf(to.ts, z)) : assist.isoLocal(to.ts, z);
      const minutes = Math.round((endOf(to) - to.ts) / 60000);
      return calendarMove(null, src.id, start, minutes, src.title, src.occurrence, src.occurrence ? 'this' : undefined);
    },
    deleteOriginal(src) {
      return calendarDelete(null, src.id, src.title, '', src.occurrence, src.occurrence ? 'this' : undefined);
    },
  };
}

function outlookAdapter({ graph, tz, myAddress = async () => '' }) {
  const SELECT = 'id,iCalUId,subject,start,end,isAllDay,location,isCancelled,responseStatus,isOrganizer,attendees,type,originalStart,isReminderOn,reminderMinutesBeforeStart';
  const EXPAND = `singleValueExtendedProperties($filter=${encodeURIComponent(`id eq '${PROP}'`)})`;
  const UTC = { Prefer: 'outlook.timezone="UTC"' };
  const msOf = (dt, allDay) => {
    const s = String(dt || '').replace(/\.\d+$/, '');
    if (allDay) { const [y, mo, d] = s.slice(0, 10).split('-').map(Number); return assist.wallMs(y, mo, d, 0, 0, tz()); }
    return Date.parse(s + 'Z');
  };
  function norm(e, me = '') {
    const allDay = Boolean(e.isAllDay);
    const marker = ((e.singleValueExtendedProperties || []).find((p) => p.id && p.id.toLowerCase().includes('hannibalsyncfrom')) || {}).value || null;
    const others = (e.attendees || []).filter((x) => String((x.emailAddress && x.emailAddress.address) || '').toLowerCase() !== me);
    return { id: e.id, key: `${e.iCalUId || e.id}|${e.originalStart || ''}`, ts: msOf(e.start && e.start.dateTime, allDay), endTs: msOf(e.end && e.end.dateTime, allDay),
      allDay, title: e.subject || '(no title)', location: (e.location && e.location.displayName) || '', marker,
      cancelled: Boolean(e.isCancelled), declined: (e.responseStatus && e.responseStatus.response) === 'declined',
      plain: e.isOrganizer !== false && others.length === 0, reminder: e.isReminderOn ? Number(e.reminderMinutesBeforeStart) || 0 : null };
  }
  const when = (ev) => {
    if (ev.allDay) {
      const a = assist.dayOf(ev.ts, tz()); let b = assist.dayOf(endOf(ev), tz());
      if (isoDay(b) <= isoDay(a)) b = assist.addDays(a, 1);
      return { start: { dateTime: `${isoDay(a)}T00:00:00`, timeZone: 'UTC' }, end: { dateTime: `${isoDay(b)}T00:00:00`, timeZone: 'UTC' }, isAllDay: true };
    }
    return { start: { dateTime: new Date(ev.ts).toISOString().slice(0, 19), timeZone: 'UTC' }, end: { dateTime: new Date(endOf(ev)).toISOString().slice(0, 19), timeZone: 'UTC' }, isAllDay: false };
  };
  return {
    async list(fromMs, toMs) {
      const me = String(await myAddress()).toLowerCase();
      const out = [];
      let url = `/me/calendarView?startDateTime=${new Date(fromMs).toISOString()}&endDateTime=${new Date(toMs).toISOString()}&$top=200&$select=${SELECT}&$expand=${EXPAND}`;
      for (let page = 0; url && page < 20; page++) {
        const j = await graph('GET', url, null, UTC);
        for (const e of j.value || []) out.push(norm(e, me));
        url = j['@odata.nextLink'] || null;
      }
      return out;
    },
    async create(src, marker, { calendar } = {}) {
      const e = await graph('POST', '/me/events', {
        subject: String(src.title || '(no title)').slice(0, 250), ...when(src),
        ...(src.location ? { location: { displayName: src.location } } : {}),
        body: { contentType: 'text', content: `Copied from your iCloud calendar${calendar ? ` (${calendar})` : ''} by Hannibal. Moving or deleting it here does the same in iCloud.` },
        isReminderOn: false, showAs: 'busy', sensitivity: /priv/i.test(String(calendar || '')) ? 'private' : 'normal',
        singleValueExtendedProperties: [{ id: PROP, value: marker }],
      }, UTC);
      return { ...norm(e), marker };
    },
    async update(id, ev, { original } = {}) {
      const patch = original ? when(ev) : { subject: String(ev.title || '(no title)').slice(0, 250), ...when(ev), location: { displayName: ev.location || '' } };
      const e = await graph('PATCH', `/me/events/${encodeURIComponent(id)}`, patch, UTC);
      return norm(e);
    },
    async remove(id) {
      try { await graph('DELETE', `/me/events/${encodeURIComponent(id)}`); } catch (e) { if (e.status !== 404) throw e; }
      return { ok: true };
    },
    async get(id) {
      try { return norm(await graph('GET', `/me/events/${encodeURIComponent(id)}?$select=${SELECT}`, null, UTC)); } catch (e) { if (e.status === 404) return null; throw e; }
    },
  };
}

// A trial run: reads for real, writes nothing, lists what it would have done.
function dryRun(adapter, side, plan) {
  const say = (what, ev) => plan.push(`${side}: ${what} "${(ev && ev.title) || ''}"${ev && ev.ts ? ` ${new Date(ev.ts).toISOString().slice(0, 16).replace('T', ' ')}Z` : ''}`);
  return { ...adapter,
    create: async (ev, ...rest) => { say('create copy of', ev); return side === 'iCloud' ? { ok: true, href: `/dry/${rest[0] && rest[0].uid}` } : { ...ev, id: `dry-${plan.length}`, marker: rest[0] }; },
    update: async (id, ev) => { say('update', ev); return side === 'iCloud' ? { ok: true } : { ...ev, id }; },
    remove: async (id) => { say('delete copy', { title: id }); return { ok: true }; },
    moveOriginal: async (src) => { say('move original', src); return { ok: true }; },
    deleteOriginal: async (src) => { say('delete original', src); return { ok: true }; },
  };
}

module.exports = { icloudAdapter, outlookAdapter, copyIcs, dryRun, PROP };
