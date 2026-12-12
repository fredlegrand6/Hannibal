// ─────────────────────────────────────────────────────────────────────────
// LESSONS: Hannibal learns from his own mistakes (Fred's spec, 12 Dec).
//
//   1. During the day: when Fred corrects him, something goes wrong or
//      something works well, Hannibal jots a raw note (lessons.note). A note
//      is not a lesson: nothing is kept yet.
//   2. Each evening (HANNIBAL_LESSONS_TIME, default 20:00 Fred's time) he
//      writes down the day's lessons from today's diary and those notes: one
//      short line each, kind correction | went_wrong | worked. They wait as
//      PENDING and he asks Fred (a nudge: spoken at the desk, a text on the
//      phone while the Mac sleeps): "may I keep these?". Only Fred's yes keeps
//      one (lessons.keep); "no" (lessons.skip) throws it away. Unanswered
//      lines expire after 3 days, unkept.
//   3. The nightly reflection (03:00, reflection.js) reads all the lessons,
//      removes duplicates (the older, Fred-approved wording stays) and marks
//      the ones that keep happening (noted on 2+ different days). Lessons Fred
//      kept become ACTIVE then.
//   4. From that morning on, the active lessons ride in the system prompt next
//      to the saved core facts (claude-brain.js alwaysOn), so a mistake Fred
//      already corrected isn't repeated.
//
// HANNIBAL NEVER CHANGES HIS OWN RULES. He can only propose (lessons.propose,
// or the reflection's proposals): a proposed change is a pending line like any
// other and only Fred's yes applies it. Merging exact duplicates keeps a text
// Fred already approved, word for word; nothing is reworded without him.
//
// Store: data/lessons.json on the server (the master). The desk keeps a copy
// (replaceAll) for its prompt and passes the tools on to the server.
// Off: HANNIBAL_LESSONS=0 (nothing is drafted, asked or loaded).
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const KINDS = ['correction', 'went_wrong', 'worked'];
const DAY = 24 * 3600 * 1000;
const MAX_LINE = 200;
const MAX_ACTIVE = 60;
const PROMPT_BUDGET = 3000;          // ~750 tokens in the (cached) system prompt
const PENDING_TTL = 3 * DAY;
const MAX_PER_EVENING = 6;
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const on = (v, dflt) => (v == null || v === '' ? dflt : !/^(0|false|off|no)$/i.test(String(v)));
const STOP = new Set('the a an and or of to in on at for with about is was be are it i me my he him his you your that this as when if so not do does did don t s never always'.split(' '));
const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
const terms = (s) => new Set(norm(s).split(' ').filter((w) => w.length > 1 && !STOP.has(w)));
// Two lines that say the same thing (word overlap; "same lesson, other words"
// beyond that is for the nightly reflection to spot).
// A negation flips a rule ("I never read his messages aloud" vs "I read his
// messages aloud"): two lines that differ in it are never the same lesson.
const NEG = /\b(never|not|no|nothing|nobody|without|cannot|dont|doesnt|didnt|wont|cant|shouldnt|isnt|arent|niet|nooit|geen|jamais|pas|nunca)\b/;
const negated = (s) => NEG.test(norm(s).replace(/(\w)n t\b/g, '$1nt').replace(/\b(\w+) t\b/g, '$1t'));
function sameLesson(a, b) {
  const x = norm(a); const y = norm(b);
  if (!x || !y) return false;
  if (negated(a) !== negated(b)) return false;
  if (x === y || (x.length > 20 && (x.includes(y) || y.includes(x)))) return true;
  const A = terms(a); const B = terms(b);
  if (!A.size || !B.size) return false;
  let both = 0;
  for (const w of A) if (B.has(w)) both += 1;
  return both / (A.size + B.size - both) >= 0.6;
}

function parseHHMM(s, fallback) {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]) : fallback;
}
function wall(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, mins: (+p.hour) * 60 + (+p.minute) };
}

// The two lessons from Fred's spec (12 Dec 2026). He wrote them himself, so
// they are kept and active from the start.
const SEED = [
  { kind: 'correction', text: 'When Fred says I did or saw something, I treat it as possible and don\'t deny it.' },
  { kind: 'worked', text: 'Looking through the camera without being asked is welcome, as long as it\'s rare, short and never when guests are around.' },
];

