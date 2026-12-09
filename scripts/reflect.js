#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────
// REFLECTION from the Terminal: a DRY RUN of Hannibal's nightly reflection
// (electron/services/reflection.js) on real data, writing nothing anywhere.
//
//   node scripts/reflect.js [--data <dir>] [--out <file.md>] [--prompt <file>]
//
// Reads the diary, threads, facts and reminders from --data (default: this
// project's data/ folder, the desk's synced copies), the iCloud calendar and
// Outlook mail with the same code Hannibal uses, and asks the reflection
// model (HANNIBAL_REFLECT_MODEL, default Opus). Prints the reflection as
// markdown (and saves it to --out). Reads .env from the project folder.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const path = require('path');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const ROOT = path.join(__dirname, '..');
try {
  for (const line of fs.readFileSync(arg('env', path.join(ROOT, '.env')), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (_) { console.log('(no .env)'); }

const S = path.join(ROOT, 'electron', 'services');
const data = arg('data', path.join(ROOT, 'data'));
const { createReflector, makeGatherer } = require(path.join(S, 'reflection'));
const { createJournal } = require(path.join(S, 'conversation-journal'));
const { createThreadStore } = require(path.join(S, 'threads'));
const { createFactStore } = require(path.join(S, 'memory-facts'));
const { createReminderTools } = require(path.join(S, 'proactive'));
const { registerInfo } = require(path.join(S, 'info-handlers'));
const { fredTz } = require(path.join(S, 'calendar-assist'));
const claudeBrain = require(path.join(S, 'claude-brain'));

const ipc = { handle() {} };
const info = registerInfo(ipc, {});
const reminders = createReminderTools({ filePath: path.join(data, 'reminders.json') });
const os = require('os');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hannibal-reflect-dry-'));

(async () => {
  const t0 = Date.now();
  const reflector = createReflector({
    dir: scratch,                       // dry: nothing is written there either
    tz: () => fredTz(),
    think: (system, user) => claudeBrain.reflectDeep(system, user),
    gather: makeGatherer({
      journal: createJournal({ filePath: path.join(data, 'conversations.json') }),
      threads: createThreadStore({ filePath: path.join(data, 'threads.json'), log: () => {} }),
      facts: createFactStore({ filePath: path.join(data, 'memory-facts.json') }),
      calendar: (days) => info.calendar(days),
      reminders,
      mail: { triage: (d, n) => info.outlook.triage(d, n), waiting: (h, d) => info.waitingMail(h, d) },
      tz: () => fredTz(),
    }),
  });
  const res = await reflector.run({ dry: true, reason: 'dry run' });
  if (!res.ok) { console.error('FAILED:', res.error, res.text ? `\n${res.text.slice(0, 2000)}` : ''); process.exit(1); }
  const r = res.reflection;
  const { costOf, fromApiUsage } = require(path.join(S, 'token-meter'));
  const u = fromApiUsage(res.usage || {});
  const cost = costOf(r.model, u);
  const md = `${res.markdown}\n_Dry run: ${r.items.length} items, ${u.input} tokens in / ${u.output} out${cost != null ? `, $${cost.toFixed(3)}` : ''}, ${Math.round((Date.now() - t0) / 1000)} s._\n`;
  console.log(md);
  if (arg('out')) fs.writeFileSync(arg('out'), md);
  if (arg('prompt')) fs.writeFileSync(arg('prompt'), `${require(path.join(S, 'reflection')).REFLECT_SYSTEM}\n\n---\n\n${res.prompt}`);
  fs.rmSync(scratch, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
