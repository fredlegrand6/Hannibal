#!/usr/bin/env node
// Replay who-said.log lines against the voice bands (src/addressee.js, 9 Dec 2026).
// For each line: the old decision (as logged) and the new one, with voiceRule.
//   node scripts/replay-voice-rule.js [who-said.log] [--since 2026-12-09T00:00] [--changed]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = require('../src/addressee');

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !/^\d{4}-/.test(a)) || path.join(os.homedir(), 'Library', 'Logs', 'Hannibal', 'who-said.log');
const si = args.indexOf('--since');
const since = si >= 0 ? args[si + 1] : null;
const onlyChanged = args.includes('--changed');
const json = args.includes('--json');

const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
  .filter((x) => x && (!since || x.t >= since) && x.action !== 'gate');

// Rebuild what the controller knew from the logged why / reason.
function replay(x) {
  if (x.action === 'drop') return { action: 'drop', voiceRule: `dropped before the voice check (${x.reason || x.why})` };
  // The logged reason says "no name, NOT a reply to his question" for side-talk:
  // only the positive phrases count.
  const w = `${x.why || ''} | ${String(x.reason || '').replace(/not a reply to his question|not a short answer[^,]*|talked over him does not count/g, '')}`;
  const d = A.decide({
    text: x.text,
    speaker: { tag: x.speaker, score: x.speakerScore, why: x.speakerWhy, sim: x.sim },
    enrolled: x.speakerWhy !== 'not enrolled',
    mentionsName: /his name|talks about him/.test(w),
    wake: /wake word/.test(w),
    pending: /his question is open|answer to his open question/.test(w),
    repliesToQuestion: /reply to his question/.test(w),
    micOpened: /mic opened/.test(w),
    interrupted: /talked over him/.test(w),
    inConversation: /conversation going/.test(w),
    lang: x.lang,
    replyLanguage: 'english',
    othersInFrame: /others on camera/.test(w) ? 1 : 0,
    guestMode: !!x.guestMode,
  });
  return d;
}

const out = rows.map((x) => {
  const d = replay(x);
  const was = x.action === 'brief' ? 'answer' : x.action;
  return { t: x.t, text: x.text, sim: x.sim, speaker: x.speaker, was, now: d.action, changed: (was === 'answer') !== (d.action === 'answer'), voiceRule: d.voiceRule, needsSureYes: !!d.needsSureYes };
}).filter((r) => !onlyChanged || r.changed);

if (json) { console.log(JSON.stringify(out, null, 1)); process.exit(0); }
const pad = (s, n) => String(s).slice(0, n).padEnd(n);
for (const r of out) {
  console.log(`${r.t.slice(11, 19)}  ${pad(r.sim == null ? '  -  ' : r.sim.toFixed(2), 5)}  ${pad(r.was, 6)} → ${pad(r.now, 6)}${r.changed ? ' *' : '  '}  ${pad(JSON.stringify(r.text), 48)}  ${r.voiceRule || ''}`);
}
const ans = (k) => out.filter((r) => r[k] === 'answer').length;
console.log(`\n${out.length} lines: answered before ${ans('was')}, answered now ${ans('now')}, changed ${out.filter((r) => r.changed).length}.`);
