// ─────────────────────────────────────────────────────────────────────────
// SIGHT: Hannibal is constantly aware of what the camera sees, and decides
// for himself whether to say something (12 Dec 2026).
//
// Fred: "the camera is constantly looking, so there must be a way to make
// Hannibal constantly aware of what is being seen, and then he decides for
// himself whether to do or say something depending on what he sees."
//
// Three layers, all driven by the presence loop (agent/presence.js):
//   1. EYES THAT NEVER CLOSE. The local vision model on GEX131 (qwen2.5vl:72b,
//      ~5 s a look, no per-call cost) DESCRIBES the scene: how many people,
//      what Fred is doing, posture, expression, what he holds. Fused with the
//      face finder (who is it, how many faces), the zone watcher (on a call /
//      deep in work) and the keyboard idle time.
//   2. A LIVING "WHAT I SEE NOW" + A VISUAL DIARY. The fused scene rides with
//      every Claude turn (sceneLine), and a timeline of the day is kept on disk
//      (~/Library/Application Support/Hannibal/sight/), so "what was I doing at
//      three?" or "where did I put the box?" have answers (tool sight.timeline).
//   3. HIS OWN JUDGEMENT. Moments (a pause after deep work, someone walks in,
//      two hours without a break, he picks something up, he looks tired late
//      at night) go through an attention gate: never in deep focus, on a call
//      or with someone; a budget of Claude calls per hour; a cooldown per kind.
//      Only then Claude (Sonnet) gets the scene, the last hour of the diary,
//      the next meeting and Fred's taste, and decides: stay quiet, or one line.
//      Fred's reactions teach it: "not now" / waved off / ignored → fewer of
//      that kind; "good catch" / a real answer → more. "Be quieter today" /
//      "talk more" is a dial (tool sight.chattiness).
//
// Pure functions + small stores; the loop itself lives in presence.js.
// Tests: node electron/services/test-sight.js
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { overlap } = require('../../src/remark-memory');

