// ─────────────────────────────────────────────────────────────────────────
// MODEL ROUTER: which brain answers this turn.
//
// Hannibal used to run every turn on Opus. Most turns (small talk, mail,
// calendar, reminders, media and Mac commands) don't need it. The router
// picks a tier per turn, from Fred's words and where the conversation is:
//
//   local   Ollama on GEX131. ONLY a plain media / volume / timer command
//           (local-brain.js), nothing where quality matters. If it is not
//           sure, it hands the turn to Claude.
//   haiku   a very short, simple line: hello, thanks, ok, how are you.
//   sonnet  the default: conversation, mail, calendar, reminders, lookups.
//   opus    heavy work: reviews, Claude Code briefs, multi-step computer
//           control, brainstorms, plans, deep or personal conversations,
//           long asks, and ALWAYS when Fred says "think hard".
//
// When in doubt it routes UP, never down. A short reply to a question
// Hannibal just asked stays on (at least) the tier that asked it, and a
// follow-up right after an Opus turn stays on Opus. During a turn the brain
// can still move up (escalate): a Haiku turn that reaches for a tool goes to
// Sonnet, and anything that starts driving the Mac's hands goes to Opus.
//
// Models and effort per tier come from .env (see tierConfig). HANNIBAL_ROUTER=0
// switches routing off: every turn on CLAUDE_MODEL, exactly as before.
// Pure functions, no I/O.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const TIERS = ['local', 'haiku', 'sonnet', 'opus'];
const rank = (t) => TIERS.indexOf(t);
const higher = (a, b) => (rank(a) >= rank(b) ? a : b);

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

// Heavy work: reviews, briefs for Claude Code, plans and strategy, brainstorms,
// writing that matters, analysis, decisions.
const HEAVY = new RegExp([
  'review', 'brainstorm', 'claude code', 'brief (for|to)', 'write (a|the|me a) (brief|spec|plan|proposal|pitch)', '\\bspec\\b',
  'strateg', 'business plan', 'roadmap', 'architecture', 'pitch', 'investor', 'contract', 'proposal', 'negotiat',
  'pros and cons', 'analy[sz]', 'compare', 'evaluate', 'assess', 'explain (why|how)', 'step[- ]by[- ]step',
  'help me (think|decide|figure)', 'what do you think', 'what would you do', 'should i\\b', 'your (honest )?opinion', 'advice', 'advise',
  'idea for', 'ideas for', 'think about', 'figure out', 'plan (for|my|the|a)\\b', 'prepare (for|me)',
  'debug', 'refactor', '\\bcode\\b', 'prompt for',
  // Dutch / French / Spanish
  'wat vind je', 'wat denk je', 'moet ik', 'advies', 'strategie', 'plannen', 'brainstormen', 'beoordeel', 'analyseer',
  "qu'en penses", 'que penses-tu', 'conseil', 'stratégie', 'que piensas', 'qué piensas', 'consejo', 'estrategia',
].join('|'), 'i');

// Deep or personal: Fred's life, feelings, family, the past. These get the best brain.
// "How are you feeling?" / "do you feel cheaper?" is small talk about Hannibal, not Fred's feelings.
const ABOUT_HIM = /\b(how\s+)?((are|do|did|does)\s+)?(you|hannibal)\s+(feel|feeling)\b|^\s*feeling\s*[?.!]*\s*$/gi;
const DEEP = /\b(feel(ing|s)?|lonely|alone|sad|depress|anxious|scared|afraid|worried|grief|griev|miss (my|her|him|them)|my (wife|son|sons|kids|children|mother|father|mum|mom|dad|life|past)|meaning of|purpose|prison|suicide|died|death|regret|proud of|happiness|happy with my|relationship|trust)\b/i;

// Driving the Mac's hands step by step (multi-step computer control).
const COMPUTER = /\b(on (my|the) screen|click|double[- ]click|scroll|type (it|this|that|the)|fill (in|out)|in (chrome|safari|the browser|claude code|xcode|finder|the app)|log ?in to|go to .+ and|open .+ and (then )?(click|type|go|find|fill|press|send|paste))\b/i;

