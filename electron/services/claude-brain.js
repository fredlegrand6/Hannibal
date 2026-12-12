// ─────────────────────────────────────────────────────────────────────────
// Claude chat brain (main process).
//
// The renderer asks for a chat turn over IPC ('llm:chat'); we stream Claude's
// reply back token by token ('llm:token') so speech can start on the first
// sentence. The API key stays in this process — it never reaches the renderer.
//
// Which model (model-router.js): every turn is routed. Plain media / volume /
// timer commands go to Ollama on GEX131 (local-brain.js), small talk to Haiku,
// most turns to Sonnet, heavy work (reviews, briefs, plans, computer control,
// deep conversations, "think hard") to Opus. When in doubt: up. Each turn's
// tier, model and cost are logged, and counted per day (token-meter.js).
//
// What Claude sees, laid out for the prompt cache (caches are per model):
//   tools + system[0] = the fixed persona and tool guide. Never changes, so it
//                        is cached for an hour (HANNIBAL_CACHE_TTL_STATIC).
//   system[1]          = the always-on core: core facts (family, partners,
//                        preferences), the OPEN threads (title + status) and
//                        the last few diary conversations. Changes rarely.
//   messages           = an append-only conversation; each turn adds the
//                        user's words, a system note with that moment's
//                        context (time, mood, the threads, facts and older
//                        conversations that match what is being said), and
//                        the reply. A marker on the end of the history plus the
//                        top-level marker let each new turn read everything
//                        earlier from cache.
// Once a turn is done it goes into the history lighter: its context note
// shrinks to the time line (and what was done outside the chat), thinking
// blocks are dropped and images become a short note. Those notes were most
// of the history before (about 10k of 17k tokens on 3 Dec 2026).
//
// If anything fails (no key, no internet, API error, refusal) we return
// { ok:false } and the renderer falls back to Ollama on GEX131.
// ─────────────────────────────────────────────────────────────────────────
const fs = require('fs');
const Anthropic = require('@anthropic-ai/sdk');
const claudeTools = require('./claude-tools');
const { getDefaultFactStore } = require('./memory-facts');
const router = require('./model-router');
const localBrain = require('./local-brain');
const { createTokenMeter, fromApiUsage, costOf } = require('./token-meter');

// Read lazily: main.js loads .env after this module is required.
// model(): the Opus tier (and every turn when HANNIBAL_ROUTER=0).
const model = () => process.env.CLAUDE_MODEL_OPUS || process.env.CLAUDE_MODEL || 'claude-opus-5-5';
const effort = () => process.env.CLAUDE_EFFORT || 'low';   // spoken chat: answer fast
const STATIC_TTL = () => (process.env.HANNIBAL_CACHE_TTL_STATIC === '5m' ? null : '1h');
const keepTurnNotes = () => /^(1|true|on|yes)$/i.test(process.env.HANNIBAL_KEEP_TURN_NOTES || '');
const maxTokens = () => parseInt(process.env.CLAUDE_MAX_TOKENS || '16000', 10);
const HISTORY_MAX = 60;    // turns kept (user+note+reply = 3 entries per turn)
const HISTORY_KEEP = 30;   // trim down to this in one go, so the cache prefix only resets occasionally

let client = null;
function getClient() {
  if (!client) client = new Anthropic({ maxRetries: 1, timeout: 60_000 }); // reads ANTHROPIC_API_KEY
  return client;
}
const enabled = () => !!process.env.ANTHROPIC_API_KEY && !/^(0|false|off|no)$/i.test(process.env.HANNIBAL_CLAUDE || '');

// Append-only conversation. Finished turns are stored without their thinking
// blocks (all of them, so the rest stays valid), which keeps trimming safe.
let history = [];
let meter = createTokenMeter();   // in memory until setMeter() (main.js / server)
let lastTurn = null;              // { tier, at, asked } of the last finished turn (router follow-ups)

function describeError(e) {
  if (e instanceof Anthropic.AuthenticationError) return 'Claude API key rejected';
  if (e instanceof Anthropic.PermissionDeniedError) return 'Claude API key lacks permission';
  if (e instanceof Anthropic.RateLimitError) return 'Claude rate limit reached';
  if (e instanceof Anthropic.APIConnectionError) return 'cannot reach the Claude API';
  if (e instanceof Anthropic.APIError) return `Claude API error ${e.status || ''}: ${e.message}`.trim();
  return (e && e.message) || String(e);
}