const MIN = 60000;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const hm = (ts) => { const d = new Date(ts); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const dayKey = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function sightDir(env = process.env) {
  if (env.HANNIBAL_SIGHT_DIR) return env.HANNIBAL_SIGHT_DIR;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Hannibal', 'sight');
  return path.join(os.homedir(), '.hannibal', 'sight');
}

// ── 1. EYES: the description prompt + parsing ───────────────────────────────
const ACTIVITIES = ['computer', 'phone', 'call', 'talking', 'eating', 'drinking', 'reading', 'writing', 'relaxing', 'standing', 'away', 'other'];

function describePrompt(prev) {
  const before = prev && prev.summary ? `\nThe previous look (a few seconds ago) was: "${clip(prev.summary, 200)}". Say what changed, if anything.` : '';
  return 'You are the eyes of a personal assistant. This is a frame from the webcam on the desk of the person you work for. '
    + 'Describe ONLY what is actually visible. Never guess what is on a screen you cannot read, never invent people or objects.'
    + before + '\n'
    + 'Reply ONLY with JSON:\n'
    + '{"people": <number of people visible>,\n'
    + ` "activity": one of ${ACTIVITIES.map((a) => `"${a}"`).join(', ')}`
    + ' ("computer" = looking at / typing on a screen; "phone" = using a phone in the hand; "call" ONLY if a phone is held to the ear or a headset is clearly on;'
    + ' "talking" = talking with another person in the room; "away" = nobody there),\n'
    + ' "posture": "<few words, e.g. leaning in, leaning back, standing, stretching, head in hands>",\n'
    + ' "expression": "<one or two words: focused, neutral, smiling, laughing, tired, yawning, frustrated, stressed, thinking, eyes closed>",\n'
    + ' "holding": "<what is in his hands, or empty>",\n'
    + ' "objects": [<up to 4 things on the desk or in view that a friend might mention: a drink, food, a parcel, papers; NOT furniture, lamps, wall art>],\n'
    + ' "change": "<what is different from the previous look, or empty>",\n'
    + ' "summary": "<one plain sentence, present tense, about the person (call him \\"the person\\")>"}';
}

// Room furniture the model lists anyway: never worth a word (Fred got "nice lampshade" twice).
const DECOR = /\b(lamps?|lampshades?|light|frames?|picture|painting|art(work)?|poster|curtains?|walls?|furniture|cabinets?|chairs?|desk|table|shelf|shelves|bookcase|window|door|ceiling|rug|carpet|decorati\w*|ornate|ornament|clock|vase|headboard|panel)\b/i;

function parseScene(raw) {
  let j = raw;
  if (typeof raw === 'string') { try { j = JSON.parse(raw); } catch (_) { const m = raw.match(/\{[\s\S]*\}/); try { j = m ? JSON.parse(m[0]) : {}; } catch (__) { j = {}; } } }
  j = j && typeof j === 'object' ? j : {};
  const people = clamp(Math.round(Number(j.people) || 0), 0, 9);
  let activity = String(j.activity || '').toLowerCase().trim();
  if (!ACTIVITIES.includes(activity)) activity = people ? 'other' : 'away';
  if (!people) activity = 'away';
  const holding = clip(j.holding, 60);
  return {
    people,
    activity,
    posture: clip(j.posture, 60),
    expression: clip(j.expression, 40).toLowerCase(),
    holding: /^(nothing|none|empty|n\/a|no|null|-)$/i.test(holding) ? '' : holding,
    objects: (Array.isArray(j.objects) ? j.objects : []).map((o) => clip(o, 40)).filter((o) => o && !DECOR.test(o)).slice(0, 4),
    change: clip(j.change, 120),
    summary: clip(j.summary, 220),
  };
}

// ── fuse: the model's look + the face finder + zone + keyboard ──────────────
// people: faceFollow.people() ({ count, faces, fred:true|false|null }) or null
// zone:   zoneWatch.status() ({ zone, why }) — on a call / deep in work
// idleS:  seconds since the last key or mouse move
function fuse(scene, { people = null, zone = null, idleS = null, at = Date.now() } = {}) {
  const s = { ...scene, at };
  const faceCount = people && Number.isFinite(Number(people.count)) ? Number(people.count) : null;
  if (faceCount != null) s.people = Math.max(s.people, faceCount);
  if (s.people && s.activity === 'away') s.activity = 'other';
  s.present = s.people > 0;
  s.who = !s.present ? 'nobody'
    : people && people.fred === true ? (s.people > 1 ? 'Fred and someone else' : 'Fred')
      : people && people.fred === false ? (s.people > 1 ? 'people, not sure Fred is one of them' : 'someone who is not Fred')
        : s.people > 1 ? 'Fred (probably) and someone else' : 'Fred (probably)';
  const typing = idleS != null && idleS < 20;
  let focus;
  if (!s.present) focus = 'away';
  else if (s.activity === 'call' || (zone && zone.zone && /call/i.test(zone.why || ''))) focus = 'call';
  else if (s.people > 1 || s.activity === 'talking') focus = 'with someone';
  else if (zone && zone.zone) focus = 'deep';
  else if (s.activity === 'computer' && typing) focus = 'working';
  else if (/back|stretch|eyes closed/i.test(s.posture) || ['relaxing', 'eating', 'drinking'].includes(s.activity)) focus = 'relaxed';
  else if (idleS != null && idleS > 120) focus = 'resting';
  else focus = s.activity === 'computer' ? 'working' : 'relaxed';
  s.focus = focus;
  s.zoneWhy = zone && zone.zone ? clip(zone.why, 60) : '';
  return s;
}

const ACT_WORDS = {
  computer: 'at the computer', phone: 'on his phone', call: 'on a call', talking: 'talking with someone',
  eating: 'eating', drinking: 'having a drink', reading: 'reading', writing: 'writing', relaxing: 'relaxing',
  standing: 'standing up', away: 'away', other: 'at the desk',
};
function plain(s) {
  if (!s) return '';
  if (!s.present) return 'nobody at the desk';
  const bits = [`${s.who}, ${ACT_WORDS[s.activity] || 'at the desk'}`];
  if (s.focus === 'deep') bits.push(`deep in work${s.zoneWhy ? ` (${s.zoneWhy})` : ''}`);
  else if (s.focus === 'resting') bits.push('not typing for a while');
  if (s.expression && !/^(neutral|focused)$/.test(s.expression)) bits.push(`looks ${s.expression}`);
  if (s.posture && !/^sitting$/i.test(s.posture)) bits.push(s.posture);
  if (s.holding) bits.push(`holding ${s.holding}`);
  return bits.join('; ');
}

// ── 2. THE VISUAL DIARY ─────────────────────────────────────────────────────
// Entries: { at, until, present, people, who, activity, focus, expression, holding, objects, summary }.
// A look that says the same thing extends the last entry; a change starts a new one.
function sameState(a, b) {
  if (!a || !b) return false;
  if (a.present !== b.present || a.people !== b.people || a.activity !== b.activity || a.focus !== b.focus) return false;
  if ((a.holding || '') !== (b.holding || '') && overlap(a.holding || '-', b.holding || '-') < 0.5) return false;
  return true;
}

function createTimeline({ dir = sightDir(), keepDays = 14, now = () => Date.now(), maxSpanMs = 20 * MIN, writeEveryMs = 60000 } = {}) {
  const days = new Map();   // day → entries
  let dirty = new Set();
  let lastWrite = 0;
  const file = (day) => path.join(dir, `timeline-${day}.json`);
  function load(day) {
    if (days.has(day)) return days.get(day);
    let list = [];
    try { list = JSON.parse(fs.readFileSync(file(day), 'utf8')); if (!Array.isArray(list)) list = []; } catch (_) {}
    days.set(day, list);
    return list;
  }
  function flush(force = false) {
    if (!dirty.size || (!force && now() - lastWrite < writeEveryMs)) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const day of dirty) fs.writeFileSync(file(day), JSON.stringify(days.get(day) || []));
      dirty = new Set();
      lastWrite = now();
      // keep two weeks
      const cut = dayKey(now() - keepDays * 24 * 60 * MIN);
      for (const f of fs.readdirSync(dir)) {
        const m = f.match(/^timeline-(\d{4}-\d{2}-\d{2})\.json$/);
        if (m && m[1] < cut) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
      }
    } catch (e) { console.warn('[sight] diary save failed:', e.message); }
  }
  function add(s) {
    if (!s) return null;
    const at = s.at || now();
    const day = dayKey(at);
    const list = load(day);
    const last = list[list.length - 1];
    if (last && sameState(last, s) && at - last.at < maxSpanMs && at - (last.until || last.at) < 5 * MIN) {
      last.until = at;
      if (s.summary && overlap(s.summary, last.summary) < 0.4 && !last.also) last.also = clip(s.summary, 160);
      for (const o of s.objects || []) if (!(last.objects || []).some((x) => overlap(x, o) >= 0.6)) (last.objects = last.objects || []).push(o);
      last.objects = (last.objects || []).slice(-6);
      dirty.add(day); flush();
      return { entry: last, isNew: false };
    }
    const e = {
      at, until: at, present: !!s.present, people: s.people || 0, who: s.who || '', activity: s.activity, focus: s.focus,
      expression: s.expression || '', posture: s.posture || '', holding: s.holding || '', objects: (s.objects || []).slice(0, 6), summary: clip(s.summary, 220),
    };
    list.push(e);
    dirty.add(day); flush();
    return { entry: e, isNew: true };
  }
  const entries = (day = dayKey(now())) => load(day).slice();
  function range(from, to) {
    const out = [];
    for (let t = new Date(from).setHours(0, 0, 0, 0); t <= to; t += 24 * 60 * MIN) {
      for (const e of load(dayKey(t))) if ((e.until || e.at) >= from && e.at <= to) out.push(e);
    }
    return out;
  }
  // The entry covering ts, or the nearest one that day.
  function at(ts) {
    const list = load(dayKey(ts));
    let best = null, bestD = Infinity;
    for (const e of list) {
      const d = ts < e.at ? e.at - ts : ts > (e.until || e.at) ? ts - (e.until || e.at) : 0;
      if (d < bestD) { best = e; bestD = d; }
    }
    return best ? { entry: best, offMs: bestD } : null;
  }
  // "where did I leave the box?" — word match on what he held / what was in view, newest first.
  function search(text, { days: n = 7 } = {}) {
    const hits = [];
    for (let i = 0; i < n; i++) {
      for (const e of load(dayKey(now() - i * 24 * 60 * MIN))) {
        const hay = [e.holding, (e.objects || []).join(', '), e.summary, e.also].filter(Boolean).join(' | ');
        const sc = overlap(text, hay);
        if (sc > 0) hits.push({ e, sc });
      }
    }
    hits.sort((a, b) => (b.sc - a.sc) || ((b.e.until || b.e.at) - (a.e.until || a.e.at)));
    return hits.slice(0, 5).map((h) => h.e);
  }
  // Time spent at the desk without a break: present all along since...
  function sittingSince(ts = now(), gapMs = 5 * MIN) {
    const list = load(dayKey(ts));
    let since = null;
    let next = null;   // the later entry already walked
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      // No looks for a while (presence stopped/asleep, no camera): that's not proof he sat there.
      if (next && next.at - (e.until || e.at) > gapMs) break;
      next = e;
      if (!e.present) { if ((e.until || e.at) - e.at >= gapMs) break; continue; }
      since = e.at;
    }
    return since;
  }
  return { add, entries, range, at, search, sittingSince, flush: () => flush(true), dir };
}

