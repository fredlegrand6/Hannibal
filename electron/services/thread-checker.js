// ─────────────────────────────────────────────────────────────────────────
// THREAD CHECKER: Hannibal's threads follow what really happened, without
// Fred having to tell him (Fred's brief, 15 Dec 2026).
//
// On 15 Dec the morning brief listed fixes Fred had already shipped as still
// open: merges and deploys never reached the threads, and outside events were
// only worked in after a conversation. This runs on the SERVER every 10
// minutes and once more right before the morning brief:
//
//   1. GitHub: the desk's self-update reports each merged PR (number, title,
//      commit lines) and when it is live (server deployed, desk restarted).
//      Merged + live may close a thread; merged, not live yet = a note only.
//   2. Mail: what Fred SENT (Outlook Sent Items). A reply in the same mail
//      conversation may close a "decide whether to reply" thread; a mail to
//      the same person on another subject is only flagged.
//   3. Calendar: new bookings (may close "book this"), meetings that took
//      place, moved and removed events (notes / flags). The first run only
//      takes a snapshot.
//   4. Morning brief: the check runs first; each UNSURE thread becomes one
//      question, asked once (askedDay), never again.
//
// One cheap Claude call per batch of new evidence decides done / note / flag.
// The code holds the rules: unsure → flag, never close on evidence that can't
// close, Fred's later word wins (threads.autoChange), and every change (and
// every skip) goes to data/thread-changes.log with its source. Nothing is
// sent, booked or deleted: only Hannibal's own thread status changes.
// Off switch: HANNIBAL_THREAD_CHECK=0.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const DAY = 86400000;
const HORIZON_DAYS = 14;
const MAX_BATCH = 40;
const MAX_DONE = 800;
const MAX_QUEUE = 300;

const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const isReplySubject = (s) => /^\s*(re|aw|antw|sv|rif|ref|réf)\s*:/i.test(String(s || ''));

function dayIn(ms, tz) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)); } catch (_) { return new Date(ms).toISOString().slice(0, 10); }
}
function labelIn(ms, tz, withTime = false) {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz || undefined, day: 'numeric', month: 'short', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) }).format(new Date(ms));
  } catch (_) { return new Date(ms).toISOString().slice(0, withTime ? 16 : 10); }
}

const CHECK_PROMPT = `You keep Hannibal's THREADS (what Fred and his AI assistant Hannibal are working on) in line with what really happened.
You get the OPEN threads and new EVIDENCE from outside the chat: GitHub merges/deploys of Hannibal's own code, mail Fred sent, and calendar changes. Each evidence item says whether it CAN CLOSE a thread.
For each thread that a piece of evidence is clearly about, choose ONE action:
- "done": the evidence shows the thread's work is finished (a PR that fixes exactly this is merged AND live; Fred replied in that same mail conversation to a "decide whether to reply" thread; the thing to book is booked). Only with evidence that CAN CLOSE, and only when you are sure.
- "note": the evidence is a step, not the end (merged but not live yet, a meeting took place, an event moved or was removed). Give the step in one short line.
- "flag": it may be finished but you are not sure (partial match, a mail to the same person on another subject, a meeting took place that may have settled it). Give one short yes/no question for Fred, e.g. "Is the camera speaker check done? PR #112 looks like it."
Rules: match by MEANING (a PR about "camera-assisted speaker check" closes the thread "check speaker with the camera"). Most evidence matches no thread: then say nothing about it. Never invent threads. When in doubt between done and flag, flag. Set "sure" to true only when there is no reasonable doubt.
Answer with JSON only:
{"changes":[{"thread":"thread id","evidence":["evidence id"],"action":"done|note|flag","sure":true,"note":"one short line: what happened","question":"for flag only"}]}`;

function parseChanges(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try { const j = JSON.parse(m[0]); return Array.isArray(j.changes) ? j.changes : null; } catch (_) { return null; }
}

function cleanEvidence(e, now) {
  if (!e || !e.id || !String(e.text || '').trim()) return null;
  const kind = ['github', 'mail', 'calendar'].includes(e.kind) ? e.kind : null;
  if (!kind) return null;
  return {
    id: clip(e.id, 120), kind, when: Number(e.when) || now, text: clip(e.text, 700),
    canClose: e.canClose === true, source: clip(e.source || kind, 30), ...(e.stage ? { stage: String(e.stage) } : {}), tries: Number(e.tries) || 0,
  };
}

