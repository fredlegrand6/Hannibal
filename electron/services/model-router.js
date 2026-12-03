// ─────────────────────────────────────────────────────────────────────────
// MODEL ROUTER: which brain answers this turn.
//
// Decided FRESH on every turn, from Fred's own line only (never from how big
// the prompt is, and never from which model answered the turn before):
//
//   local   Ollama on GEX131. ONLY a plain media / volume / timer command
//           (local-brain.js). If it is not sure, it hands the turn to Claude.
//   haiku   small talk: greetings, how-are-you / how-do-you-feel, jokes,
//           thanks, "stop", short yes / no / go-ahead confirmations.
//   sonnet  the default: normal questions and single tool jobs (mail triage,
//           calendar, reminders, notes, usage, lookups).
//   opus    heavy work only: multi-step computer control, reviewing code or
//           PRs, long drafting (briefs, specs, proposals, plans), brainstorms,
//           and ALWAYS when Fred says "think hard".
//
// During a turn the brain can still move up: a Haiku turn that reaches for a
// tool goes to Sonnet, anything that starts driving the Mac's hands goes to
// Opus (escalate), and a cheaper model that fails or refuses is asked again
// one tier up (claude-brain.js).
//
// Models and effort per tier come from .env (see tierConfig). HANNIBAL_ROUTER=0
// switches routing off: every turn on CLAUDE_MODEL, exactly as before.
// Pure functions, no I/O.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const TIERS = ['local', 'haiku', 'sonnet', 'opus'];
const rank = (t) => TIERS.indexOf(t);
const higher = (a, b) => (rank(a) >= rank(b) ? a : b);
const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

const on = (v, dflt) => (v == null || v === '' ? dflt : !/^(0|false|off|no)$/i.test(String(v)));

function tierConfig(env = process.env) {
  const opus = env.CLAUDE_MODEL_OPUS || env.CLAUDE_MODEL || 'claude-opus-5-5';
  const base = env.CLAUDE_EFFORT || 'low';
  return {
    router: on(env.HANNIBAL_ROUTER, true),
    local: on(env.HANNIBAL_LOCAL, true),
    models: {
      haiku: env.CLAUDE_MODEL_HAIKU || 'claude-haiku-5-5',
      sonnet: env.CLAUDE_MODEL_SONNET || 'claude-sonnet-5-5',
      opus,
    },
    effort: {
      haiku: env.CLAUDE_EFFORT_HAIKU || 'low',
      sonnet: env.CLAUDE_EFFORT_SONNET || 'low',
      opus: env.CLAUDE_EFFORT_OPUS || base,
      think: env.CLAUDE_EFFORT_THINK || 'high',     // "think hard" turns
    },
  };
}

// ── what Fred's words say ──
// "think hard" and friends, in his four languages: always Opus, more effort.
const THINK_HARD = /\b(think (really |very )?(hard|deep(ly)?|carefully|it through|this through)|take your time|deep ?dive|go deep|use (the )?(opus|big|best|smartest) (model|brain)|use opus|denk (goed|diep|even goed) na|goed nadenken|réfléchis bien|reflechis bien|réfléchis-y|piensa bien|piénsalo bien)\b/i;

// Heavy work, and only that: reviewing code or PRs, Claude Code briefs, long
// drafting, brainstorms.
const HEAVY = new RegExp([
  // reviewing code / PRs, debugging, Claude Code work
  '\\b(review|check|go through|look over)\\b.{0,40}\\b(code|pr|prs|pull request|diff|commit|branch|repo)\\b',
  '\\bcode review\\b', '\\b(debug|refactor)\\b', 'claude code', '\\bprompt for\\b',
  // long drafting
  '\\b(write|draft|prepare|put together)\\b.{0,25}\\b(brief|spec|specification|proposal|pitch|plan|business plan|contract|report|article|essay|deck|presentation|strategy|roadmap|memo)\\b',
  // brainstorms
  'brainstorm',
  // Dutch / French / Spanish
  'brainstormen', 'schrijf (een|het) (plan|voorstel|brief|spec)', 'r[ée]dige', 'lluvia de ideas',
].join('|'), 'i');

// Driving the Mac's hands step by step (multi-step computer control).
const COMPUTER = /\b(on (my|the) (other )?screen|click|double[- ]click|scroll|type (it|this|that|the)|fill (in|out)|in (chrome|safari|the browser|claude code|xcode|finder|the app)|log ?in to|go to .+ and|open .+ and (then )?(click|type|go|find|fill|press|send|paste)|on (the|my) (left|right|other|second|odyssey) (screen|display|monitor))\b/i;