// Very short and simple: greetings, thanks, acknowledgements, how-are-yous.
const SMALL = /^(hi|hey|hello|hiya|yo|morning|good (morning|afternoon|evening|night)|goodnight|night|thanks?( you)?( so much| a lot)?|cheers|ta|ok(ay)?|cool|great|nice|perfect|awesome|lovely|good|fine|alright|all right|sure|got it|understood|no worries|no problem|haha+|lol|how are you( doing| today)?|how('?s| is) it going|what'?s up|you there|are you there|i'?m back|back|see you( later)?|bye|later|goedemorgen|goedenavond|welterusten|hoi|hallo|dank ?je( wel)?|bedankt|top|prima|oké|merci( beaucoup)?|bonjour|bonsoir|salut|ça va|gracias|buenos días|buenas|hola|vale)(,? (hannibal|mate|buddy|man))?[.!?]*$/i;

// Plain media / volume / timer commands: the only thing Ollama may take.
const LOCAL_MEDIA = /^(?:(?:hannibal|hey hannibal)[, ]+)?(?:(?:can you|could you|please|would you)\s+)?(?:(?:pause|stop|resume|play|unpause)(?: (?:the )?(?:music|song|track|spotify|it|playback))?|(?:skip|next)(?: (?:this )?(?:song|track|one))?|(?:go )?back (?:a|one) (?:song|track)|previous(?: (?:song|track))?|(?:play )?(?:the )?(?:next|previous|last) (?:song|track)|skip (?:this|that)(?: one)?|(?:turn|crank|bring) (?:it|the (?:music|volume|sound)) (?:up|down)(?: a (?:bit|little|lot|notch))?|(?:a (?:bit|little) )?(?:louder|quieter|softer)(?: please)?|(?:volume|sound) (?:up|down)(?: a (?:bit|little))?|(?:set |put |change )?(?:the )?volume (?:to |at )?\d{1,3}(?: ?%| percent)?|mute(?: (?:it|the (?:sound|music|volume)))?|unmute(?: (?:it|the (?:sound|music|volume)))?|(?:set |start )?(?:a |an )?timer (?:for |of )?(?:\d+|a|an|one|two|three|four|five|ten|fifteen|twenty|thirty|half an?)(?: and a half)? ?(?:seconds?|secs?|minutes?|mins?|hours?|hrs?)(?: for (?:the |my )?[\w ]{1,30})?|(?:\d+|a|one|five|ten|fifteen|twenty|thirty) ?(?:minutes?|mins?) timer)(?:,? please)?(?:,? (?:hannibal|thanks|thank you))?[.!?]*$/i;

const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;
const MIN = 60 * 1000;
const CARRY_MAX = 10 * MIN;   // how long a heavy/deep turn keeps its follow-ups on its tier

// prev: { tier, at, asked, originAt } about the last finished turn (asked = his reply ended with a
// question; originAt = when the turn that set this tier on its own words happened).
// Returns { tier, reason, thinkHard, carried } (carried = kept on prev's tier, not on its own words).
function route({ user = '', context = '', images = 0, prev = null, now = Date.now(), toolsOn = true, localOn = true } = {}) {
  const text = String(user || '').trim();
  const n = words(text);
  const recent = (ms) => prev && prev.at && now - prev.at <= ms;
  const unsureEars = /SPEECH-TO-TEXT: confidence (low|medium)|NOT sure: this may be misheard/i.test(String(context || ''));

  if (THINK_HARD.test(text)) return { tier: 'opus', reason: 'think hard', thinkHard: true };
  // The local tier: a plain media/volume/timer line, clearly heard, nothing else in it.
  if (localOn && toolsOn && !images && !unsureEars && n <= 14 && LOCAL_MEDIA.test(text)) {
    return { tier: 'local', reason: 'media/volume/timer command' };
  }
  if (HEAVY.test(text)) return { tier: 'opus', reason: 'heavy work (review/brief/plan/brainstorm/advice)' };
  if (COMPUTER.test(text)) return { tier: 'opus', reason: 'computer control' };
  if (DEEP.test(text.replace(ABOUT_HIM, ' '))) return { tier: 'opus', reason: 'deep or personal conversation' };
  if (n >= 35) return { tier: 'opus', reason: `long ask (${n} words)` };

  let tier = 'sonnet';
  let reason = 'default';
  if (!images && n <= 6 && SMALL.test(text)) { tier = 'haiku'; reason = 'small talk'; }

  // Route UP with the conversation: an answer to his question stays where the
  // question was asked; a quick follow-up after an Opus turn stays on Opus.
  // These carried turns don't renew themselves: once the turn that really needed
  // the tier (heavy, deep, "think hard") is more than 10 minutes back, a chain of
  // short replies drops to the default instead of staying on Opus forever.
  const origin = prev && (prev.originAt || prev.at);
  if (prev && prev.tier && prev.tier !== 'local' && origin && now - origin <= CARRY_MAX) {
    if (prev.asked && recent(5 * MIN) && rank(prev.tier) > rank(tier)) {
      return { tier: higher(prev.tier, 'sonnet'), reason: `answer to his question (${prev.tier})`, carried: true };
    }
    if (prev.tier === 'opus' && recent(3 * MIN) && n < 20) return { tier: 'opus', reason: 'follow-up in an Opus conversation', carried: true };
  }
  return { tier, reason };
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

module.exports = { route, escalate, tierConfig, TIERS, rank, higher, THINK_HARD, LOCAL_MEDIA, SMALL, HEAVY };