function describeEntry(e) {
  if (!e) return '';
  const span = e.until && e.until - e.at >= MIN ? `${hm(e.at)}-${hm(e.until)}` : hm(e.at);
  const bits = [plain(e)];
  if (e.objects && e.objects.length) bits.push(`in view: ${e.objects.join(', ')}`);
  return `${span} ${bits.join('; ')}`;
}

// The block that rides with every Claude turn (fresh scene only).
function sceneLine(cur, timeline, { now = Date.now(), freshMs = 90000, history = 5 } = {}) {
  if (!cur || now - cur.at > freshMs) return '';
  const ago = Math.max(1, Math.round((now - cur.at) / 1000));
  const lines = [`What you see through the desk camera right now (${ago} s ago): ${plain(cur)}.`];
  if (cur.objects && cur.objects.length) lines.push(`In view: ${cur.objects.join(', ')}.`);
  const earlier = timeline ? timeline.entries().filter((e) => (e.until || e.at) < cur.at - 30000).slice(-history) : [];
  if (earlier.length) lines.push(`Earlier today (camera): ${earlier.map(describeEntry).join(' | ')}.`);
  lines.push('Use this the way a friend in the room would: it is context, do not describe it back unless it matters or he asks.');
  return lines.join('\n');
}

// ── 3a. MOMENTS: what might be worth a word ─────────────────────────────────
// kind: wellbeing | people | moment | context | mood
function detectMoments(prev, cur, { now = Date.now(), sittingSince = null, said = {}, breakAfterMs = 100 * MIN } = {}) {
  const out = [];
  if (!cur || !cur.present) return out;
  const hour = new Date(now).getHours();
  if (prev && prev.present && cur.people > prev.people) out.push({ kind: 'people', key: 'someone-new', what: `someone came in (${cur.people} people now)`, importance: 0.5 });
  if (prev && prev.present && cur.holding && overlap(cur.holding, prev.holding || '-') < 0.5) out.push({ kind: 'moment', key: `holding:${cur.holding.toLowerCase()}`, what: `he picked up ${cur.holding}`, importance: 0.35 });
  if (prev && prev.activity !== cur.activity && ['eating', 'drinking'].includes(cur.activity)) out.push({ kind: 'moment', key: `act:${cur.activity}`, what: ACT_WORDS[cur.activity], importance: 0.35 });
  if (prev && ['working', 'deep'].includes(prev.focus) && ['relaxed', 'resting'].includes(cur.focus)) out.push({ kind: 'context', key: 'pause', what: 'he just stopped working (a natural pause)', importance: 0.55 });
  if (/tired|yawn|frustrat|stress|head in hands|eyes closed/i.test(`${cur.expression} ${cur.posture}`)
    && !(prev && /tired|yawn|frustrat|stress|head in hands|eyes closed/i.test(`${prev.expression} ${prev.posture}`))) {
    out.push({ kind: 'wellbeing', key: `mood:${cur.expression || cur.posture}`, what: `he looks ${cur.expression || cur.posture}`, importance: hour >= 22 || hour < 6 ? 0.6 : 0.45 });
  }
  if (/laugh|smil/i.test(cur.expression) && !(prev && /laugh|smil/i.test(prev.expression))) out.push({ kind: 'mood', key: 'smile', what: `he is ${cur.expression}`, importance: 0.25 });
  if (sittingSince && now - sittingSince >= breakAfterMs && !said[`sitting:${sittingSince}`]) {
    out.push({ kind: 'wellbeing', key: `sitting:${sittingSince}`, what: `he has been at the desk without a break since ${hm(sittingSince)}`, importance: 0.6 });
  }
  if ((hour >= 23 || hour < 4) && ['working', 'deep'].includes(cur.focus) && !said[`late:${dayKey(now - 6 * 60 * MIN)}`]) {
    out.push({ kind: 'wellbeing', key: `late:${dayKey(now - 6 * 60 * MIN)}`, what: `it is ${hm(now)} and he is still working`, importance: 0.55 });
  }
  return out;
}