// Small talk, said in short pieces: every piece of the line must be one of these.
// "thank you, let me stop you there" = two small pieces → Haiku.
const SMALL_PIECE = new RegExp('^(' + [
  // greetings and goodbyes
  'hi', 'hey', 'hello', 'hiya', 'yo', '(good )?morning', 'good (afternoon|evening|night)', 'goodnight', 'night', 'bye', 'later',
  'see you( later| tomorrow)?', "i'?m back", 'back', 'you there', 'are you there',
  // how are you / how do you feel (about Hannibal himself)
  "how are you( doing| today| feeling)?", 'how do you feel( today| now)?', 'how are things', "how'?s it going", "what'?s up", 'feeling\\??',
  'are you (ok|okay|alright|good|well)', 'do you feel (good|ok|okay|cheaper|better|different)',
  // jokes
  'tell me (a|another) joke', '(another|one more)( one| joke)?', 'make me laugh', 'say something funny', 'haha+', 'lol', 'that was funny',
  // thanks and acknowledgements
  'thanks?( you)?( so much| a lot| hannibal| mate)?', 'cheers', 'ta', 'ok(ay)?', 'cool', 'great', 'nice', 'perfect', 'awesome', 'lovely',
  'good', 'fine', 'alright', 'all right', 'got it', 'understood', 'no worries', 'no problem', 'fair enough', 'brilliant', 'good job', 'well done',
  // stop
  'i mean', 'well', 'so', 'oh', 'ah',
  'stop', 'stop( it| talking| there)?', '(let me|i(\\x27|’)?ll) stop you( there)?', "that'?s (enough|all|it|fine)", 'never ?mind', 'forget it', 'enough', 'quiet', 'hold on', 'wait',
  // short yes / no / go ahead
  'yes', 'yeah', 'yep', 'yup', 'sure', 'no', 'nope', 'nah', 'not now', 'maybe later', 'please', 'yes please', 'no thanks?( you)?',
  'please do', 'do it', 'go ahead', 'go on', 'go for it', 'sounds good', "let'?s do (it|that)", 'that works', 'correct', 'exactly', 'right',
  // Dutch / French / Spanish
  'hoi', 'hallo', 'goedemorgen', 'goedenavond', 'welterusten', 'dank ?je( wel)?', 'bedankt', 'top', 'prima', 'oké', 'ja', 'nee', 'graag', 'doe maar', 'hoe gaat het',
  'bonjour', 'bonsoir', 'salut', 'merci( beaucoup)?', 'ça va', 'oui', 'non', "d'accord",
  'hola', 'gracias', 'buenos días', 'buenas', 'vale', 'sí', 'si',
].join('|') + ")(,? (hannibal|mate|buddy|man|fred))?$", 'i');
// One line of small talk: up to 12 words, split on punctuation and "and"/"but".
function isSmallTalk(text) {
  const t = String(text || '').trim().replace(/^(hannibal|hey hannibal|ok hannibal)[,!.]?\s+/i, '');
  if (!t || words(t) > 12) return false;
  const pieces = t.toLowerCase().split(/\s*(?:[,.!?;:]+|\s-\s|\band\b|\bbut\b)\s*/).map((x) => x.trim()).filter(Boolean);
  return pieces.length > 0 && pieces.every((x) => SMALL_PIECE.test(x));
}

// Plain media / volume / timer commands: the only thing Ollama may take.
const LOCAL_MEDIA = /^(?:(?:hannibal|hey hannibal)[, ]+)?(?:(?:can you|could you|please|would you)\s+)?(?:(?:pause|resume|play|unpause)(?: (?:the )?(?:music|song|track|spotify|it|playback))?|stop (?:the )?(?:music|song|track|spotify|playback)|(?:skip|next)(?: (?:this )?(?:song|track|one))?|(?:go )?back (?:a|one) (?:song|track)|previous(?: (?:song|track))?|(?:play )?(?:the )?(?:next|previous|last) (?:song|track)|skip (?:this|that)(?: one)?|(?:turn|crank|bring) (?:it|the (?:music|volume|sound)) (?:up|down)(?: a (?:bit|little|lot|notch))?|(?:a (?:bit|little) )?(?:louder|quieter|softer)(?: please)?|(?:volume|sound) (?:up|down)(?: a (?:bit|little))?|(?:set |put |change )?(?:the )?volume (?:to |at )?\d{1,3}(?: ?%| percent)?|mute(?: (?:it|the (?:sound|music|volume)))?|unmute(?: (?:it|the (?:sound|music|volume)))?|(?:set |start )?(?:a |an )?timer (?:for |of )?(?:\d+|a|an|one|two|three|four|five|ten|fifteen|twenty|thirty|half an?)(?: and a half)? ?(?:seconds?|secs?|minutes?|mins?|hours?|hrs?)(?: for (?:the |my )?[\w ]{1,30})?|(?:\d+|a|one|five|ten|fifteen|twenty|thirty) ?(?:minutes?|mins?) timer)(?:,? please)?(?:,? (?:hannibal|thanks|thank you))?[.!?]*$/i;

// Returns { tier, reason, thinkHard }. Decided from this line alone ("prev" is
// accepted for older callers and ignored on purpose).
function route({ user = '', context = '', images = 0, toolsOn = true, localOn = true } = {}) {
  const text = String(user || '').trim();
  const n = words(text);
  const unsureEars = /SPEECH-TO-TEXT: confidence (low|medium)|NOT sure: this may be misheard/i.test(String(context || ''));

  if (THINK_HARD.test(text)) return { tier: 'opus', reason: 'think hard', thinkHard: true };
  // The local tier: a plain media/volume/timer line, clearly heard, nothing else in it.
  if (localOn && toolsOn && !images && !unsureEars && n <= 14 && LOCAL_MEDIA.test(text)) {
    return { tier: 'local', reason: 'media/volume/timer command' };
  }
  if (COMPUTER.test(text)) return { tier: 'opus', reason: 'computer control' };
  if (HEAVY.test(text)) return { tier: 'opus', reason: 'heavy work (code/PR review, long drafting, brainstorm)' };
  if (!images && isSmallTalk(text)) return { tier: 'haiku', reason: 'small talk / short confirmation' };
  return { tier: 'sonnet', reason: images ? 'default (with an image)' : 'default' };
}

// During a turn: the tool calls Claude just made can move the turn up.
// Returns the new tier (or the same one).
function escalate(tier, calls = []) {
  const names = calls.map((c) => String((c && c.name) || ''));
  if (!names.length) return tier;
  const hands = names.some((nm) => /^computer__/.test(nm) && nm !== 'computer__screen');
  if (hands && rank(tier) < rank('opus')) return 'opus';
  if (tier === 'haiku') return 'sonnet';
  return tier;
}

module.exports = { route, escalate, tierConfig, TIERS, rank, higher, THINK_HARD, LOCAL_MEDIA, HEAVY, COMPUTER, isSmallTalk };
