// ─────────────────────────────────────────────────────────────────────────
// CALENDAR SYNC — Fred's iCloud calendars and his Outlook (Microsoft 365)
// calendar kept in step, both ways (Fred's choice, 7 Dec 2026).
//
//   • iCloud stays the main calendar: Hannibal books into Werk as before.
//   • Every iCloud event (all his calendars) gets a copy in Outlook, so
//     colleagues see when he is busy. Privé copies are marked private.
//   • Every Outlook event (invites, Teams meetings, things made in Outlook)
//     gets a copy in iCloud Werk, so the iPhone and Hannibal see it.
//   • Copies are linked to their original: they are never copied back (no
//     ping-pong, no duplicates). Outlook copies carry a hidden property;
//     iCloud copies have a UID starting "hannibal-sync-".
//   • A change to an original (time, title, place) updates its copy.
//   • Moving or deleting a copy moves or deletes the original, but only for
//     Fred's own plain appointments. A meeting with other people is never
//     moved or cancelled from a copy (that would mail the attendees): its
//     copy is put back, or, when deleted, left out from then on.
//   • An event already in both calendars (same title, same start) is left
//     alone: no copy is made of either.
//
// Window: from now to 31 days ahead; repeats are copied one by one.
// Safety: a run only changes anything when BOTH calendars were read in full;
// at most MAX_DELETES deletions per run (more = held back and logged);
// a delete is only done after checking the other side is really gone.
// Runs on the always-on server only (one place, so nothing races).
// State: links (which copy belongs to which original + what each looked like
// at the last run) in data/calendar-sync.json.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREFIX = 'hannibal-sync-';
const MAX_DELETES = 6;
const MAX_CREATES = 80;
const HOUR = 3600000, DAY = 24 * HOUR;

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const endOf = (e) => (Number(e.endTs) > Number(e.ts) ? Number(e.endTs) : Number(e.ts) + (e.allDay ? DAY : HOUR));
const hashOf = (e) => crypto.createHash('sha1').update([fold(e.title), e.ts, endOf(e), e.allDay ? 1 : 0, fold(e.location)].join('|')).digest('hex').slice(0, 16);
const timesOf = (e) => `${e.ts}|${endOf(e)}|${e.allDay ? 1 : 0}`;
const twinKey = (e) => `${fold(e.title)}|${e.ts}|${e.allDay ? 1 : 0}`;
const iKey = (e) => `${e.uid}|${e.occurrence || ''}`;
const copyUid = (outlookKey) => PREFIX + crypto.createHash('sha1').update(outlookKey).digest('hex').slice(0, 24);

function createStore(file) {
  return {
    load() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return { links: {} }; } },
    save(s) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(s, null, 1)); fs.renameSync(file + '.tmp', file); },
  };
}

