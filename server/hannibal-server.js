// ─────────────────────────────────────────────────────────────────────────
// HANNIBAL SERVER — Hannibal without the Mac, always on (GEX131, Docker).
//
// The same pieces the desk app uses, minus everything that needs a Mac:
//   • Telegram: Fred's phone channel (one listener per bot, so the Mac's own
//     Telegram is switched off with HANNIBAL_SERVER_TELEGRAM=1 in its .env);
//   • Claude brain with saved facts (data/memory-facts.json) and the Qdrant
//     memory (same picky rules as the desk);
//   • tools that work from here: calendar, mail (read), web search/fetch,
//     world/news, server health, reminders, facts, memory. Mac-only tools (apps,
//     camera, screen, WhatsApp, sending mail through Mail.app) are not offered;
//   • the morning brief (HANNIBAL_BRIEF_TIME, default 08:00) and reminders,
//     pushed to the phone as text + a voice note;
//   • voice notes in: ElevenLabs speech-to-text. Voice out: ElevenLabs, as on the desk.
//
// Run:  node server/hannibal-server.js   (reads ../.env; see server/README.md)
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SERVICES = path.join(ROOT, 'electron', 'services');

// ── .env (same KEY=VALUE format as the desk) ──
(function loadEnv() {
  try {
    for (const line of fs.readFileSync(process.env.HANNIBAL_ENV || path.join(ROOT, '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([\w.]+)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
    }
  } catch (_) { /* env from Docker only */ }
})();

const CFG = {
  python: process.env.HANNIBAL_PY || 'python3',
  ffmpeg: process.env.HANNIBAL_FFMPEG || 'ffmpeg',
  ollamaUrl: process.env.OLLAMA_URL || 'http://127.0.0.1:11434',
  qdrantUrl: (process.env.QDRANT_URL || 'http://127.0.0.1:6333').replace(/\/+$/, ''),
  searxngUrl: process.env.SEARXNG_URL || 'http://127.0.0.1:8888',
  dataDir: process.env.HANNIBAL_DATA || path.join(ROOT, 'data'),
};
fs.mkdirSync(CFG.dataDir, { recursive: true });

// ── a stand-in for Electron's ipcMain: handlers register here, the executor
//    finds them through the tool tap exactly as it does in the desk app ──
const { installToolTap, setShim, makeIpcInvoker } = require(path.join(SERVICES, 'agent', 'executor'));
const catalog = require(path.join(SERVICES, 'agent', 'catalog'));
const { createBodyHub } = require('./body-hub');
const ipc = { handle() {} };
const registry = installToolTap(ipc);

const { registerInfo } = require(path.join(SERVICES, 'info-handlers'));
const { createFactStore, registerFacts } = require(path.join(SERVICES, 'memory-facts'));
const { createReminderTools, createLinkedReminders, createBriefScheduler, cancelAcross } = require(path.join(SERVICES, 'proactive'));
const { createQdrantMemory } = require(path.join(SERVICES, 'qdrant-memory'));
const { createTelegramBridge, makeElevenLabsTranscriber, PHONE_CONTEXT } = require(path.join(SERVICES, 'telegram'));
const { registerWorld } = require(path.join(SERVICES, 'world'));
const claudeBrain = require(path.join(SERVICES, 'claude-brain'));
const claudeTools = require(path.join(SERVICES, 'claude-tools'));

// Reminders linked to calendar events: set below (linkedReminders), read lazily.
const info = registerInfo(ipc, { python: CFG.python, searxngUrl: CFG.searxngUrl, metricsLocal: true, reminders: () => linkedReminders,
  outlookTokenFile: process.env.OUTLOOK_TOKEN_FILE || path.join(CFG.dataDir, 'outlook-token.json'),
  // iCloud ⇄ Outlook calendar sync runs here only (HANNIBAL_CAL_SYNC=0 turns it off).
  calendarSync: process.env.HANNIBAL_CAL_SYNC === '0' ? null : { file: path.join(CFG.dataDir, 'calendar-sync.json') } });
// Past times, clashes, which calendar/event, reminders, repeats: sorted out
// before Fred is asked (services/calendar-assist.js).
claudeTools.setPreflight(info.calendarPreflight, 'calendar');
registerWorld(ipc);   // views can't open here (no screen); the narrated read still works

const facts = createFactStore({ filePath: path.join(CFG.dataDir, 'memory-facts.json'), embed: (t) => memory.embed(t) });   // core always on, the rest by meaning
claudeBrain._setFactStore(facts);
// The server's facts are the master copy: every change goes down to the Mac.
let hub = null;
const factsChanged = (r) => { if (r && r.ok && hub) hub.notify('facts', { facts: facts.all() }); return r; };
ipc.handle('facts:remember', (_e, text, category) => factsChanged(facts.remember(text, category)));
ipc.handle('facts:forget', (_e, query) => factsChanged(facts.forget(query)));
ipc.handle('facts:list', (_e, category) => facts.list(category));

// Conversation diary (phone + Telegram here). The server's copy is the master:
// the desk's episodes are merged in, and every new one goes down to the Mac.
const { createJournal, registerJournal } = require(path.join(SERVICES, 'conversation-journal'));
const journal = createJournal({
  filePath: path.join(CFG.dataDir, 'conversations.json'),
  embed: (t) => memory.embed(t),   // find conversations by meaning (memory is set up below)
  summarize: (t, p) => claudeBrain.summarizeForJournal(t, p),
  onEpisode: (ep) => { if (hub) hub.notify('journal', { episodes: [ep] }); },
});
registerJournal(ipc, journal);
// Threads with their current status (threads.js); synced with the desk by id.
const { createThreadStore, registerThreads } = require(path.join(SERVICES, 'threads'));
const threads = createThreadStore({
  filePath: path.join(CFG.dataDir, 'threads.json'),
  embed: (t) => memory.embed(t),
  onChange: (all) => { if (hub) hub.notify('threads', { threads: all }); },
});
registerThreads(ipc, threads);
claudeBrain.setThreads(threads);
// Tokens and dollars per model per day (token-meter.js); with the Mac linked,
// "how much did you cost today?" adds the desk's numbers.
const { createTokenMeter, registerUsage } = require(path.join(SERVICES, 'token-meter'));
const meter = createTokenMeter({ filePath: path.join(CFG.dataDir, 'token-usage.json'), where: 'server' });
claudeBrain.setMeter(meter);
registerUsage(ipc, meter, { other: (n) => (hub && hub.linked() ? hub.invoke('usage.tokens', { days: n, local: true }, 15000) : Promise.reject(new Error('Mac offline'))) });
claudeBrain.setJournal(journal, { liveFile: path.join(CFG.dataDir, 'conversation-live.json'), whereName: process.env.HANNIBAL_WHERE || 'phone' });

const reminders = createReminderTools({ filePath: path.join(CFG.dataDir, 'reminders.json') });
// A copy of the desk's reminders: sent from here when the Mac is asleep or off.
const { createDeskReminderBackup } = require(path.join(SERVICES, 'desk-reminder-backup'));
const deskBackup = createDeskReminderBackup({ filePath: path.join(CFG.dataDir, 'desk-reminders-backup.json') });
// Arrive/leave reminders: the iPhone app watches the places (server/place-reminders.js).
const { createPlaceReminders } = require('./place-reminders');
const places = createPlaceReminders({ filePath: path.join(CFG.dataDir, 'place-reminders.json'), onChange: () => { if (phoneApp) phoneApp.placesChanged(); } });
ipc.handle('reminders:place', (_e, message, place, on) => places.add(message, place, on));
ipc.handle('reminders:places', () => places.upcoming());
ipc.handle('reminders:cancelPlace', (_e, query) => places.cancel(query));
// Navigation with Google Maps on the iPhone, drive times, "time to leave" (server/nav.js).
const { createNav } = require('./nav');
const nav = createNav({
  phone: { navigate: (d, u) => (phoneApp ? phoneApp.navigate(d, u) : 'none'), ask: (k, p, ms) => (phoneApp ? phoneApp.ask(k, p, ms) : Promise.resolve(null)) },
  events: (days) => (registry['calendar:events'] ? registry['calendar:events'](null, days) : null),
  notify: (text, { url } = {}) => tellFred(text, { url }),
  statePath: path.join(CFG.dataDir, 'nav-warned.json'),
  tz: () => require(path.join(SERVICES, 'calendar-assist')).fredTz(),
});
// Meeting memory: recordings from the iPhone → transcript + write-up (server/meetings.js).
const { createMeetings, makeMeetingTranscriber } = require('./meetings');
const { createInterpreter } = require('./interpreter');
const meetings = createMeetings({
  dir: path.join(CFG.dataDir, 'meetings'),
  transcribe: makeMeetingTranscriber({ apiKey: process.env.ELEVENLABS_API_KEY, model: process.env.ELEVENLABS_STT_MODEL || 'scribe_v1' }),
  writeUp: (prompt) => claudeBrain.summarizeForJournal(prompt, 'You write clear, short meeting notes for Fred (Revalis Group). Plain text, no markdown tables.'),
  followUp: (prompt) => (phoneApp ? phoneApp.think(prompt) : ''),
  notify: (text) => tellFred(text),
  remember: (text) => memory.store(text, { type: 'meeting', channel: 'phone-app' }),
});
ipc.handle('meetings:recent', (_e, limit) => meetings.recent(limit));
ipc.handle('meetings:find', (_e, query) => meetings.find(query));
ipc.handle('meetings:retry', (_e, query) => meetings.retry(query));
// Photo memory: "remember where I parked / this wine" (server/spots.js).
const { createSpots } = require('./spots');
const spots = createSpots({
  filePath: path.join(CFG.dataDir, 'spots.json'),
  photoDir: path.join(CFG.dataDir, 'spots'),
  here: () => (phoneApp ? phoneApp.ask('here', {}, 15000) : null),
  lastPhoto: () => (phoneApp ? phoneApp.lastPhoto() : null),
  remember: (text) => memory.store(text, { type: 'spot', channel: 'phone-app' }),
});
const findSpots = (query) => {
  const r = spots.find(query);
  const top = r.spots && r.spots[0];
  if (top && top.photo && phoneApp) phoneApp.showPhoto(top.id, `📍 ${top.label} (${top.when})`);
  return r;
};
ipc.handle('spots:save', (_e, label, note, withPhoto) => spots.add(label, note, withPhoto));
ipc.handle('spots:find', (_e, query) => findSpots(query));
ipc.handle('spots:forget', (_e, query) => spots.forget(query));
ipc.handle('nav:go', (_e, destination) => nav.go(destination));
ipc.handle('nav:eta', (_e, destination) => nav.eta(destination));
ipc.handle('reminders:add', (_e, message, at) => reminders.add(message, at));
// Reminders set at the desk live on the Mac: when it is linked, both lists count.
async function macUpcoming() {
  if (!hub || !hub.linked()) return [];
  try { const mac = await hub.invoke('reminders.upcoming', {}, 15000); return (mac && Array.isArray(mac.reminders)) ? mac.reminders : []; }
  catch (_) { return []; }
}
ipc.handle('reminders:cancel', async (_e, query) => cancelAcross({
  local: reminders, query, remote: await macUpcoming(),
  cancelRemote: (id) => hub.invoke('reminders.cancel', { query: id }, 15000),
}));
// A reminder booked with a calendar event can live on either side; moving or
// deleting the event here takes the desk's one along too (through the link).
const linkedReminders = createLinkedReminders({
  local: reminders,
  remote: {
    list: macUpcoming,
    cancel: (id) => hub.invoke('reminders.cancel', { query: id }, 15000),
  },
});
ipc.handle('reminders:upcoming', async () => {
  const here = reminders.upcoming();
  // Mac asleep: its list isn't reachable, but the copy kept here is.
  const mac = (hub && hub.linked()) ? await macUpcoming() : deskBackup.upcoming();
  return mac.length ? { ok: true, reminders: [...here.reminders, ...mac.map((r) => ({ ...r, set: 'at the desk' }))] } : here;
});

ipc.handle('reminders:recent', async (_e, hours) => {
  const here = reminders.recent(hours);
  if (!hub || !hub.linked()) {
    // Desk reminders this server sent while the Mac was away.
    const b = deskBackup.recent(hours);
    const tag = (x) => ({ ...x, set: 'at the desk' });
    return { ...here, wentOff: [...here.wentOff, ...b.wentOff.map(tag)], missed: [...here.missed, ...b.missed.map(tag)] };
  }
  try {
    const mac = await hub.invoke('reminders.recent', { hours }, 15000);
    if (mac && mac.ok) {
      const tag = (x) => ({ ...x, set: 'at the desk' });
      return { ok: true, wentOff: [...here.wentOff, ...(mac.wentOff || []).map(tag)], missed: [...here.missed, ...(mac.missed || []).map(tag)] };
    }
  } catch (_) {}
  return here;
});

const memory = createQdrantMemory({ qdrantUrl: CFG.qdrantUrl, ollamaUrl: CFG.ollamaUrl });
setShim('memory.query', async ({ text, limit = 3 } = {}) =>
  ({ ok: true, results: await memory.search(String(text || ''), Math.min(Number(limit) || 3, 10)) }));
// Old memories saved cut off mid-sentence: trim them once, shortly after start.
setTimeout(() => { memory.repairCutReplies().catch(() => {}); }, 60 * 1000).unref();

// Voice dropouts (services/voice-drops.js): the phone's land here; "did your
// voice drop out today?" puts these together with the Mac's when it is linked.
const { speakToMp3 } = require(path.join(SERVICES, 'fast-tts'));
const { createVoiceDropLog, merge: mergeDrops } = require(path.join(SERVICES, 'voice-drops'));
const voiceDrops = createVoiceDropLog({ file: process.env.HANNIBAL_VOICE_DROP_LOG || path.join(CFG.dataDir, 'voice-dropouts.log') });
ipc.handle('voice:drop', (_e, d) => { voiceDrops.record({ where: 'server', ...(d || {}) }); return { ok: true }; });
ipc.handle('voice:dropouts', async (_e, hours) => {
  const here = voiceDrops.list(hours);
  if (!hub || !hub.linked()) return here;
  try { return mergeDrops(here, await hub.invoke('voice.dropouts', { hours }), hours); }
  catch (_) { return { ...here, summary: `${here.summary} (The Mac's own log wasn't reachable.)` }; }
});

// ── lessons (services/lessons.js): Hannibal learns from his own mistakes ──
// Notes in the day, the evening write-down (HANNIBAL_LESSONS_TIME, 20:00)
// waits for Fred's OK, the 03:00 reflection dedupes and marks the recurring
// ones, and the kept lessons load with the core facts from the next morning.
// The server's copy is the master; every change goes down to the Mac.
const { createLessonStore, createLessonKeeper } = require(path.join(SERVICES, 'lessons'));
const lessons = createLessonStore({ file: path.join(CFG.dataDir, 'lessons.json'), tz: () => require(path.join(SERVICES, 'calendar-assist')).fredTz() });
claudeBrain.setLessons(lessons);
const lessonsChanged = (r) => { if (r && r.ok && hub) hub.notify('lessons', { lessons: lessons.snapshot() }); return r; };
const lessonKeeper = createLessonKeeper({
  store: lessons,
  onChange: () => lessonsChanged({ ok: true }),
  tz: () => require(path.join(SERVICES, 'calendar-assist')).fredTz(),
  write: (system, user) => claudeBrain.summarizeForJournal(user, system),
  diaryFor: (day) => {
    const tz = require(path.join(SERVICES, 'calendar-assist')).fredTz();
    const dayOf = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(iso));
    return journal.all().filter((e) => e.start && dayOf(e.end || e.start) === day).slice(-40);
  },
});
const lessonTools = {
  note: ({ text, kind } = {}) => lessonsChanged(lessons.note(text, kind)),
  list: () => lessons.list(),
  keep: ({ items, text, kind } = {}) => lessonsChanged(lessons.keep({ items, text, kind })),
  skip: ({ items } = {}) => lessonsChanged(lessons.skip({ items })),
  propose: ({ lesson, text, why } = {}) => lessonsChanged(lessons.propose({ lesson, text, why })),
  forget: ({ query } = {}) => lessonsChanged(lessons.forget(query)),
};
ipc.handle('lessons:note', (_e, text, kind) => lessonTools.note({ text, kind }));
ipc.handle('lessons:list', () => lessonTools.list());
ipc.handle('lessons:keep', (_e, items, text, kind) => lessonTools.keep({ items, text, kind }));
ipc.handle('lessons:skip', (_e, items) => lessonTools.skip({ items }));
ipc.handle('lessons:propose', (_e, lesson, text, why) => lessonTools.propose({ lesson, text, why }));
ipc.handle('lessons:forget', (_e, query) => lessonTools.forget({ query }));

// ── products (services/products.js): what Fred sells, master copy ──
// Asked and updated from the phone, Telegram or the desk; every change goes
// down to the desk's main screen.
const { createProductStore, updateArgs, firstArgs } = require(path.join(SERVICES, 'products'));
const products = createProductStore({ file: path.join(CFG.dataDir, 'products.json') });
const productsChanged = (r) => { if (r && r.ok && hub) hub.notify('products', { products: products.snapshot() }); return r; };
ipc.handle('products:list', () => products.list());
ipc.handle('products:money', () => products.money());
ipc.handle('products:update', (_e, ...args) => productsChanged(products.update(updateArgs(...args))));
ipc.handle('products:first', (_e, ...args) => productsChanged(products.first(firstArgs(...args))));

// ── nightly reflection (services/reflection.js): Hannibal thinks, read-only ──
// At HANNIBAL_REFLECT_TIME (03:00 Fred's time; HANNIBAL_REFLECT=0 = off), and on
// "reflect now". No tools in that call: it can only write text back.
const { createReflector, makeGatherer, briefNote } = require(path.join(SERVICES, 'reflection'));
const reflector = createReflector({
  dir: path.join(CFG.dataDir, 'reflections'),
  tz: () => require(path.join(SERVICES, 'calendar-assist')).fredTz(),
  think: (system, user) => claudeBrain.reflectDeep(system, user),
  memory,
  lessons: { forReflection: () => lessons.forReflection(), nightly: (o) => lessonsChanged(lessons.nightly(o)) },
  gather: makeGatherer({
    journal, threads, facts,
    calendar: (days) => info.calendar(days),
    reminders: {
      // Both lists (here + the desk's when the Mac is linked).
      recent: (h) => registry['reminders:recent'](null, h),
      upcoming: () => registry['reminders:upcoming'](null),
      deskNote: () => (hub && hub.linked() ? '' : 'reminders set at the desk (the Mac is asleep, its list was not reachable)'),
    },
    mail: { triage: (d, n) => info.outlook.triage(d, n), waiting: (h, d) => info.waitingMail(h, d) },
    tz: () => require(path.join(SERVICES, 'calendar-assist')).fredTz(),
  }),
});
const reflectNow = async () => {
  const r = await reflector.run({ reason: 'asked' });
  if (!r.ok) return r;
  const x = reflector.latest();
  return { ...x, note: 'Fresh reflection. Give Fred the headline and the top one or two items in plain words, then ask the first open question.' };
};
// Threads follow what really happened (services/thread-checker.js): GitHub
// merges/deploys (from the desk), mail Fred sent, the calendar; every 10 min
// and right before the brief. Only Hannibal's own thread status changes.
const { createThreadChecker } = require(path.join(SERVICES, 'thread-checker'));
const threadCheck = createThreadChecker({
  threads,
  think: (system, user) => claudeBrain.summarizeForJournal(user, system),
  mail: { sentSince: (iso) => info.outlook.sentSince(iso) },
  calendar: (days) => info.calendar(days),
  statePath: path.join(CFG.dataDir, 'thread-check.json'),
  logPath: path.join(CFG.dataDir, 'thread-changes.log'),
  tz: () => require(path.join(SERVICES, 'calendar-assist')).fredTz(),
});
threadCheck.start();
ipc.handle('threads:changes', (_e, query, days) => threadCheck.changes({ query, days }));
ipc.handle('reflections:latest', (_e, day) => reflector.latest({ day }));
ipc.handle('reflections:run', () => reflectNow());
ipc.handle('reflections:dismiss', (_e, item, wrong, why) => reflector.dismiss({ item, wrong: wrong === true || wrong === 'true', why }));

// Only offer Claude the tools whose handlers exist: the server's own, plus the
// Mac's while it is linked.
const LOCAL_CHANNELS = Object.keys(registry);
const refreshTools = () => claudeTools.setAvailableChannels([...LOCAL_CHANNELS, ...(hub ? hub.channels() : [])]);
refreshTools();

const serverContext = () => (hub && hub.linked()
  ? 'You are running on Fred\'s always-on server. His Mac is awake and linked right now, so you can also use its tools '
    + '(apps, files, camera, screen, WhatsApp, music). Anything that changes something is confirmed on his phone first.'
  : 'You are running on Fred\'s always-on server. His Mac is asleep or off right now, so you can use his calendar, mail (read), '
    + 'the web, news, reminders and your memory, but not Mac apps, the camera, the screen or WhatsApp. If he asks for one '
    + 'of those, say it needs the Mac awake.');
const PERSONA = "You are Hannibal, Fred's personal AI assistant. Be concise, direct, and natural, "
  + 'with dry wit. Notes about the current situation arrive as system messages during the conversation.';

// ── voice out: ElevenLabs MP3 → OGG/Opus for a Telegram voice note ──
function run(cmd, args, stdinText) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: process.env });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `${path.basename(cmd)} exit ${code}`))));
    if (stdinText != null) { p.stdin.write(stdinText); p.stdin.end(); }
  });
}
async function voiceNote(text) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const mp3 = path.join(os.tmpdir(), `hannibal-vn-${stamp}.mp3`);
  const ogg = path.join(os.tmpdir(), `hannibal-vn-${stamp}.ogg`);
  try {
    await run(CFG.python, [path.join(SERVICES, 'nova-tts.py'), mp3], String(text || ''));
    await run(CFG.ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-i', mp3, '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', ogg], null);
    return fs.readFileSync(ogg);
  } finally { fs.unlink(mp3, () => {}); fs.unlink(ogg, () => {}); }
}