function createLessonStore({ file, now = () => Date.now(), tz = () => process.env.HANNIBAL_TZ || 'Europe/Amsterdam', seed = true, env = process.env } = {}) {
  let data = { version: 1, lessons: [], pending: [], notes: [], declined: [], meta: {} };
  const today = () => wall(now(), tz()).day;

  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      data = { version: 1, lessons: [], pending: [], notes: [], declined: [], meta: {}, ...(j && typeof j === 'object' ? j : {}) };
    } catch (_) { /* first start: empty */ }
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
      fs.renameSync(`${file}.tmp`, file);
      return null;
    } catch (e) { return e.message; }
  }
  // Change, persist, roll back if the disk write fails (what the prompt shows
  // always equals what survives a restart).
  function commit(mutate) {
    const before = JSON.stringify(data);
    const r = mutate();
    const err = save();
    if (err) { data = JSON.parse(before); return { ok: false, error: `could not save the lessons file: ${err}` }; }
    return r;
  }
  const nextId = (prefix, list) => `${prefix}${list.reduce((m, x) => Math.max(m, parseInt(String(x.id).slice(1), 10) || 0), 0) + 1}`;
  const allIds = () => [...data.lessons, ...(data.retired || [])];

  load();
  if (seed && !data.meta.seeded) {
    commit(() => {
      const d = today();
      for (const s of SEED) {
        if (data.lessons.some((l) => sameLesson(l.text, s.text))) continue;
        data.lessons.push({ id: nextId('L', allIds()), kind: s.kind, text: s.text, status: 'active', days: [d], recurring: false,
          created: now(), keptAt: now(), activeFrom: now(), source: 'Fred (his spec, 12 Dec)' });
      }
      data.meta.seeded = true;
    });
  }

  // Drop what is too old: raw notes after 3 days, unanswered lines after 3
  // days (never kept without a yes), declined lines after 14.
  function prune() {
    const t = now();
    data.notes = data.notes.filter((n) => t - n.at < 3 * DAY);
    data.pending = data.pending.filter((p) => t - p.createdAt < PENDING_TTL);
    data.declined = data.declined.filter((d) => t - d.at < 14 * DAY);
  }

  // ── 1. during the day: a raw note, for tonight's write-down ──
  function note(text, kind) {
    const t = clip(text, MAX_LINE);
    if (!t) return { ok: false, error: 'empty note' };
    const k = KINDS.includes(kind) ? kind : 'correction';
    return commit(() => {
      prune();
      if (data.notes.some((n) => n.day === today() && sameLesson(n.text, t))) return { ok: true, duplicate: true, note: 'Already noted today.' };
      data.notes.push({ text: t, kind: k, at: now(), day: today() });
      return { ok: true, noted: t, note: 'Noted for tonight\'s lessons. Nothing is kept until Fred says yes this evening.' };
    });
  }

  // ── 2. the evening: lines waiting for Fred's OK ──
  // Each line: { kind, text, again?: 'L3' } (from the write-down) or a
  // proposed change { type: 'change', lesson: 'L3', text, why } (never applied here).
  function addPending(lines, { source = 'evening' } = {}) {
    const added = [];
    commit(() => {
      prune();
      const day = today();
      for (const ln of (Array.isArray(lines) ? lines : []).slice(0, MAX_PER_EVENING)) {
        const text = clip(ln && ln.text, MAX_LINE);
        if (!text) continue;
        const kind = KINDS.includes(ln.kind) ? ln.kind : 'correction';
        if (data.pending.some((p) => sameLesson(p.text, text))) continue;
        let type = ln.type === 'change' ? 'change' : 'new';
        let target = '';
        if (type === 'change') {
          target = String(ln.lesson || '').trim();
          const l = data.lessons.find((x) => x.id === target);
          if (target && !l) continue;                         // a change to nothing
          if (l && norm(l.text) === norm(text)) continue;     // no change at all
          if (data.declined.some((d) => sameLesson(d.text, text))) continue;   // Fred said no to this lately
          if (!target) type = 'new';                           // a new rule, proposed
        } else {
          const again = data.lessons.find((l) => (ln.again && l.id === ln.again) || sameLesson(l.text, text));
          if (again) { type = 'again'; target = again.id; }
          else if (data.declined.some((d) => sameLesson(d.text, text))) continue;   // Fred said no to this lately
        }
        data.pendingSeq = (data.pendingSeq || 0) + 1;
        const p = { id: `P${data.pendingSeq}`, type, kind, text,
          ...(target ? { lesson: target } : {}), ...(ln.why ? { why: clip(ln.why, 160) } : {}), day, createdAt: now(), source };
        data.pending.push(p);
        added.push(p);
      }
      return { ok: true };
    });
    return added;
  }

  // Which pending lines an answer points at: "all", ids ("P2"), numbers as
  // read out ("1 and 3"), or words from the line.
  function pick(items) {
    const list = data.pending;
    if (items == null || items === '' || /^(all|both|them|those|these|everything|yes)$/i.test(String(items).trim())) return list.slice();
    const parts = (Array.isArray(items) ? items : String(items).split(/[,;]|\band\b|\ben\b|\bet\b/i)).map((x) => String(x).trim()).filter(Boolean);
    const out = [];
    for (const q of parts) {
      let hit = list.find((p) => p.id.toLowerCase() === q.toLowerCase());
      if (!hit && /^\d+$/.test(q)) hit = list[Number(q) - 1];
      if (!hit) { const w = [...terms(q)]; const m = list.filter((p) => w.length && w.every((x) => terms(p.text).has(x))); if (m.length === 1) [hit] = m; }
      if (!hit) return { error: `"${q}" doesn't match a line waiting for Fred's OK` };
      if (!out.includes(hit)) out.push(hit);
    }
    return out;
  }

  // Fred said yes. `text`: a lesson Fred dictated himself ("remember this lesson: …"), kept at once.
  function keep({ items, text, kind } = {}) {
    if (text) {
      const t = clip(text, MAX_LINE);
      return commit(() => {
        const same = data.lessons.find((l) => sameLesson(l.text, t));
        if (same) { if (!same.days.includes(today())) same.days.push(today()); return { ok: true, id: same.id, again: true, text: same.text, verified: true, note: 'Already a lesson; counted as happening again.' }; }
        const l = { id: nextId('L', allIds()), kind: KINDS.includes(kind) ? kind : 'correction', text: t, status: 'kept', days: [today()], recurring: false, created: now(), keptAt: now(), source: 'Fred' };
        data.lessons.push(l);
        return { ok: true, kept: [{ id: l.id, text: l.text }], verified: true, note: 'Kept. It is loaded from tomorrow morning, after tonight\'s reflection.' };
      });
    }
    prune();
    const chosen = pick(items);
    if (chosen.error) return { ok: false, error: chosen.error, waiting: data.pending.map((p, i) => ({ n: i + 1, id: p.id, text: p.text })) };
    if (!chosen.length) return { ok: false, error: 'nothing is waiting for Fred\'s OK' };
    return commit(() => {
      const kept = []; const again = []; const changed = [];
      for (const p of chosen) {
        const target = p.lesson && data.lessons.find((l) => l.id === p.lesson);
        if (p.type === 'again' && target) {
          if (!target.days.includes(p.day)) target.days.push(p.day);
          again.push({ id: target.id, text: target.text });
        } else if (p.type === 'change' && target) {
          target.history = [...(target.history || []), { text: target.text, until: now() }].slice(-5);
          target.text = p.text; target.changedAt = now();
          changed.push({ id: target.id, text: target.text });
        } else {
          const l = { id: nextId('L', allIds()), kind: p.kind, text: p.text, status: 'kept', days: [p.day], recurring: false, created: now(), keptAt: now(), source: p.source };
          data.lessons.push(l);
          kept.push({ id: l.id, text: l.text });
        }
        data.pending = data.pending.filter((x) => x !== p);
      }
      return { ok: true, kept, again, changed, verified: true, still_waiting: data.pending.length,
        note: 'Kept with Fred\'s OK. New lessons are loaded from tomorrow morning, after tonight\'s reflection.' };
    });
  }

  // Fred said no: thrown away (and not asked again for two weeks).
  function skip({ items } = {}) {
    prune();
    const chosen = pick(items);
    if (chosen.error) return { ok: false, error: chosen.error, waiting: data.pending.map((p, i) => ({ n: i + 1, id: p.id, text: p.text })) };
    return commit(() => {
      for (const p of chosen) { data.pending = data.pending.filter((x) => x !== p); if (p.type !== 'again') data.declined.push({ text: p.text, at: now() }); }
      return { ok: true, skipped: chosen.map((p) => p.text), verified: true, still_waiting: data.pending.length };
    });
  }

  // Hannibal proposes; Fred decides. `lesson` empty = a new rule.
  function propose({ lesson, text, why } = {}) {
    const added = addPending([{ type: 'change', lesson, text, why, kind: 'correction' }], { source: 'hannibal' });
    if (!added.length) return { ok: false, error: lesson ? `no lesson ${lesson}, or it already says that` : 'already proposed or already a lesson' };
    return { ok: true, proposed: added[0], note: 'Proposed only. Ask Fred; nothing changes until he says yes (lessons.keep).' };
  }

  // Fred removes a lesson.
  function forget(query) {
    const q = String(query || '').trim();
    if (!q) return { ok: false, error: 'which lesson?' };
    let hit = data.lessons.filter((l) => l.id.toLowerCase() === q.toLowerCase());
    if (!hit.length) { const w = [...terms(q)]; hit = data.lessons.filter((l) => w.length && w.every((x) => terms(l.text).has(x))); }
    if (!hit.length) return { ok: false, error: `no lesson matches "${q}"`, lessons: data.lessons.map((l) => ({ id: l.id, text: l.text })) };
    if (hit.length > 1) return { ok: false, error: `"${q}" matches ${hit.length} lessons, say which`, matches: hit.map((l) => ({ id: l.id, text: l.text })) };
    return commit(() => {
      data.lessons = data.lessons.filter((l) => l !== hit[0]);
      data.retired = [...(data.retired || []), { id: hit[0].id, text: hit[0].text, at: now(), why: 'Fred removed it' }].slice(-50);
      return { ok: true, removed: { id: hit[0].id, text: hit[0].text }, verified: true };
    });
  }

  // ── 3. the nightly pass (after the 03:00 reflection, or on its own) ──
  // duplicates: [[id, id, …]] the reflection says are the same lesson.
  // proposals: [{ lesson, text, why }] changes it suggests (only asked, never applied).
  function nightly({ duplicates = [], proposals = [] } = {}) {
    const recurAt = Math.max(2, Number(env.HANNIBAL_LESSON_RECUR) || 2);
    let merged = 0; let activated = 0; let marked = 0;
    const r = commit(() => {
      prune();
      const mergeInto = (keepL, dropL) => {
        keepL.days = [...new Set([...keepL.days, ...dropL.days])].sort();
        data.lessons = data.lessons.filter((l) => l !== dropL);
        data.retired = [...(data.retired || []), { id: dropL.id, text: dropL.text, at: now(), why: `same as ${keepL.id}` }].slice(-50);
        for (const p of data.pending) if (p.lesson === dropL.id) p.lesson = keepL.id;
        merged += 1;
      };
      // by words (code), the older lesson's wording stays
      for (let i = 0; i < data.lessons.length; i++) {
        for (let j = i + 1; j < data.lessons.length; j++) {
          if (sameLesson(data.lessons[i].text, data.lessons[j].text)) { mergeInto(data.lessons[i], data.lessons[j]); j -= 1; }
        }
      }
      // by meaning (the reflection), only between lessons that exist
      for (const group of Array.isArray(duplicates) ? duplicates : []) {
        const ls = (Array.isArray(group) ? group : []).map((id) => data.lessons.find((l) => l.id === String(id))).filter(Boolean);
        const uniq = [...new Set(ls)].sort((a, b) => a.created - b.created);
        for (const d of uniq.slice(1)) mergeInto(uniq[0], d);
      }
      for (const l of data.lessons) {
        const rec = new Set(l.days).size >= recurAt;
        if (rec && !l.recurring) marked += 1;
        l.recurring = rec;
        if (l.status === 'kept') { l.status = 'active'; l.activeFrom = now(); activated += 1; }
      }
      // too many: the oldest one-off "worked" lessons go first, never a recurring one
      while (data.lessons.length > MAX_ACTIVE) {
        const drop = data.lessons.filter((l) => !l.recurring).sort((a, b) => (a.kind === 'worked' ? -1 : 0) - (b.kind === 'worked' ? -1 : 0) || a.created - b.created)[0];
        if (!drop) break;
        data.lessons = data.lessons.filter((l) => l !== drop);
        data.retired = [...(data.retired || []), { id: drop.id, text: drop.text, at: now(), why: 'too many lessons' }].slice(-50);
      }
      data.meta.lastNightlyDay = today();
      return { ok: true };
    });
    const proposed = addPending((Array.isArray(proposals) ? proposals : []).map((p) => ({ type: 'change', lesson: p && p.lesson, text: p && p.text, why: p && p.why })), { source: 'reflection' });
    return { ...r, merged, activated, recurring_marked: marked, proposed: proposed.length, active: data.lessons.filter((l) => l.status === 'active').length };
  }

  // ── 4. what goes in the prompt ──
  function renderForPrompt() {
    if (!on(env.HANNIBAL_LESSONS, true)) return '';
    const active = data.lessons.filter((l) => l.status === 'active')
      .sort((a, b) => (b.recurring - a.recurring) || (b.created - a.created));
    let used = 0;
    const lines = [];
    for (const l of active) {
      const line = `- [${l.id}]${l.recurring ? ' (keeps happening)' : ''} ${l.text}`;
      if (used + line.length > PROMPT_BUDGET) break;
      used += line.length + 1; lines.push(line);
    }
    let out = '';
    if (lines.length) {
      out += `\n\nLESSONS YOU LEARNED (from your own mistakes and successes, each kept with Fred's OK; follow them, the ones marked "keeps happening" above all. You never change them yourself: to change one, propose it with lessons.propose and Fred decides):\n${lines.join('\n')}`;
    }
    prune();
    if (data.pending.length) {
      out += `\n\nLINES WAITING FOR FRED'S OK (not lessons yet; don't bring them up yourself, a nudge asks him; when he answers about them use lessons.keep or lessons.skip):\n${data.pending.map((p, i) => `${i + 1}. [${p.id}] ${describe(p)}`).join('\n')}`;
    }
    return out;
  }
  const describe = (p) => (p.type === 'again' ? `${p.text} (happened again: same as lesson ${p.lesson})`
    : p.type === 'change' ? `change lesson ${p.lesson} to: ${p.text}${p.why ? ` (why: ${p.why})` : ''}` : p.text);

  // The ask, as a nudge (nudges.js `extra`): one per batch of waiting lines.
  function askNudge() {
    if (!on(env.HANNIBAL_LESSONS, true)) return null;
    prune();
    if (!data.pending.length) return null;
    const n = data.pending.length;
    const list = data.pending.map((p, i) => `${i + 1}. ${describe(p)}`).join('\n');
    const head = data.pending.every((p) => p.type === 'change')
      ? `I'd like to change ${n === 1 ? 'one of my lessons' : `${n} of my lessons`}. May I?`
      : `I wrote down ${n === 1 ? 'one lesson' : `${n} lessons`} from today. May I keep ${n === 1 ? 'it' : 'them'}?`;
    return {
      key: `lessons:${data.pending.map((p) => p.id).join(',')}`, rank: 3,
      text: `${head}\n${list}\n(Say "keep them", "keep 1 and 3" or "no".)`,
      prompt: `[Proactive: Fred did not ask. You wrote down lessons from today and need his OK before keeping any.] ${head} The lines:\n${list}\n`
        + 'Read them to him briefly, numbered, and ask if you may keep them (all, some by number, or none). Keep nothing until he answers; then use lessons.keep or lessons.skip with what he said.',
    };
  }

  // For the nightly reflection to read.
  const forReflection = () => data.lessons.map((l) => ({ id: l.id, kind: l.kind, text: l.text, days: l.days.length, recurring: l.recurring, status: l.status }));
  const notesFor = (day) => data.notes.filter((n) => n.day === day);

  function list() {
    prune();
    return { ok: true,
      lessons: data.lessons.map((l) => ({ id: l.id, kind: l.kind, text: l.text, status: l.status === 'active' ? 'active' : 'kept (loaded from tomorrow)', ...(l.recurring ? { recurring: true } : {}), days: l.days.length })),
      waiting_for_ok: data.pending.map((p, i) => ({ n: i + 1, id: p.id, line: describe(p) })),
      notes_today: notesFor(today()).map((n) => n.text) };
  }

  // The desk's copy: the server's whole state.
  const snapshot = () => JSON.parse(JSON.stringify(data));
  function replaceAll(snap) {
    if (!snap || !Array.isArray(snap.lessons)) return { ok: false };
    return commit(() => { data = { version: 1, lessons: [], pending: [], notes: [], declined: [], meta: {}, ...snap }; return { ok: true, total: data.lessons.length }; });
  }

  return { note, addPending, keep, skip, propose, forget, nightly, renderForPrompt, askNudge, forReflection, notesFor, list, snapshot, replaceAll, reload: load,
    get meta() { return data.meta; }, setMeta: (k, v) => commit(() => { data.meta[k] = v; return { ok: true }; }), file };
}

