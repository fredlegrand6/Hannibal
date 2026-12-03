// ─────────────────────────────────────────────────────────────────────────
// LOCAL BRAIN: the simplest, low-risk commands on Ollama (GEX131), not Claude.
//
// Only what the model router sends here: play / pause / skip / back, volume
// up / down / set / mute, and simple timers. Nothing where quality matters
// (conversation, mail, briefs) ever comes here.
//
// The Ollama model (OLLAMA_MODEL_LOCAL, default qwen2.5:7b) only PICKS the
// action, as JSON, from a fixed list. The action is then checked against what
// Fred said (volume words → a volume action, and so on) and against the tools
// that really exist here (the server has no speakers when the Mac sleeps).
// Anything odd (Ollama down or slow, no clear action, a mismatch, the tool
// failing) returns null and the turn goes to Claude as usual. Hannibal answers
// with the same short lines the desk's instant commands use ("Volume up.").
// ─────────────────────────────────────────────────────────────────────────
'use strict';

// action → { tool (API name), say, domain }
const ACTIONS = {
  play:        { tool: 'spotify__play', say: 'Playing.', domain: 'media' },
  pause:       { tool: 'spotify__pause', say: 'Paused.', domain: 'media' },
  next:        { tool: 'spotify__next', say: 'Skipping.', domain: 'media' },
  previous:    { tool: 'spotify__prev', say: 'Going back.', domain: 'media' },
  volume_up:   { tool: 'mac__volumeUp', say: 'Volume up.', domain: 'volume' },
  volume_down: { tool: 'mac__volumeDown', say: 'Volume down.', domain: 'volume' },
  volume_set:  { tool: 'mac__volumeSet', say: null, domain: 'volume' },
  mute:        { tool: 'mac__volumeMute', say: 'Muted.', domain: 'volume' },
  unmute:      { tool: 'mac__volumeUnmute', say: 'Unmuted.', domain: 'volume' },
  timer:       { tool: 'reminders__add', say: null, domain: 'timer' },
};

const PROMPT = `You turn one spoken command into JSON. Reply with JSON only, no other text.
Allowed actions: play, pause, next, previous, volume_up, volume_down, volume_set, mute, unmute, timer, none.
Shape: {"action": "...", "level": 0-100 (volume_set only), "minutes": number (timer only), "label": "short label or empty" (timer only)}.
Use "none" if the command is anything else or you are not sure.`;

// Which family of actions the words themselves are about.
function domainOf(text) {
  const t = String(text || '').toLowerCase();
  if (/\btimer\b/.test(t)) return 'timer';
  if (/\b(volume|louder|quieter|softer|mute|unmute|sound|turn (it|the music) (up|down)|crank)\b/.test(t)) return 'volume';
  return 'media';
}
// The exact action the words ask for (the model's pick must be this one), or
// null when the words don't say it plainly (then Claude takes the turn).
function actionOf(text) {
  const t = String(text || '').toLowerCase();
  if (/\btimer\b/.test(t)) return 'timer';
  if (/\bunmute\b/.test(t)) return 'unmute';
  if (/\bmute\b/.test(t)) return 'mute';
  if (/\bvolume\b.*\d|\d.*(%|percent)/.test(t)) return 'volume_set';
  const up = /\b(up|louder|crank)\b/.test(t);
  const down = /\b(down|quieter|softer)\b/.test(t);
  if (up !== down && domainOf(t) === 'volume') return up ? 'volume_up' : 'volume_down';
  if (domainOf(t) === 'volume') return null;
  const asks = [
    /\b(pause|stop)\b/.test(t) && 'pause',
    /\b(skip|next)\b/.test(t) && 'next',
    /\b(back|previous|last)\b/.test(t) && 'previous',
  ].filter(Boolean);
  if (asks.length > 1) return null;
  if (asks.length === 1) return asks[0];
  if (/\b(play|resume|unpause)\b/.test(t)) return 'play';
  return null;
}
const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, ten: 10, fifteen: 15, twenty: 20, thirty: 30 };
// Minutes for a timer, straight from the words (the model's number must agree).
function minutesIn(text) {
  const t = String(text || '').toLowerCase();
  if (/half an? hour/.test(t)) return 30;
  const m = t.match(/(\d+|an?|one|two|three|four|five|ten|fifteen|twenty|thirty)( and a half)? ?(seconds?|secs?|minutes?|mins?|hours?|hrs?)/);
  if (!m) return null;
  let n = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : NUM[m[1]];
  if (m[2]) n += 0.5;
  if (/^h/.test(m[3])) return n * 60;
  if (/^s/.test(m[3])) return n / 60;
  return n;
}
const pad = (n) => String(n).padStart(2, '0');