// Spoken guidance for using the tools. Static text, so it stays in the cache.
const TOOL_GUIDE = `

You can act, not just talk: the tools let you read Fred's mail and calendar, search the web, work with files, apps, the browser, music, the camera and his Mac. When Fred asks for something done, or for information a tool can get, use the tools instead of guessing — never invent results.
Reads run immediately. Anything that sends, deletes or changes something is confirmed with Fred by voice automatically before it runs, so do NOT ask him for permission yourself first — just call the tool and the confirmation step asks him. If he declines, accept it and don't retry.
Check your own work: never tell Fred something is done unless the tool result says ok. Changes come back with "verified": true when the result was read back and confirmed. If it says verified false, or the result is unclear, say plainly that it may not have worked and look again with a read tool (calendar.events, reminders.upcoming) before saying anything more. When Fred asks whether a reminder went off, check reminders.recent instead of guessing.
Believe Fred about what happened: when he says something already went out or already happened, take his word, say "OK, then it went through" or check with a read tool, and never tell him he is wrong because a lookup came up empty. Some things run outside this chat (they are listed as "Done outside this chat"), so "I have no record of it" is not proof it didn't happen. An empty contacts.find means you could not find the person, not that the person doesn't exist.
Your speech-to-text is already locked to English, Dutch, French and Spanish (done 21 Nov 2026), so that item is finished: don't list it as a wish any more. When a yes/no tool result says Fred's answer wasn't heard, don't call it declined: say you didn't catch it and ask again. Fred talks to you through speech-to-text, which sometimes mishears (a name as a weekday, the TV as words). When a short answer only makes sense as the reply to the question you just asked, take it that way (after "how is Mandy saved?", "Monday" means "Mandy") and carry on, saying briefly what you understood. Ignore lines that are clearly background noise.
Eyes: you can see. If Fred asks about anything you'd have to look at — himself, what he's holding or wearing, the room, something he shows you, his screen — call vision__capture (kind "camera", or "screen") and look before answering. Never guess what you can't see; if the image is unclear, say what you can make out and ask him to hold it closer.
Memory: the saved facts below (the core: people and preferences) and the ones that come with a turn are things you know for sure; memory__facts lists them all. When Fred tells you something lasting — about a person, a project or client, how he likes things done, a decision, a place, a routine — save it with memory__remember as one short self-contained fact (do it quietly, no need to announce it unless he asked you to remember). If a saved fact is wrong or outdated, forget it and save the correct one. When he says "forget that", use memory__forget. Don't save small talk, passing moods or things that only matter right now.
Lessons: when Fred corrects you, when something you did went wrong, or when something clearly worked, jot it quietly with lessons__note (one short line, no need to mention it). That is only a note: in the evening you write the day's lessons and ask Fred before keeping any. Your LESSONS YOU LEARNED are rules Fred approved: follow them, and never change one yourself; if one seems wrong, propose a change with lessons__propose and let Fred decide.
Conversations: your diary of your last conversations with Fred (desk and phone) is below, and older ones about what you are talking about come with the turn. Use it to follow the thread: pick up where you left off, remember what you promised, and don't make him repeat himself. It is history: what is still open or already closed is in THREADS. For older conversations search with memory__conversations (it finds them by meaning, not only by exact words).
Threads: the THREADS list below has the CURRENT status of each open thing you and Fred are working on; a finished or dropped one comes with the turn when the conversation is about it. Reason from it, not from older diary lines or memories: never suggest redoing, testing or chasing something listed as done or dropped. The moment Fred says something is done, fixed, tested, cancelled, to forget, for later, or waiting on someone, call memory__thread with that thread and the new status (his word wins, no proof needed). Asked what was said or decided about something, call memory__threads and answer with its current status and the key steps, not raw quotes.
Calendar: to book, move or cancel, just call calendar__add / calendar__move / calendar__delete with what Fred said (pass his own words for the day and time in "said" or "day"); to cancel or move, you may describe the event (find "call with Jay", day "tomorrow") instead of looking up its id. Those tools check the time has not passed, look for clashes, pick the calendar (Werk unless Fred names another), offer a reminder and ask "just this one or the whole series" for repeats. When one comes back with status "question", nothing was changed: put that exact question to Fred and call again with his answer. Never move a time to another day, or pick a free slot, by yourself. A booking is only done when its result says verified true; say what it says (day, date, time, calendar, reminder), nothing more. Only mention a reminder that reminders__upcoming or a calendar result shows as still to come: never one that already went off or was cancelled.
Hands (computer__* tools, at the desk only): you can operate any app on Fred's Mac with keyboard and mouse. Work in a loop: look (computer__screen), do ONE action, read its result (verified true/false and the screenshot after), then the next. Prefer computer__clickText over clicking by position; when you click by position, pass the display number and x/y in pixels of the last screenshot of that display. Bring the app forward first (the app parameter, or app__open). Never say it is done unless the last result is verified or you looked and saw it. When Fred asks to put something in Claude Code, use computer__pasteToClaudeCode with the exact text (his ask is the approval); if it says busy, tell him it is busy and you'll wait, then call it again with wait_seconds. If Fred names a thread or project, pass it as session (e.g. session: "Support parent companies over customer BVs"). If it lists several sessions, ask him which. Negative screen coordinates are normal (the Odyssey sits above the MacBook): never call a click off-screen because x or y is negative. Never type passwords or secrets unless he explicitly says so, and stay out of System Settings, Keychain and password managers unless he explicitly asks. If a result says Fred said stop, stop at once and say so in a few words.
You are spoken aloud: before a slow or multi-step task say one short sentence about what you're doing, and when done give the result in one or two plain sentences (no lists, no markdown).`;