// ── the evening write-down ──
const WRITE_SYSTEM = `You are Hannibal, Fred's personal AI assistant, writing down today's lessons at the end of the day. Nobody is talking to you.
From today's diary and your own notes, write the day's lessons:
- anything Fred corrected you on (kind "correction"),
- things that went wrong (kind "went_wrong"),
- things that worked well and should be kept (kind "worked").
Each lesson is ONE short line (max 25 words), in English, a general rule for next time in the first person ("When Fred ..., I ..."), not a story about today. Only lessons the material really shows; none is fine, at most 5. No markdown.
If a lesson is already in YOUR LESSONS and it happened again today, give it with "again": its id (so it counts as happening again) instead of a new line.
You never change a lesson yourself and never invent a correction Fred did not make.
Reply with JSON only: {"lessons":[{"kind":"correction|went_wrong|worked","text":"...","again":"L3 or empty","evidence":"conversation id or note, few words"}]}`;

function parseLessons(text) {
  const s = String(text || '');
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { const j = JSON.parse(s.slice(a, b + 1)); return j && Array.isArray(j.lessons) ? j.lessons : null; } catch (_) { return null; }
}

// The schedule: the evening write-down, and the nightly pass if the
// reflection didn't do it (reflection off or failed).
function createLessonKeeper({ store, write, diaryFor, onChange = () => {}, now = () => Date.now(), tz = () => process.env.HANNIBAL_TZ || 'Europe/Amsterdam', env = process.env, log = (...a) => console.log('[lessons]', ...a) } = {}) {
  let busy = false;
  async function writeDown({ reason = 'evening' } = {}) {
    if (busy) return { ok: false, error: 'already writing' };
    busy = true;
    try {
      const day = wall(now(), tz()).day;
      const diary = (await Promise.resolve(diaryFor(day)).catch(() => [])) || [];
      const notes = store.notesFor(day);
      if (!diary.length && !notes.length) { store.setMeta('lastDraftDay', day); return { ok: true, none: true, note: 'Nothing happened today to learn from.' }; }
      const user = `Today is ${day}.\n\n=== TODAY'S DIARY ===\n${diary.map((e) => `[${e.id}] ${e.title}: ${e.summary}${e.open && e.open.length ? ` | left open: ${e.open.join('; ')}` : ''}`).join('\n') || '(none)'}`
        + `\n\n=== YOUR NOTES FROM TODAY (corrections, mistakes, things that worked) ===\n${notes.map((n) => `(${n.kind}) ${n.text}`).join('\n') || '(none)'}`
        + `\n\n=== YOUR LESSONS (already kept with Fred's OK) ===\n${store.forReflection().map((l) => `[${l.id}] ${l.text}`).join('\n') || '(none)'}`;
      const out = await write(WRITE_SYSTEM, user);
      const lines = parseLessons(typeof out === 'string' ? out : out && out.text);
      if (!lines) return { ok: false, error: 'the write-down came back unreadable' };
      const added = store.addPending(lines.filter((l) => l && l.text), { source: reason });
      store.setMeta('lastDraftDay', day);
      log(`${day}: ${added.length} lesson line(s) waiting for Fred's OK`);
      try { onChange(); } catch (_) {}
      return { ok: true, waiting: added.map((p) => ({ id: p.id, text: p.text, type: p.type })) };
    } finally { busy = false; }
  }
  let fails = 0; let failAt = 0; let failDay = '';
  function tick() {
    if (!on(env.HANNIBAL_LESSONS, true)) return 'disabled';
    const w = wall(now(), tz());
    const at = parseHHMM(env.HANNIBAL_LESSONS_TIME, 20 * 60);
    // the nightly pass on its own, an hour after the reflection's time, if it hasn't run
    const nightAt = parseHHMM(env.HANNIBAL_REFLECT_TIME, 3 * 60) + 60;
    if (w.mins >= nightAt && w.mins < at && store.meta.lastNightlyDay !== w.day) { const r = store.nightly({}); log('nightly pass (without the reflection):', JSON.stringify(r)); try { onChange(); } catch (_) {} return 'nightly'; }
    if (w.mins < at || store.meta.lastDraftDay === w.day || busy) return 'waiting';
    if (failDay !== w.day) { fails = 0; failDay = w.day; }
    if (fails >= 3 || (fails && now() - failAt < 30 * 60000)) return 'backing-off';
    writeDown().then((r) => { if (r && r.ok) fails = 0; else { fails += 1; failAt = now(); log('write-down failed:', r && r.error); } })
      .catch((e) => { fails += 1; failAt = now(); log('write-down failed:', e.message); });
    return 'started';
  }
  return { tick, writeDown };
}

module.exports = { createLessonStore, createLessonKeeper, sameLesson, parseLessons, WRITE_SYSTEM, SEED, KINDS };
