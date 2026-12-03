#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────
// TOKEN REPORT: what one typical turn costs, before and after the token cut.
//
// Builds the exact request the brain would send for one ordinary turn
// ("What's on my calendar tomorrow?"), on Fred's REAL data (facts, diary,
// threads and the running conversation), once with an older copy of the code
// (--old, e.g. a worktree of main) and once with this one, then asks the
// Claude API to count the tokens (count_tokens: free, nothing is generated).
// Nothing is sent to Claude as a chat and the real data files are not touched
// (the script works on copies in a temp folder).
//
//   node scripts/token-report.js --old /tmp/hannibal-main --data ~/Desktop/Projects/hannibal-v2/data \
//        --env ~/Desktop/Projects/hannibal-v2/.env [--user "What's on my calendar tomorrow?"] [--json out.json]
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const NEW = path.resolve(__dirname, '..');
const OLD = arg('old') ? path.resolve(arg('old')) : null;
const DATA = path.resolve(arg('data', path.join(NEW, 'data')));
const ENV = arg('env', path.join(NEW, '.env'));
const USER = arg('user', "What's on my calendar tomorrow?");
const OUT = arg('json', null);
const ASSISTANT_REPLY_TOKENS = 150;   // a typical spoken answer

for (const line of (() => { try { return fs.readFileSync(ENV, 'utf8').split('\n'); } catch (_) { return []; } })()) {
  const m = line.match(/^\s*([\w.]+)\s*=\s*(.*)\s*$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
}
const Anthropic = require(require.resolve('@anthropic-ai/sdk', { paths: [NEW, process.cwd()] }));
const api = new Anthropic();

// The renderer's part of the last real context note (mood, memories, ears, who),
// without the parts the brain adds itself.
function rendererContext(history) {
  const notes = history.filter((m) => m.role === 'system' && typeof m.content === 'string');
  const last = notes.length ? notes[notes.length - 1].content : '';
  return last.split('\n').filter((l) => !/^Now: /.test(l)).join('\n')
    .split(/\nThreads this is about|\nEarlier conversations about|\nSaved facts about this/)[0].trim();
}

function copyData(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hannibal-tokens-${tag}-`));
  for (const f of fs.readdirSync(DATA)) {
    const src = path.join(DATA, f);
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(dir, f));
  }
  return dir;
}

// Run one turn through a copy of the brain with a fake client that only records the request.
async function capture(repo, tag) {
  const svc = (m) => require(path.join(repo, 'electron', 'services', m));
  const dir = copyData(tag);
  const brain = svc('claude-brain');
  const { createFactStore } = svc('memory-facts');
  const { createJournal } = svc('conversation-journal');
  const { createThreadStore } = svc('threads');
  const { createQdrantMemory } = svc('qdrant-memory');
  const memory = createQdrantMemory({ qdrantUrl: process.env.QDRANT_URL || 'http://127.0.0.1:6333', ollamaUrl: process.env.OLLAMA_URL || 'http://127.0.0.1:11434' });
  const embed = (t) => memory.embed(t);
  const facts = createFactStore({ filePath: path.join(dir, 'memory-facts.json'), embed });
  if (facts.setEmbed) facts.setEmbed(embed);
  if (facts.relevant) await facts.relevant('warm up');     // as at startup: the facts' vectors are made in the background
  brain._setFactStore(facts);
  const journal = createJournal({ filePath: path.join(dir, 'conversations.json'), embed, summarize: async () => '{}' });
  const threads = createThreadStore({ filePath: path.join(dir, 'threads.json'), embed, log: () => {} });
  if (threads.relevant) await threads.relevant('warm up');
  brain.setThreads(threads);
  const live = JSON.parse(fs.readFileSync(path.join(dir, 'conversation-live.json'), 'utf8'));
  live.savedAt = Date.now();                      // resume it as if Fred just spoke
  fs.writeFileSync(path.join(dir, 'conversation-live.json'), JSON.stringify(live));
  brain.setJournal(journal, { liveFile: path.join(dir, 'conversation-live.json'), whereName: 'desk' });
  if (brain.setMeter) brain.setMeter(null);
  const seen = [];
  brain._setClient({ beta: { messages: { stream: (req) => { seen.push(JSON.parse(JSON.stringify(req))); const h = {}; return {
    on: (ev, fn) => { h[ev] = fn; },
    finalMessage: async () => ({ model: req.model, usage: {}, stop_reason: 'end_turn', content: [{ type: 'text', text: 'Tomorrow you have two meetings.' }] }),
    abort() {} }; } } } });
  brain.registerClaudeBrain({ handle: () => {} }, { runTool: async (n) => ({ tool: n, status: 'ok', content: '{}' }) });
  // The desk's own persona line, exactly as the renderer sends it.
  const vc = fs.readFileSync(path.join(repo, 'src', 'voice-controller.js'), 'utf8');
  const sp = (vc.match(/const SYSTEM_PROMPT =[\s\S]*?["'`];\s*\n/) || [''])[0];
  // eslint-disable-next-line no-new-func
  const SYSTEM_PROMPT = new Function(`${sp}; return SYSTEM_PROMPT;`)();
  const r = await brain.chat({
    system: `${SYSTEM_PROMPT} Notes about the current situation and any relevant memories arrive as system messages during the conversation.`,
    context: rendererContext(live.history), user: USER,
  }, () => {});
  if (!r.ok) throw new Error(`${tag}: ${r.error}`);
  return seen[0];
}

