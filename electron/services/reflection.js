// ─────────────────────────────────────────────────────────────────────────
// REFLECTION: Hannibal thinks for himself, at night (Fred's brief, 9 Dec).
//
// Two dials, kept apart on purpose:
//   THINKING is all the way up: once a night (HANNIBAL_REFLECT_TIME, default
//   03:00 Fred's time; HANNIBAL_REFLECT=0 = off) and on "reflect now", Hannibal reads the last week of
//   the diary, every thread with its steps, the saved facts, the next 7 days
//   of calendar, reminders that fired or were missed, mail waiting on Fred,
//   and his own earlier reflections. One deep model call (Opus, no tools)
//   writes a short reflection: patterns across days, stale or contradictory
//   items (with a PROPOSED fix), things coming up that Fred hasn't prepared
//   for, his own opinion of what matters most tomorrow, and questions for Fred.
//   ACTING stays gated: the reflection has no tools at all. It cannot send,
//   book, delete, change a thread or save a fact. Everything it reads is
//   gathered by code first; the model only writes text back. Any next step
//   still reaches Fred as a question and waits for his yes, as today.
//
// Calibration (so he doesn't drift):
//   • every item is observed | inferred | guessed, with a confidence 0-1;
//   • every item cites evidence (thread id, conversation date, mail uid,
//     event, reminder, fact). References that don't exist in what he read are
//     struck out, and an item left with no evidence becomes "guessed" (≤0.4);
//   • anything about Fred himself (mood, intentions, preferences) that is not
//     observed is only ever a QUESTION ("I think X, is that right?"), and is
//     never saved as a fact (this module cannot save facts);
//   • each night he re-checks his open items from earlier nights and retires
//     the ones that proved wrong or got resolved;
//   • Fred can say "that was wrong" (kept as a lesson for later nights) or
//     "drop that one" (hidden).
//
// Store: <dir>/YYYY-MM-DD.json (the data) + YYYY-MM-DD.md (to read), plus one
// Qdrant point per item, type "reflection" (removed again when dropped/wrong).
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const KINDS = ['pattern', 'stale', 'unprepared', 'opinion', 'question'];
const BASES = ['observed', 'inferred', 'guessed'];
const EVIDENCE_TYPES = ['thread', 'conversation', 'mail', 'event', 'reminder', 'fact', 'reflection'];
const DAY = 24 * 3600 * 1000;
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const on = (v, dflt) => (v == null || v === '' ? dflt : !/^(0|false|off|no)$/i.test(String(v)));

