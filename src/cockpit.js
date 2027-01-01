// ─────────────────────────────────────────────────────────────────────────
// Hannibal's main screen: the server on top, what Fred sells around the brain,
// the old panel one click away (the chip in the status bar).
//
// It adds to the page, it doesn't replace it: mail, calendar, conversation,
// who's talking and agents are the same elements in both views. Quick actions,
// speaker and the conversation are only in the old panel; here his words show
// under the brain, and the conversation box only for a yes or no.
//
// Money: products come WITHOUT amounts. They only arrive through
// products:money, when Fred asks Hannibal or taps "How is the money?", and go
// away again with the next question, a second tap, or after two minutes.
// ─────────────────────────────────────────────────────────────────────────
const VIEW_KEY = 'hannibal.view';
const MONEY_MS = 2 * 60 * 1000;
const MONEY_ASK = 'How is the money?';
const ASKS = ['What do I do first?', 'What is stuck?', 'How is the server?', MONEY_ASK];

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const euro = (n) => `€${Number(n || 0).toLocaleString('en-GB')}`;
const plain = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const day = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

// The one product a sentence is about (none when it names several).
export function namedProduct(text, names) {
  const t = plain(text);
  const hits = names.filter((n) => t.includes(plain(n)) || (/^revalis /i.test(n) && new RegExp(`\\b${n.slice(8)}\\b`, 'i').test(text)));
  return hits.length === 1 ? hits[0] : null;
}

// What the strip says about the server.
export function serverState(s) {
  if (!s) return { cls: 'wait', title: 'Checking the server', note: '' };
  if (!s.ok) return { cls: 'down', title: 'Server not reachable', note: 'Showing the last values I got' };
  const full = [];
  if (s.cpu != null && s.cpu >= 95) full.push('processor');
  if (s.ramPct >= 92) full.push('memory');
  if (s.gpu && s.gpu.temp >= 85) full.push('graphics card is hot');
  return full.length ? { cls: 'busy', title: 'Server is working hard', note: full.join(', ') } : { cls: '', title: 'Server healthy', note: 'GEX131' };
}