// Hannibal's voice as MP3 (the phone app plays it straight in the browser).
// Fast path first (ElevenLabs from Node, 15 s limit), then nova-tts.py. A
// failure is written to the voice dropout log (stage "tts", where "phone").
async function voiceMp3(text) {
  let fastErr = null;
  if (process.env.ELEVENLABS_API_KEY && process.env.HANNIBAL_FAST_TTS !== '0') {
    try { return await speakToMp3(text, { timeoutMs: 15000 }); } catch (e) { fastErr = e; }
  }
  const mp3 = path.join(os.tmpdir(), `hannibal-app-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`);
  try { await run(CFG.python, [path.join(SERVICES, 'nova-tts.py'), mp3], String(text || '')); return fs.readFileSync(mp3); }
  catch (e) {
    voiceDrops.record({ where: 'phone', stage: 'tts', error: `${fastErr ? `fast: ${fastErr.message}; ` : ''}${e.message}`, device: 'phone', text });
    throw e;
  } finally { fs.unlink(mp3, () => {}); }
}



// A tool runs here if the server has it, otherwise on the linked Mac. The
// confirmation gate has already asked Fred (on his phone) before invoke runs.
const localInvoke = makeIpcInvoker(registry);
function invoke(toolName, params) {
  const tool = catalog.getTool(toolName);
  const via = (tool && tool.via) || {};
  if (via.module || registry[via.channel] || !hub || !hub.linked()) return localInvoke(toolName, params);
  return hub.invoke(toolName, params || {});
}
const runTool = (name, input, { confirmer } = {}) => claudeTools.runTool(name, input, {
  confirmer, invoke,
  emit: (ev) => { if (/^step:(start|finish|error|skipped|confirm)/.test(ev.type)) console.log('[tool]', ev.type, ev.tool || ''); },
});