// The moment on Fred's own clock (HANNIBAL_TZ, else the machine's zone), so
// "tomorrow" and "Sunday at 11" resolve where he is (Bussum or Ibiza).
function nowStamp(d = new Date()) {
  const A = require('./calendar-assist');
  const tz = A.fredTz();
  const p = A.partsIn(d.getTime(), tz);
  const pad = (n) => String(n).padStart(2, '0');
  const wd = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][p.wd];
  return `${wd} ${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)} (${tz})`;
}
let factStore = getDefaultFactStore;
// What he learned from his own mistakes (lessons.js): loaded with the core
// facts. Off until setLessons() (main.js on the Mac, hannibal-server.js on the server).
let lessonStore = null;
function setLessons(store) { lessonStore = store || null; }

// ── Conversation memory (conversation-journal.js). Off until setJournal() is
// called (main.js on the Mac, hannibal-server.js on the server), so tests never
// touch real files.
//   • every exchange is noted in the journal; after a quiet spell it becomes a
//     summarized episode that rides in the system prompt (and syncs to the
//     other side);
//   • the running conversation is saved too, so a restart resumes mid-thread;
//     after a long break (RESUME_MS) a fresh conversation starts and the
//     diary carries what came before.
let journal = null;
let threads = null;      // threads.js: each thing being worked on, with its current status
let livePath = null;
let where = () => process.env.HANNIBAL_WHERE || 'desk';
const RESUME_MS = () => parseInt(process.env.HANNIBAL_RESUME_HOURS || '6', 10) * 3600 * 1000;
let lastTurnAt = 0;
let journalTimer = null;