// opts: threads (createThreadStore), think(system, user) → text, mail { sentSince(iso) },
//       calendar(days) → { ok, events, partial }, statePath, logPath, now, tz(), log, env
function createThreadChecker(opts = {}) {
  const { threads } = opts;
  const now = opts.now || (() => Date.now());
  const tz = opts.tz || (() => undefined);
  const env = opts.env || process.env;
  const log = opts.log || ((...a) => console.log('[thread-check]', ...a));
  const statePath = opts.statePath;
  const logPath = opts.logPath || (statePath ? path.join(path.dirname(statePath), 'thread-changes.log') : null);
  const enabled = () => !/^(0|false|off|no)$/i.test(env.HANNIBAL_THREAD_CHECK || '');

  let state = {};
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')) || {}; } catch (_) { state = {}; }
  state.queue = (Array.isArray(state.queue) ? state.queue : []).map((e) => cleanEvidence(e, now())).filter(Boolean);
  state.done = Array.isArray(state.done) ? state.done : [];
  const save = () => {
    if (!statePath) return;
    try { fs.mkdirSync(path.dirname(statePath), { recursive: true }); const tmp = `${statePath}.tmp`; fs.writeFileSync(tmp, JSON.stringify(state, null, 1)); fs.renameSync(tmp, statePath); } catch (e) { log('save failed:', e.message); }
  };
  const seen = (id) => state.done.includes(id) || state.queue.some((q) => q.id === id);
  const finish = (ids) => {
    state.done = [...state.done, ...ids].slice(-MAX_DONE);
    state.queue = state.queue.filter((q) => !ids.includes(q.id));
  };

  function writeLog(entry) {
    if (!logPath) return;
    try { fs.appendFileSync(logPath, `${JSON.stringify({ at: now(), ...entry })}\n`); } catch (e) { log('log failed:', e.message); }
  }
  function readLog() {
    if (!logPath) return [];
    try { return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean); } catch (_) { return []; }
  }

  // ── 1. GitHub (from the desk's self-update) ──
  function addEvidence(items) {
    let n = 0;
    for (const raw of Array.isArray(items) ? items : []) {
      const e = cleanEvidence(raw, now());
      if (!e || seen(e.id)) continue;
      state.queue.push(e); n += 1;
    }
    if (state.queue.length > MAX_QUEUE) state.queue = state.queue.slice(-MAX_QUEUE);
    if (n) save();
    return { ok: true, added: n };
  }

  // ── 2. Mail Fred sent ──
  async function collectMail() {
    if (!opts.mail || !opts.mail.sentSince) return;
    const started = now();
    const since = state.mailSince || started - 3 * DAY;
    let r;
    try { r = await opts.mail.sentSince(new Date(since - 60000).toISOString()); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r || !r.ok) { if (r && r.error) log('sent mail not read:', r.error); return; }
    for (const m of r.messages || []) {
      const id = `mail:${m.id}`;
      if (seen(id)) continue;
      const when = Date.parse(m.sent) || started;
      const reply = isReplySubject(m.subject);
      const to = (m.to || []).map((x) => (x.name && x.address && x.name !== x.address ? `${x.name} <${x.address}>` : x.address || x.name)).filter(Boolean).join(', ');
      state.queue.push({
        id, kind: 'mail', when, canClose: reply, source: `mail ${labelIn(when, tz())}`, tries: 0,
        text: clip(`Fred sent a mail${reply ? ' (a reply in an existing mail conversation)' : ' (a new mail, not a reply)'} to ${to || '?'} on ${labelIn(when, tz(), true)}, subject "${m.subject || '(none)'}"${m.preview ? `: ${m.preview}` : ''}`, 700),
      });
    }
    // Not all read (a very busy stretch): continue from the last one read next time.
    const last = (r.messages || []).at(-1);
    state.mailSince = r.more && last && Date.parse(last.sent) ? Date.parse(last.sent) : started;
  }

  // ── 3. Calendar: compare with the last look ──
  const calKey = (e) => `${e.uid || e.id || e.title}|${e.ts}`;
  async function collectCalendar() {
    if (!opts.calendar) return;
    let r;
    try { r = await opts.calendar(HORIZON_DAYS); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r || !r.ok || r.partial) { if (r && r.error) log('calendar not read:', r.error); return; }   // an incomplete list would look like deletions
    const at = now();
    const current = {};
    for (const e of r.events || []) current[calKey(e)] = { uid: e.uid || e.id || '', title: clip(e.title, 120), ts: e.ts, endTs: e.endTs || e.ts + 3600000, repeats: !!e.repeats, location: clip(e.location, 80) };
    const prev = state.cal && state.cal.events;
    const prevAt = (state.cal && state.cal.at) || 0;
    // Where the last look ended (the calendar reads to local midnight, 14 days on).
    const prevUntil = (state.cal && state.cal.until) || prevAt + HORIZON_DAYS * DAY - 2 * 3600000;
    state.cal = { at, events: current, ...(r.until ? { until: r.until } : {}) };
    if (!prev) { log(`calendar snapshot taken (${Object.keys(current).length} events)`); return; }
    const when = (e) => `${labelIn(e.ts, tz(), true)}${e.location ? ` at ${e.location}` : ''}`;
    const add = (id, e, text, canClose, ts) => {
      if (seen(id)) return;
      state.queue.push({ id, kind: 'calendar', when: ts, canClose, source: `calendar ${labelIn(ts, tz())}`, text: clip(text, 700), tries: 0 });
    };
    const prevUids = new Set(Object.values(prev).map((e) => e.uid));
    const curUids = new Set(Object.values(current).map((e) => e.uid));
    for (const [k, e] of Object.entries(current)) {
      if (prev[k]) continue;
      const moved = Object.entries(prev).find(([pk, p]) => p.uid && p.uid === e.uid && !current[pk]);
      if (moved && !e.repeats) { add(`cal:moved:${k}`, e, `Calendar: "${e.title}" was moved from ${when(moved[1])} to ${when(e)}`, true, at); continue; }
      if (e.uid && prevUids.has(e.uid)) continue;                         // another occurrence of a known series
      if (e.ts >= prevUntil) continue;                                    // only came into view (14 days ahead), not new
      add(`cal:booked:${e.uid || k}`, e, `Calendar: new event booked: "${e.title}" on ${when(e)}${e.repeats ? ' (repeating)' : ''}`, true, at);
    }
    for (const [k, p] of Object.entries(prev)) {
      if (current[k]) continue;
      if (p.uid && curUids.has(p.uid)) continue;                          // moved (above) or a series going on
      if (p.ts <= at) {
        if (p.repeats) continue;                                          // a daily stand-up is no news
        add(`cal:happened:${k}`, p, `Calendar: "${p.title}" took place on ${when(p)}`, false, p.endTs);
      } else {
        add(`cal:removed:${k}`, p, `Calendar: "${p.title}" on ${when(p)} was removed or cancelled`, false, at);
      }
    }
  }

  // ── the check itself ──
  let running = null;
  function run({ reason = 'timer' } = {}) {
    if (!enabled()) return Promise.resolve({ ok: false, skipped: 'off (HANNIBAL_THREAD_CHECK=0)' });
    if (running) return running;
    running = (async () => {
      try {
        await collectMail();
        await collectCalendar();
        save();
        if (!state.queue.length) return { ok: true, evidence: 0, changes: [] };
        const open = threads.open();
        if (!open.length) { finish(state.queue.map((q) => q.id)); save(); return { ok: true, evidence: 0, changes: [], note: 'no open threads' }; }
        const batch = state.queue.slice(0, MAX_BATCH);
        const shown = open.slice(0, 80).map((t) => ({
          id: t.id, title: t.title, status: t.status, note: t.statusNote || undefined, people: t.people.length ? t.people : undefined,
          projects: t.projects.length ? t.projects : undefined, waiting_on: t.waitingOn || undefined, unsure: t.flag ? t.flag.why : undefined,
        }));
        const input = `OPEN THREADS:\n${JSON.stringify(shown)}\n\nEVIDENCE:\n${batch.map((e) => `- [${e.id}] (${e.kind}; CAN CLOSE: ${e.canClose ? 'yes' : 'no'}) ${e.text}`).join('\n')}`;
        let changes = null;
        try { changes = parseChanges(await opts.think(CHECK_PROMPT, input)); } catch (e) { log('Claude pass failed:', e && e.message); }
        if (!changes) {
          for (const e of batch) e.tries += 1;
          finish(batch.filter((e) => e.tries >= 3).map((e) => e.id));        // after 3 failed passes: let it go
          save();
          return { ok: false, error: 'no answer from the check' };
        }
        const out = [];
        for (const c of changes) {
          const evidence = (Array.isArray(c.evidence) ? c.evidence : [c.evidence]).map((id) => batch.find((e) => e.id === String(id))).filter(Boolean);
          if (!evidence.length || !c.thread) continue;
          let action = ['done', 'note', 'flag'].includes(c.action) ? c.action : null;
          if (!action) continue;
          // The rules live here, not in the model's hands.
          if (action === 'done' && c.sure !== true) action = 'flag';
          if (action === 'done' && !evidence.some((e) => e.canClose)) action = evidence.every((e) => e.kind === 'github') ? 'note' : 'flag';
          const lead = evidence.find((e) => e.canClose) || evidence[0];
          const note = clip(c.note, 200) || clip(lead.text, 200);
          const r = threads.autoChange({
            id: String(c.thread), action, note, why: note, question: clip(c.question, 200), source: lead.source,
            evidence: evidence.map((e) => ({ id: e.id, when: e.when })),
          });
          const entry = { thread: String(c.thread), title: r.title, action, from: r.from, to: r.to, source: lead.source,
            evidence: evidence.map((e) => e.id), proof: clip(lead.text, 300), note, ...(action === 'flag' ? { question: clip(c.question, 200) } : {}),
            ...(r.skipped ? { skipped: r.skipped } : {}), reason };
          if (r.title) writeLog(entry);
          out.push(entry);
        }
        finish(batch.map((e) => e.id));
        save();
        const applied = out.filter((x) => !x.skipped);
        if (applied.length) log(`${reason}: ${applied.map((x) => `${x.title} → ${x.action} (${x.source})`).join('; ')}`);
        return { ok: true, evidence: batch.length, changes: out, more: state.queue.length };
      } catch (e) {
        log('check failed:', e.message);
        return { ok: false, error: e.message };
      } finally { running = null; }
    })();
    return running;
  }

  // ── 4. Right before the morning brief ──
  async function forBrief() {
    if (!enabled()) return '';
    const limit = new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'took too long' }), Number(env.HANNIBAL_THREAD_CHECK_BRIEF_S || 90) * 1000).unref?.());
    // Everything queued gets checked (a few batches at most).
    for (let i = 0; i < 4; i += 1) {
      const r = await Promise.race([run({ reason: 'brief' }), limit]);
      if (!r || !r.ok || !r.more) break;
    }
    const today = dayIn(now(), tz());
    // Both briefs of one morning (desk voice + phone) are the same brief.
    if (!state.brief || state.brief.day !== today) state.brief = { day: today, since: (state.brief && state.brief.at) || now() - DAY, at: now() };
    save();
    const open = threads.open();
    const ask = open.filter((t) => t.flag && (!t.flag.askedDay || t.flag.askedDay === today)).slice(0, 3);
    threads.markAsked(ask.map((t) => t.id), today);
    const closed = readLog().filter((x) => x.action === 'done' && !x.skipped && x.at > state.brief.since).slice(-6);
    let note = '\n\nTHREADS, CHECKED JUST NOW against GitHub merges and deploys, mail Fred sent and the calendar:';
    if (closed.length) note += `\nClosed by themselves since the last brief (you may say so in one short sentence; never list them as open or to do):\n${closed.map((x) => `- ${x.title} (${x.source})`).join('\n')}`;
    if (ask.length) note += `\nAsk Fred about these ONCE, one short question each, near the end (they are asked today only, never again):\n${ask.map((t) => `- ${t.flag.question || `Is "${t.title}" finished?`}`).join('\n')}`;
    note += '\nOnly bring up an open thread if it changed since yesterday or is due today. Never present a closed one, or one marked UNSURE, as still to do.';
    return note;
  }

  // "Why did you close X?" / "What changed by itself?"
  function changes({ query = '', days = 7, limit = 15 } = {}) {
    const since = now() - Math.max(1, Number(days) || 7) * DAY;
    const words = String(query || '').toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    const list = readLog().filter((x) => x.at >= since)
      .filter((x) => !words.length || words.some((w) => `${x.title} ${x.note} ${x.proof} ${x.source}`.toLowerCase().includes(w)))
      .slice(-Math.min(Math.max(Number(limit) || 15, 1), 50)).reverse()
      .map((x) => ({ when: labelIn(x.at, tz(), true), thread: x.title, change: x.skipped ? `not changed: ${x.skipped}` : (x.action === 'done' ? 'closed' : x.action === 'flag' ? 'marked unsure' : 'note added'),
        source: x.source, why: x.proof, note: x.note, ...(x.question ? { question: x.question } : {}) }));
    return { ok: true, count: list.length, changes: list, ...(list.length ? {} : { note: query ? `no automatic change about "${query}"` : 'no automatic thread changes in that time' }) };
  }

  let timer = null;
  function start(everyMs = 10 * 60000) {
    if (!enabled()) { log('off (HANNIBAL_THREAD_CHECK=0)'); return; }
    const first = setTimeout(() => run({ reason: 'start' }), 60000);
    timer = setInterval(() => run({ reason: 'timer' }), everyMs);
    if (first.unref) first.unref();
    if (timer.unref) timer.unref();
  }
  const stop = () => { if (timer) clearInterval(timer); timer = null; };

  return { addEvidence, run, forBrief, changes, start, stop, get state() { return state; } };
}

module.exports = { createThreadChecker, CHECK_PROMPT, parseChanges, isReplySubject };