const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
if (!token) { console.error('[server] TELEGRAM_BOT_TOKEN missing in .env, nothing to do'); process.exit(1); }

const telegram = createTelegramBridge({
  token,
  allowedIds: process.env.TELEGRAM_ALLOWED_USERS,
  persona: PERSONA,
  chat: (payload, onText, opts) => claudeBrain.chat(
    { ...payload, context: [serverContext(), payload.context].filter(Boolean).join('\n\n') }, onText, opts),
  runTool,
  transcribe: makeElevenLabsTranscriber({ apiKey: process.env.ELEVENLABS_API_KEY, model: process.env.ELEVENLABS_STT_MODEL || 'scribe_v1' }),
  memory,
  speak: voiceNote,
  voiceAlways: process.env.TELEGRAM_VOICE_ALWAYS,
  onReset: () => claudeBrain.resetHistory(),
});

// ── the phone app (private web app over Tailscale) ──
let phoneApp = null;
if (process.env.PHONE_APP_TOKEN) {
  try {
    const { createPhoneApp } = require('./phone-app');
    const { createPush } = require('./apns');
    const push = createPush({
      keyB64: process.env.APNS_KEY_B64, keyId: process.env.APNS_KEY_ID, teamId: process.env.APNS_TEAM_ID,
      topic: process.env.APNS_TOPIC || 'com.revalisgroup.hannibal',
      filePath: path.join(CFG.dataDir, 'push-tokens.json'),
    });
    console.log(`[push] ${push.configured ? `ready, ${push.count()} iPhone(s)` : 'APNS_* not set: no iPhone notifications'}`);
    phoneApp = createPhoneApp({
      push,
      token: process.env.PHONE_APP_TOKEN,
      // Tailscale only (+ localhost for `tailscale serve` https). Never the public address.
      hosts: ['127.0.0.1', process.env.BODY_LINK_HOST || '100.99.70.113'],
      port: Number(process.env.PHONE_APP_PORT || 8791),
      persona: PERSONA,
      chat: (payload, onText, opts) => claudeBrain.chat(
        { ...payload, context: [serverContext(), payload.context].filter(Boolean).join('\n\n') }, onText, opts),
      runTool,
      transcribe: makeElevenLabsTranscriber({ apiKey: process.env.ELEVENLABS_API_KEY, model: process.env.ELEVENLABS_STT_MODEL || 'scribe_v1' }),
      speak: voiceMp3,
      onVoiceDrop: (d) => voiceDrops.record(d),
      memory,
      status: () => ({ mac: !!(hub && hub.linked()) }),
      // The iPhone widget: next 2 days of calendar + upcoming reminders (here and at the desk).
      glance: async () => {
        const [cal, rem] = await Promise.all([
          Promise.resolve(registry['calendar:events'] ? registry['calendar:events'](null, 2) : null).catch(() => null),
          Promise.resolve(registry['reminders:upcoming'] ? registry['reminders:upcoming'](null) : null).catch(() => null),
        ]);
        return { events: (cal && cal.ok && cal.events) || [], reminders: (rem && rem.reminders) || [] };
      },
      onReset: () => claudeBrain.resetHistory(),
      places,
      meetings,
      spots,
      interpreter: createInterpreter({
        transcribe: makeMeetingTranscriber({ apiKey: process.env.ELEVENLABS_API_KEY, model: process.env.ELEVENLABS_STT_MODEL || 'scribe_v1', diarize: false, timeoutMs: 60000 }),
        // One plain Claude call (not the conversation: nothing is kept).
        translate: (system, user) => claudeBrain.summarizeForJournal(user, system),
        speak: voiceMp3,
      }),
      // A place reminder fired on the phone (it showed it already), or the place wasn't found.
      onPlace: (what, r, err) => {
        if (what === 'failed') tellFred(`📍 I couldn't find "${r.place}" on the map, so I can't remind you there: ${r.message}. Tell me the address and I'll set it again.`).catch(() => {});
        else console.log('[places] fired:', r.message, '@', r.place);
      },
    });
    phoneApp.start();
  } catch (e) { console.warn('[phone] app disabled:', e.message); phoneApp = null; }
} else console.log('[phone] PHONE_APP_TOKEN not set: no phone app');
// Things Hannibal tells Fred go to Telegram and, if it is open, the app.
const tellFred = async (text, { voice = false, url } = {}) => {
  if (phoneApp) phoneApp.notify(text, url ? { url } : {});
  return telegram.notify(url ? `${text}\n${url}` : text, { voice });
};
nav.start();

