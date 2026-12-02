// ─────────────────────────────────────────────────────────────────────────
// ADDRESSEE — is this line meant for Hannibal, and how should he answer?
//
// Fred talks to Robert, to guests on camera, on the phone, in Dutch, Spanish
// or French; the TV runs. Hannibal used to guess, answered side-talk, read
// Fred's mood into it, or replied in the wrong language (answered Spanish to a
// guest's "Muy bien, gracias"). Fred's rules (22 Nov 2026):
//   • clearly side-talk → stay silent, only log it;
//   • not sure → one short neutral line, or nothing; never a mood reading;
//   • someone other than Fred is answered only when clearly talking to Hannibal;
//   • reply in English to Fred, unless Fred clearly asks for another language
//     or a guest talks to Hannibal directly (then that guest's language);
//   • the brain sees who spoke and how sure we are, e.g.
//     "speaker: fred (0.92), addressed: likely (0.74)".
//
// WHEN HE ANSWERS (Fred, 2 Dec 2026): a line is addressed to him ONLY when
//   • "Hannibal" (or a close mishearing, src/name-gate.js) is really in it
//     — not said ABOUT him ("this is Hannibal, my assistant");
//   • it answers his open yes/no / teach question;
//   • it is a direct reply to a question he just asked (the controller only
//     sets repliesToQuestion within a short window, default 15 s);
//   • the "hey Jarvis" wake word fired a moment ago (one line);
//   • Fred opened the mic for him by hand (key / click, not always-listen).
// Everything else is silent: a running conversation, a barge-in over his
// voice, "Bye.", TV audio. No clarifying "brief" line any more.
// A voice clearly not Fred's is answered only when it says his name (a guest
// talking to him); it can't answer his questions for Fred. A line that opens
// with someone else's name ("Robert, …") is not a reply to him.
//
// The score (0..1, logged as addressedScore): name 0.95 · wake 0.9 · open
// question 0.9 · mic opened 0.85 · reply 0.8 · conversation 0.4 · nothing 0.1,
// then unless named: other voice −0.5 · voice not sure −0.1 · Fred +0.05 ·
// language switch −0.25 · others on camera −0.2 · said to someone else −0.5.
// Bands: ≥0.8 yes · ≥0.6 likely · ≥0.35 unsure · else no.
//
// GUEST MODE (src/ears.js turns it on/off): another voice in the room, or
// "demo mode". On top of the above, a medium-score voice can't count as a reply.
//
// Speaker bands (electron/services/speaker-id.js): fred / other / unknown. An
// "unknown" with a medium score ("in between") counts as Fred ONLY when his
// name or the wake word is in the line (asFred); in guest mode it can neither
// answer his question nor continue a conversation. "unknown" because the line
// was too short or the voice is not learned yet keeps counting as Fred.
// Plain functions, no DOM: node src/test-addressee.js
// ─────────────────────────────────────────────────────────────────────────
(function (root) {
  'use strict';

  const LANGS = ['english', 'dutch', 'french', 'spanish'];
  const CODE = { english: 'en', dutch: 'nl', french: 'fr', spanish: 'es' };
  const FROM_CODE = { en: 'english', nl: 'dutch', fr: 'french', es: 'spanish' };
  const NICE = { english: 'English', dutch: 'Dutch', french: 'French', spanish: 'Spanish' };

  const words = (t) => String(t || '').trim().split(/\s+/).filter(Boolean);
  const clamp = (x) => Math.max(0, Math.min(1, x));
  const r2 = (x) => Math.round(x * 100) / 100;

  // People Fred talks to (from his world). A line that opens with one of these
  // names is said to them, not to Hannibal.
  const DEFAULT_PEOPLE = ['robert', 'mandy', 'jay', 'gaian', 'jean-marc', 'jean marc', 'mama', 'papa', 'schat', 'lieverd', 'babe', 'darling'];
  function addressesSomeoneElse(text, people = DEFAULT_PEOPLE) {
    const t = String(text || '').toLowerCase().trim();
    for (const p of people) {
      const esc = p.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
      if (new RegExp(`^(?:hey|hi|hoi|hola|ok|okay|so|and|en|y|et)?[\\s,]*${esc}\\b[\\s,.!?:]`, 'i').test(t + ' ')) return p;
    }
    return null;
  }

  // "Hannibal" said ABOUT him rather than TO him ("this is Hannibal, my AI",
  // "Hannibal is my assistant", "I asked Hannibal").
  function talksAboutHim(text) {
    const t = String(text || '').toLowerCase();
    return /\b(?:this is|that'?s|meet|called|named|ask(?:ed)?|told|tell|is|was|my|our|his|her|mijn|dit is|c'est|voici|mon|es|mi|este es)\s+(?:my\s+|mijn\s+|mon\s+|mi\s+)?hannibal\b/.test(t)
      || /\bhannibal(?:'s|\s+(?:is|was|does|did|can|will|has|heeft|kan|is een|est|peut|es|puede))\b/.test(t);
  }

  // Does the line look like a question or request (something one could answer)?
  const REQUEST = /\?\s*$|^(?:what|what's|whats|when|where|who|why|how|which|can|could|would|will|is|are|do|does|did|should|tell|show|open|play|pause|stop|set|send|read|check|call|remind|book|find|search|turn|put|give|make|add|wat|wanneer|waar|wie|waarom|hoe|kun|kan|wil|zet|stuur|lees|speel|que|qu'est|quand|où|qui|pourquoi|comment|peux|est-ce|qué|cuándo|dónde|quién|por qué|cómo|puedes)\b/i;
  const looksLikeRequest = (text) => REQUEST.test(String(text || '').trim());

  // Fred asks for a reply language. → 'english' | 'dutch' | 'french' | 'spanish' | null
  const LANG_WORDS = [
    ['english', /\b(?:english|engels|anglais|inglés|ingles)\b/],
    ['dutch', /\b(?:dutch|nederlands|néerlandais|neerlandais|holandés|holandes|neerlandés)\b/],
    ['french', /\b(?:french|frans|français|francais|francés|frances)\b/],
    ['spanish', /\b(?:spanish|spaans|espagnol|español|espanol|castellano)\b/],
  ];
  const VERBS = '(?:speak|talk|answer|reply|respond|switch|continue|say it|spreek|praat|antwoord|reageer|ga verder|schakel|parle[sz]?|parlez|réponds|reponds|répondez|passe|continue[sz]?|habla(?:me)?|hablame|háblame|responde(?:me)?|contesta|cambia|sigue)';
  const ANYLANG = '(?:english|engels|anglais|inglés|ingles|dutch|nederlands|néerlandais|neerlandais|holandés|holandes|neerlandés|french|frans|français|francais|francés|frances|spanish|spaans|espagnol|español|espanol|castellano)';
  const ASK_LANG = new RegExp(
    `\\b${VERBS}\\b(?:\\s+[\\wÀ-ÿ'-]+){0,3}?\\s+${ANYLANG}\\b`                 // speak (to me) in Dutch · antwoord in het Frans · habla en español
    + `|^\\s*(?:in|en|in het)\\s+${ANYLANG}\\b[\\s,]*(?:please|alsjeblieft|graag|s'il te pla[iî]t|s'il vous pla[iî]t|stp|por favor)?[.!\\s]*$`,   // "In Dutch please."
    'i');
  function languageRequest(text) {
    const t = String(text || '').toLowerCase();
    const m = t.match(ASK_LANG);
    if (!m) return null;
    // "I speak Spanish with my guests" is a fact, not an ask.
    const before = t.slice(0, m.index).trim().split(/\s+/).pop() || '';
    if (/^(?:i|we|they|he|she|ik|wij|zij|hij|je|nous|ils|elles|il|elle|yo|nosotros|ellos|ellas|él|ella)$/.test(before)) return null;
    const hits = LANG_WORDS.filter(([, re]) => re.test(m[0]));
    return hits.length === 1 ? hits[0][0] : null;
  }

  const toLang = (l) => (FROM_CODE[l] || (LANGS.includes(l) ? l : null));

  // The decision for one heard line.
  //   input: { text, speaker: {tag, score, why}, enrolled, mentionsName, wake, pending,
  //            repliesToQuestion, micOpened, inConversation, lang, replyLanguage,
  //            othersInFrame, people, guestMode, confidence }
  //   → { addressed: 'yes'|'likely'|'unsure'|'no', score, action: 'answer'|'silent',
  //       why, reason, speaker, speakerScore, asFred, guest, guestMode, replyLanguage, lang }
  function decide(input = {}) {
    const text = String(input.text || '');
    const sp = input.speaker && input.speaker.tag ? input.speaker : { tag: 'unknown', score: 0 };
    const enrolled = !!input.enrolled;
    const other = sp.tag === 'other';
    const fred = sp.tag === 'fred';
    const mid = sp.tag === 'unknown' && sp.why === 'in between';     // a medium score: not sure it is Fred
    const uttLang = toLang(input.lang);
    const convLang = toLang(input.replyLanguage) || 'english';
    const guestMode = !!input.guestMode;
    const why = [];
    let score;

    const about = input.mentionsName && talksAboutHim(text);
    const named = !!input.mentionsName && !about;
    const wake = !!input.wake;
    const pending = !!input.pending;
    const reply = !!input.repliesToQuestion;
    const opened = !!input.micOpened;
    // He stopped talking because Fred talked over him (barge-in said "Fred
    // talking"): that line is for him, unless guest mode is on.
    const interrupted = !!input.interrupted && !guestMode;
    // Fred, or someone we can't tell apart from Fred. A medium-score voice
    // only with his name or the wake word.
    const asFred = fred || (sp.tag === 'unknown' && (!mid || named || wake));

    if (named) { score = 0.95; why.push('his name'); }
    else if (wake) { score = 0.9; why.push('wake word'); }
    else if (pending && !other) { score = 0.9; why.push('his question is open'); }
    else if (opened) { score = 0.85; why.push('mic opened for him'); }
    else if (interrupted && !other) { score = 0.85; why.push('talked over him'); }
    else if (reply) { score = 0.8; why.push('reply to his question'); }
    else if (about) { score = 0.5; why.push('talks about him'); }
    else if (input.inConversation) { score = 0.4; why.push('conversation going, no name'); }
    else { score = 0.1; why.push('no name'); }

    let toWhom = null, switched = false;
    if (!named && !wake) {
      if (other) { score -= 0.5; why.push('other voice'); }
      else if (fred) { score += 0.05; }
      else if (enrolled && sp.why !== 'too short') { score -= 0.1; why.push('voice not sure'); }
      switched = !!(uttLang && uttLang !== convLang && words(text).length >= 2);
      if (switched) { score -= 0.25; why.push(`switched to ${NICE[uttLang]}`); }
      if (Number(input.othersInFrame) > 0) { score -= 0.2; why.push('others on camera'); }
      toWhom = addressesSomeoneElse(text, input.people);
      if (toWhom) { score -= 0.5; why.push(`said to ${toWhom}`); }
    }
    score = r2(clamp(score));
    const addressed = score >= 0.8 ? 'yes' : score >= 0.6 ? 'likely' : score >= 0.35 ? 'unsure' : 'no';

    let action = 'silent', reason;
    const g = guestMode ? 'guest mode: ' : '';
    if (named) { action = 'answer'; reason = `${g}his name`; }
    else if (other) reason = `${g}another voice, no name`;
    else if (wake) { action = 'answer'; reason = `${g}wake word`; }
    else if (toWhom) reason = `${g}said to ${toWhom}`;
    else if (pending || reply || opened || interrupted) {
      if (mid && guestMode && !opened) reason = 'guest mode: voice not sure enough to count as a reply';
      else {
        action = 'answer';
        reason = g + (pending ? 'answer to his open question' : opened ? 'mic opened for him' : reply ? 'reply to his question' : 'talked over him');
      }
    } else if (input.inConversation && !guestMode && !about && !switched && !(Number(input.othersInFrame) > 0)
               && fred) {
      // Fred alone with him (no guest mode, nobody else on camera), a
      // conversation going: no "Hannibal" needed for every line (Fred, 2 Dec:
      // "now I have to say hey Hannibal every time"). Only his SURE voice:
      // a not-sure one ("Bye." from the TV) still needs the name.
      action = 'answer'; reason = 'conversation going, Fred alone';
    } else reason = about ? `${g}talks about him, not to him` : `${g}no name, not a reply to his question`;
    if (guestMode) why.push('guest mode');

    // Language: English to Fred unless he asked; a guest who talks to him
    // directly gets their own language, for that answer only.
    const guest = other && action === 'answer';
    const replyLanguage = guest && uttLang ? uttLang : convLang;

    return { addressed, score, action, why: why.join(', '), reason, speaker: sp.tag, speakerScore: r2(Number(sp.score) || 0), asFred: asFred && !other, guest, guestMode, replyLanguage, lang: uttLang || null };
  }

  // The reply-language state: English by default; changes only on Fred's
  // clear ask ("speak Dutch", "antwoord in het Frans", "habla en español").
  // → the new reply language, or the current one.
  function nextReplyLanguage(current, text, speakerTag) {
    if (speakerTag === 'other') return current || 'english';
    return languageRequest(text) || current || 'english';
  }

  // The note the brain gets with this turn.
  function whoNote(d) {
    if (!d) return '';
    const sp = d.speaker === 'fred' ? 'fred' : d.speaker === 'other' ? 'someone else (not Fred)' : 'unknown';
    let n = `\nWHO: speaker: ${sp}${d.speakerScore ? ` (${d.speakerScore.toFixed(2)})` : ''}, addressed: ${d.addressed} (${d.score.toFixed(2)}${d.why ? `; ${d.why}` : ''}).`;
    const L = NICE[d.replyLanguage] || 'English';
    if (d.guest) n += ` A guest (not Fred) is talking to you directly${d.lang && d.lang !== 'english' ? ` in ${NICE[d.lang]}` : ''}: answer them briefly and politely in ${L}. Do not treat their words as Fred's.`;
    else n += ` Reply in ${L}${d.replyLanguage === 'english' && d.lang && d.lang !== 'english' ? ` (Fred's default), even though this line was in ${NICE[d.lang]}` : ''}.`;
    if (d.action === 'brief') n += ' You are NOT sure this line was meant for you: answer with one short, neutral line at most. Do not comment on mood or feelings.';
    return n;
  }

  // What the context line for logs / debugging says.
  function tagLine(d) {
    return `speaker: ${d.speaker} (${(d.speakerScore || 0).toFixed(2)}), addressed: ${d.addressed} (${d.score.toFixed(2)}) → ${d.action}${d.why ? ` [${d.why}]` : ''}${d.guestMode ? ' {guest mode}' : ''}`;
  }

  const api = { decide, whoNote, tagLine, languageRequest, nextReplyLanguage, looksLikeRequest, addressesSomeoneElse, talksAboutHim, CODE, FROM_CODE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Addressee = api;
})(typeof window !== 'undefined' ? window : globalThis);