function parseHHMM(s, fallback) {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]) : fallback;
}
// Date and minutes-of-day on Fred's clock (the server may run in UTC).
function wall(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, mins: (+p.hour) * 60 + (+p.minute) };
}
// "YYYY-MM-DDTHH:MM" on Fred's clock → ms (the server's own clock may be UTC).
function localToMs(str, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(str || ''));
  if (!m) return NaN;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(asUtc)).map((x) => [x.type, x.value]));
  const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - asUtc;
  return asUtc - offset;
}
const fmt = (ms, tz) => new Date(ms).toLocaleString('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// ── the instructions for the night's thinking ──
const REFLECT_SYSTEM = `You are Hannibal, Fred's personal AI assistant, thinking on your own at night. Nobody is talking to you.
Fred runs Revalis Group (a Dutch tech holding) and builds many products; he lives between Bussum and Ibiza.
You read everything below (your diary of conversations, the threads you two are working on, saved facts, his calendar, reminders, mail waiting on him, and your own earlier reflections). Then you reflect, the way a sharp chief of staff would at the end of a day: connect things across days, notice what nobody noticed, form your own view.

What to look for:
- PATTERNS across days: the same bug or complaint coming back, something waiting on Fred for many days, a promise YOU made (in the diary "open" lists or thread steps) that you did not keep.
- STALE or CONTRADICTORY items: a thread still open that is clearly done (or the reverse), a fact that conflicts with something newer. Give a proposed fix in "proposal". You never fix anything yourself.
- UNPREPARED: things in the next 7 days Fred has not prepared for: a meeting without a place, a trip with nothing arranged, a deadline with no reminder, mail he must answer before a meeting.
- OPINION: what YOU think matters most tomorrow and why, in plain words. Exactly one or two opinion items, the most important first.
- QUESTIONS you would like to ask Fred (things only he can answer, or your guesses about him that need his yes).

Honesty rules (these matter more than sounding clever):
- Every item cites its evidence with the exact ids/dates shown in the input: thread ids like t-abc123, conversation ids, mail uids, event titles with their date, reminder ids, fact ids. Do not invent references.
- "basis": observed = directly in the data; inferred = you connected two or more things; guessed = a hunch. "confidence" 0.0-1.0, be honest and calibrated, not generous.
- Anything about Fred himself (his mood, intentions, preferences, health, relationships) that is not literally observed must be a "question" item, worded as "I think ..., is that right?", with about_fred true. Never read mood from short or unclear speech; never flatter.
- Skip anything Fred said is done or dropped (thread status done/dropped beats older diary lines) and anything listed under LESSONS as wrong before.
- Re-check each of your OPEN EARLIER ITEMS against today's data: still_true, resolved (it got handled) or wrong (the data now contradicts it).
- Fewer, better items. 3 to 9 items in total. English, concise, plain words, no markdown.
- Reflection is read-only. Proposals are suggestions for Fred, phrased as an offer ("Want me to ...?"), never as something done.

Optional "watch" on an item lets you bring it up during the day: "until" = local time "YYYY-MM-DD HH:MM" by which it matters (e.g. a meeting start, a deadline), and/or "words" = 1-4 keywords; if Fred talks about them again, the pattern is repeating.

YOUR LESSONS (kept with Fred's OK, listed below if any): read them all. If two or more say the same thing in other words, list their ids under "lessons.duplicates" (the oldest wording stays; you never reword one). If one keeps being broken or needs better words, you may PROPOSE a change under "lessons.proposals" ({"lesson":"L3","text":"new wording","why":"one line"}; lesson empty = a new rule). Proposals are only asked; Fred decides. You never change a lesson yourself.

Reply with JSON only:
{"headline":"one sentence: the single most important thing for tomorrow",
 "items":[{"kind":"pattern|stale|unprepared|opinion|question","text":"one or two sentences","proposal":"optional offer of a next step","why":"optional one line: why this matters","evidence":[{"type":"thread|conversation|mail|event|reminder|fact|reflection","ref":"exact id or title","note":"optional few words"}],"basis":"observed|inferred|guessed","confidence":0.0,"about_fred":false,"priority":1,"watch":{"until":"","words":[]}}],
 "recheck":[{"id":"earlier item id","verdict":"still_true|resolved|wrong","why":"one line"}],
 "lessons":{"duplicates":[["L2","L5"]],"proposals":[{"lesson":"","text":"","why":""}]}}
priority: 1 = matters tomorrow, 2 = this week, 3 = background.`;

// Pull JSON out of a model reply (code fence or words around it are fine).
function parseReflection(text) {
  const s = String(text || '');
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { const j = JSON.parse(s.slice(a, b + 1)); return j && Array.isArray(j.items) ? j : null; } catch (_) { return null; }
}

// What the model is allowed to cite: every id/title it was shown.
function knownRefs(input) {
  const refs = { thread: new Set(), conversation: new Set(), mail: new Set(), event: new Set(), reminder: new Set(), fact: new Set(), reflection: new Set() };
  const low = (x) => String(x || '').toLowerCase().trim();
  for (const t of input.threads || []) { refs.thread.add(low(t.id)); refs.thread.add(low(t.title)); }
  for (const e of input.diary || []) { refs.conversation.add(low(e.id)); refs.conversation.add(low(e.title)); if (e.date) refs.conversation.add(low(e.date)); if (e.day) refs.conversation.add(low(e.day)); }
  for (const m of input.mail || []) { refs.mail.add(low(m.uid)); refs.mail.add(low(m.subject)); }
  for (const e of input.events || []) { refs.event.add(low(e.title)); if (e.uid) refs.event.add(low(e.uid)); }
  for (const r of input.reminders || []) { refs.reminder.add(low(r.id)); refs.reminder.add(low(r.message)); }
  for (const f of input.facts || []) { refs.fact.add(low(f.id)); refs.fact.add(low(f.text)); }
  for (const i of input.earlier || []) refs.reflection.add(low(i.id));
  return refs;
}
function refKnown(refs, ev) {
  const set = refs[ev.type];
  if (!set) return false;
  const r = String(ev.ref || '').toLowerCase().trim();
  if (!r) return false;
  if (set.has(r)) return true;
  // a title quoted with its date, or a shortened title: accept a clear containment
  if (r.length >= 6) for (const k of set) if (k.length >= 6 && (k.includes(r) || r.includes(k))) return true;
  // a conversation cited by its date ("2026-12-08" / "8 Dec")
  if (ev.type === 'conversation') for (const k of set) if (k && r.includes(k) && k.length >= 5) return true;
  return false;
}

// The rules above, enforced in code (the model's word is not enough).
function calibrate(raw, input, { dayId }) {
  const refs = knownRefs(input);
  const items = [];
  let n = 0;
  for (const it of (raw.items || []).slice(0, 12)) {
    if (!it || !String(it.text || '').trim()) continue;
    let kind = KINDS.includes(it.kind) ? it.kind : 'opinion';
    let basis = BASES.includes(it.basis) ? it.basis : 'guessed';
    let confidence = Math.max(0, Math.min(1, Number(it.confidence)));
    if (!Number.isFinite(confidence)) confidence = 0.3;
    const evIn = (Array.isArray(it.evidence) ? it.evidence : []).filter((e) => e && EVIDENCE_TYPES.includes(e.type));
    const evidence = evIn.filter((e) => refKnown(refs, e)).map((e) => ({ type: e.type, ref: clip(e.ref, 160), ...(e.note ? { note: clip(e.note, 80) } : {}) }));
    const struck = evIn.length - evidence.length;
    if (!evidence.length) { basis = 'guessed'; confidence = Math.min(confidence, 0.4); }
    else if (struck && basis === 'observed') basis = 'inferred';
    if (basis === 'guessed') confidence = Math.min(confidence, 0.5);
    else if (basis === 'inferred') confidence = Math.min(confidence, 0.85);
    const aboutFred = it.about_fred === true;
    let text = clip(it.text, 400);
    // A guess about Fred is only ever a question, never a statement or a fact.
    if (aboutFred && basis !== 'observed') {
      kind = 'question';
      if (!/\?/.test(text)) text = `${text.replace(/[.!]+$/, '')}. Is that right?`;
    }
    const watch = it.watch && typeof it.watch === 'object' ? {
      ...(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(String(it.watch.until || '').trim()) ? { until: String(it.watch.until).trim().replace(' ', 'T') } : {}),
      ...(Array.isArray(it.watch.words) && it.watch.words.length ? { words: it.watch.words.map((w) => clip(w, 30)).filter(Boolean).slice(0, 4) } : {}),
    } : null;
    n += 1;
    items.push({
      id: `${dayId.replace(/-/g, '').slice(2)}-${n}`,
      kind, text,
      ...(it.proposal ? { proposal: clip(it.proposal, 300) } : {}),
      ...(it.why ? { why: clip(it.why, 200) } : {}),
      evidence, ...(struck ? { struck } : {}),
      basis, confidence: Math.round(confidence * 100) / 100,
      aboutFred,
      priority: [1, 2, 3].includes(Number(it.priority)) ? Number(it.priority) : 2,
      ...(watch && Object.keys(watch).length ? { watch } : {}),
      status: 'open',
    });
  }
  const earlierIds = new Set((input.earlier || []).map((i) => i.id));
  const recheck = (Array.isArray(raw.recheck) ? raw.recheck : [])
    .filter((r) => r && earlierIds.has(String(r.id)) && ['still_true', 'resolved', 'wrong'].includes(r.verdict))
    .map((r) => ({ id: String(r.id), verdict: r.verdict, why: clip(r.why, 200) }));
  return { headline: clip(raw.headline, 300), items, recheck };
}

const BASIS_MARK = { observed: 'observed', inferred: 'inferred', guessed: 'guessed' };
const KIND_TITLE = { opinion: 'What I think matters most', pattern: 'Patterns across days', stale: 'Stale or contradictory', unprepared: 'Coming up, not prepared', question: 'Questions for you' };
function renderMarkdown(r, tz) {
  const lines = [`# Hannibal's reflection, ${r.day}`, '', `Written ${fmt(r.at, tz)} (${r.reason || 'nightly'}), model ${r.model || '?'}.`, ''];
  if (r.headline) lines.push(`**${r.headline}**`, '');
  for (const kind of ['opinion', 'pattern', 'stale', 'unprepared', 'question']) {
    const list = r.items.filter((i) => i.kind === kind);
    if (!list.length) continue;
    lines.push(`## ${KIND_TITLE[kind]}`, '');
    for (const i of list) {
      const st = i.status === 'open' ? '' : ` ~~[${i.status}${i.statusWhy ? `: ${i.statusWhy}` : ''}]~~`;
      lines.push(`- [${i.id}] ${i.text}${st}`);
      if (i.proposal) lines.push(`  - Proposal: ${i.proposal}`);
      if (i.why) lines.push(`  - Why: ${i.why}`);
      lines.push(`  - ${BASIS_MARK[i.basis]}, confidence ${i.confidence}; evidence: ${i.evidence.length ? i.evidence.map((e) => `${e.type} ${e.ref}${e.note ? ` (${e.note})` : ''}`).join('; ') : 'none'}${i.struck ? ` (${i.struck} unknown reference(s) struck)` : ''}`);
    }
    lines.push('');
  }
  if (r.recheck && r.recheck.length) {
    lines.push('## Earlier items re-checked', '');
    for (const c of r.recheck) lines.push(`- [${c.id}] ${c.verdict.replace('_', ' ')}${c.why ? `: ${c.why}` : ''}`);
    lines.push('');
  }
  if (r.gaps && r.gaps.length) lines.push(`_Not read this time: ${r.gaps.join('; ')}._`, '');
  return lines.join('\n');
}

function createReflector({
  dir,
  gather,                 // async () => { diary, threads, facts, events, reminders, mail, gaps }
  think,                  // async (system, user) => { text, model }
  memory = null,          // { store(text, meta), forget(filter) } (Qdrant)
  lessons: lessons_ = null,   // lessons.js store: { forReflection(), nightly({ duplicates, proposals }) }
  now = () => Date.now(),
  tz = () => process.env.HANNIBAL_TZ || 'Europe/Amsterdam',
  env = process.env,
  log = (...a) => console.log('[reflect]', ...a),
} = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'state.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')) || {}; } catch (_) { state = {}; }
  const saveState = () => { try { fs.writeFileSync(statePath, JSON.stringify(state, null, 2)); } catch (_) {} };
  let running = null;

  const files = () => fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}(-\d+)?\.json$/.test(f)).sort();
  const load = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { return null; } };
  function write(r) {
    const base = path.join(dir, r.file);
    fs.writeFileSync(`${base}.json.tmp`, JSON.stringify(r, null, 2));
    fs.renameSync(`${base}.json.tmp`, `${base}.json`);
    fs.writeFileSync(`${base}.md`, renderMarkdown(r, tz()));
  }
  const all = () => files().map(load).filter(Boolean);
  const latestOne = () => { const f = files(); return f.length ? load(f[f.length - 1]) : null; };

  // Items from earlier nights that are still open (for the re-check), newest first.
  function openEarlier(limitNights = 5) {
    return all().slice(-limitNights).reverse().flatMap((r) => r.items.filter((i) => i.status === 'open').map((i) => ({ ...i, day: r.day })));
  }
  // What Fred said was wrong: kept as lessons so it isn't said again.
  const lessons = () => all().slice(-30).flatMap((r) => r.items.filter((i) => i.status === 'wrong').map((i) => `${i.text}${i.statusWhy ? ` (Fred: ${i.statusWhy})` : ''}`)).slice(-20);

  function buildPrompt(input) {
    const t = tz();
    const sec = (title, body) => `\n\n=== ${title} ===\n${body || '(none)'}`;
    const diary = (input.diary || []).map((e) => `[${e.id}] ${e.day || e.date} ${e.title}${e.where && e.where.length ? ` (${e.where.join(', ')})` : ''}: ${e.summary}${e.open && e.open.length ? ` | left open: ${e.open.join('; ')}` : ''}`).join('\n');
    const threads = (input.threads || []).map((th) => `[${th.id}] ${th.title} | status ${th.status}${th.waitingOn ? ` (waiting on ${th.waitingOn})` : ''}${th.until ? ` until ${th.until}` : ''} | opened ${fmt(th.createdAt, t)}, updated ${fmt(th.updatedAt, t)}${th.statusNote ? ` | ${th.statusNote}` : ''}${th.history && th.history.length ? `\n    steps: ${th.history.slice(-8).map((h) => `${fmt(h.when, t)} (${h.source}) ${h.event}`).join(' → ')}` : ''}`).join('\n');
    const facts = (input.facts || []).map((f) => `[${f.id}] (${f.category}${f.created ? `, ${String(f.created).slice(0, 10)}` : ''}${f.updated ? `, updated ${String(f.updated).slice(0, 10)}` : ''}) ${f.text}`).join('\n');
    const events = (input.events || []).map((e) => `${e.day || ''} ${e.allDay ? 'all day' : (e.time || fmt(e.ts, t))} "${e.title}"${e.location ? ` @ ${e.location}` : ' (no place)'}${e.calendar ? ` [${e.calendar}]` : ''}`).join('\n');
    const rem = (input.reminders || []).map((r) => `[${r.id}] ${r.state}: "${r.message}" ${r.when || ''}${r.why ? ` (${r.why})` : ''}`).join('\n');
    const mail = (input.mail || []).map((m) => `[uid ${m.uid}] ${m.waiting ? `WAITING ${Math.round((m.age_hours || 0) / 24)}d for an answer` : 'unread'}: ${m.from} <${m.from_email || ''}> "${m.subject}"${m.date ? ` (${m.date})` : ''}: ${clip(m.preview, 200)}`).join('\n');
    const earlier = (input.earlier || []).map((i) => `[${i.id}] (${i.day}, ${i.kind}, ${i.basis} ${i.confidence}) ${i.text}`).join('\n');
    return `Now: ${fmt(now(), t)} (${t}). Reflect on the last days and the week ahead.`
      + sec('DIARY (last 7 days, newest first)', diary)
      + sec('THREADS (current status beats older diary lines)', threads)
      + sec('SAVED FACTS', facts)
      + sec('CALENDAR (next 7 days)', events)
      + sec('REMINDERS (fired, missed, upcoming)', rem)
      + sec('MAIL (unread last 2 days, and mail waiting on Fred)', mail)
      + sec('YOUR OPEN EARLIER ITEMS (re-check each)', earlier)
      + sec('LESSONS (Fred said these were wrong; do not repeat them)', input.lessons && input.lessons.join('\n'))
      + (input.kept && input.kept.length ? sec('YOUR LESSONS (kept with Fred\'s OK; find duplicates, propose changes only)', input.kept.map((l) => `[${l.id}] (${l.kind}, noted on ${l.days} day(s)${l.recurring ? ', keeps happening' : ''}) ${l.text}`).join('\n')) : '')
      + (input.gaps && input.gaps.length ? sec('NOT AVAILABLE TONIGHT (do not conclude anything from their absence)', input.gaps.join('\n')) : '');
  }

  // One reflection. dry: computed and returned, nothing written anywhere.
  async function run({ reason = 'nightly', dry = false } = {}) {
    if (running) return running;
    running = (async () => {
      const t0 = now();
      const input = await gather();
      input.earlier = openEarlier();
      input.lessons = lessons();
      try { input.kept = lessons_ && lessons_.forReflection ? lessons_.forReflection() : []; } catch (_) { input.kept = []; }
      const prompt = buildPrompt(input);
      const out = await think(REFLECT_SYSTEM, prompt);
      const raw = parseReflection(out && out.text);
      if (!raw) return { ok: false, error: 'the reflection came back unreadable', text: out && out.text };
      const day = wall(t0, tz()).day;
      // A second run the same day gets its own file (2026-12-09-2) and ids (2612092-1).
      let file = day; let k = 2;
      while (fs.existsSync(path.join(dir, `${file}.json`))) file = `${day}-${k++}`;
      const cal = calibrate(raw, input, { dayId: file });
      const r = { day, file, at: t0, reason, model: (out && out.model) || '', headline: cal.headline, items: cal.items, recheck: cal.recheck,
        gaps: input.gaps || [], inputChars: prompt.length };
      if (dry) return { ok: true, dry: true, reflection: r, markdown: renderMarkdown(r, tz()), prompt, usage: out && out.usage };
      write(r);
      // Re-check verdicts retire earlier items (wrong or resolved).
      for (const c of r.recheck) if (c.verdict !== 'still_true') setStatus(c.id, c.verdict === 'wrong' ? 'proved_wrong' : 'resolved', c.why, { by: 'hannibal' });
      state.lastRun = t0; state.lastDay = day; state.lastShown = r.items.map((i) => i.id); saveState();
      // The lessons' nightly pass: duplicates out, the recurring ones marked,
      // the ones Fred kept today switched on. Proposals are only asked.
      if (lessons_ && lessons_.nightly) {
        const L = raw.lessons && typeof raw.lessons === 'object' ? raw.lessons : {};
        try { r.lessons = lessons_.nightly({ duplicates: L.duplicates, proposals: L.proposals }); log('lessons:', JSON.stringify(r.lessons)); } catch (e) { log('lessons pass failed:', e.message); }
      }
      if (memory && memory.store) {
        for (const i of r.items) {
          memory.store(`Hannibal's reflection ${day} (${i.kind}, ${i.basis}, confidence ${i.confidence}; his own view, not confirmed by Fred): ${i.text}${i.proposal ? ` Proposal: ${i.proposal}` : ''}`,
            { type: 'reflection', reflection_id: i.id, kind: i.kind, basis: i.basis, confidence: i.confidence, day }).catch(() => {});
        }
      }
      log(`${day}: ${r.items.length} items (${r.recheck.length} earlier re-checked) in ${Math.round((now() - t0) / 1000)}s`);
      return { ok: true, reflection: r, file: path.join(dir, `${file}.md`) };
    })().finally(() => { running = null; });
    return running;
  }

  // Change one item's status in whichever file holds it (and in Qdrant).
  function setStatus(id, status, why, { by = 'fred' } = {}) {
    for (const f of files().reverse()) {
      const r = load(f);
      const it = r && r.items.find((i) => i.id === id);
      if (!it) continue;
      it.status = status; it.statusAt = now(); it.statusBy = by;
      if (why) it.statusWhy = clip(why, 200);
      write(r);
      if (memory && memory.forget && status !== 'open') memory.forget({ key: 'reflection_id', value: id }).catch(() => {});
      return { ok: true, id, status, text: it.text, day: r.day };
    }
    return { ok: false, error: `no reflection item ${id}` };
  }

  // reflections.latest: the newest reflection, its open items (ids to point at).
  function latest({ day } = {}) {
    const r = day ? all().filter((x) => x.day === day).pop() : latestOne();
    if (!r) return { ok: true, none: true, note: 'No reflection yet. Say "reflect now" to run one.' };
    const open = r.items.filter((i) => i.status === 'open').sort((a, b) => a.priority - b.priority);
    state.lastShown = open.map((i) => i.id); saveState();
    return { ok: true, day: r.day, written: fmt(r.at, tz()), headline: r.headline,
      items: open.map((i) => ({ id: i.id, kind: i.kind, text: i.text, ...(i.proposal ? { proposal: i.proposal } : {}), basis: i.basis, confidence: i.confidence,
        evidence: i.evidence.map((e) => `${e.type} ${e.ref}`) })),
      closed: r.items.filter((i) => i.status !== 'open').map((i) => ({ id: i.id, status: i.status, text: clip(i.text, 120) })),
      file: path.join(dir, `${r.file}.md`),
      note: 'Each item says whether it was observed, inferred or guessed. Questions are guesses to check with Fred, not facts.' };
  }

  // reflections.dismiss: "drop that one" / "that was wrong". `item`: an id, words
  // from it, or empty / "that" for the one shown last.
  function dismiss({ item, wrong = false, why = '' } = {}) {
    const q = String(item || '').toLowerCase().trim();
    const open = all().slice(-10).flatMap((r) => r.items.filter((i) => i.status === 'open'));
    let hit;
    if (!q || /^(that|that one|this|this one|it|last|the last one)$/.test(q)) {
      const shown = state.lastShown || [];
      hit = open.filter((i) => i.id === shown[0]);
      if (!hit.length) hit = open.slice(-1);
    } else {
      hit = open.filter((i) => i.id.toLowerCase() === q);
      if (!hit.length) {
        const words = q.split(/\s+/).filter((w) => w.length > 2);
        hit = open.filter((i) => words.length && words.every((w) => i.text.toLowerCase().includes(w)));
      }
    }
    if (!hit.length) return { ok: false, error: `no open reflection item matches "${item}"`, open: open.map((i) => ({ id: i.id, text: clip(i.text, 100) })) };
    if (hit.length > 1) return { ok: false, error: `"${item}" matches ${hit.length} items, say which`, matches: hit.map((i) => ({ id: i.id, text: clip(i.text, 100) })) };
    const res = setStatus(hit[0].id, wrong ? 'wrong' : 'dropped', why, { by: 'fred' });
    state.lastShown = (state.lastShown || []).filter((x) => x !== hit[0].id); saveState();
    return res.ok ? { ...res, verified: true, note: wrong ? 'Marked wrong; later reflections are told not to repeat it.' : 'Dropped; it will not come up again.' } : res;
  }

  // For the 08:00 brief: the top one or two things and the first open question.
  function forBrief() {
    const r = latestOne();
    if (!r || now() - r.at > 30 * 3600000) return null;
    const open = r.items.filter((i) => i.status === 'open');
    const top = open.filter((i) => i.kind !== 'question').sort((a, b) => (a.priority - b.priority) || (a.kind === 'opinion' ? -1 : 0) || (b.confidence - a.confidence)).slice(0, 2);
    const q = open.find((i) => i.kind === 'question');
    if (!top.length && !q) return null;
    state.lastShown = [...top, ...(q ? [q] : [])].map((i) => i.id); saveState();
    return { day: r.day, headline: r.headline, top: top.map((i) => ({ id: i.id, text: i.text, why: i.why, proposal: i.proposal, basis: i.basis })),
      question: q ? { id: q.id, text: q.text } : null };
  }

  // For the nudger: an open item whose deadline is near, or whose pattern words
  // came up again in a conversation after the reflection was written.
  function nudgeCandidates({ recentTexts = [] } = {}) {
    const r = latestOne();
    if (!r || now() - r.at > 36 * 3600000) return [];
    const t = now();
    const out = [];
    const LEAD = '[Proactive: Fred did not ask. This comes from your own reflection last night; bring it up yourself.]';
    const TAIL = 'Say it in one or two sentences, offer the next step, and do not act: anything that sends, books, deletes or changes something waits for his yes.';
    const hay = recentTexts.map((x) => String(x || '').toLowerCase()).join('\n');
    for (const i of r.items.filter((x) => x.status === 'open' && x.watch)) {
      const until = i.watch.until ? localToMs(i.watch.until, tz()) : NaN;
      if (Number.isFinite(until) && until > t && until - t <= 6 * 3600000) {
        out.push({ key: `refl:${i.id}:due`, rank: 2, text: i.text,
          prompt: `${LEAD} It matters soon (${fmt(until, tz())}): ${i.text}${i.proposal ? ` Next step you could offer: ${i.proposal}` : ''} ${TAIL}` });
        continue;
      }
      const words = (i.watch.words || []).map((w) => w.toLowerCase()).filter((w) => w.length > 2);
      if (words.length && hay && words.some((w) => hay.includes(w))) {
        out.push({ key: `refl:${i.id}:again`, rank: 3, text: i.text,
          prompt: `${LEAD} It just came up again in today's conversation, which fits the pattern you noticed: ${i.text}${i.proposal ? ` Next step you could offer: ${i.proposal}` : ''} ${TAIL}` });
      }
    }
    return out;
  }

  // The nightly schedule. On (Fred OK'd the dry run, 9 Dec); HANNIBAL_REFLECT=0 turns it off.
  const enabled = () => on(env.HANNIBAL_REFLECT, true);
  function tick() {
    if (!enabled()) return 'disabled';
    const w = wall(now(), tz());
    const at = parseHHMM(env.HANNIBAL_REFLECT_TIME, 3 * 60);
    if (w.mins < at) return 'too-early';
    if (state.lastNightly === w.day) return 'done-today';
    if (running) return 'running';
    // A failed run is tried again in 30 minutes, at most 3 times a night.
    if (state.failDay === w.day && (state.fails >= 3 || now() - (state.failAt || 0) < 30 * 60000)) return 'waiting';
    run({ reason: 'nightly' }).then((res) => {
      if (res && res.ok) { state.lastNightly = w.day; delete state.failDay; delete state.fails; }
      else { state.fails = state.failDay === w.day ? (state.fails || 0) + 1 : 1; state.failDay = w.day; state.failAt = now(); log('failed:', res && res.error); }
      saveState();
    }).catch((e) => { state.fails = state.failDay === w.day ? (state.fails || 0) + 1 : 1; state.failDay = w.day; state.failAt = now(); saveState(); log('failed:', e.message); });
    return 'started';
  }

  return { run, latest, dismiss, forBrief, nudgeCandidates, tick, setStatus, buildPrompt, all, get state() { return state; } };
}

