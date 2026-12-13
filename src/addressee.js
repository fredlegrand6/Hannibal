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
  const num = (x, d) => (x != null && x !== '' && Number.isFinite(Number(x)) ? Number(x) : d);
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

  // ── Voice bands ──
  const VOICE_LOW = 0.2;
  const VOICE_FRED = 0.45;
  const VOICE_CONV = 0.32;  // in-between + alone on camera: a conversation line counts from here (TV reached 0.30 on 10 Dec)
  // → 'fred' | 'other' | 'mid' | 'low' | 'unmeasured' (+ the similarity, if any)
  function voiceBand(sp, { low = VOICE_LOW, fred = VOICE_FRED, enrolled = true } = {}) {
    const sim = sp && sp.sim != null && Number.isFinite(Number(sp.sim)) ? Number(sp.sim) : null;
    if (!sp || sp.tag === 'fred') return { band: sp && sp.tag === 'fred' ? 'fred' : 'unmeasured', sim };
    if (sp.tag === 'other') return { band: 'other', sim };
    if (!enrolled) return { band: 'unmeasured', sim };
    if (sim == null) return { band: sp.why === 'in between' ? 'mid' : 'unmeasured', sim };
    if (sim >= fred) return { band: 'fred', sim };
    if (sim < low) return { band: 'low', sim };
    return { band: 'mid', sim };
  }
  // A short answer that fits a question he asked: "Yes, send it.", "No.",
  // "John.", "The second one.", "Tomorrow at ten." Not a new command
  // ("Delete the appointment with John") and not a long sentence.
  const YESNO_START = /^(?:yes|yeah|yep|yup|ya|no|nope|nah|ok|okay|sure|right|correct|exactly|fine|great|perfect|please|ja|jawel|jazeker|nee|neen|prima|goed|oké|oui|non|d'accord|si|sí|vale|claro|do it|go ahead|go|that one|this one|the (?:first|second|third|last|other) one|both|neither|none|either)\b/i;
  const COMMAND_START = /^(?:(?:please|can you|could you|will you|would you|now|and|also|then)\s+)*(?:send|delete|remove|book|cancel|move|reschedule|call|ring|text|message|mail|e-?mail|forward|reply|pay|buy|order|post|publish|share|create|add|set|change|update|turn|switch|open|close|play|start|launch|run|write|draft|schedule|remind|read|check|find|search|show|tell|give|make|put|go to|stuur|verwijder|boek|annuleer|verplaats|bel|zet|maak|open|speel|lees|envoie|supprime|annule|réserve|déplace|appelle|mets|manda|envía|borra|cancela|reserva|mueve|llama|pon)\b/i;
  const SHORT_ANSWER_WORDS = 6;
  // Only a plain yes / no ("Yes.", "Yes, Hannibal.", "No, thanks."), not a choice or a name.
  const YESNO_ONLY = /^(?:yes|yeah|yep|yup|ya|no|nope|nah|ok|okay|sure|correct|ja|jawel|jazeker|nee|neen|oké|oui|non|si|sí|vale|do it|go ahead)\b[\s,.!]*(?:(?:hannibal|please|thanks|thank you|do it|go ahead|graag|alsjeblieft|merci|s'il te pla[iî]t)[\s,.!]*)*$/i;
  function shortAnswer(text) {
    const t = String(text || '').trim().replace(/^[\s.,!?…"'-]+/, '').replace(/^(?:uh|um|uhm|eh|ehm|oh|ah|well|so)[\s,.]+/i, '');
    const n = words(t).length;
    if (!n || n > SHORT_ANSWER_WORDS) return false;
    if (YESNO_START.test(t)) return true;        // "Yes, send it" is a yes to his question
    if (COMMAND_START.test(t)) return false;     // "Delete it now" is a new command
    if (/\?\s*$/.test(t)) return false;           // a question back is not an answer
    return n <= 4;                               // a name, a time, a choice
  }
  // ── Mouth (10 Dec, "recognise me by sight"): the face finder measures how far
  // the main face's mouth is open (share of face height), ~6 times a second.
  // While the words came in: a spread ≥ MOUTH_MOVING = talking, under
  // MOUTH_STILL = still the whole time (the TV talking, not him), else / too
  // few frames = can't say. samples: [[atMs, open], ...] → { moving, frames, range }
  const MOUTH_MOVING = 0.035, MOUTH_STILL = 0.015, MOUTH_MIN_FRAMES = 4;
  function mouthWindow(samples, t0, t1, { moving = MOUTH_MOVING, still = MOUTH_STILL, minFrames = MOUTH_MIN_FRAMES } = {}) {
    const xs = (samples || []).filter((x) => x && x[0] >= t0 && x[0] <= t1 && Number.isFinite(Number(x[1]))).map((x) => Number(x[1]));
    if (xs.length < minFrames) return { moving: null, frames: xs.length, range: null };
    const range = Math.max(...xs) - Math.min(...xs);
    const r = Math.round(range * 1000) / 1000;
    return { moving: range >= moving ? true : range < still ? false : null, frames: xs.length, range: r };
  }
  // END OF HIS SENTENCE BY SIGHT (10 Dec 07:34): with the TV on, the voice
  // detector hears speech all the time, so a turn only ended when the TV paused
  // (clips of 6-16 s, Fred waited 5-13 s). When the camera sees only Fred, his
  // mouth moved during the turn and has been still for stillMs since → he is
  // done. → { ended, why }
  function mouthEnd(samples, { speechStart, now = Date.now(), stillMs = 1000, moveThr = 0.025, stillThr = 0.012, minFrames = 4, maxLagMs = 900 } = {}) {
    const xs = (samples || []).filter((x) => x && Number.isFinite(Number(x[0])) && Number.isFinite(Number(x[1])) && x[0] >= speechStart);
    if (!xs.length) return { ended: false, why: 'no frames' };
    const tEnd = Math.max(...xs.map((x) => Number(x[0])));
    if (now - tEnd > maxLagMs) return { ended: false, why: 'camera frames late' };
    const before = xs.filter((x) => x[0] < tEnd - stillMs).map((x) => Number(x[1]));
    const tail = xs.filter((x) => x[0] >= tEnd - stillMs).map((x) => Number(x[1]));
    if (before.length < 2 || tail.length < minFrames) return { ended: false, why: 'too few frames' };
    const moved = Math.max(...before) - Math.min(...before);
    const still = Math.max(...tail) - Math.min(...tail);
    if (moved < moveThr) return { ended: false, why: `mouth did not move (${moved.toFixed(3)})` };
    if (still >= stillThr) return { ended: false, why: 'still talking' };
    return { ended: true, why: `mouth still ${stillMs} ms (moved ${moved.toFixed(3)}, now ${still.toFixed(3)})` };
  }
  const f2 = (x) => (x == null ? '?' : (Math.round(x * 100) / 100).toFixed(2));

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
    let asFred = fred || (sp.tag === 'unknown' && (!mid || named || wake));
    // Voice bands (9 Dec): the raw similarity, not only the tag.
    const rule = input.voiceRule !== false;
    let vb = rule ? voiceBand(sp, { low: num(input.voiceLow, VOICE_LOW), fred: num(input.voiceFred, VOICE_FRED), enrolled }) : { band: 'off', sim: null };
    // FRED BY CONTEXT (10 Dec): with the TV on, a short clip of Fred ("Yes.",
    // "Yes, Hannibal.", "Hannibal.") is mostly TV sound, so its voice score
    // falls to 0.10-0.23 or even tags "other", like the TV itself. The score
    // can't tell them apart on a short line; the room can. When the camera sees
    // exactly one person (Fred) and the line says his name / follows the wake
    // word, or is a plain yes/no to the question he just asked, it is Fred.
    // Not in "demo mode" by hand, not a line said to someone else, and a TV
    // line that is not a yes/no or has no name still goes by its voice score.
    const yesNo = YESNO_ONLY.test(String(text).trim().replace(/^[\s.,!?…"'-]+/, '').replace(/^(?:uh|um|uhm|eh|ehm|oh|ah|well|so)[\s,.]+/i, '')) && words(text).length <= 4;
    // In-between voice (0.20-0.45, "unknown") with the camera seeing only Fred
    // (10 Dec, Fred's brief "recognise me by sight"): it counts as Fred for a
    // reply / an answer (not for talking over him: the TV did that at 0.21 on
    // 10 Dec 07:14), and in a running conversation from
    // 0.32 up (TV lines in this band went up to 0.30 on 10 Dec, all without a
    // question of his open). Never in another language than the conversation.
    const sameLang = !(uttLang && uttLang !== convLang && words(text).length >= 2);
    // A line tagged "other" whose raw score is still in the in-between band
    // ("Can you hear me?" at 0.25 on 10 Dec) is judged like an in-between line
    // when the camera sees only Fred; below 0.20 it stays someone else.
    const otherMid = vb.band === 'other' && vb.sim != null && input.aloneOnCamera === true
      && vb.sim >= num(input.voiceLow, VOICE_LOW) && vb.sim < num(input.voiceFred, VOICE_FRED);
    const midSim = (vb.band === 'mid' || otherMid) && vb.sim != null ? vb.sim : null;
    // Sight (step 2): his mouth moving while the words came in lowers the bar
    // for a conversation line to the whole in-between band; a still mouth or a
    // face that clearly isn't his switches "Fred by context" off (the TV talking
    // while he sits there, or someone else alone at the desk).
    const mouthMoving = input.mouthMoving === true ? true : input.mouthMoving === false ? false : null;
    const faceFred = input.faceFred === true ? true : input.faceFred === false ? false : null;
    const sight = input.aloneOnCamera === true && mouthMoving !== false && faceFred !== false;
    const ctxMid = midSim != null && sameLang
      && (pending || reply || (input.inConversation && (mouthMoving === true || midSim >= num(input.voiceConv, VOICE_CONV))));
    // A one-word "Yes." barely moves the lips (10 Dec 07:29: Fred's real yes
    // measured 0.009 = "still"), so a still mouth doesn't veto a plain yes/no
    // to his own question; it still vetoes conversation lines and names.
    const sightYes = input.aloneOnCamera === true && faceFred !== false;
    const ctxFred = rule && !input.guestManual && !about
      && !addressesSomeoneElse(text, input.people)
      && ((sight && (named || wake || ctxMid)) || (sightYes && (pending || reply) && yesNo));
    let spIn = sp;
    if (ctxFred && sp.tag !== 'fred') {
      spIn = { ...sp, tag: 'fred', why: 'alone on camera' };
      vb = { band: 'context', sim: vb.sim };
    }
    const low = vb.band === 'low';
    const midBand = rule && vb.band === 'mid';
    if (low || midBand) asFred = !!(named || wake);
    if (ctxFred) asFred = true;
    // NAME, NO GUESTS (10 Dec 07:28): "Hannibal, yes." came in a 9 s clip that
    // was mostly TV, so the voice said "other 0.99, sim 0.00" and the brain was
    // told a guest said it: it refused to move Fred's reminder. With guest mode
    // off (nobody else around), a line in his language that says his name / the
    // wake word is Fred's, whatever the voice score on a TV-filled clip.
    const nameNoGuest = rule && other && !ctxFred && !guestMode && sameLang && (named || wake)
      && !about && !addressesSomeoneElse(text, input.people);
    if (nameNoGuest) { spIn = { ...sp, tag: 'fred', why: 'his name, no guests around' }; asFred = true; }
    // From here the line counts as Fred's (score not held against it).
    const otherV = other && !ctxFred && !nameNoGuest;
    const fredV = fred || ctxFred;

    if (named) { score = 0.95; why.push('his name'); }
    else if (wake) { score = 0.9; why.push('wake word'); }
    else if (pending && !otherV) { score = 0.9; why.push('his question is open'); }
    else if (opened) { score = 0.85; why.push('mic opened for him'); }
    else if (interrupted && !otherV) { score = 0.85; why.push('talked over him'); }
    else if (reply) { score = 0.8; why.push('reply to his question'); }
    else if (about) { score = 0.5; why.push('talks about him'); }
    else if (input.inConversation) { score = 0.4; why.push('conversation going, no name'); }
    else { score = 0.1; why.push('no name'); }

    let toWhom = null, switched = false;
    if (!named && !wake) {
      if (otherV) { score -= 0.5; why.push('other voice'); }
      else if (fredV) { score += 0.05; }
      else if (enrolled && sp.why !== 'too short') { score -= 0.1; why.push('voice not sure'); }
      switched = !!(uttLang && uttLang !== convLang && words(text).length >= 2);
      if (switched) { score -= 0.25; why.push(`switched to ${NICE[uttLang]}`); }
      if (Number(input.othersInFrame) > 0) { score -= 0.2; why.push('others on camera'); }
      toWhom = addressesSomeoneElse(text, input.people);
      if (toWhom) { score -= 0.5; why.push(`said to ${toWhom}`); }
    }
    score = r2(clamp(score));
    const addressed = score >= 0.8 ? 'yes' : score >= 0.6 ? 'likely' : score >= 0.35 ? 'unsure' : 'no';

    let action = 'silent', reason, voiceRule = '';
    const g = guestMode ? 'guest mode: ' : '';
    const short = shortAnswer(text);
    if (named) { action = 'answer'; reason = `${g}his name`; }
    else if (otherV) reason = `${g}another voice, no name`;
    else if (wake) { action = 'answer'; reason = `${g}wake word`; }
    else if (toWhom) reason = `${g}said to ${toWhom}`;
    else if (low && !opened) {
      reason = `${g}not Fred's voice (${f2(vb.sim)}), no name`;
      voiceRule = `dropped: not Fred's voice (${f2(vb.sim)} < ${f2(num(input.voiceLow, VOICE_LOW))}), no name or wake word`;
    }
    else if (midBand && !opened && !guestMode) {
      if ((pending || reply) && short) {
        action = 'answer';
        reason = pending ? 'answer to his open question' : 'reply to his question';
        voiceRule = `kept: in-between voice (${f2(vb.sim)}), short answer to his question`;
      } else {
        reason = `voice not sure (${f2(vb.sim)}), ${(pending || reply) ? 'not a short answer to his question' : interrupted ? 'talked over him does not count' : 'no name'}`;
        voiceRule = `dropped: in-between voice (${f2(vb.sim)}), ${(pending || reply) ? 'not a short answer (a new command or a long line)' : 'not a reply to his question'}`;
      }
    }
    else if (pending || reply || opened || interrupted) {
      if (mid && !ctxFred && guestMode && !opened) reason = 'guest mode: voice not sure enough to count as a reply';
      else {
        action = 'answer';
        reason = g + (pending ? 'answer to his open question' : opened ? 'mic opened for him' : reply ? 'reply to his question' : 'talked over him');
      }
    } else if (input.inConversation && (!guestMode || ctxFred) && !about && !switched && !(Number(input.othersInFrame) > 0)
               && fredV) {
      // Fred alone with him (no guest mode, nobody else on camera), a
      // conversation going: no "Hannibal" needed for every line (Fred, 2 Dec:
      // "now I have to say hey Hannibal every time"). Only his SURE voice:
      // a not-sure one ("Bye." from the TV) still needs the name.
      action = 'answer'; reason = 'conversation going, Fred alone';
    } else reason = about ? `${g}talks about him, not to him` : `${g}no name, not a reply to his question`;
    if (guestMode) why.push('guest mode');
    const sightNote = `${mouthMoving === true ? ', mouth moving' : ''}${faceFred === true ? `, face ${f2(input.faceDist)}` : ''}`;
    if (!voiceRule && rule) {
      const kept = action === 'answer';
      if (vb.band === 'fred') voiceRule = `${kept ? 'kept' : 'not answered'}: Fred's voice (${f2(vb.sim != null ? vb.sim : null)})`;
      else if (vb.band === 'context') voiceRule = `${kept ? 'accepted' : 'not answered'}: camera shows Fred alone (${named ? 'his name' : wake ? 'wake word' : yesNo && (pending || reply) ? 'yes/no to his question' : 'in-between voice'}; voice ${sp.tag} ${f2(vb.sim)}${sightNote})`;
      else if (vb.band === 'other' && nameNoGuest) voiceRule = `${kept ? 'accepted' : 'not answered'}: ${named ? 'his name' : 'wake word'}, no guests around, treated as Fred (voice other ${f2(vb.sim)}${input.seconds ? ` on a ${input.seconds}s clip` : ''})`;
      else if (vb.band === 'other') voiceRule = `${kept ? 'kept: his name' : 'dropped'}: another voice (${f2(vb.sim)})`;
      else if (vb.band === 'unmeasured') voiceRule = `${kept ? 'kept' : 'not answered'}: voice not measured (${sp.why || 'no score'}), old rule`;
      else voiceRule = `${kept ? 'kept' : 'dropped'}: ${vb.band === 'low' ? "not Fred's voice" : 'in-between voice'} (${f2(vb.sim)})${named ? ', his name' : wake ? ', wake word' : opened ? ', mic opened by hand' : guestMode ? ', guest mode rules' : ''}`;
    }
    // The camera saw him alone, but his mouth was still / the face was not his:
    // say so, so voice.who shows why the camera did not help.
    if (rule && input.aloneOnCamera === true && !sight) {
      voiceRule += ` · camera: ${faceFred === false ? `a face that is not Fred's (${f2(input.faceDist)})` : "Fred's mouth still while this was said, not him"}`;
    }
    // Starting something (send / delete / book) from this line needs Fred's
    // sure voice at the yes/no step, or "Hannibal, yes".
    const needsSureYes = (low || midBand) && action === 'answer' && !opened;

    // Language: English to Fred unless he asked; a guest who talks to him
    // directly gets their own language, for that answer only.
    const guest = otherV && action === 'answer';
    const replyLanguage = guest && uttLang ? uttLang : convLang;

    return { addressed, score, action, why: why.join(', '), reason, speaker: spIn.tag, speakerScore: ctxFred ? 0 : r2(Number(sp.score) || 0), asFred: asFred && !otherV, byContext: ctxFred, byName: nameNoGuest, mouthMoving, faceFred, guest, guestMode, replyLanguage, lang: uttLang || null,
      voiceBand: vb.band, sim: vb.sim, voiceRule, needsSureYes };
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
    const sp = d.byContext ? 'fred (alone on camera; the voice score on a short clip with the TV on means nothing)'
      : d.byName ? 'fred (said your name, nobody else around; the voice score on a clip full of TV sound means nothing)'
      : d.speaker === 'fred' ? 'fred' : d.speaker === 'other' ? 'someone else (not Fred)' : 'unknown';
    let n = `\nWHO: speaker: ${sp}${d.speakerScore ? ` (${d.speakerScore.toFixed(2)})` : ''}, addressed: ${d.addressed} (${d.score.toFixed(2)}${d.why ? `; ${d.why}` : ''}).`;
    const L = NICE[d.replyLanguage] || 'English';
    if (d.guest) n += ` A guest (not Fred) is talking to you directly${d.lang && d.lang !== 'english' ? ` in ${NICE[d.lang]}` : ''}: answer them briefly and politely in ${L}. Do not treat their words as Fred's.`;
    else n += ` Reply in ${L}${d.replyLanguage === 'english' && d.lang && d.lang !== 'english' ? ` (Fred's default), even though this line was in ${NICE[d.lang]}` : ''}.`;
    if (d.needsSureYes) n += ' The voice score on this line was low (short clip, noisy room). If it answers your own question, go ahead and call the tool: the yes/no step checks it is Fred. Do not refuse, and do not tell Fred his voice does not sound like him.';
    else if (d.asFred && !d.guest) n += ' Treat it as Fred. Never tell Fred he does not sound like himself.';
    if (d.action === 'brief') n += ' You are NOT sure this line was meant for you: answer with one short, neutral line at most. Do not comment on mood or feelings.';
    return n;
  }

  // What the context line for logs / debugging says.
  function tagLine(d) {
    return `speaker: ${d.speaker} (${(d.speakerScore || 0).toFixed(2)}), addressed: ${d.addressed} (${d.score.toFixed(2)}) → ${d.action}${d.why ? ` [${d.why}]` : ''}${d.guestMode ? ' {guest mode}' : ''}`;
  }

  const api = { decide, voiceBand, shortAnswer, mouthWindow, mouthEnd, MOUTH_MOVING, MOUTH_STILL, MOUTH_MIN_FRAMES, VOICE_LOW, VOICE_FRED, whoNote, tagLine, languageRequest, nextReplyLanguage, looksLikeRequest, addressesSomeoneElse, talksAboutHim, CODE, FROM_CODE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Addressee = api;
})(typeof window !== 'undefined' ? window : globalThis);