// ── morning brief: Claude reads calendar/mail/reminders, Fred gets it on the phone ──
const brief = createBriefScheduler({
  statePath: path.join(CFG.dataDir, 'proactive.json'),
  send: async (job) => {
    console.log('[brief] composing the morning brief');
    let ok = false;
    try {
      const r = await claudeBrain.chat({
        system: PERSONA,
        context: [serverContext(), PHONE_CONTEXT, 'This brief is sent to his phone as text and a voice note.'].join('\n\n'),
        user: job.prompt + briefNote(reflector.forBrief()) + await threadCheck.forBrief().catch(() => ''),
      }, null, { runTool: (name, input) => runTool(name, input, { confirmer: async () => false }) });  // read-only: any write is declined
      if (r && r.ok && r.text) {
        await tellFred(`☀️ Morning brief\n\n${r.text}`, { voice: true });
        ok = true;
      } else console.warn('[brief] no brief:', (r && r.error) || 'empty');
    } catch (e) { console.warn('[brief] failed:', e.message); }
    brief.done({ kind: job.kind, day: job.day, ok });
  },
});

// ── the Mac's link (when it is awake) ──
if (process.env.BODY_LINK_TOKEN) {
  try {
    hub = createBodyHub({
      host: process.env.BODY_LINK_HOST || '100.99.70.113',
      port: Number(process.env.BODY_LINK_PORT || 8790),
      token: process.env.BODY_LINK_TOKEN,
      WebSocketServer: require('ws').WebSocketServer,
      onLink: (b) => { refreshTools(); console.log(`[body] Mac tools available: ${b.channels.size} channels, ${claudeTools.toolDefinitions().length} tools in total`); },
      onUnlink: () => refreshTools(),
      methods: {
        // The desk asks for the server's token counts (usage.tokens on the Mac).
        'usage.report': ({ days } = {}) => meter.report(days),
        // The Mac's facts on (re)link: anything new is added here, then both use this list.
        // Reconcile the desk's facts after a time apart, against the list both
        // last agreed on (lastSynced): what the desk added since is added here,
        // what the desk deleted since is deleted here, and what was deleted here
        // (on the phone) is not brought back. No lastSynced (first link): add all.
        'facts.sync': ({ facts: deskList, lastSynced } = {}) => {
          const key = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
          const desk = Array.isArray(deskList) ? deskList : [];
          const base = Array.isArray(lastSynced) ? new Set(lastSynced.map((f) => key(f.text))) : null;
          const deskKeys = new Set(desk.map((f) => key(f.text)));
          let added = 0; let removed = 0;
          for (const f of desk) {
            if (base && base.has(key(f.text))) continue;          // known before: not new
            const r = facts.remember(f.text, f.category);
            if (r.ok && !r.duplicate) added += 1;
          }
          if (base) {
            for (const k of base) {
              if (deskKeys.has(k)) continue;                       // still on the desk
              const gone = facts.all().find((f) => key(f.text) === k);
              if (gone && facts.forget(gone.id).ok) removed += 1;
            }
          }
          if (added || removed) console.log(`[body] facts from the desk: ${added} added, ${removed} removed`);
          return { facts: facts.all() };
        },
        'facts.remember': ({ text, category } = {}) => ({ result: factsChanged(facts.remember(text, category)), facts: facts.all() }),
        'facts.forget': ({ query } = {}) => ({ result: factsChanged(facts.forget(query)), facts: facts.all() }),
        // Diary: the desk's episodes are merged in; the desk gets them all back.
        'journal.sync': ({ episodes } = {}) => {
          const got = journal.merge(episodes);
          if (got) console.log(`[body] diary: ${got} conversations from the desk`);
          return { episodes: journal.all() };
        },
        'journal.add': ({ episodes } = {}) => { journal.merge(episodes); return { ok: true }; },
        // Threads: by id, the newer update wins; the desk gets them all back.
        'threads.sync': ({ threads: list } = {}) => { const n = threads.merge(list); if (n) console.log(`[body] threads: ${n} from the desk`); return { threads: threads.all() }; },
        // Products: the desk shows a copy, the changes are made here.
        'products.sync': () => ({ products: products.snapshot() }),
        'products.update': (changes) => ({ result: productsChanged(products.update(changes || {})), products: products.snapshot() }),
        'products.first': (changes) => ({ result: productsChanged(products.first(changes || {})), products: products.snapshot() }),
        // Nudges: which ones were already said, on either side.
        'nudge.said': ({ keys } = {}) => ({ added: nudger.markSaid(keys) }),
        'nudge.sync': ({ keys } = {}) => { nudger.markSaid(keys); return { keys: nudger.said() }; },
        // The desk sends something to Fred's phone (a reminder that fired there).
        'phone.notify': async ({ text, voice } = {}) => { await tellFred(String(text || ''), { voice: !!voice }); return { ok: true }; },
        // The desk moves or deletes a calendar event whose reminder was set here (from the phone).
        // The desk's reminders, kept here so they still go off when the Mac sleeps.
        'reminders.deskSync': ({ reminders: list } = {}) => deskBackup.sync(list),
        'reminders.deskClaim': ({ id } = {}) => deskBackup.claim(id),
        'reminders.linked': () => ({ reminders: reminders.upcoming().reminders.filter((r) => r.eventId) }),
        // Place reminders set at the desk live here (the phone watches them).
        'reminders.place': ({ message, place, on } = {}) => places.add(message, place, on),
        'reminders.places': () => places.upcoming(),
        'reminders.cancelPlace': ({ query } = {}) => places.cancel(query),
        // Navigation runs through the iPhone (the desk asks here).
        'nav.go': ({ destination } = {}) => nav.go(destination),
        'meetings.recent': ({ limit } = {}) => meetings.recent(limit),
        'spots.save': ({ label, note, with_photo } = {}) => spots.add(label, note, with_photo),
        'spots.find': ({ query } = {}) => findSpots(query),
        'spots.forget': ({ query } = {}) => spots.forget(query),
        'meetings.find': ({ query } = {}) => meetings.find(query),
        // Reflections live here; the desk asks for them (and its brief uses them).
        // Lessons live here too; the desk keeps a copy for its prompt.
        'lessons.sync': () => ({ lessons: lessons.snapshot() }),
        'lessons.note': (p) => ({ result: lessonTools.note(p), lessons: lessons.snapshot() }),
        'lessons.list': () => lessonTools.list(),
        'lessons.keep': (p) => ({ result: lessonTools.keep(p), lessons: lessons.snapshot() }),
        'lessons.skip': (p) => ({ result: lessonTools.skip(p), lessons: lessons.snapshot() }),
        'lessons.propose': (p) => ({ result: lessonTools.propose(p), lessons: lessons.snapshot() }),
        'lessons.forget': (p) => ({ result: lessonTools.forget(p), lessons: lessons.snapshot() }),
        'lessons.nudges': () => ({ nudges: [lessons.askNudge()].filter(Boolean) }),
        'reflections.latest': ({ day } = {}) => reflector.latest({ day }),
        'reflections.run': () => reflectNow(),
        'reflections.dismiss': ({ item, wrong, why } = {}) => reflector.dismiss({ item, wrong: wrong === true, why }),
        'reflections.brief': async () => ({ note: briefNote(reflector.forBrief()) + await threadCheck.forBrief().catch(() => '') }),
        // The desk's self-update: merged PRs and when they are live.
        'threads.evidence': ({ items } = {}) => {
          const r = threadCheck.addEvidence(items);
          if (r.added) { console.log(`[thread-check] ${r.added} GitHub item(s) from the desk`); setTimeout(() => threadCheck.run({ reason: 'github' }), 5000); }
          return r;
        },
        'threads.changes': ({ query, days } = {}) => threadCheck.changes({ query, days }),
        'reflections.nudges': () => ({ nudges: reflector.nudgeCandidates({ recentTexts: recentTalk() }) }),
        'meetings.retry': ({ query } = {}) => meetings.retry(query),
        'nav.eta': ({ destination } = {}) => nav.eta(destination),
        'reminders.cancelId': ({ id } = {}) => reminders.cancel(String(id || '')),
        'reminders.retime': ({ id, ts } = {}) => reminders.retime(String(id || ''), Number(ts)),
        // "Sync my calendars" at the desk: the sync lives here.
        'calendar.sync': ({ what, fresh } = {}) => (info.calendarSync ? (what === 'status' ? info.calendarSync.status() : info.calendarSync.run({ fresh: Boolean(fresh) })) : { ok: false, error: 'the calendar sync is switched off on the server (HANNIBAL_CAL_SYNC=0)' }),
      },
    });
  } catch (e) { console.warn('[body] link disabled:', e.message); hub = null; }
} else console.log('[body] BODY_LINK_TOKEN not set: the Mac cannot link (server-only tools)');

