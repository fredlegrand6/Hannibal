// ─────────────────────────────────────────────────────────────────────────
// TOKEN METER: what Hannibal's brain costs, per day and per model.
//
// Every Claude call (each round of a chat turn, diary summaries, meeting
// notes) and every local Ollama turn is recorded here with its tokens in,
// out, read from cache and written to cache, and what that cost in dollars at
// the list prices below. Hannibal reads it back with the usage.tokens tool
// ("how many tokens did you use today?").
//
// data/token-usage.json on each side (desk and server); kept 60 days.
// Prices are per million tokens. Override them with HANNIBAL_PRICES (JSON,
// same shape) when Anthropic changes them. Nothing here throws.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

// $ per million tokens (Claude API list prices, checked 3 Dec 2026).
// write5m / write1h = cache writes with the 5-minute / 1-hour lifetime.
const PRICES = {
  'claude-opus-5-5':   { input: 4,    output: 20,  cacheRead: 0.20, write5m: 5,     write1h: 8 },
  'claude-sonnet-5-5': { input: 2,    output: 10,  cacheRead: 0.10, write5m: 2.5,   write1h: 4 },
  'claude-haiku-5-5':  { input: 0.10, output: 0.5, cacheRead: 0.01, write5m: 0.125, write1h: 0.2 },
  'claude-opus-5':     { input: 5,    output: 25,  cacheRead: 0.50, write5m: 6.25,  write1h: 10 },
  'claude-sonnet-5':   { input: 2,    output: 10,  cacheRead: 0.20, write5m: 2.5,   write1h: 4 },
  'claude-opus-4-8':   { input: 5,    output: 25,  cacheRead: 0.50, write5m: 6.25,  write1h: 10 },
};
const KEEP_DAYS = 60;

function prices() {
  let extra = {};
  try { extra = process.env.HANNIBAL_PRICES ? JSON.parse(process.env.HANNIBAL_PRICES) : {}; } catch (_) { extra = {}; }
  return { ...PRICES, ...extra };
}
// The price row for a model id (dated ids like "claude-sonnet-5-5-2026..." match their base).
function priceFor(model) {
  const p = prices();
  const id = String(model || '');
  if (p[id]) return p[id];
  const base = Object.keys(p).sort((a, b) => b.length - a.length).find((k) => id.startsWith(k));
  return base ? p[base] : null;
}

// Dollars for one usage record. Local (Ollama) models cost nothing; unknown
// Claude models return null (counted, not priced).
function costOf(model, u = {}) {
  if (/^local:/.test(model)) return 0;
  const p = priceFor(model);
  if (!p) return null;
  const w1h = u.cacheWrite1h || 0;
  const w5m = Math.max(0, (u.cacheWrite || 0) - w1h);
  return ((u.input || 0) * p.input + (u.output || 0) * p.output + (u.cacheRead || 0) * p.cacheRead
    + w5m * p.write5m + w1h * p.write1h) / 1e6;
}

// The fields of an API `usage` block, in our names.
function fromApiUsage(u = {}) {
  const cc = u.cache_creation || {};
  return {
    input: u.input_tokens || 0,
    output: u.output_tokens || 0,
    cacheRead: u.cache_read_input_tokens || 0,
    cacheWrite: u.cache_creation_input_tokens || 0,
    cacheWrite1h: cc.ephemeral_1h_input_tokens || 0,
  };
}

const dayKey = (ms, tz) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  } catch (_) { return new Date(ms).toISOString().slice(0, 10); }
};