// ── 3b. ATTENTION: taste, dial, budget ──────────────────────────────────────
const KINDS = ['wellbeing', 'people', 'moment', 'context', 'mood'];
const BASE_WEIGHT = { wellbeing: 1, people: 0.8, moment: 0.7, context: 1, mood: 0.6 };
const DIAL = { silent: 0, quieter: 0.5, normal: 1, more: 1.6 };

function createAttention({ file = path.join(sightDir(), 'attention.json'), now = () => Date.now(), env = process.env } = {}) {
  let st = { weights: { ...BASE_WEIGHT }, counts: {}, dial: { base: 1, today: null, day: null }, prefs: [], said: {}, judged: [] };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    st = { ...st, ...j, weights: { ...BASE_WEIGHT, ...(j.weights || {}) }, dial: { ...st.dial, ...(j.dial || {}) } };
  } catch (_) {}
  const save = () => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(st, null, 2)); } catch (e) { console.warn('[sight] attention save failed:', e.message); } };
  const perHour = Number(env.HANNIBAL_SIGHT_JUDGE_PER_HOUR) || 6;
  const judgeGapMs = (Number(env.HANNIBAL_SIGHT_JUDGE_GAP_S) || 180) * 1000;
  const kindCooldownMs = (Number(env.HANNIBAL_SIGHT_KIND_COOLDOWN_MIN) || 20) * MIN;
  const remarkGapMs = (Number(env.HANNIBAL_SIGHT_REMARK_GAP_MIN) || 6) * MIN;
  const chanceEveryMs = (Number(env.HANNIBAL_SIGHT_CHANCE_MIN) || 25) * MIN;
  const from = env.HANNIBAL_SIGHT_FROM || '08:00', until = env.HANNIBAL_SIGHT_UNTIL || '23:59';
  const toMin = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})$/); return m ? +m[1] * 60 + +m[2] : 0; };

  function dial() {
    if (st.dial.today != null && st.dial.day === dayKey(now())) return st.dial.today;
    return st.dial.base;
  }
  function setDial(level, scope = 'today') {
    const v = typeof level === 'number' ? clamp(level, 0, 2) : DIAL[String(level).toLowerCase()];
    if (v == null) return { ok: false, error: `unknown level "${level}" (silent, quieter, normal, more)` };
    if (scope === 'always') st.dial = { base: v, today: null, day: null };
    else st.dial = { ...st.dial, today: v, day: dayKey(now()) };
    save();
    return { ok: true, level: v, scope };
  }

  // A moment's score: importance x what Fred taught x the dial x the moment's setting.
  function score(m, cur) {
    let s = (m.importance || 0.4) * (st.weights[m.kind] || 1) * dial();
    if (cur && cur.focus === 'working') s *= m.kind === 'wellbeing' ? 0.8 : 0.5;
    return s;
  }

  // Should Claude be asked about these moments now? Returns { go, moment, why }.
  function gate(moments, cur, { running = true, muted = false, sleeping = false, lastRemarkAt = 0 } = {}) {
    const t = now();
    if (!running || sleeping) return { go: false, why: 'asleep' };
    if (muted) return { go: false, why: 'muted' };
    if (!dial()) return { go: false, why: 'dial at silent' };
    if (!cur || !cur.present) return { go: false, why: 'nobody there' };
    if (['deep', 'call', 'with someone'].includes(cur.focus)) return { go: false, why: `Fred is ${cur.focus === 'deep' ? 'deep in work' : cur.focus === 'call' ? 'on a call' : 'with someone'}` };
    const mins = new Date(t).getHours() * 60 + new Date(t).getMinutes();
    const a = toMin(from), b = toMin(until);
    if (a <= b ? (mins < a || mins > b) : (mins < a && mins > b)) return { go: false, why: 'outside hours' };
    st.judged = (st.judged || []).filter((x) => t - x < 60 * MIN);
    if (st.judged.length >= Math.max(1, Math.round(perHour * Math.min(dial(), 1.5)))) return { go: false, why: 'hourly budget used' };
    if (st.judged.length && t - st.judged[st.judged.length - 1] < judgeGapMs) return { go: false, why: 'judged a moment ago' };
    if (lastRemarkAt && t - lastRemarkAt < remarkGapMs / Math.max(dial(), 0.3)) return { go: false, why: 'spoke recently' };
    let list = (moments || []).filter((m) => !(st.said[m.key]) && !(st.lastKind && st.lastKind[m.kind] && t - st.lastKind[m.kind] < kindCooldownMs));
    // No moment, but a calm minute and a while since the last look-in: a chance to connect something.
    const contextCool = !(st.lastKind && st.lastKind.context && t - st.lastKind.context < kindCooldownMs);
    if (!list.length && contextCool && ['relaxed', 'resting'].includes(cur.focus) && t - (st.lastChance || 0) >= chanceEveryMs / Math.max(dial(), 0.3)) {
      list = [{ kind: 'context', key: `chance:${Math.floor(t / chanceEveryMs)}`, what: 'a calm moment; anything worth connecting (a meeting coming, an open topic)?', importance: 0.5, chance: true }];
    }
    if (!list.length) return { go: false, why: 'nothing new' };
    list.sort((x, y) => score(y, cur) - score(x, cur));
    const best = list[0];
    const sc = score(best, cur);
    if (sc < 0.3) return { go: false, why: `not worth it (${best.kind} ${sc.toFixed(2)})`, moment: best };
    return { go: true, moment: best, score: sc, others: list.slice(1, 3) };
  }
  function judged(moment) {
    const t = now();
    st.judged = [...(st.judged || []), t].slice(-30);
    if (moment && moment.chance) st.lastChance = t;
    if (moment && moment.key) st.said[moment.key] = t;
    // forget keys after a day
    for (const k of Object.keys(st.said)) if (t - st.said[k] > 24 * 60 * MIN) delete st.said[k];
    save();
  }
  function spoke(kind) { st.lastKind = { ...(st.lastKind || {}), [kind]: now() }; save(); }

  // Fred's reaction to a remark of this kind: +1 good catch / -1 not now / +0.5 engaged / -0.25 ignored.
  function feedback(kind, value, text = '') {
    if (!KINDS.includes(kind)) kind = 'moment';
    const w = st.weights[kind] || 1;
    st.weights[kind] = Math.round(clamp(w * (1 + 0.25 * value), 0.2, 2.5) * 100) / 100;
    const c = st.counts[kind] || { up: 0, down: 0, ignored: 0 };
    if (value > 0) c.up++; else if (value <= -0.5) c.down++; else c.ignored++;
    st.counts[kind] = c;
    // Two hard "not now"s within half an hour → quieter for the rest of the day.
    if (value <= -1) {
      st.recentNo = [...(st.recentNo || []).filter((x) => now() - x < 30 * MIN), now()];
      if (st.recentNo.length >= 2 && dial() > DIAL.quieter) { st.dial = { ...st.dial, today: Math.max(DIAL.quieter, dial() * 0.6), day: dayKey(now()) }; st.recentNo = []; }
    }
    save();
    console.log(`[sight] feedback ${kind} ${value > 0 ? '+' : ''}${value}${text ? ` ("${clip(text, 40)}")` : ''} → weight ${st.weights[kind]}`);
    return st.weights[kind];
  }
  function prefer(text, remove = false) {
    const t = clip(text, 160);
    if (!t) return { ok: false, error: 'empty' };
    if (remove) st.prefs = (st.prefs || []).filter((p) => overlap(p, t) < 0.6);
    else st.prefs = [...(st.prefs || []).filter((p) => overlap(p, t) < 0.8), t].slice(-20);
    save();
    return { ok: true, prefs: st.prefs.slice() };
  }
  function taste() {
    const liked = KINDS.filter((k) => (st.weights[k] || 1) >= (BASE_WEIGHT[k] || 1) * 1.25);
    const disliked = KINDS.filter((k) => (st.weights[k] || 1) <= (BASE_WEIGHT[k] || 1) * 0.6);
    return { weights: { ...st.weights }, liked, disliked, prefs: (st.prefs || []).slice(), dial: dial() };
  }
  return { gate, judged, spoke, feedback, prefer, taste, dial, setDial, state: () => JSON.parse(JSON.stringify(st)) };
}