export function initCockpit({ ask }) {
  const api = window.hannibal || {};
  const stage = document.querySelector('.stage'), home = stage.nextSibling, body = document.body;
  let list = { products: [], not_on_screen: [], do_first: [] };
  let sel = null, money = null, moneyTimer = null, phase = 'idle', surge = 0, hud = null, note = '';

  // ── view: new screen or old panel, remembered ──
  function setView(main) {
    try { localStorage.setItem(VIEW_KEY, main ? 'main' : 'old'); } catch (_) {}
    body.classList.toggle('main-view', main);
    $('viewChip').textContent = main ? 'OLD PANEL' : 'NEW SCREEN';
    if (main) $('ckCore').appendChild(stage); else home.parentNode.insertBefore(stage, home);
    if (main && !hud && window.initHud) hud = window.initHud($('hud'), $('ckCore'), model);
    else if (hud) { if (main) { hud.restart(); hud.start(); } else hud.stop(); }
    window.dispatchEvent(new Event('resize'));
  }
  $('viewChip').addEventListener('click', (e) => { e.currentTarget.blur(); setView(!body.classList.contains('main-view')); });

  const sideOf = (i) => (i < Math.ceil(list.products.length / 2) ? 'left' : 'right');
  const amount = (name) => { const m = money && money.products.find((p) => p.name === name); return m ? m.per_month_eur : 0; };
  let items = [];
  function rebuildItems() {
    const top = Math.max(1, ...list.products.map((p) => amount(p.name)));
    items = list.products.map((p, i) => ({ id: p.name, side: sideOf(i), earning: p.earning, sel: p.name === sel, share: !p.earning ? 0 : money ? amount(p.name) / top : 1 }));
  }
  function model() { return { talking: phase === 'speaking', quiet: phase === 'idle', surge, items }; }

  // ── drawing ──
  const fact = (k, v) => (v ? `<div class="fact"><span>${k}</span><span>${esc(v)}</span></div>` : '');
  function card(p, i) {
    const open = p.name === sel;
    const chip = money ? `<span class="chip money">${euro(amount(p.name))}</span>`
      : `<span class="chip ${p.earning ? 'earning' : ''}">${esc(p.state || (p.earning ? 'Earning' : 'Not earning yet'))}</span>`;
    return `<div class="card ${open ? 'sel' : ''}" data-card="${esc(p.name)}" role="button" tabindex="0" aria-expanded="${open}" style="animation-delay:${0.15 + i * 0.12}s">
      <div class="top"><span class="name">${esc(p.name)}</span>${chip}</div>
      ${p.status ? `<div class="status">${esc(p.status)}</div>` : ''}
      ${p.next ? `<div class="next"><b>Next</b> ${esc(p.next)}</div>` : ''}
      ${open ? `<div class="more">${fact('Stuck on', p.stuck || 'Nothing')}${fact('Who runs it', p.owner || 'Not filled in yet')}${fact('This week', p.week)}${p.freeUntil ? fact('Free until', day(p.freeUntil)) : ''}${fact('Last updated', p.updated ? day(p.updated) : '')}
        <div class="acts"><button class="pill" type="button" data-do="ask">Ask Hannibal</button><button class="pill" type="button" data-do="off">Take off the screen</button></div></div>` : ''}
    </div>`;
  }
  function put(el, html) { if (el._html !== html) { el._html = html; el.innerHTML = html; } }
  let drawn = false;
  function draw() {
    rebuildItems();
    const cards = list.products.map(card);
    $('cockpit').classList.toggle('many', list.products.length > 4);
    put($('ckLeft'), cards.filter((_, i) => sideOf(i) === 'left').join('')
      + (list.do_first.length ? `<section class="ck-box"><h2>Do first</h2>${list.do_first.map((t) => `<button type="button" class="todo ${t.done ? 'done' : ''}" data-n="${t.n}" aria-pressed="${!!t.done}"><i></i><span>${esc(t.text)}</span></button>`).join('')}</section>` : '')
      + (note ? `<div class="ck-note" role="status">${esc(note)}</div>` : ''));
    put($('ckRight'), cards.filter((_, i) => sideOf(i) === 'right').join('')
      + (list.not_on_screen.length ? `<section class="ck-box"><h2>Put another product on the screen</h2><div class="pills">${list.not_on_screen.map((n) => `<button type="button" class="pill" data-add="${esc(n)}">${esc(n)}</button>`).join('')}</div></section>` : ''));
    // Cards slide in once, at the start; not again on every change.
    if (drawn) document.querySelectorAll('.cockpit .card, .cockpit .ck-box').forEach((el) => { el.style.animation = 'none'; });
    put($('ckAsks'), ASKS.map((q) => `<button type="button" class="pill ${q === MONEY_ASK && money ? 'on' : ''}" data-ask="${esc(q)}">${q === MONEY_ASK && money ? 'Hide the money' : esc(q)}</button>`).join(''));
    hello();
  }
  function hello() {
    const h = new Date().getHours(), n = list.products.length, e = list.products.filter((p) => p.earning).length;
    const old = money && money.products.map((p) => p.updated).sort()[0];
    put($('ckHello'), money ? `${euro(money.per_month_eur)} a month` : `Good ${h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 18 ? 'afternoon' : 'evening'}, Fred`);
    put($('ckSub'), money ? 'About, from the numbers you gave me' : n ? `${e} of ${n} products earning` : 'No products on the screen yet');
  }

  // ── products ──
  function setList(r) { if (r && r.ok && Array.isArray(r.products)) { list = r; if (!list.products.some((p) => p.name === sel)) sel = null; draw(); drawn = true; } }
  const refresh = async () => { try { setList(await api.productsList()); } catch (e) { console.warn('[cockpit] products', e.message); } };
  async function change(fn) {
    let r; try { r = await fn(); } catch (e) { r = { ok: false, error: e.message }; }
    note = r && r.ok ? '' : 'That was not saved. The server may be unreachable, try again in a minute.';
    if (note) { console.warn('[cockpit] not saved:', r && r.error); setTimeout(() => { note = ''; draw(); }, 8000); }
    surge++; await refresh(); draw();
  }
  function select(name) { if (sel !== name) surge++; sel = name; draw(); }
  function showMoney(m) {
    if (!m || !m.ok) return;
    if (!money) surge++;
    money = m; clearTimeout(moneyTimer); moneyTimer = setTimeout(hideMoney, MONEY_MS); draw();
  }
  function hideMoney() { clearTimeout(moneyTimer); if (money) { money = null; draw(); } }

  $('cockpit').addEventListener('click', async (e) => {
    const b = e.target.closest('button'), c = e.target.closest('.card');
    if (b) b.blur();   // Space stays "listen", it must not press the last button again
    if (b && b.dataset.ask) {
      if (b.dataset.ask !== MONEY_ASK) { hideMoney(); ask(b.dataset.ask); return; }
      if (money) { hideMoney(); return; }
      ask(MONEY_ASK);
      try { showMoney(await api.productsMoney()); } catch (err) { console.warn('[cockpit] money', err.message); }
    } else if (b && b.dataset.n) {
      const t = list.do_first[Number(b.dataset.n) - 1];
      change(() => api.productsFirst(t.done ? { undone: t.n } : { done: t.n }));
    } else if (b && b.dataset.add) change(() => api.productsUpdate({ name: b.dataset.add, on_screen: true }));
    else if (b && b.dataset.do === 'ask') ask(`Where do we stand with ${c.dataset.card}, and what should I do next?`);
    else if (b && b.dataset.do === 'off') change(() => api.productsUpdate({ name: c.dataset.card, on_screen: false }));
    else if (c) select(sel === c.dataset.card ? null : c.dataset.card);
  });
  $('cockpit').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.classList.contains('card')) e.target.click(); });

  // ── server strip ──
  const dial = (name, pct, text) => `<div class="stat"><svg aria-hidden="true" width="42" height="42" viewBox="0 0 46 46"><circle cx="23" cy="23" r="19" fill="none" stroke="rgba(0,229,255,.16)" stroke-width="5"/><circle class="dial" cx="23" cy="23" r="19" fill="none" stroke-width="5" data-pct="${pct == null ? 0 : Math.min(100, pct)}"/></svg><div><div class="k">${name}</div><div class="v">${text}</div></div></div>`;
  const stat = (name, text) => `<div class="stat"><div><div class="k">${name}</div><div class="v">${text}</div></div></div>`;
  const age = (s) => (!Number.isFinite(s) ? '–' : s >= 86400 ? `${Math.floor(s / 86400)} days` : s >= 3600 ? `${Math.floor(s / 3600)} hours` : `${Math.floor(s / 60)} min`);
  let good = null;
  const was = [0, 0, 0];
  function server(s) {
    if (s && s.ok) good = { ...good, ...s, cpu: s.cpu == null ? good && good.cpu : s.cpu, net: s.net == null ? good && good.net : s.net };
    const g = good || {}, st = serverState(s && s.ok ? good : s), pc = (v) => (v == null ? '–' : `${Math.round(v)}%`);
    if (st.cls === 'down' && !good) st.note = 'No values yet';
    const el = $('srv'); el.className = `srv ${st.cls}`;
    el.innerHTML = `<div class="health" role="status"><span class="beat" aria-hidden="true"></span><div>${st.title}<small>${esc(st.note)}</small></div></div>`
      + dial('Processor', g.cpu, pc(g.cpu))
      + dial('Memory', g.ramPct, g.ram ? `${(g.ram.used / 1e9).toFixed(0)} of ${(g.ram.total / 1e9).toFixed(0)} GB` : '–')
      + dial('Graphics card', g.gpu ? g.gpu.util : null, g.gpu ? `${g.gpu.util}%, ${g.gpu.temp}°C` : good ? 'Not running' : '–')
      + stat('Network', g.net == null ? '–' : `${g.net.toFixed(1)} MB/s`) + stat('Running for', age(g.uptime));
    const C = 2 * Math.PI * 19;
    el.querySelectorAll('.dial').forEach((d, i) => {
      const pct = Number(d.dataset.pct), arc = (v) => `${(C * v) / 100} ${C}`;
      d.style.stroke = pct >= 90 ? 'var(--sand)' : 'var(--cyan)';
      d.style.strokeDasharray = arc(was[i]); was[i] = pct;
      requestAnimationFrame(() => requestAnimationFrame(() => { d.style.strokeDasharray = arc(pct); }));
    });
  }

  // ── start ──
  let saved = null; try { saved = localStorage.getItem(VIEW_KEY); } catch (_) {}
  server(null); draw(); setView(saved !== 'old');
  if (api.productsList) refresh(); else console.warn('[cockpit] products bridge missing: fully restart the app');
  api.onProductsChanged && api.onProductsChanged(setList);
  api.onProductsMoney && api.onProductsMoney(showMoney);
  setInterval(hello, 60000);

  // ── what was just said, under the brain; gone 15 s after the last word ──
  let sayTimer = null;
  function say(text, done, you = false) {
    const el = $('ckSay');
    el.firstElementChild.textContent = you && text.length > 160 ? `${text.slice(0, 159)}…` : text;
    el.className = `ck-say on${you ? ' you' : ''}`;
    clearTimeout(sayTimer);
    const fade = () => { if (phase !== 'idle') sayTimer = setTimeout(fade, 3000); else el.classList.remove('on'); };
    if (done) sayTimer = setTimeout(fade, 15000);
  }

  return {
    server, say,
    phase: (p) => { phase = p; },
    // Fred said something: the amounts go (unless he asked for them), and the
    // product he names gets the frame.
    heard: (text) => {
      say(text, true, true);
      if (text !== MONEY_ASK) hideMoney();
      const n = namedProduct(text, list.products.map((p) => p.name)); if (n) select(n);
    },
    said: (text) => { const n = namedProduct(text, list.products.map((p) => p.name)); if (n) select(n); },
  };
}
