// ─────────────────────────────────────────────────────────────────────────
// MEMORY FACTS — what Hannibal knows for sure about Fred's life.
//
// The Qdrant memory (hannibal_memory) stores raw conversation snippets and is
// searched by similarity: good for "what did we talk about", but hit-or-miss
// for the things Hannibal should simply ALWAYS know — who Jay is, which client
// HTS is, how Fred likes his briefings. Those live here instead:
//
//   • short, single facts ("Jay is Fred's son, 26, works with him on Mutuele"),
//     each with a category, saved by Claude through the memory.remember tool
//     when Fred tells it something lasting, and removed with memory.forget;
//   • stored locally in data/memory-facts.json (no network, survives restarts,
//     readable and editable by hand);
//   • the CORE (people and preferences: family, partners, how Fred likes things)
//     rides in Claude's system prompt every turn, so Hannibal never loses who
//     Fred is; the other facts (projects, decisions, places…) come with a turn
//     only when they match what is being said (by meaning, nomic embeddings;
//     by words when those are down). memory.facts still lists them all.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const CATEGORIES = ['person', 'project', 'preference', 'decision', 'place', 'routine', 'other'];
const MAX_FACTS = 400;            // hard cap; the oldest "other" facts go first
const MAX_FACT_CHARS = 400;
const PROMPT_CHAR_BUDGET = 24000; // ~6k tokens in the (cached) system prompt
const CORE_CHAR_BUDGET = 8000;    // ~2k tokens: the always-on core
const coreCategories = () => (process.env.HANNIBAL_CORE_FACTS || 'person,preference').split(',').map((c) => c.trim()).filter(Boolean);
const RELEVANT_MIN = () => Number(process.env.FACT_RELEVANT_MIN) || 0.55;   // nomic cosine: clearly about this
const RELEVANT_NEAR_TOP = 0.12;
const cosine = (a, b) => {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x && y ? d / Math.sqrt(x * y) : 0;
};
const STOP = new Set('the a an and or of to in on at for with about is was we he she it i you me my our did do what when where who how that this from by be are were have has had fred fred\'s his him de het een en van op te met le la les et du des el los las y'.split(' '));

