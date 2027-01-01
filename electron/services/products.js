// ─────────────────────────────────────────────────────────────────────────
// PRODUCTS: what Fred sells, for the cockpit screen (src/cockpit.js) and for
// Hannibal himself ("what is stuck?", "VoiceSynq has its first seller").
//
// The numbers are what Fred (or Hannibal, when Fred tells him) last filled in.
// They are NOT read live from Stripe or the products, so every product carries
// the day it was last updated.
//
// MONEY IS ONLY SHOWN WHEN FRED ASKS. list() never contains an amount, it only
// says whether something earns; money() is the one place amounts come out.
//
// Store: data/products.json on the server (the master). The desk keeps a copy
// (replaceAll) for the screen and passes every change on to the server.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const MAX_PRODUCTS = 20;
const MAX_FIRST = 5;
const clip = (s, n = 140) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '');
const TEXT_FIELDS = ['state', 'status', 'next', 'stuck', 'owner', 'week'];

// What Fred said on 1 January 2027. Empty = not filled in yet.
const SEED = {
  products: [
    { name: 'Revalis Housing', on: true, monthly: 4000, state: '', status: 'Running, with paying customers', next: 'Keep it running', stuck: '' },
    { name: 'VoiceSynq', on: true, monthly: 0, state: 'Not selling yet', status: 'Ready to launch', next: 'Find sellers on commission', stuck: 'No sellers yet' },
    { name: 'BedSynq', on: true, monthly: 0, state: 'Free for now', status: 'Live, behind a password', next: 'Jean-Marc brings in testers', stuck: 'Needs testers', freeUntil: '2027-07-01' },
    { name: 'VakSynq', on: true, monthly: 0, state: 'Not launched', status: 'Works, still needs refining', next: 'Decide: alone, or with VoiceSynq', stuck: 'Not finished' },
    ...['SuiteSynq', 'Mutuele', 'Date Night', 'ZeroChat', 'BlockDive', 'MyCannabisExchange'].map((name) => ({ name, on: false, monthly: 0 })),
  ],
  first: [
    { text: 'Find the first commission seller for VoiceSynq', done: false },
    { text: 'Get testers into BedSynq with Jean-Marc', done: false },
    { text: 'Decide if VakSynq goes with VoiceSynq', done: false },
  ],
};

function clean(p) {
  const out = { name: clip(p.name, 40), on: p.on !== false, monthly: Math.max(0, Math.round(Number(p.monthly) || 0)) };
  for (const f of TEXT_FIELDS) out[f] = clip(p[f]);
  out.freeUntil = /^\d{4}-\d{2}-\d{2}$/.test(String(p.freeUntil || '')) ? p.freeUntil : '';
  out.updated = typeof p.updated === 'string' ? p.updated : '';
  return out;
}