// Fred's words right after a remark: +1 / -1 / 0.5 (a real answer) / null (not about it).
const NEG = /\b(not now|niet nu|pas maintenant|ahora no|stop (it|that|commenting)|leave (it|me)|laat (maar|me)|don'?t care|not interested|boring|annoying|who asked|mind your|shut up|be quiet|hou je mond|stil|zwijg|tais[- ]toi|c[aá]llate|enough|genoeg|i know|weet ik|je sais|ya lo s[eé])\b/i;
const POS = /\b(good catch|nice catch|well spotted|good call|good point|thanks?|thank you|cheers|nice one|you'?re right|true|exactly|haha+|goed gezien|goed punt|dank( je| u)?|bedankt|klopt|merci|bien vu|c'?est vrai|gracias|bien visto|tienes raz[oó]n)\b/i;
function classifyFeedback(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (NEG.test(t)) return -1;
  if (POS.test(t) && t.split(/\s+/).length <= 8) return 1;
  return 0.5;   // he answered: engaged
}

// ── 3c. THE JUDGE (Claude) ──────────────────────────────────────────────────
const JUDGE_SYSTEM = 'You are Hannibal, Fred\'s personal assistant and friend, in the room with him. Your eyes (a camera and a small local vision model) '
  + 'noticed a moment. Decide like a sharp, warm friend would: say ONE short thing, or stay quiet. Silence is the default and usually right.\n'
  + 'Say something only if it is genuinely useful or genuinely human: connect what you see to what you know (a meeting coming up, an open topic, '
  + 'the time, how long he has been at it), look after him (a break, food, sleep) without nagging, or greet someone new politely. '
  + 'Never describe the room or comment on furniture, lamps, decoration or clothes. Never say "I can see" or mention the camera or the vision model. '
  + 'Never repeat what you already said. Never invent anything that is not in the notes. Spoken English, casual, contractions, one sentence, '
  + 'ideally under 15 words; a question is fine. Respect what Fred taught you about his taste.\n'
  + 'Reply ONLY with JSON: {"say": "<the line, or empty to stay quiet>", "kind": "wellbeing|people|moment|context|mood", "why": "<short reason, for your own memory>"}';

function judgePrompt({ cur, moment, others = [], timeline = [], events = [], threads = [], recentRemarks = [], taste = {}, now = Date.now() }) {
  const L = [];
  L.push(`Now: ${new Date(now).toLocaleString('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' })}.`);
  L.push(`What you see now: ${plain(cur)}.${cur.objects && cur.objects.length ? ` In view: ${cur.objects.join(', ')}.` : ''}${cur.summary ? ` (${cur.summary})` : ''}`);
  L.push(`The moment: ${moment.what} [${moment.kind}].`);
  if (others.length) L.push(`Also: ${others.map((o) => o.what).join('; ')}.`);
  if (timeline.length) L.push(`The last hour (camera diary):\n${timeline.map((e) => `- ${describeEntry(e)}`).join('\n')}`);
  const soon = events.filter((e) => e && Number.isFinite(e.ts) && e.ts > now - 5 * MIN && e.ts < now + 3 * 60 * MIN).slice(0, 3);
  L.push(soon.length ? `Calendar, next 3 hours: ${soon.map((e) => `${hm(e.ts)} ${clip(e.title, 60)}${e.location ? ` (${clip(e.location, 40)})` : ''}`).join('; ')}.` : 'Calendar: nothing in the next 3 hours.');
  if (threads.length) L.push(`Open topics in his life: ${threads.slice(0, 5).map((t) => clip(t.title, 60)).join('; ')}.`);
  if (recentRemarks.length) L.push(`You already said today, on your own: ${recentRemarks.slice(-6).map((r) => `"${clip(r.text, 80)}"`).join(', ')}.`);
  const tastes = [];
  if (taste.liked && taste.liked.length) tastes.push(`he welcomes ${taste.liked.join(', ')} remarks`);
  if (taste.disliked && taste.disliked.length) tastes.push(`he waves off ${taste.disliked.join(', ')} remarks (only if really important)`);
  if (taste.dial != null && taste.dial < 1) tastes.push('he asked you to be quieter today');
  if (taste.dial != null && taste.dial > 1) tastes.push('he asked you to talk more');
  if (tastes.length) L.push(`His taste so far: ${tastes.join('; ')}.`);
  if (taste.prefs && taste.prefs.length) L.push(`What he told you: ${taste.prefs.map((p) => `"${p}"`).join('; ')}.`);
  L.push('Say one line, or stay quiet?');
  return L.join('\n');
}

function parseJudge(text) {
  let j = {};
  try { j = JSON.parse(text); } catch (_) { const m = String(text || '').match(/\{[\s\S]*\}/); try { j = m ? JSON.parse(m[0]) : {}; } catch (__) { j = {}; } }
  let say = clip(j.say, 200);
  if (/\b(i can see|i see that|the camera|vision model|in the frame)\b/i.test(say)) say = '';
  const kind = KINDS.includes(j.kind) ? j.kind : 'moment';
  return { say, kind, why: clip(j.why, 160) };
}

module.exports = {
  sightDir, ACTIVITIES, describePrompt, parseScene, fuse, plain, createTimeline, describeEntry, sceneLine,
  detectMoments, createAttention, classifyFeedback, JUDGE_SYSTEM, judgePrompt, parseJudge, KINDS, DIAL, dayKey, hm,
};