// ── gathering, read-only, from the server's own stores and services ──
// Each source may fail; a failed one is listed under gaps, never guessed at.
function makeGatherer({ journal, threads, facts, calendar, reminders, mail, now = () => Date.now(), tz = () => 'Europe/Amsterdam' }) {
  const safe = async (name, fn, gaps) => { try { return await fn(); } catch (e) { gaps.push(`${name}: ${e.message}`); return null; } };
  return async function gather() {
    const gaps = [];
    const t = now();
    const diary = await safe('diary', () => journal.all()
      .filter((e) => Date.parse(e.end || e.start) >= t - 7 * DAY)
      .sort((a, b) => Date.parse(b.end || b.start) - Date.parse(a.end || a.start))
      .slice(0, 60)
      .map((e) => ({ ...e, date: String(e.start || '').slice(0, 10), day: wall(Date.parse(e.start || e.end), tz()).day })), gaps) || [];
    const th = await safe('threads', () => threads.all()
      .filter((x) => !['done', 'dropped'].includes(x.status) || t - x.updatedAt <= 14 * DAY)
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 60), gaps) || [];
    const fa = await safe('facts', () => facts.all(), gaps) || [];
    const cal = await safe('calendar', () => calendar(8), gaps);
    if (cal && cal.ok === false) gaps.push(`calendar: ${cal.error}`);
    const events = (cal && cal.events) || [];
    const rem = [];
    const recent = await safe('reminders', () => reminders.recent(72), gaps);
    for (const r of (recent && recent.wentOff) || []) rem.push({ id: r.id, state: 'fired', message: r.message, when: `due ${r.due}, went off ${r.wentOff}` });
    for (const r of (recent && recent.missed) || []) rem.push({ id: r.id, state: 'MISSED', message: r.message, when: `due ${r.due}`, why: r.why });
    const up = await safe('reminders', () => reminders.upcoming(), gaps);
    for (const r of (up && up.reminders) || []) rem.push({ id: r.id, state: 'upcoming', message: r.message, when: r.when, ...(r.forEvent ? { why: `for event ${r.forEvent}` } : {}) });
    if (reminders.deskNote && reminders.deskNote()) gaps.push(reminders.deskNote());
    const mailOut = [];
    const unread = await safe('mail (unread)', () => mail.triage(2, 25), gaps);
    if (unread && unread.ok === false) gaps.push(`mail: ${unread.error}`);
    for (const m of (unread && unread.messages) || []) if (!m.newsletter) mailOut.push({ ...m, waiting: false });
    const waiting = await safe('mail (waiting)', () => mail.waiting(48, 7), gaps);
    for (const m of (waiting && waiting.messages) || []) {
      const have = mailOut.find((x) => x.uid === m.uid);
      if (have) Object.assign(have, m, { waiting: true }); else mailOut.push({ ...m, waiting: true });
    }
    return { diary, threads: th, facts: fa, events, reminders: rem, mail: mailOut, gaps };
  };
}

// Text for the morning brief prompt (empty when there's no fresh reflection).
function briefNote(b) {
  if (!b) return '';
  return '\n\nFROM YOUR OWN REFLECTION LAST NIGHT (lead with this):'
    + b.top.map((i) => `\n- [${i.id}] ${i.text}${i.why ? ` Why: ${i.why}` : ''}${i.proposal ? ` You could offer: ${i.proposal}` : ''} (${i.basis})`).join('')
    + (b.question ? `\nOpen question for Fred (a guess to check, not a fact) [${b.question.id}]: ${b.question.text}` : '')
    + '\nThe [ids] are for reflections.dismiss if Fred says one is wrong or to drop it; never say them out loud.'
    + '\nOpen the brief with the one or two things that matter most, in your own words and why, then the day (calendar, mail, reminders) briefly, then the open question. Spoken, short, no lists. Offer, never act.';
}

module.exports = { createReflector, makeGatherer, calibrate, parseReflection, renderMarkdown, briefNote, REFLECT_SYSTEM, wall, localToMs };
