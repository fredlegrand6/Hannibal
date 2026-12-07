#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────
// OUTLOOK from the Terminal (the same code Hannibal uses, electron/services/outlook-mail.js).
//
//   node scripts/outlook.js connect   sign in once in the browser (--code: device code instead, --no-open: just print the link)
//   node scripts/outlook.js status    connected? as whom?
//   node scripts/outlook.js read      read test: inbox + unread of the last 3 days (sender, subject, time only)
//
// Reads .env from the project folder (or --env <file>). Never prints a token.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const envFile = arg('env', path.join(__dirname, '..', '.env'));
try {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (_) { console.log(`(no .env at ${envFile})`); }

const { createOutlookMail } = require('../electron/services/outlook-mail');
const mail = createOutlookMail({ log: (...a) => console.log('  ', ...a) });

(async () => {
  const cmd = process.argv[2] || 'status';
  if (cmd === 'connect') {
    const st = await mail.status();
    if (st.connected) { console.log(`Already connected as ${st.account}.`); return; }
    const useCode = process.argv.includes('--code');
    const r = useCode ? await mail.connect() : await mail.connectBrowser({ openUrl: process.argv.includes('--no-open') ? null
      : (u) => require('child_process').spawn('open', [u], { stdio: 'ignore', detached: true }).unref() });
    if (!r.ok) { console.log('Could not start the sign-in:', r.error); process.exitCode = 1; return; }
    console.log(useCode ? `\nOpen ${r.url} and type the code:  ${r.code}\nSign in with your Microsoft 365 account. Waiting ...\n`
      : `\nSign in here (opened in your browser):\n${r.url}\nWaiting ...\n`);
    const done = await r.done;
    console.log(done.ok ? `Connected${done.account ? ' as ' + done.account : ''}. Token saved (encrypted) in ${mail.tokenFile}` : `Not connected: ${done.error}`);
    if (!done.ok) process.exitCode = 1;
  } else if (cmd === 'status') {
    console.log(JSON.stringify(await mail.status()));
  } else if (cmd === 'read') {
    const st = await mail.status();
    console.log(st.connected ? `Connected as ${st.account}` : `Not connected: ${st.reason}`);
    if (!st.connected) { process.exitCode = 1; return; }
    const ib = await mail.inbox();
    if (!ib.ok) { console.log('inbox failed:', ib.error); process.exitCode = 1; return; }
    console.log(`\nINBOX: ${ib.unread} unread. Latest ${ib.messages.length}:`);
    for (const m of ib.messages) console.log(`  ${m.unread ? '●' : ' '} ${m.time.padEnd(6)}  ${m.from.slice(0, 28).padEnd(28)}  ${m.subject.slice(0, 60)}`);
    const tr = await mail.triage(3, 10);
    if (!tr.ok) { console.log('triage failed:', tr.error); process.exitCode = 1; return; }
    console.log(`\nTRIAGE (unread, last 3 days): ${tr.messages.length} of ${tr.unread_total} unread`);
    for (const m of tr.messages) console.log(`  ${m.date.padEnd(18)}  ${m.from.slice(0, 28).padEnd(28)}  ${m.subject.slice(0, 50)}${m.newsletter ? '  [newsletter]' : ''}${m.to_me_directly ? '  [to me]' : ''}`);
    if (ib.messages[0]) {
      const b = await mail.readBody(ib.messages[0].uid);
      console.log(`\nREAD BODY of the newest: ${b.ok ? `ok, ${b.body.length} characters, reply goes to ${b.from_email}` : 'failed: ' + b.error}`);
    }
  } else {
    console.log('usage: node scripts/outlook.js connect|status|read');
  }
})();
