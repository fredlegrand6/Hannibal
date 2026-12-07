#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────
// MICROSOFT 365 from the Terminal (the same code Hannibal uses).
//
//   node scripts/m365.js status       which parts are ready
//   node scripts/m365.js read [name]  read test: people (default "Jay"), recent files, Teams chats, To Do, OneNote
//   node scripts/m365.js file <words> find a file and read the start of the best hit
//   node scripts/m365.js sync-plan    what the first iCloud ⇄ Outlook sync WOULD do (reads only, writes nothing)
//
// Reads .env from the project folder (or --env <file>). Prints names and titles only, never a token.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const envFile = arg('env', path.join(__dirname, '..', '.env'));
try {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (_) { console.log(`(no .env at ${envFile})`); }

const { registerInfo } = require('../electron/services/info-handlers');
const handlers = {};
const ipc = { handle: (ch, fn) => { handlers[ch] = fn; } };
const plan = [];
// Positional words, without --env <file>.
const pos = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !(all[i - 1] || '').startsWith('--'));
const cmd = pos[0] || 'status';
const info = registerInfo(ipc, cmd === 'sync-plan' ? { calendarSync: { file: path.join(os.tmpdir(), `hannibal-sync-plan-${process.pid}.json`), plan } } : {});
const call = (ch, ...a) => handlers[ch](null, ...a);
const line = (...a) => console.log(...a);

(async () => {
  if (cmd === 'status') { line(JSON.stringify(await call('m365:status'), null, 1)); return; }
  if (cmd === 'read') {
    const st = await call('m365:status');
    line(st.connected ? `Connected as ${st.account}` : `Not connected: ${st.reason}`);
    if (!st.connected) { process.exitCode = 1; return; }
    for (const [k, v] of Object.entries(st.parts)) line(`  ${k.padEnd(9)} ${v}`);
    const who = pos[1] || 'Jay';
    const p = await call('m365:people', who);
    line(`\nPEOPLE "${who}": ${p.ok ? p.people.length : 'failed: ' + p.error}`);
    for (const x of (p.people || []).slice(0, 5)) line(`  ${x.name.padEnd(28)} ${(x.emails[0] || '').padEnd(32)} ${x.source}`);
    const f = await call('m365:files-find', '', 6);
    line(`\nRECENT FILES: ${f.ok ? f.files.length : 'failed: ' + f.error}`);
    for (const x of (f.files || [])) line(`  ${x.modified.padEnd(12)} ${x.name.slice(0, 60)}`);
    const c = await call('m365:teams-chats', 6);
    line(`\nTEAMS CHATS: ${c.ok ? c.chats.length : 'failed: ' + c.error}`);
    for (const x of (c.chats || [])) line(`  ${x.name.slice(0, 30).padEnd(30)} ${x.last ? `${x.last.time}  ${x.last.from}` : ''}`);
    const t = await call('m365:todo-list');
    line(`\nTO DO (open): ${t.ok ? t.count : 'failed: ' + t.error}`);
    for (const x of (t.tasks || []).slice(0, 8)) line(`  ${(x.due || '').padEnd(10)} ${x.title.slice(0, 60)}  [${x.list}]`);
    const o = await call('m365:onenote-find', '', 5);
    line(`\nONENOTE (latest): ${o.ok ? o.pages.length : 'failed: ' + o.error}`);
    for (const x of (o.pages || [])) line(`  ${x.modified.padEnd(12)} ${x.title.slice(0, 50)}  (${x.where})`);
    return;
  }
  if (cmd === 'file') {
    const q = pos.slice(1).join(' ');
    const f = await call('m365:files-find', q, 5);
    if (!f.ok || !f.files.length) { line(f.ok ? 'nothing found' : f.error); return; }
    for (const x of f.files) line(`  ${x.name}  (${x.modified}, ${x.where})`);
    const r = await call('m365:files-read', f.files[0].id);
    line(r.ok ? `\nREAD ${r.name}: ${r.kind}, ${r.total_chars} characters. Starts with:\n${r.text.slice(0, 400)}` : `\nREAD failed: ${r.error}`);
    return;
  }
  if (cmd === 'sync-plan') {
    const r = await info.calendarSync.run();
    if (!r.ok) { line('Sync could not run:', r.error); process.exitCode = 1; return; }
    line(`FIRST SYNC WOULD DO (nothing written):`);
    line(`  to Outlook: ${r.toOutlook.created} new copies, ${r.toOutlook.updated} updates, ${r.toOutlook.deleted} deletes`);
    line(`  to iCloud:  ${r.toICloud.created} new copies, ${r.toICloud.updated} updates, ${r.toICloud.deleted} deletes`);
    line(`  already in both (left alone): ${r.twins}`);
    for (const p of plan.slice(0, 80)) line('  ' + p);
    if (r.errors.length) line('ERRORS:', r.errors.join('; '));
    return;
  }
  line('usage: node scripts/m365.js status|read [name]|file <words>|sync-plan');
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