// icloud: { list() → { ok, events, partial?, error? }, create(ev,{uid}) → { ok, href }, update(href, ev, {uid}) → { ok },
//           remove(href) → { ok }, exists(href) → true|false|undefined, moveOriginal(src, ev) → { ok }, deleteOriginal(src) → { ok } }
// outlook: { list(fromMs, toMs) → [event], create(src, marker, opts) → event, update(id, ev, opts) → event,
//            remove(id), get(id) → event|null }
//   Outlook events: { id, key, ts, endTs, allDay, title, location, marker, cancelled, declined, plain }
function createCalendarSync({ icloud, outlook, store, now = () => Date.now(), windowDays = 31, startOfToday, log = (...a) => console.log('[cal-sync]', ...a) } = {}) {
  let running = null;
  let last = null;

  async function runOnce() {
    const t = now();
    const from = startOfToday ? startOfToday(t) : t - (t % DAY);
    const to = from + windowDays * DAY;
    const r = { ok: true, at: new Date(t).toISOString(), toOutlook: { created: 0, updated: 0, deleted: 0 }, toICloud: { created: 0, updated: 0, deleted: 0 },
      originalsMoved: 0, originalsDeleted: 0, twins: 0, heldBack: 0, errors: [] };
    const I = await icloud.list();
    if (!I || !I.ok) return { ok: false, error: `iCloud not read: ${(I && I.error) || 'unknown'}; nothing changed` };
    if (I.partial) return { ok: false, error: 'one of the iCloud calendars could not be read; nothing changed this time' };
    let O;
    try { O = await outlook.list(from, to); } catch (e) { return { ok: false, error: `Outlook not read: ${e.message}; nothing changed` }; }

    const live = (e) => endOf(e) > t && e.ts < to;
    const state = store.load() || { links: {} };
    const links = state.links || (state.links = {});
    let deletesLeft = MAX_DELETES, createsLeft = MAX_CREATES;
    const fail = (what, e) => { const m = `${what}: ${e && e.message ? e.message : e}`; r.errors.push(m); log(m); };
    const mayDelete = () => { if (deletesLeft > 0) { deletesLeft--; return true; } r.heldBack++; return false; };

    const iSrc = I.events.filter((e) => e.uid && !String(e.uid).startsWith(PREFIX) && live(e));
    const iCopies = new Map(I.events.filter((e) => String(e.uid || '').startsWith(PREFIX)).map((e) => [e.uid, e]));
    const oSrc = O.filter((e) => !e.marker && !e.cancelled && !e.declined && live(e));
    const oCopies = new Map(O.filter((e) => e.marker).map((e) => [e.marker, e]));

    // Already in both (made by hand in each, or an invite accepted twice): leave both alone.
    const oByTwin = new Map(oSrc.map((e) => [twinKey(e), e]));
    const twinI = new Set(), twinO = new Set();
    for (const e of iSrc) {
      const o = oByTwin.get(twinKey(e));
      if (o && !links[`i:${iKey(e)}`] && !links[`o:${o.key}`]) {
        twinI.add(iKey(e)); twinO.add(o.key);
        // Remembered: if Fred later deletes one of the two, the other is not copied back over.
        links[`i:${iKey(e)}`] = { twin: o.key, title: e.title, seen: t };
        links[`o:${o.key}`] = { twin: iKey(e), title: e.title, seen: t };
      }
    }
    r.twins = Object.values(links).filter((v) => v.twin).length / 2;

    // ── iCloud originals → Outlook copies ──
    for (const s of iSrc) {
      const key = iKey(s);
      const lk = `i:${key}`; const L = links[lk];
      if (L && (L.dismissed || L.twin)) { L.seen = t; continue; }
      const c = oCopies.get(key);
      try {
        if (c) {
          oCopies.delete(key);
          let src = s, copy = c;
          const hs = hashOf(s), hc = hashOf(c);
          if (!L || hs !== L.srcHash) {
            if (hs !== hc) { copy = await outlook.update(c.id, s, { calendar: s.calendar }); r.toOutlook.updated++; }
          } else if (hc !== L.copyHash) {
            // Fred changed the copy in Outlook.
            if (timesOf(c) !== timesOf(s) && s.writable !== false) {
              const mv = await icloud.moveOriginal(s, c);
              if (mv && mv.ok) { src = { ...s, ts: c.ts, endTs: endOf(c), allDay: c.allDay }; r.originalsMoved++; log(`moved iCloud "${s.title}" like its Outlook copy`); }
              else fail(`moving iCloud "${s.title}"`, (mv && mv.error) || 'failed');
            }
            if (hashOf({ ...c }) !== hashOf(src)) { copy = await outlook.update(c.id, src, { calendar: s.calendar }); r.toOutlook.updated++; }
          }
          links[lk] = { srcHash: hashOf(src), copyHash: hashOf(copy), copyId: copy.id || c.id, srcId: s.id, occ: s.occurrence || '', title: s.title, start: src.ts, seen: t };
        } else if (L && L.copyId) {
          // The copy is gone: did Fred delete it in Outlook?
          const there = await outlook.get(L.copyId);
          if (there === null || (there && there.cancelled)) {
            if (s.writable === false) { links[lk] = { ...L, dismissed: true, seen: t }; continue; }
            if (!mayDelete()) continue;
            const d = await icloud.deleteOriginal(s);
            if (d && d.ok) { delete links[lk]; r.originalsDeleted++; log(`deleted iCloud "${s.title}" (its Outlook copy was deleted)`); }
            else fail(`deleting iCloud "${s.title}"`, (d && d.error) || 'failed');
          } // still there (moved beyond the window): leave it
        } else if (createsLeft > 0) {
          createsLeft--;
          const copy = await outlook.create(s, key, { calendar: s.calendar });
          links[lk] = { srcHash: hashOf(s), copyHash: hashOf(copy), copyId: copy.id, srcId: s.id, occ: s.occurrence || '', title: s.title, start: s.ts, seen: t };
          r.toOutlook.created++;
        }
      } catch (e) { fail(`"${s.title}" to Outlook`, e); }
    }

    // ── Outlook originals → iCloud copies ──
    for (const s of oSrc) {
      const lk = `o:${s.key}`; const L = links[lk];
      if (L && (L.dismissed || L.twin)) { L.seen = t; continue; }
      const uid = copyUid(s.key);
      const c = iCopies.get(uid);
      try {
        if (c) {
          iCopies.delete(uid);
          let src = s;
          const hs = hashOf(s), hc = hashOf(c);
          let copyEv = c;
          if (!L || hs !== L.srcHash) {
            if (hs !== hc) { const u = await icloud.update(c.id, s, { uid, reminder: s.reminder }); if (!u || !u.ok) throw new Error((u && u.error) || 'update failed'); copyEv = s; r.toICloud.updated++; }
          } else if (hc !== L.copyHash) {
            // Fred changed the copy in iCloud: only his own plain appointments follow it.
            if (timesOf(c) !== timesOf(s) && s.plain) {
              src = await outlook.update(s.id, { ...s, ts: c.ts, endTs: endOf(c), allDay: c.allDay }, { original: true });
              r.originalsMoved++; log(`moved Outlook "${s.title}" like its iCloud copy`);
            }
            if (hashOf(c) !== hashOf(src)) { const u = await icloud.update(c.id, src, { uid, reminder: s.reminder }); if (!u || !u.ok) throw new Error((u && u.error) || 'update failed'); copyEv = src; r.toICloud.updated++; }
          }
          links[lk] = { srcHash: hashOf(src), copyHash: hashOf(copyEv), copyHref: c.id, srcId: s.id, title: s.title, start: src.ts, seen: t };
        } else if (L && L.copyHref) {
          const there = await icloud.exists(L.copyHref);
          if (there === false) {
            if (!s.plain) { links[lk] = { ...L, dismissed: true, seen: t }; log(`left out "${s.title}" from iCloud (copy deleted; a meeting with others is not cancelled from a copy)`); continue; }
            if (!mayDelete()) continue;
            await outlook.remove(s.id);
            delete links[lk]; r.originalsDeleted++; log(`deleted Outlook "${s.title}" (its iCloud copy was deleted)`);
          }
        } else if (createsLeft > 0) {
          createsLeft--;
          const made = await icloud.create(s, { uid, reminder: s.reminder });
          if (!made || !made.ok) throw new Error((made && made.error) || 'create failed');
          links[lk] = { srcHash: hashOf(s), copyHash: hashOf(s), copyHref: made.href, srcId: s.id, title: s.title, start: s.ts, seen: t };
          r.toICloud.created++;
        }
      } catch (e) { fail(`"${s.title}" to iCloud`, e); }
    }

    // ── copies whose original is gone ──
    for (const [key, c] of oCopies) {
      const lk = `i:${key}`; const L = links[lk];
      if (!L || !live(c)) { if (L && !live(c) && endOf(c) <= t) delete links[lk]; continue; }
      try {
        const there = await icloud.exists(L.srcId);
        // Gone, or one repeat of a series taken out (the series itself is still there).
        if (there === false || (there === true && L.occ)) {
          if (!mayDelete()) continue;
          await outlook.remove(c.id);
          delete links[lk]; r.toOutlook.deleted++; log(`deleted Outlook copy of "${L.title}" (gone from iCloud)`);
        }
      } catch (e) { fail(`removing Outlook copy of "${L.title}"`, e); }
    }
    for (const [uid, c] of iCopies) {
      const entry = Object.entries(links).find(([k, v]) => k.startsWith('o:') && v.copyHref === c.id);
      if (!entry || !live(c)) { if (entry && endOf(c) <= t) delete links[entry[0]]; continue; }
      const [lk, L] = entry;
      try {
        const there = await outlook.get(L.srcId);
        if (there === null || (there && (there.cancelled || there.declined))) {
          if (!mayDelete()) continue;
          const d = await icloud.remove(c.id);
          if (d && d.ok === false) throw new Error(d.error || 'delete failed');
          delete links[lk]; r.toICloud.deleted++; log(`deleted iCloud copy of "${L.title}" (gone from Outlook)`);
        }
      } catch (e) { fail(`removing iCloud copy of "${L.title}"`, e); }
    }

    // Forget links nobody has seen for 45 days (long past events).
    for (const [k, v] of Object.entries(links)) if (!v.seen || v.seen < t - 45 * DAY) delete links[k];
    state.lastRun = r.at;
    store.save(state);
    if (r.heldBack) log(`held back ${r.heldBack} deletion(s): more than ${MAX_DELETES} in one go looks wrong; check the calendars`);
    const changed = r.toOutlook.created + r.toOutlook.updated + r.toOutlook.deleted + r.toICloud.created + r.toICloud.updated + r.toICloud.deleted + r.originalsMoved + r.originalsDeleted;
    if (changed || r.errors.length) log(`→Outlook +${r.toOutlook.created} ~${r.toOutlook.updated} -${r.toOutlook.deleted} | →iCloud +${r.toICloud.created} ~${r.toICloud.updated} -${r.toICloud.deleted} | originals moved ${r.originalsMoved}, deleted ${r.originalsDeleted}${r.errors.length ? ` | ${r.errors.length} error(s)` : ''}`);
    return r;
  }

  // A run asked for while one is going (Fred just deleted or moved something at
  // the desk) gets one more run right after it: the current run may have read
  // the calendars before that change, and the change must not wait 5 minutes.
  let again = null;
  async function run({ fresh = false } = {}) {
    if (running) {
      if (!fresh) return running;
      if (!again) again = running.then(() => { again = null; return run(); });
      return again;
    }
    running = runOnce().catch((e) => ({ ok: false, error: e.message })).finally(() => { running = null; });
    last = await running;
    return last;
  }
  let timer = null;
  return {
    run,
    busy: () => Boolean(running),
    status: () => ({ ok: true, running: Boolean(timer), last }),
    start(everyMs = 5 * 60000) {
      if (timer) return;
      setTimeout(() => run().catch(() => {}), 30000).unref?.();
      timer = setInterval(() => run().catch(() => {}), everyMs);
      if (timer.unref) timer.unref();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

module.exports = { createCalendarSync, createStore, hashOf, copyUid, PREFIX, MAX_DELETES };