async function askOllama({ text, ollamaUrl, model, timeoutMs, fetchImpl }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${String(ollamaUrl).replace(/\/+$/, '')}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctl.signal,
      body: JSON.stringify({ model, stream: false, format: 'json', keep_alive: '30m', options: { temperature: 0, num_predict: 80 },
        messages: [{ role: 'system', content: PROMPT }, { role: 'user', content: String(text).slice(0, 300) }] }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const raw = j && j.message && j.message.content;
    const out = JSON.parse(raw || '{}');
    return { out, usage: { input: j.prompt_eval_count || 0, output: j.eval_count || 0 } };
  } catch (_) { return null; } finally { clearTimeout(timer); }
}

// Returns { ok:true, text, toolsUsed, model, usage } or null (→ Claude).
// opts: text, runTool(apiName, input), toolNames (Set of API names available),
//       ollamaUrl, model, now() (Date ms) and localStamp(ms) → "YYYY-MM-DDTHH:MM" in Fred's zone.
async function tryLocal({ text, runTool, toolNames, ollamaUrl = process.env.OLLAMA_URL, model = process.env.OLLAMA_MODEL_LOCAL || 'qwen2.5:7b',
  timeoutMs = parseInt(process.env.HANNIBAL_LOCAL_TIMEOUT_MS || '6000', 10), fetchImpl = globalThis.fetch, now = () => Date.now(), localStamp = null } = {}) {
  if (!runTool || !ollamaUrl || !fetchImpl) return null;
  const got = await askOllama({ text, ollamaUrl, model, timeoutMs, fetchImpl });
  if (!got || !got.out || typeof got.out !== 'object') return null;
  const action = String(got.out.action || '').toLowerCase();
  const spec = ACTIONS[action];
  if (!spec) return null;                                   // "none" or anything else → Claude
  if (spec.domain !== domainOf(text)) return null;          // it picked something Fred didn't ask for
  if (action !== actionOf(text)) return null;               // e.g. "unmute" for "mute": no tool runs, Claude takes it
  if (toolNames && !toolNames.has(spec.tool)) return null;  // not available here (e.g. Mac asleep)

  let input = {};
  let say = spec.say;
  if (action === 'volume_set') {
    const fromWords = (String(text).match(/\b(\d{1,3})\b/) || [])[1];
    const level = Math.round(Number(got.out.level));
    if (!fromWords || !Number.isFinite(level) || level !== parseInt(fromWords, 10) || level < 0 || level > 100) return null;
    input = { level }; say = `Volume ${level}.`;
  }
  if (action === 'timer') {
    const mins = minutesIn(text);
    // Reminders run on whole minutes: seconds or "2 and a half minutes" go to Claude, never rounded.
    if (!mins || !Number.isInteger(mins)) return null;
    if (Number(got.out.minutes) !== mins) return null;     // the model must agree with his words
    if (!localStamp) return null;
    const label = String(got.out.label || '').replace(/[^\p{L}\p{N} '-]/gu, '').trim().slice(0, 40);
    const at = localStamp(now() + mins * 60000 + 30000);   // to the nearest minute
    input = { message: label ? `Timer: ${label}` : `Your ${mins} minute timer`, at };
    const human = mins >= 60 && mins % 60 === 0 ? `${mins / 60} hour` : `${mins} minute`;   // "10 minute timer set."
    say = label ? `${human} timer set for ${label}.` : `${human} timer set.`;
  }

  let r;
  try { r = await runTool(spec.tool, input); } catch (_) { return null; }
  if (!r || r.status !== 'ok' || r.is_error) return null;  // let Claude look at what went wrong
  return { ok: true, text: say, toolsUsed: [{ tool: r.tool || spec.tool.replace(/__/g, '.'), status: r.status }],
    model: `local:${model}`, usage: got.usage, call: { name: spec.tool, input } };
}

// "YYYY-MM-DDTHH:MM" on Fred's clock (for reminders.add).
function makeLocalStamp(partsIn, tz) {
  return (ms) => { const p = partsIn(ms, tz()); return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`; };
}

module.exports = { tryLocal, domainOf, actionOf, minutesIn, makeLocalStamp, ACTIONS };