const countable = (req, messages) => ({ model: req.model, system: req.system, ...(req.tools ? { tools: req.tools } : {}), messages: messages || req.messages });
async function count(req, messages) {
  const r = await api.messages.countTokens(countable(req, messages));
  return r.input_tokens;
}
// Split one request into: tools+system, history, this turn.
async function measure(req) {
  const turnStart = req.messages.length - 2;           // user + note
  const full = await count(req);
  const noHistory = await count(req, req.messages.slice(turnStart));
  const bare = await count(req, [{ role: 'user', content: '.' }]);
  const toolsOnly = req.tools ? await count({ ...req, system: undefined }, [{ role: 'user', content: '.' }]) : 0;
  // The part under the 1-hour marker: tools + system[0] (persona + guide).
  const staticPart = Array.isArray(req.system) && req.system.length > 1 ? await count({ ...req, system: [req.system[0]] }, [{ role: 'user', content: '.' }]) : bare;
  return { model: req.model, full, toolsAndSystem: bare, staticPart, tools: toolsOnly, history: full - noHistory, turn: noHistory - bare,
    historyMessages: turnStart };
}

// $ per million tokens (token-meter.js prices).
function priceRow(model) { return require(path.join(NEW, 'electron', 'services', 'token-meter')).priceFor(model); }
function costs(m, { staticTtl1h }) {
  const p = priceRow(m.model);
  const out = ASSISTANT_REPLY_TOKENS * p.output;
  // Warm: everything before this turn is read from cache, the turn itself is written.
  const warm = ((m.full - m.turn) * p.cacheRead + m.turn * p.write5m + out) / 1e6;
  // Cold (first turn after a pause of more than 5 minutes / an hour, or a new model):
  const coldAll = (m.full * p.write5m + out) / 1e6;
  const coldAfterGap = staticTtl1h
    ? (m.staticPart * p.cacheRead + (m.full - m.staticPart) * p.write5m + out) / 1e6   // tools + persona still in the 1-hour cache
    : coldAll;
  return { warm, coldAfterGap, coldAll };
}

(async () => {
  const rows = [];
  if (OLD) {
    const req = await capture(OLD, 'old');
    const m = await measure(req);
    rows.push({ label: 'before (main)', ...m, ...costs(m, { staticTtl1h: false }) });
  }
  const reqNew = await capture(NEW, 'new');
  const mNew = await measure(reqNew);
  rows.push({ label: `after (${reqNew.model})`, ...mNew, ...costs(mNew, { staticTtl1h: true }) });
  // The same new prompt on Opus (a heavy turn) and Haiku (small talk).
  for (const alt of ['claude-opus-5-5', 'claude-haiku-5-5']) {
    const m = await measure({ ...reqNew, model: alt });
    rows.push({ label: `after, if routed to ${alt}`, ...m, ...costs(m, { staticTtl1h: true }) });
  }
  const usd = (n) => `$${n.toFixed(4)}`;
  console.log(`\nOne turn: "${USER}" on Fred's real data (${DATA})\n`);
  console.log(['', 'model', 'total in', 'tools', 'system', 'history', 'this turn', 'warm turn', 'after a 5-60 min gap', 'fully cold'].join(' | '));
  for (const r of rows) {
    console.log([r.label, r.model, r.full, r.tools, r.toolsAndSystem - r.tools, `${r.history} (${r.historyMessages} msgs)`, r.turn,
      usd(r.warm), usd(r.coldAfterGap), usd(r.coldAll)].join(' | '));
  }
  if (OUT) fs.writeFileSync(OUT, JSON.stringify({ user: USER, rows }, null, 2));
  // --live <model>: send the new request twice with max_tokens 0 (nothing is
  // generated, only the cache is written, then read) to check the cache markers
  // really work. Costs a fraction of a cent on Haiku.
  const live = arg('live', null);
  if (live) {
    const { stream, ...body } = reqNew;
    body.model = live; body.max_tokens = 0;
    if (/haiku/.test(live)) { delete body.betas; delete body.fallbacks; }
    for (const pass of ['first call', 'second call']) {
      const r = await api.beta.messages.create(body);
      const u = r.usage || {};
      console.log(`live ${live} ${pass}: input=${u.input_tokens} cache_write=${u.cache_creation_input_tokens} (1h: ${(u.cache_creation || {}).ephemeral_1h_input_tokens || 0}) cache_read=${u.cache_read_input_tokens}`);
    }
  }
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