function createTokenMeter({ filePath = null, now = () => Date.now(), tz = () => process.env.HANNIBAL_TZ || undefined, where = 'desk' } = {}) {
  let days = {};          // { 'YYYY-MM-DD': { models: { id: { calls, turns, input, output, cacheRead, cacheWrite, cacheWrite1h, cost } } } }
  let dirty = false;
  let timer = null;

  function load() {
    if (!filePath) return;
    try { const j = JSON.parse(fs.readFileSync(filePath, 'utf8')); days = j && j.days && typeof j.days === 'object' ? j.days : {}; } catch (_) { days = {}; }
  }
  function save() {
    dirty = false;
    if (!filePath) return;
    try {
      const keys = Object.keys(days).sort();
      for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete days[k];
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, where, days }, null, 1));
      fs.renameSync(tmp, filePath);
    } catch (e) { console.warn('[tokens] save failed:', e.message); }
  }
  function saveSoon() {
    dirty = true;
    if (timer || !filePath) return;
    timer = setTimeout(() => { timer = null; if (dirty) save(); }, 2000);
    if (timer.unref) timer.unref();
  }

  // One API call (or one local turn). turn=true counts it as a chat turn too.
  function record(model, usage = {}, { turn = false } = {}) {
    try {
      const m = String(model || 'unknown');
      const k = dayKey(now(), tz());
      const d = days[k] || (days[k] = { models: {} });
      const row = d.models[m] || (d.models[m] = { calls: 0, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: 0 });
      row.calls += 1;
      if (turn) row.turns += 1;
      for (const f of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h']) row[f] += Number(usage[f]) || 0;
      const c = costOf(m, usage);
      if (c != null) row.cost = Math.round((row.cost + c) * 1e6) / 1e6;
      saveSoon();
      return c;
    } catch (_) { return null; }
  }
  // A chat turn that finished (counted once, on the model that answered it).
  function countTurn(model) {
    const k = dayKey(now(), tz());
    const row = days[k] && days[k].models[String(model)];
    if (row) { row.turns += 1; saveSoon(); }
  }

  // The last `n` days (today first), plus a sentence Hannibal can say.
  function report(n = 1) {
    const want = Math.min(Math.max(Number(n) || 1, 1), KEEP_DAYS);
    const out = [];
    for (let i = 0; i < want; i++) {
      const k = dayKey(now() - i * 86400000, tz());
      const d = days[k];
      const models = d ? JSON.parse(JSON.stringify(d.models)) : {};
      const total = Object.values(models).reduce((s, r) => s + (r.cost || 0), 0);
      out.push({ date: k, models, totalUsd: Math.round(total * 10000) / 10000 });
    }
    return { ok: true, where, days: out, summary: summarize(out) };
  }
  function flush() { if (timer) { clearTimeout(timer); timer = null; } save(); }

  load();
  return { record, countTurn, report, flush, reload: load, _days: () => days };
}

const short = (m) => String(m).replace(/^claude-/, '').replace(/^local:/, 'local ');
const kTok = (n) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
// "Today: $1.23 in total. sonnet-5-5: 14 turns, 210k in (180k from cache), 4.1k out, $0.42. …"
function summarize(daysList) {
  const parts = [];
  daysList.forEach((d, i) => {
    const rows = Object.entries(d.models).filter(([, r]) => r.calls);
    const label = i === 0 ? 'Today' : i === 1 ? 'Yesterday' : d.date;
    if (!rows.length) { parts.push(`${label}: nothing used.`); return; }
    const lines = rows.sort((a, b) => (b[1].cost || 0) - (a[1].cost || 0)).map(([m, r]) => {
      const inAll = r.input + r.cacheRead + r.cacheWrite;
      return `${short(m)}: ${r.turns} turns, ${kTok(inAll)} in (${kTok(r.cacheRead)} from cache), ${kTok(r.output)} out, $${(r.cost || 0).toFixed(2)}`;
    });
    parts.push(`${label}: $${d.totalUsd.toFixed(2)} in total. ${lines.join('. ')}.`);
  });
  return parts.join(' ');
}

// Put two reports (desk + server) together, day by day.
function mergeReports(a, b) {
  if (!b || !b.ok || !Array.isArray(b.days)) return a;
  const byDate = new Map(a.days.map((d) => [d.date, JSON.parse(JSON.stringify(d))]));
  for (const d of b.days) {
    const t = byDate.get(d.date) || { date: d.date, models: {}, totalUsd: 0 };
    for (const [m, r] of Object.entries(d.models || {})) {
      const x = t.models[m] || (t.models[m] = { calls: 0, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: 0 });
      for (const f of Object.keys(x)) x[f] += Number(r[f]) || 0;
    }
    t.totalUsd = Math.round(Object.values(t.models).reduce((s, r) => s + (r.cost || 0), 0) * 10000) / 10000;
    byDate.set(d.date, t);
  }
  const days = [...byDate.values()].sort((x, y) => (x.date < y.date ? 1 : -1)).slice(0, a.days.length);
  return { ok: true, where: `${a.where}+${b.where}`, days, summary: summarize(days) };
}

// 'usage:tokens' (tool usage.tokens). `other()` fetches the other side's report
// (desk ⇄ server) when linked; local=true answers with this side only.
function registerUsage(ipcMain, meter, { other = null } = {}) {
  ipcMain.handle('usage:tokens', async (_e, n, local) => {
    const mine = meter.report(n);
    if (local || !other) return mine;
    try { return mergeReports(mine, await other(n)); } catch (_) { return { ...mine, note: "only this side's numbers; the other side didn't answer" }; }
  });
}

module.exports = { createTokenMeter, registerUsage, costOf, fromApiUsage, mergeReports, priceFor, PRICES };