// ── reminders → phone ──
async function fireReminders() {
  let due = [];
  try { due = reminders.takeDue(); } catch (e) { console.warn('[reminders] check failed:', e.message); }
  for (const r of due) {
    console.log('[reminders] due:', r.message);
    try {
      await tellFred(`⏰ Reminder: ${r.message}`, { voice: true });
      reminders.markDelivered(r.id, true);
    } catch (e) {
      console.warn('[reminders] send failed:', e.message);
      reminders.markDelivered(r.id, false, e.message);   // so "did it go off?" gets an honest no
    }
  }
  // Desk reminders the Mac didn't fire (asleep, shut or off): send them from here.
  let deskDue = [];
  try { deskDue = deskBackup.takeDue(); } catch (e) { console.warn('[reminders] desk backup check failed:', e.message); }
  for (const r of deskDue) {
    const lateMin = Math.round((Date.now() - Number(r.triggerTs)) / 60000);
    console.log(`[reminders] desk reminder due, Mac didn't fire it (${lateMin} min): ${r.message}`);
    // Delivered = the phone app had it on screen, a push could go out, or
    // Telegram sent it. If none did, it goes back in the queue (retried, and
    // the desk still says it when the Mac wakes).
    let ok = false; let why = 'no phone app, push or Telegram reached';
    try {
      const text = `⏰ Reminder: ${r.message}`;
      const onScreen = phoneApp ? phoneApp.notify(text) : 0;
      const pushed = !onScreen && !!(phoneApp && phoneApp.canPush && phoneApp.canPush());
      const tg = await telegram.notify(text, { voice: true }).catch((e) => { why = e.message; return null; });
      ok = onScreen > 0 || pushed || !!(tg && tg.ok);
    } catch (e) { why = e.message; }
    if (!ok) console.warn('[reminders] desk reminder not delivered, will retry:', why);
    deskBackup.markDelivered(r.id, ok, ok ? undefined : why);
  }
}