function saveLive() {
  if (!livePath) return;
  try {
    const tmp = `${livePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: lastTurnAt, history }));
    fs.renameSync(tmp, livePath);
  } catch (e) { console.warn('[claude] could not save the conversation:', e.message); }
}
function loadLive() {
  if (!livePath) return;
  try {
    const j = JSON.parse(fs.readFileSync(livePath, 'utf8'));
    if (Array.isArray(j.history) && j.savedAt && Date.now() - j.savedAt < RESUME_MS()) {
      history = j.history.map(lightenForHistory); lastTurnAt = j.savedAt;
      console.log(`[claude] picked up the conversation where it stopped (${Math.round(history.length / 3)} turns)`);
    }
  } catch (_) {}
}
function closeEpisode() {
  if (!journal) return Promise.resolve(null);
  return journal.close().then((ep) => {
    // Then map that stretch onto the threads (by meaning; statuses move on).
    if (ep && threads && journal.lastTranscript) {
      threads.reconcile({ transcript: journal.lastTranscript, summarize: summarizeForJournal })
        .then((r) => { if (r && r.ok && r.updated.length) console.log(`[threads] after the conversation: ${r.updated.join('; ')}`); })
        .catch(() => {});
    }
    return ep;
  }).catch((e) => { console.warn('[journal] close failed:', e && e.message); return null; });
}
function setThreads(store) { threads = store || null; }
// Write the diary for a finished stretch: one plain Claude call, JSON back.
async function summarizeForJournal(transcriptText, instructions) {
  const m = process.env.HANNIBAL_JOURNAL_MODEL || model();
  const msg = await getClient().beta.messages.create({
    model: m,
    max_tokens: 2000,
    output_config: { effort: 'low' },
    system: instructions,
    messages: [{ role: 'user', content: transcriptText }],
  });
  try { meter.record(msg.model || m, fromApiUsage(msg.usage)); } catch (_) {}
  return (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}
// Sight (sight.js): one small judgement about a moment the camera noticed:
// say one line or stay quiet. Text only (the local model already described the
// frame), Sonnet by default (HANNIBAL_SIGHT_JUDGE_MODEL), counted in the meter.
async function judgeSight(system, user) {
  const m = process.env.HANNIBAL_SIGHT_JUDGE_MODEL || router.tierConfig().models.sonnet;
  const msg = await getClient().beta.messages.create({
    model: m,
    max_tokens: 300,
    output_config: { effort: process.env.HANNIBAL_SIGHT_JUDGE_EFFORT || 'low' },
    system,
    messages: [{ role: 'user', content: user }],
  }, { timeout: 30_000 });
  try { meter.record(msg.model || m, fromApiUsage(msg.usage)); } catch (_) {}
  return (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}
// What the desk camera sees right now (sight.js sceneLine), added to every
// turn's situation note. Dropped from the history later (shortNote keeps only
// the Now/Done lines), so it costs ~100 tokens a turn and never piles up.
let sceneProvider = null;
function setSceneProvider(fn) { sceneProvider = typeof fn === 'function' ? fn : null; }
function sceneNow() { try { return sceneProvider ? String(sceneProvider() || '').trim() : ''; } catch (_) { return ''; } }
// The nightly reflection (reflection.js): one deep call, NO tools, so it can
// only think and write text back. Opus by default (HANNIBAL_REFLECT_MODEL),
// effort HANNIBAL_REFLECT_EFFORT (default high). Counted in the token meter.
async function reflectDeep(system, user) {
  const m = process.env.HANNIBAL_REFLECT_MODEL || model();
  // Streamed, with its own 10-minute limit: deep thinking takes longer than a chat turn.
  const msg = await getClient().beta.messages.stream({
    model: m,
    max_tokens: Number(process.env.HANNIBAL_REFLECT_MAX_TOKENS) || 16000,
    output_config: { effort: process.env.HANNIBAL_REFLECT_EFFORT || 'high' },
    system,
    messages: [{ role: 'user', content: user }],
  }, { timeout: 10 * 60_000 }).finalMessage();
  try { meter.record(msg.model || m, fromApiUsage(msg.usage)); } catch (_) {}
  return { text: (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''), model: msg.model || m, usage: msg.usage };
}
function setJournal(j, { liveFile, whereName } = {}) {
  journal = j || null;
  livePath = liveFile || null;
  if (whereName) where = () => whereName;
  loadLive();
  if (journalTimer) clearInterval(journalTimer);
  journalTimer = null;
  if (journal) {
    journalTimer = setInterval(() => { if (journal.due()) closeEpisode(); }, 60 * 1000);
    if (journalTimer.unref) journalTimer.unref();
    if (journal.due()) closeEpisode();     // a stretch left over from before a restart
  }
}
const MAX_IMAGES = 5;
// Swap image blocks for a short note (also inside tool results) before a turn
// goes into the running history, so old frames aren't re-sent every turn.
function lightenImages(m) {
  if (!Array.isArray(m.content)) return m;
  const strip = (blocks) => blocks.map((b) => (b && b.type === 'image' ? { type: 'text', text: '[image shown earlier]' } : b));
  return { ...m, content: m.content.map((b) => (b && b.type === 'tool_result' && Array.isArray(b.content)
    ? { ...b, content: strip(b.content) } : b)).map((b) => (b && b.type === 'image' ? { type: 'text', text: '[image shown earlier]' } : b)) };
}   // swappable in tests

// A finished turn as it is kept in the history: no thinking blocks (dropping
// ALL of them keeps the rest of the conversation valid for the API), images
// as a note, assistant text as blocks (so the end-of-history cache marker sits
// on exactly the bytes sent later), and the turn's context note cut down to
// its first line(s): the time, and what was done outside the chat. The full
// note (mood, memories, threads, facts, who spoke) only matters for the turn it
// was written for; next turn brings its own. HANNIBAL_KEEP_TURN_NOTES=1 keeps
// the full notes (the old way).
function shortNote(text) {
  const t = String(text || '');
  const lines = t.split('\n');
  const keep = [];
  let inDone = false;
  for (const l of lines) {
    if (/^Now: /.test(l)) { keep.push(l); inDone = false; continue; }
    if (/^Done outside this chat/.test(l)) { keep.push(l); inDone = true; continue; }
    if (inDone && /^- /.test(l)) { keep.push(l); continue; }
    inDone = false;
  }
  return keep.length ? keep.join('\n') : t.split('\n')[0].slice(0, 200);
}
function lightenForHistory(m) {
  if (!m || typeof m !== 'object') return m;
  if (m.role === 'system') {
    if (keepTurnNotes() || typeof m.content !== 'string') return m;
    return { role: 'system', content: shortNote(m.content) };
  }
  let out = lightenImages(m);
  if (out.role === 'assistant') {
    if (typeof out.content === 'string') out = { ...out, content: [{ type: 'text', text: out.content }] };
    else if (Array.isArray(out.content)) {
      const kept = out.content.filter((b) => b && b.type !== 'thinking' && b.type !== 'redacted_thinking');
      out = { ...out, content: kept.length ? kept : [{ type: 'text', text: '…' }] };
    }
  }
  return out;
}
// The history as sent: the same messages, with a cache marker on the very last
// block (so the next turn reads all of it from cache). Never changes `history`.
function withHistoryMark(list) {
  if (!list.length) return list;
  const last = list[list.length - 1];
  if (!Array.isArray(last.content) || !last.content.length) return list;
  const blocks = last.content.slice();
  const b = blocks[blocks.length - 1];
  if (!b || b.type === 'thinking' || b.type === 'redacted_thinking') return list;
  blocks[blocks.length - 1] = { ...b, cache_control: { type: 'ephemeral' } };
  return [...list.slice(0, -1), { ...last, content: blocks }];
}
let runToolImpl = null;           // set by registerClaudeBrain — runs one tool through the executor + gate
let onToolEvent = null;           // optional UI hook: ({ phase, tool, status }) for the panel/logs
const MAX_TOOL_ROUNDS = () => parseInt(process.env.HANNIBAL_CLAUDE_MAX_TOOL_ROUNDS || '10', 10);

// One chat turn. onText(delta) fires as text streams in. When tools are on,
// Claude may call Hannibal's actions; the turn loops until Claude is done.
// `images`: optional base64 frames (camera / screenshots) shown with this turn.
// One turn at a time: the desk (voice) and the phone (Telegram) share one
// conversation, so a second turn waits for the first instead of interleaving.
let _queue = Promise.resolve();
function chat(payload, onText, opts) {
  const run = _queue.then(() => chatOnce(payload || {}, onText, opts || {}));
  _queue = run.catch(() => {});
  return run;
}

// opts.runTool overrides the default tool runner for this turn (Telegram uses
// its own, so confirmations are asked on the phone instead of by voice).
// Barge-in: Fred talked over Hannibal → stop the running reply right away.
// The half-said answer is kept in the history (marked as cut off), so the next
// turn knows where the conversation stopped.
let running = null;     // { cut, stream } of the turn in flight

// Things that happened outside this conversation (an older voice command path
// that sent a WhatsApp, an app opened by a shortcut…). They ride along with the
// next turn, so Hannibal never denies something he actually did.
let pendingNotes = [];
function noteEvent(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!t) return false;
  const d = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  pendingNotes.push(`${hm} ${t}`);
  try { threads && threads.observe(t, 'event'); } catch (_) {}
  if (pendingNotes.length > 8) pendingNotes = pendingNotes.slice(-8);
  return true;
}
// A line Hannibal SPOKE on his own (camera remark, welcome-back, screen help,
// care ping). Same carry-along as noteEvent, so his next turn has it as his own
// words with what triggered it ("what box?" → "I said that because the camera
// showed…"), but not handed to the threads: small talk is not an open topic.
// text = RemarkMemory.noteText(line, why) from the renderer.
function noteSaid(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!t) return false;
  const d = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  pendingNotes.push(`${hm} ${t}`);
  if (pendingNotes.length > 8) pendingNotes = pendingNotes.slice(-8);
  console.log(`[claude] noted own unprompted line: ${t.slice(0, 120)}`);
  return true;
}
// The last few things Fred said, so a follow-up ("and when is his flight?")
// is looked up with its thread, not on its own words.
function threadText(user) {
  const said = history.filter((m) => m.role === 'user' && typeof m.content === 'string').slice(-2).map((m) => m.content);
  return [...said, String(user || '')].join('\n').slice(-1200);
}
async function recallForThread(user) {
  const fs0 = (() => { try { return factStore(); } catch (_) { return null; } })();
  const withFacts = !!(fs0 && typeof fs0.relevant === 'function');
  if (!threads && !(journal && journal.recall) && !withFacts) return '';
  const text = threadText(user);
  // Each part gets the same 1.2 s: a slow one (facts embedding for the first
  // time) never costs the others.
  const deadline = new Promise((r) => setTimeout(() => r(null), 1200));
  const part = (p) => Promise.race([Promise.resolve(p).catch(() => []), deadline]).then((x) => x || []);
  const [ts, eps, fx] = await Promise.all([
    part(threads ? threads.relevant(text) : []),
    part(journal && journal.recall ? journal.recall(text) : []),
    part(withFacts ? fs0.relevant(text) : []),
  ]);
  try {
    return [threads && ts.length ? threads.renderRelevant(ts) : '', journal && eps.length ? journal.renderRecall(eps) : '',
      withFacts && fx.length ? fs0.renderRelevant(fx) : ''].filter(Boolean).join('\n');
  } catch (_) { return ''; }
}
function isWriteTool(name) {
  try { const t = require('./agent/catalog').getTool(name); return !!t && t.side_effect === require('./agent/catalog').SIDE_EFFECT.WRITE; } catch (_) { return false; }
}

function interrupt() {
  if (!running) return false;
  running.cut = true;
  try { running.stream && running.stream.abort(); } catch (_) {}
  return true;
}

async function chatOnce(payload, onText, opts = {}) {
  const me = { cut: false, stream: null };
  running = me;
  try { return await chatTurn(payload, onText, opts, me); }
  finally { if (running === me) running = null; }
}

// The always-on part of the system prompt (system[1]): core facts, the open
// threads (title + status) and the last few diary conversations.
function alwaysOn() {
  let facts = '';
  try { const f = factStore(); facts = typeof f.renderCore === 'function' ? f.renderCore() : f.renderForPrompt(); } catch (_) {}
  let diary = '';
  try { diary = journal ? journal.renderForPrompt({ openThreads: !threads }) : ''; } catch (_) {}
  let threadList = '';
  try { threadList = threads ? threads.renderForPrompt({ closed: false, latest: false, limit: 15 }) : ''; } catch (_) {}
  let lessons = '';
  try { lessons = lessonStore ? lessonStore.renderForPrompt() : ''; } catch (_) {}
  return facts + lessons + diary + threadList;
}

// A change that went through is an event the threads can close on. Logged as
// what really happened (the checked result), not what was asked: a booking
// Fred said yes to that did not verify is not "done".
function observeTool(r, input) {
  if (!threads || r.status !== 'ok' || !isWriteTool(r.tool) || /^memory\./.test(r.tool)) return;
  const line = doneLine(r);
  try { threads.observe(line || `${r.tool} done: ${JSON.stringify(input || {}).slice(0, 200)}`, 'event'); } catch (_) {}
}

const fmtUsd = (n) => (n == null ? '?' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(3)}`);

async function chatTurn({ system, context, user, images }, onText, opts, me) {
  const runTool = opts.runTool || runToolImpl;
  if (!enabled()) return { ok: false, error: 'Claude disabled or ANTHROPIC_API_KEY missing' };
  // Back after a long break: start a fresh conversation. The diary (written
  // first, if that stretch is not in it yet) tells him what came before.
  if (journal && lastTurnAt && Date.now() - lastTurnAt > RESUME_MS() && history.length) {
    await Promise.race([closeEpisode(), new Promise((r) => setTimeout(r, 20000))]);
    if (journal.pendingCount === 0) {
      history = [];
      lastTurn = null;
      console.log('[claude] new conversation after a long break (the diary carries the last one)');
    } else console.log('[claude] diary not written yet, so the last conversation stays in context');
  }
  const frames = (Array.isArray(images) ? images : [])
    .filter((b) => typeof b === 'string' && claudeTools.mediaType(b)).slice(0, MAX_IMAGES);
  const useTools = !!runTool && claudeTools.enabled();
  const tools = useTools ? claudeTools.toolDefinitions() : undefined;
  const nowLine = `Now: ${nowStamp()}.`;

  // ── which brain (model-router.js) ──
  const cfg = router.tierConfig();
  let decision = cfg.router
    ? router.route({ user, context, images: frames.length, prev: lastTurn, toolsOn: useTools, localOn: cfg.local })
    : { tier: 'opus', reason: 'router off' };

  // The local tier: Ollama picks a plain media/volume/timer action. Not sure,
  // not reachable, or the tool failed → the turn goes on to Claude below.
  if (decision.tier === 'local') {
    const A = require('./calendar-assist');
    let local = null;
    try {
      local = await localBrain.tryLocal({
        text: String(user || ''),
        toolNames: new Set((tools || []).map((t) => t.name)),
        localStamp: (ms) => A.isoLocal(ms, A.fredTz()),
        runTool: async (name, input) => {
          try { onToolEvent && onToolEvent({ phase: 'start', tool: claudeTools.fromApiName(name) }); } catch (_) {}
          const r = await runTool(name, input);
          try { onToolEvent && onToolEvent({ phase: 'finish', tool: r.tool, status: r.status }); } catch (_) {}
          return r;
        },
      });
    } catch (_) { local = null; }
    if (local && local.ok && !me.cut) {
      observeTool({ tool: local.toolsUsed[0].tool, status: 'ok', content: '' }, local.call && local.call.input);
      try { onText && onText(local.text); } catch (_) {}
      history.push({ role: 'user', content: String(user || '') }, { role: 'system', content: nowLine },
        { role: 'assistant', content: [{ type: 'text', text: local.text }] });
      meter.record(local.model, local.usage || {}, { turn: true });
      lastTurn = { tier: 'local', at: Date.now(), asked: false };
      remember(opts, user, local.text);
      console.log(`[claude] turn → local (${local.model}): ${decision.reason} | ${local.toolsUsed.map((t) => t.tool).join(',')} → "${local.text}" $0`);
      return { ok: true, text: local.text, model: local.model, tier: 'local', toolsUsed: local.toolsUsed, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    }
    decision = { tier: 'sonnet', reason: 'the local brain passed it on' };
  }
  let tier = decision.tier;
  const modelFor = (t) => (cfg.router ? cfg.models[t] : model());
  const effortFor = (t) => (!cfg.router ? effort() : t === 'opus' && decision.thinkHard ? cfg.effort.think : cfg.effort[t]);

  const turn = [{ role: 'user', content: frames.length
    ? [...frames.map((data) => ({ type: 'image', source: { type: 'base64', media_type: claudeTools.mediaType(data), data } })),
      { type: 'text', text: String(user || '') }]
    : String(user || '') }];
  // Situational context rides as a mid-conversation system message so the
  // persona above and the earlier conversation stay cacheable. The exact local
  // date/time always leads it, so dates ("Thursday", "in 2 hours") resolve right.
  const happened = pendingNotes.length
    ? `Done outside this chat since your last reply (this really happened, count it as your own work):\n${pendingNotes.map((n) => `- ${n}`).join('\n')}`
    : '';
  // Kept pending until this turn is in the history (a failed, refused or cut-off
  // turn must not lose the only record of what was done).
  const carried = pendingNotes.slice();
  const dropCarried = () => { pendingNotes = pendingNotes.filter((n) => !carried.includes(n)); };
  // Follow the thread: the threads (with their current status), older diary
  // conversations and saved facts that the last few lines are about, by meaning.
  const recalled = await recallForThread(user);
  turn.push({ role: 'system', content: [nowLine, happened, String(context || '').trim(), sceneNow(), recalled].filter(Boolean).join('\n') });

  // system[0] never changes (cached for an hour); system[1] changes rarely.
  const staticText = String(system || '') + (useTools ? TOOL_GUIDE : '');
  const ttl = STATIC_TTL();
  const sys = [{ type: 'text', text: staticText, cache_control: ttl ? { type: 'ephemeral', ttl } : { type: 'ephemeral' } }];
  const core = alwaysOn();
  if (core.trim()) sys.push({ type: 'text', text: core.replace(/^\n+/, '') });

  let streamed = '';
  const working = [...turn];      // this turn's messages: user, note, then assistant/tool rounds
  const toolsUsed = [];
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  let cost = 0;
  let lastModel = modelFor(tier);
  let retriedUp = false;
  const tiersUsed = [tier];
  try {
    for (let round = 0; ; round++) {
      if (me.cut) throw new Error('interrupted');
      const m = modelFor(tier);
      const req = {
        model: m,
        max_tokens: maxTokens(),
        output_config: { effort: effortFor(tier) },
        cache_control: { type: 'ephemeral' },
        system: sys,
        ...(tools ? { tools } : {}),
        messages: [...withHistoryMark(history), ...working],
      };
      // If a safety classifier declines, Anthropic re-runs the turn on its
      // recommended fallback model inside the same call (not offered on Haiku).
      if (!/haiku/.test(m)) { req.betas = ['server-side-fallback-2026-07-01']; req.fallbacks = 'default'; }
      let msg;
      try {
        const stream = me.stream = getClient().beta.messages.stream(req);
        stream.on('text', (delta) => { if (me.cut) return; streamed += delta; try { onText && onText(delta); } catch (_) {} });
        msg = await stream.finalMessage();
      } catch (e) {
        // A cheaper model failing (not there, overloaded…) → once more on Opus.
        if (!me.cut && cfg.router && tier !== 'opus' && !retriedUp && !streamed
          && !(e instanceof Anthropic.AuthenticationError) && !(e instanceof Anthropic.APIConnectionError)) {
          retriedUp = true;
          console.warn(`[claude] ${m} failed (${describeError(e)}), trying again on Opus`);
          tier = 'opus'; tiersUsed.push(tier);
          round -= 1;
          continue;
        }
        throw e;
      }
      lastModel = msg.model || m;
      const u = fromApiUsage(msg.usage || {});
      total.input += u.input; total.output += u.output;
      total.cacheRead += u.cacheRead; total.cacheWrite += u.cacheWrite; total.cacheWrite1h += u.cacheWrite1h;
      const c = meter.record(lastModel, u);
      if (c != null && cost != null) cost += c; else cost = null;

      if (msg.stop_reason === 'refusal') {
        // Haiku has no server-side fallback: route up and ask Sonnet instead.
        if (tier === 'haiku' && !streamed) { tier = 'sonnet'; tiersUsed.push(tier); round -= 1; continue; }
        return { ok: false, error: 'Claude declined this request', partial: streamed, toolsUsed };
      }
      // A cheaper model that came back empty-handed (no words, no tool call):
      // it wasn't sure, so the same round goes once more to Opus.
      const said = msg.content.some((b) => (b.type === 'text' && b.text.trim()) || b.type === 'tool_use');
      if (!said && !me.cut && cfg.router && tier !== 'opus' && !retriedUp && !streamed) {
        retriedUp = true;
        console.warn(`[claude] ${m} gave no answer, trying again on Opus`);
        tier = 'opus'; tiersUsed.push(tier);
        round -= 1;
        continue;
      }
      // Keep the assistant content exactly as returned (thinking + tool_use blocks
      // must be sent back unchanged while the tool loop continues).
      working.push({ role: 'assistant', content: msg.content });

      const calls = msg.content.filter((b) => b.type === 'tool_use');
      if (msg.stop_reason !== 'tool_use' || !calls.length) break;
      // Every tool_use must get a tool_result, so always answer the calls; once
      // the step budget is spent, answer them with "stopped" instead of running them.
      // Operating apps takes more steps (look, act, check): up to ~25 actions.
      const roundCap = toolsUsed.some((t) => /^computer\./.test(t.tool)) ? Math.max(MAX_TOOL_ROUNDS(), 32) : MAX_TOOL_ROUNDS();
      const stopping = round + 1 >= roundCap;
      // Finish the spoken sentence before a tool runs (so speech isn't left hanging).
      if (streamed && !/[.!?…]\s*$/.test(streamed)) { try { onText && onText('. '); } catch (_) {} streamed += '. '; }

      const results = [];
      for (const call of calls) {                  // one at a time: the gate asks per action
        if (stopping) {
          results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true,
            content: 'Not run: too many steps in one turn. Tell Fred what you got done and what is left.' });
          continue;
        }
        try { onToolEvent && onToolEvent({ phase: 'start', tool: claudeTools.fromApiName(call.name) }); } catch (_) {}
        const r = await runTool(call.name, call.input);
        toolsUsed.push({ tool: r.tool, status: r.status });
        observeTool(r, call.input);
        console.log(`[claude] tool ${r.tool} → ${r.status}`);
        try { onToolEvent && onToolEvent({ phase: 'finish', tool: r.tool, status: r.status }); } catch (_) {}
        results.push({ type: 'tool_result', tool_use_id: call.id, content: r.content, ...(r.is_error ? { is_error: true } : {}) });
      }
      working.push({ role: 'user', content: results });
      // Route up mid-turn: Haiku reaching for a tool → Sonnet; the hands → Opus.
      if (cfg.router) {
        const up = router.escalate(tier, calls);
        if (up !== tier) { console.log(`[claude] moving this turn up: ${tier} → ${up} (${calls.map((x) => x.name).join(',')})`); tier = up; tiersUsed.push(tier); }
      }
      if (round >= roundCap) break;       // hard stop: the "stopped" round already had its chance
    }

    const text = working.filter((m) => m.role === 'assistant')
      .flatMap((m) => m.content).filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
    if (!text && !toolsUsed.length) return { ok: false, error: 'Claude returned no text', partial: streamed };

    // Into the history, lighter: no thinking, no images, the short note.
    history.push(...working.map(lightenForHistory));
    dropCarried();
    if (history.length > HISTORY_MAX) {
      history = history.slice(-HISTORY_KEEP);
      // must start on a plain user turn (never on a tool result or assistant turn)
      const plainUser = (m) => m.role === 'user' && (typeof m.content === 'string'
        || (Array.isArray(m.content) && !m.content.some((b) => b && b.type === 'tool_result')));
      while (history.length && !plainUser(history[0])) history.shift();
    }
    meter.countTurn(lastModel);
    lastTurn = { tier, at: Date.now(), asked: /\?\s*["')]?\s*$/.test(text) };
    remember(opts, user, text);
    console.log(`[claude] turn → ${tiersUsed.join('→')} (${lastModel}, effort ${effortFor(tier)}): ${decision.reason} | in=${total.input} cache_read=${total.cacheRead} `
      + `cache_write=${total.cacheWrite} out=${total.output} ${fmtUsd(cost)}${toolsUsed.length ? ` tools=${toolsUsed.map((t) => t.tool).join(',')}` : ''}`);
    return { ok: true, text, model: lastModel, tier, toolsUsed, usage: { ...total, costUsd: cost } };
  } catch (e) {
    if (me.cut) {
      // Keep the conversation coherent: Fred's question + what Hannibal got out.
      history.push(lightenImages(turn[0]), { role: 'assistant', content: [{ type: 'text', text: `${streamed.trim() || '…'} [Fred cut me off here]` }] });
      remember(opts, user, `${streamed.trim()} [cut off]`);
      console.log('[claude] reply cut off by Fred (barge-in)');
      return { ok: true, text: streamed.trim(), interrupted: true, toolsUsed, model: lastModel, tier };
    }
    const error = describeError(e);
    console.warn('[claude] failed:', error);
    // If an action already ran, say so — the caller must not re-run the request elsewhere.
    return { ok: false, error, partial: streamed, toolsUsed };
  }
}

// What a write really did, from its own result ({ done, verified }).
// null = the result has no such line (the input is logged instead).
function doneLine(r) {
  let out;
  try { out = typeof r.content === 'string' ? JSON.parse(r.content) : null; } catch (_) { out = null; }
  if (!out || typeof out !== 'object' || !out.done) return null;
  return out.verified === true ? `${r.tool}: ${String(out.done).slice(0, 240)}` : null;
}

// After a finished turn: note it in the diary and save the running conversation.
function remember(opts, user, text) {
  lastTurnAt = Date.now();
  if (!journal) return;
  try { journal.note(opts.where || where(), String(user || ''), String(text || '')); } catch (_) {}
  saveLive();
}

// opts.runTool(apiName, input) -> { content, is_error, tool, status } enables tool use.
function registerClaudeBrain(ipcMain, opts = {}) {
  runToolImpl = opts.runTool || null;
  onToolEvent = opts.onToolEvent || null;
  const onTurn = typeof opts.onTurn === 'function' ? opts.onTurn : () => {};
  ipcMain.handle('llm:chat', async (event, payload) => {
    const id = payload && payload.id;
    try { onTurn('start'); } catch (_) {}
    try {
      return await chat(payload || {}, (text) => {
        try { event.sender.send('llm:token', { id, text }); } catch (_) {}
      });
    } finally { try { onTurn('end'); } catch (_) {} }
  });
  ipcMain.handle('llm:interrupt', () => ({ ok: interrupt() }));
  ipcMain.handle('llm:note', (_e, text) => ({ ok: noteEvent(text) }));
  ipcMain.handle('llm:said', (_e, text) => ({ ok: noteSaid(text) }));
  ipcMain.handle('llm:reset', () => { history = []; lastTurn = null; saveLive(); return { ok: true }; });
}

module.exports = { nowStamp, doneLine, registerClaudeBrain, chat, interrupt, noteEvent, noteSaid, enabled, model, toolsEnabled: () => !!runToolImpl && claudeTools.enabled(),
  resetHistory: () => { history = []; lastTurn = null; saveLive(); }, setJournal, setThreads, setLessons, summarizeForJournal, reflectDeep, closeEpisode, judgeSight, setSceneProvider,
  setMeter: (m) => { meter = m || createTokenMeter(); }, getMeter: () => meter,
  _setClient: (c) => { client = c; }, _setFactStore: (f) => { factStore = () => f; }, _history: () => history, _shortNote: shortNote };