function createFactStore({ filePath, now = () => new Date().toISOString(), embed = null } = {}) {
  const file = filePath || path.join(__dirname, '..', '..', 'data', 'memory-facts.json');
  let facts = [];
  let seq = 0;

  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      facts = Array.isArray(j.facts) ? j.facts.filter((f) => f && f.text) : [];
    } catch (_) { facts = []; }
    seq = facts.reduce((m, f) => Math.max(m, parseInt(String(f.id).replace(/\D/g, ''), 10) || 0), 0);
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, facts }, null, 2));
      fs.renameSync(tmp, file);              // atomic: a crash never leaves half a file
      return null;
    } catch (e) { console.warn('[facts] save failed:', e.message); return e.message; }
  }
  // Apply a change, persist it, and roll it back if the disk write fails, so the
  // facts Claude sees never differ from what survives a restart.
  function commit(mutate) {
    const before = facts.map((f) => ({ ...f }));
    const beforeSeq = seq;
    const result = mutate();
    const err = save();
    if (err) { facts = before; seq = beforeSeq; return { ok: false, error: `could not save the facts file: ${err}` }; }
    return result;
  }
  const words = (s) => norm(s).split(' ').filter(Boolean);
  const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();

  // Save one fact. A near-identical fact is updated instead of duplicated.
  function remember(text, category) {
    const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_FACT_CHARS);
    if (!t) return { ok: false, error: 'empty fact' };
    const cat = CATEGORIES.includes(category) ? category : 'other';
    const n = norm(t);
    const dupIdx = facts.findIndex((f) => norm(f.text) === n);
    if (dupIdx >= 0) {
      return commit(() => {
        facts[dupIdx] = { ...facts[dupIdx], updated: now(), category: cat };
        return { ok: true, id: facts[dupIdx].id, duplicate: true };
      });
    }
    return commit(() => {
      const fact = { id: `f${++seq}`, text: t, category: cat, created: now() };
      facts.push(fact);
      while (facts.length > MAX_FACTS) {
        const i = facts.findIndex((f) => f.category === 'other');
        facts.splice(i >= 0 ? i : 0, 1);
      }
      return { ok: true, id: fact.id, total: facts.length };
    });
  }

  // Remove by id ("f12") or by text: every fact containing ALL the given words as
  // whole words (so "project A" never matches "Project B").
  function forget(query) {
    const q = String(query || '').trim();
    if (!q) return { ok: false, error: 'say which fact to forget' };
    let hit;
    if (/^f\d+$/i.test(q)) hit = facts.filter((f) => f.id.toLowerCase() === q.toLowerCase());
    else {
      const want = words(q);
      hit = facts.filter((f) => { const have = new Set(words(f.text)); return want.length && want.every((w) => have.has(w)); });
    }
    if (!hit.length) return { ok: false, error: `no saved fact matches "${q}"`, removed: [] };
    if (hit.length > 5) return { ok: false, error: `"${q}" matches ${hit.length} facts — be more specific or use an id`, matches: hit.map((f) => ({ id: f.id, text: f.text })) };
    return commit(() => {
      facts = facts.filter((f) => !hit.includes(f));
      return { ok: true, removed: hit.map((f) => ({ id: f.id, text: f.text })) };
    });
  }

  function list(category) {
    const out = category ? facts.filter((f) => f.category === category) : facts.slice();
    return { ok: true, count: out.length, facts: out.map((f) => ({ id: f.id, category: f.category, text: f.text })) };
  }

  // The block that goes into Claude's system prompt. Grouped, newest kept if over budget.
  function renderForPrompt() {
    if (!facts.length) return '';
    const lines = [];
    let used = 0;
    const newestFirst = facts.slice().reverse();
    const kept = [];
    for (const f of newestFirst) {
      const line = `- [${f.id}] ${f.text}`;
      if (used + line.length > PROMPT_CHAR_BUDGET) break;
      used += line.length + 1; kept.push(f);
    }
    for (const cat of CATEGORIES) {
      const group = kept.filter((f) => f.category === cat).reverse();
      if (!group.length) continue;
      lines.push(`${cat[0].toUpperCase()}${cat.slice(1)}s:`.replace('Others:', 'Other:'));
      for (const f of group) lines.push(`- [${f.id}] ${f.text}`);
    }
    return `\n\nWHAT YOU KNOW ABOUT FRED'S WORLD (saved facts — trust these, use them naturally, never recite the list):\n${lines.join('\n')}`;
  }

  // ── the always-on core: people and preferences (who Fred is) ──
  const isCore = (f) => coreCategories().includes(f.category);
  // The core facts that fit the budget (newest kept if over it). Core facts
  // that don't fit are treated like the others: they come with the turn they match.
  function coreKept() {
    const kept = [];
    let used = 0;
    for (const f of facts.filter(isCore).reverse()) {
      const line = `- [${f.id}] ${f.text}`;
      if (used + line.length > CORE_CHAR_BUDGET) break;
      used += line.length + 1; kept.unshift(f);
    }
    return kept;
  }
  const inPrompt = () => new Set(coreKept().map((f) => f.id));
  function renderCore() {
    if (!facts.some(isCore)) return '';
    const kept = coreKept();
    const lines = [];
    for (const cat of CATEGORIES) {
      const group = kept.filter((f) => f.category === cat);
      if (!group.length) continue;
      lines.push(`${cat[0].toUpperCase()}${cat.slice(1)}s:`);
      for (const f of group) lines.push(`- [${f.id}] ${f.text}`);
    }
    const rest = facts.length - kept.length;
    return `\n\nWHAT YOU KNOW ABOUT FRED'S WORLD (saved facts, the core: trust these, use them naturally, never recite the list):\n${lines.join('\n')}`
      + (rest > 0 ? `\n(${rest} more saved facts about projects, decisions, places and routines: the ones that matter for what Fred says arrive with each turn; memory__facts lists them all.)` : '');
  }

  // ── the other facts, by meaning, for one turn ──
  let vectors = {};          // fact id → { t: text, v: [..] }
  const vecFile = `${file.replace(/\.json$/, '')}.vectors.json`;
  try { const j = JSON.parse(fs.readFileSync(vecFile, 'utf8')); if (j && typeof j === 'object') vectors = j; } catch (_) { vectors = {}; }
  let embedFn = embed;
  // Embed the facts in the background once embeddings are there, so the first
  // turn doesn't wait for it.
  const warm = () => { if (embedFn) setTimeout(() => { ensureVectors((() => { const ids = inPrompt(); return facts.filter((f) => !ids.has(f.id)); })()).catch(() => {}); }, 3000).unref?.(); };
  function setEmbed(fn) { embedFn = fn || null; warm(); }
  async function ensureVectors(list) {
    if (!embedFn) return false;
    let changed = false;
    for (const f of list) {
      if (vectors[f.id] && vectors[f.id].t === f.text) continue;
      let v = null;
      try { v = await embedFn(`search_document: ${f.text}`); } catch (_) { v = null; }
      if (!Array.isArray(v) || !v.length) return false;   // embeddings down: words only for now
      vectors[f.id] = { t: f.text, v }; changed = true;
    }
    const keep = new Set(facts.map((f) => f.id));
    for (const id of Object.keys(vectors)) if (!keep.has(id)) { delete vectors[id]; changed = true; }
    if (changed) { try { fs.writeFileSync(vecFile, JSON.stringify(vectors)); } catch (_) {} }
    return true;
  }
  const terms = (s) => [...new Set(words(s).filter((w) => w.length > 2 && !STOP.has(w)))];
  // Facts not already in the always-on core that the conversation is about (closest first).
  async function relevant(text, limit = 6) {
    const q = String(text || '').trim();
    const ids = inPrompt();
    const pool = facts.filter((f) => !ids.has(f.id));
    if (!q || !pool.length) return [];
    let qv = null;
    if (embedFn) { try { qv = await embedFn(`search_query: ${q.slice(0, 2000)}`); } catch (_) { qv = null; } }
    const haveVecs = Array.isArray(qv) && qv.length ? await ensureVectors(pool) : false;
    const want = terms(q);
    const scored = pool.map((f) => {
      const sem = haveVecs && vectors[f.id] ? cosine(qv, vectors[f.id].v) : 0;
      const have = new Set(terms(f.text));
      const hits = want.filter((w) => have.has(w)).length;
      return { f, sem, hits };
    });
    let hit;
    if (haveVecs) {
      const top = Math.max(0, ...scored.map((x) => x.sem));
      hit = scored.filter((x) => (x.sem >= RELEVANT_MIN() && top - x.sem <= RELEVANT_NEAR_TOP) || x.hits >= 2)
        .sort((a, b) => b.sem - a.sem || b.hits - a.hits);
    } else {
      hit = scored.filter((x) => x.hits >= 2 || (x.hits >= 1 && want.length <= 2)).sort((a, b) => b.hits - a.hits);
    }
    return hit.slice(0, limit).map((x) => ({ id: x.f.id, category: x.f.category, text: x.f.text }));
  }
  warm();
  const renderRelevant = (list) => (list && list.length
    ? `Saved facts about this (trust these):\n${list.map((f) => `- [${f.id}] ${f.text}`).join('\n')}` : '');

  // Replace the whole list (the desk takes the server's copy, which is the master).
  function replaceAll(list) {
    const clean = (Array.isArray(list) ? list : []).filter((f) => f && f.text && f.id)
      .map((f) => ({ id: String(f.id), text: String(f.text).slice(0, MAX_FACT_CHARS), category: CATEGORIES.includes(f.category) ? f.category : 'other',
        ...(f.created ? { created: f.created } : {}), ...(f.updated ? { updated: f.updated } : {}) }));
    return commit(() => {
      facts = clean;
      seq = facts.reduce((m, f) => Math.max(m, parseInt(String(f.id).replace(/\D/g, ''), 10) || 0), 0);
      return { ok: true, total: facts.length };
    });
  }
  // The full records (for syncing), not the trimmed list() view.
  const all = () => facts.map((f) => ({ ...f }));

  load();
  return { remember, forget, list, renderForPrompt, renderCore, relevant, renderRelevant, setEmbed, replaceAll, all, reload: load, get size() { return facts.length; }, file };
}

let _default = null;
const getDefaultFactStore = () => (_default || (_default = createFactStore()));

function registerFacts(ipcMain, store = getDefaultFactStore()) {
  ipcMain.handle('facts:remember', (_e, text, category) => store.remember(text, category));
  ipcMain.handle('facts:forget', (_e, query) => store.forget(query));
  ipcMain.handle('facts:list', (_e, category) => store.list(category));
}

module.exports = { createFactStore, getDefaultFactStore, registerFacts, CATEGORIES };