// ── start, retrying while the network or Telegram is not reachable ──
let delay = 5000;
function startTelegram() {
  telegram.start().then(() => console.log('[server] Telegram connected')).catch((e) => {
    console.warn(`[telegram] could not start: ${e.message}, retrying in ${delay / 1000}s`);
    setTimeout(startTelegram, delay);
    delay = Math.min(delay * 2, 300000);
  });
}
startTelegram();

// Send the phone app link to Telegram once per address (deploy writes data/phone-url.txt).
function sendPhoneLinkOnce() {
  if (!phoneApp) return;
  const urlFile = path.join(CFG.dataDir, 'phone-url.txt');
  const sentFile = path.join(CFG.dataDir, 'phone-url.sent');
  let url = '';
  try { url = fs.readFileSync(urlFile, 'utf8').trim(); } catch (_) { return; }
  let sent = '';
  try { sent = fs.readFileSync(sentFile, 'utf8').trim(); } catch (_) {}
  if (!url || url === sent) return;
  const link = `${url}/?k=${process.env.PHONE_APP_TOKEN}`;
  const https = url.startsWith('https://');
  telegram.notify(`📱 Your Hannibal app: ${link}\n\nOpen it on your phone (Tailscale on), then Share → Add to Home Screen.`
    + (https ? '' : '\n\nTalking needs the https address; for now you can type.'))
    .then((r) => { if (r && r.ok) fs.writeFileSync(sentFile, url); })
    .catch(() => {});
}
// NUDGES while the Mac is away: the same checks as the desk, sent to the phone
// as a short text. While the Mac is linked the desk speaks them instead; the
// two share which ones were already said (nudge.said / nudge.sync).
const { createNudger, knownPeople } = require(path.join(SERVICES, 'nudges'));
// What Fred talked about since last night's reflection (for "the pattern repeats").
const recentTalk = () => { const since = (reflector.state.lastRun || 0); return journal.all().filter((e) => Date.parse(e.end || e.start) > since).map((e) => `${e.title} ${e.summary}`); };
const nudger = createNudger({
  statePath: path.join(CFG.dataDir, 'nudges.json'),
  getEvents: () => info.calendar(8),
  getMail: () => info.waitingMail(48, 7),
  isKnown: (m) => knownPeople(facts.all().map((f) => f.text).join('\n'))(m),
  skip: (n) => threads.isClosedTopic(n.text),
  extra: () => [...reflector.nudgeCandidates({ recentTexts: recentTalk() }), lessons.askNudge()].filter(Boolean),
  deliver: async (n) => {
    if (hub && hub.linked()) return false;          // the desk has it
    try { await tellFred(`👋 ${n.text}`); return true; } catch (_) { return false; }
  },
});

