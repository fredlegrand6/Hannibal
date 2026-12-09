// Desk reminders, kept safe on the always-on server.
//
// Why (9 Dec): reminders Hannibal set at the desk live in the Mac's
// data/reminders.json and only the Mac fires them. On 8 Dec Fred closed the
// MacBook at ~09:31; the 09:40 and 14:25 reminders sat on the sleeping Mac and
// only went off when it woke at 05:26 the next morning, ~20 hours late.
//
// Now the desk sends its list of reminders to the server (on link, on every
// change, and every few minutes). The server keeps a copy here. If one is due
// and the desk hasn't said "I've got it" within GRACE (1 min) — the Mac is
// asleep, shut or off — the server sends it to Fred's phone itself. When the
// Mac comes back, it asks before firing a late one, so Fred never gets it twice.
//
// One entry: { id, message, triggerTs, firedBy: null | 'desk' | 'server' | 'failed' (gave up, left to the desk),
//              firedTs, delivered, deliveryError, seenTs }
const fs = require('fs');
const path = require('path');

const GRACE_MS = 60 * 1000;              // the desk fires within ~20 s when awake
const KEEP_MS = 7 * 24 * 3600 * 1000;    // fired ones are remembered a week
const MAX_TRIES = 10;                    // ~5 min of retries at the server's 30 s tick

function createDeskReminderBackup({ filePath, now = () => Date.now(), graceMs = GRACE_MS } = {}) {
  const read = () => {
    try { const j = JSON.parse(fs.readFileSync(filePath, 'utf8')); return Array.isArray(j.reminders) ? j.reminders : []; }
    catch (_) { return []; }
  };
  const write = (list) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ reminders: list }, null, 2));
    fs.renameSync(tmp, filePath);
  };
  const prune = (list) => list.filter((r) => !r.firedBy || now() - Number(r.firedTs || 0) < KEEP_MS);
  const fmt = (ts) => new Date(ts).toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

  // The desk's whole list. Unfired ones are (re)stored with the desk's time and
  // text (a moved reminder moves here too); ones gone from the desk list were
  // cancelled there. Fired on the desk = done. Returns the ones the server sent
  // while the Mac was away, so the desk marks them fired without saying them.
  function sync(deskList) {
    const desk = (Array.isArray(deskList) ? deskList : []).filter((r) => r && r.id && Number.isFinite(Number(r.triggerTs)));
    const mine = new Map(read().map((r) => [r.id, r]));
    const out = [];
    const seen = new Set();
    for (const d of desk) {
      seen.add(d.id);
      const have = mine.get(d.id);
      if (have && have.firedBy === 'server') { out.push(have); continue; }   // we already sent it
      // Claimed by the desk / given up, at the same time: keep that (a moved one starts fresh).
      if (have && have.firedBy && !d.fired && Number(have.triggerTs) === Number(d.triggerTs)) { out.push(have); continue; }
      if (d.fired) {
        if (have) out.push({ ...have, firedBy: have.firedBy || 'desk', firedTs: have.firedTs || Number(d.firedTs) || now() });
        continue;                                                           // fired at the desk, nothing new to keep
      }
      out.push({ id: String(d.id), message: String(d.message || ''), triggerTs: Number(d.triggerTs), firedBy: null, seenTs: now() });
    }
    // Not on the desk any more: cancelled there (unless we sent it already).
    for (const r of mine.values()) if (!seen.has(r.id) && r.firedBy) out.push(r);
    write(prune(out));
    return { ok: true, serverFired: out.filter((r) => r.firedBy === 'server').map((r) => ({ id: r.id, firedTs: r.firedTs, delivered: r.delivered })) };
  }

  // The desk is about to fire one. If the server sent it already, say so (the
  // desk then stays quiet); otherwise the desk has it and the server won't.
  function claim(id) {
    const list = read();
    const r = list.find((x) => x.id === String(id));
    if (!r) return { ok: true, claimed: true, known: false };
    if (r.firedBy === 'server') return { ok: true, firedByServer: true, firedTs: r.firedTs, delivered: r.delivered };
    if (!r.firedBy || r.firedBy === 'failed') { r.firedBy = 'desk'; r.firedTs = now(); write(list); }
    return { ok: true, claimed: true };
  }

  // Due + GRACE passed and the desk never claimed it: the server takes it.
  function takeDue() {
    const list = read();
    const t = now();
    const due = list.filter((r) => !r.firedBy && Number(r.triggerTs) + graceMs <= t);
    if (!due.length) return [];
    for (const r of due) { r.firedBy = 'server'; r.firedTs = t; }
    write(list);
    return due.map((r) => ({ id: r.id, message: r.message, triggerTs: r.triggerTs }));
  }

  // Not delivered: put it back so the next tick tries again, and so the desk
  // (if it wakes) still says it. After MAX_TRIES it is left to the desk alone.
  function markDelivered(id, ok, error) {
    const list = read();
    const r = list.find((x) => x.id === id);
    if (!r) return;
    if (ok) { r.delivered = true; delete r.deliveryError; write(list); return; }
    r.tries = (Number(r.tries) || 0) + 1;
    r.deliveryError = String(error || '').slice(0, 200);
    if (r.tries >= MAX_TRIES) { r.firedBy = 'failed'; r.delivered = false; }
    else { r.firedBy = null; delete r.firedTs; }
    write(list);
  }

  // For "what's coming up" while the Mac is asleep (its own list unreachable).
  function upcoming() {
    return read().filter((r) => !r.firedBy).sort((a, b) => a.triggerTs - b.triggerTs)
      .map((r) => ({ id: r.id, message: r.message, when: fmt(r.triggerTs), triggerTs: r.triggerTs }));
  }
  // The ones the server sent for the desk lately (for "did it go off?").
  function recent(hours = 48) {
    const since = now() - Math.max(1, Number(hours) || 48) * 3600000;
    const sent = read().filter((r) => (r.firedBy === 'server' || r.firedBy === 'failed') && Number(r.firedTs || r.seenTs) >= since);
    return {
      wentOff: sent.filter((r) => r.firedBy === 'server').map((r) => ({ id: r.id, message: r.message, due: fmt(r.triggerTs), wentOff: fmt(r.firedTs), note: 'sent to the phone by the server (the Mac was away)' })),
      missed: sent.filter((r) => r.firedBy === 'failed').map((r) => ({ id: r.id, message: r.message, due: fmt(r.triggerTs), why: `sending it failed${r.deliveryError ? ': ' + r.deliveryError : ''}` })),
    };
  }

  return { sync, claim, takeDue, markDelivered, upcoming, recent };
}

module.exports = { createDeskReminderBackup, GRACE_MS };