function createProductStore({ file, now = () => Date.now() } = {}) {
  let state = null;
  function load() {
    if (state) return state;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      // A damaged file is kept aside, never silently overwritten.
      if (e.code !== 'ENOENT') { try { fs.copyFileSync(file, `${file}.broken`); } catch (_) {} console.warn('[products] could not read', file, e.message); }
    }
    const src = raw && Array.isArray(raw.products) ? raw : SEED;
    state = { products: src.products.map(clean).filter((p) => p.name), first: (src.first || []).slice(0, MAX_FIRST).map((t) => ({ text: clip(t.text), done: !!t.done })) };
    return state;
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
    fs.renameSync(tmp, file);
  }
  // Exact name first; else the one name that contains it ("housing").
  function find(name) {
    const q = norm(name); if (!q) return null;
    const { products } = load();
    const exact = products.find((p) => norm(p.name) === q);
    if (exact) return exact;
    const near = products.filter((p) => q.length >= 3 && (norm(p.name).includes(q) || q.includes(norm(p.name))));
    return near.length === 1 ? near[0] : null;
  }
  const view = (p) => {
    const { monthly, ...rest } = p;
    return { ...Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== '' && k !== 'on')), earning: monthly > 0 };
  };
  // All or nothing: a refused change (or a failed save) leaves no trace.
  const whole = (fn) => (...args) => {
    const before = JSON.stringify(load());
    let r; try { r = fn(...args); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r.ok) state = JSON.parse(before);
    return r;
  };
  return {
    file,
    snapshot: () => JSON.parse(JSON.stringify(load())),
    list() {
      const s = load();
      return { ok: true, products: s.products.filter((p) => p.on).map(view), not_on_screen: s.products.filter((p) => !p.on).map((p) => p.name),
        do_first: s.first.map((t, i) => ({ n: i + 1, text: t.text, done: t.done })),
        note: 'Amounts are left out on purpose. Only if Fred asks about money: products.money.' };
    },
    money() {
      const on = load().products.filter((p) => p.on);
      return { ok: true, per_month_eur: on.reduce((a, p) => a + p.monthly, 0), products: on.map((p) => ({ name: p.name, per_month_eur: p.monthly, updated: p.updated || 'first filled in 2027-01-01' })),
        note: 'Roughly, as Fred last told you; not live from a bank or Stripe.' };
    },
    update: whole((ch = {}) => {
      const s = load();
      let p = find(ch.name);
      if (!p) {
        if (!(ch.add === true || ch.add === 'true')) return { ok: false, error: `No product called "${clip(ch.name, 40)}". Known: ${s.products.map((x) => x.name).join(', ')}. To add a new one pass add=true, after Fred said so.` };
        if (!norm(ch.name)) return { ok: false, error: 'A product needs a name.' };
        if (s.products.length >= MAX_PRODUCTS) return { ok: false, error: `There are already ${MAX_PRODUCTS} products.` };
        p = clean({ name: ch.name, on: true }); s.products.push(p);
      }
      const given = (v) => v !== undefined && v !== null;
      if (given(ch.monthly)) {
        const n = typeof ch.monthly === 'number' ? ch.monthly : Number(String(ch.monthly).trim() || NaN);
        if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'monthly must be a plain number of euros, e.g. 4000' };
        p.monthly = Math.round(n);
      }
      if (given(ch.free_until)) {
        if (ch.free_until && !/^\d{4}-\d{2}-\d{2}$/.test(ch.free_until)) return { ok: false, error: 'free_until must be YYYY-MM-DD (or empty)' };
        p.freeUntil = ch.free_until;
      }
      for (const f of TEXT_FIELDS) if (given(ch[f])) p[f] = clip(ch[f]);
      if (given(ch.on_screen)) p.on = !(ch.on_screen === false || ch.on_screen === 'false');
      p.updated = new Date(now()).toISOString().slice(0, 10);
      save();
      return { ok: true, product: view(p), on_screen: p.on };
    }),
    // The short "do first" list: replace it, or tick one off.
    first: whole(({ items, done, undone } = {}) => {
      const s = load();
      if (items !== undefined && items !== null) {
        const list = (Array.isArray(items) ? items : String(items).split(/\n|\s*\|\s*/)).map((x) => clip(x)).filter(Boolean);
        if (!list.length) return { ok: false, error: 'Give at least one line.' };
        if (list.length > MAX_FIRST) return { ok: false, error: `Keep it to ${MAX_FIRST} at most.` };
        s.first = list.map((text) => ({ text, done: false }));
      }
      for (const [which, value] of [[done, true], [undone, false]]) {
        if (which === undefined || which === null || which === '') continue;
        const t = s.first[Number(which) - 1];
        if (!t) return { ok: false, error: `There is no number ${which} in the list.` };
        t.done = value;
      }
      save();
      return { ok: true, do_first: s.first.map((t, i) => ({ n: i + 1, ...t })) };
    }),
    replaceAll(snap) {
      if (!snap || !Array.isArray(snap.products) || !snap.products.length) return { ok: false };
      state = { products: snap.products.map(clean).filter((p) => p.name), first: (snap.first || []).slice(0, MAX_FIRST).map((t) => ({ text: clip(t.text), done: !!t.done })) };
      save();
      return { ok: true };
    },
  };
}

// Tools pass their params one by one in the catalog's order; the screen passes
// one object. Both end up as the object update() and first() take.
const UPDATE_ARGS = ['name', 'state', 'status', 'next', 'stuck', 'owner', 'week', 'monthly', 'free_until', 'on_screen', 'add'];
const FIRST_ARGS = ['done', 'undone', 'items'];
const fromArgs = (names, args) => (args[0] && typeof args[0] === 'object' ? args[0] : Object.fromEntries(names.map((k, i) => [k, args[i]]).filter(([, v]) => v !== undefined)));

module.exports = { createProductStore, updateArgs: (...a) => fromArgs(UPDATE_ARGS, a), firstArgs: (...a) => fromArgs(FIRST_ARGS, a), UPDATE_ARGS, FIRST_ARGS };