const timers = [
  setInterval(() => { if (!(hub && hub.linked())) nudger.tick().catch((e) => console.warn('[nudge] tick failed:', e.message)); }, 60000),
  // Checked a few times: the deploy may switch the link to https a little
  // after start-up; a changed link is sent again, an unchanged one is not.
  ...[20, 60, 180].map((s) => setTimeout(sendPhoneLinkOnce, s * 1000)),
  setTimeout(() => brief.tick(), 30000),
  setInterval(() => brief.tick(), 60000),
  setInterval(fireReminders, 30000),
  setInterval(() => reflector.tick(), 60000),
  // The evening write-down; a nightly pass of its own if the reflection didn't run.
  setInterval(() => lessonKeeper.tick(), 60000),
];
// Every 5 minutes. Until Outlook is signed in a run just changes nothing.
if (info.calendarSync && process.env.HANNIBAL_CAL_SYNC_AUTO !== '0') {
  info.calendarSync.start(5 * 60000);
  console.log('[cal-sync] iCloud ⇄ Outlook sync on (every 5 min)');
}
console.log(`[server] Hannibal server up: ${claudeTools.toolDefinitions().length} tools, ${facts.size} facts, TZ ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);

function shutdown(sig) {
  console.log(`[server] ${sig}, stopping`);
  for (const t of timers) { clearTimeout(t); clearInterval(t); }
  try { meter.flush(); } catch (_) {}
  try { telegram.stop(); } catch (_) {}
  try { hub && hub.close(); } catch (_) {}
  try { phoneApp && phoneApp.stop(); } catch (_) {}
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.warn('[server] unhandled:', e && e.message ? e.message : e));
