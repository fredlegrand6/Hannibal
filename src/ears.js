// ─────────────────────────────────────────────────────────────────────────
// EARS — guest mode and background-audio fragments.
//
// Seen on 1 Dec 2026 during a demo with a guest: Hannibal answered fragments
// that were not meant for him (Fred talking Dutch to his guests), often with a
// clarifying question, and lines from the TV / a game ("Hvað er nýtt man?",
// "Hún er hann.", "Woo-woo-woo") reached him. Fred's rules:
//   • GUEST MODE switches on by itself when a second voice is heard (a line
//     tagged "other", or someone besides Fred on camera) and off again after
//     GUEST_OFF_MS of only Fred. "Hannibal, demo mode" / "guest mode on"
//     switches it on by hand (until "guest mode off", or 2 hours).
//     In guest mode he answers ONLY when he hears "Hannibal" (or the wake
//     word just fired), or when the line is a direct reply to a question he
//     asked in the last ~20 s. Never a clarifying question for anything else.
//   • A short fragment that looks like background audio is dropped before it
//     is handled at all: a low-confidence line of ≤ 4 words, a ≤ 3-word line
//     in a language that is not the one being spoken with him (and the ears
//     were not sure), or a line that is only noises ("Huh.", "Ahem.", "Music").
//     Never dropped: a line with his name, or an answer to his open question.
// Plain functions, no DOM: node src/test-ears.js
// ─────────────────────────────────────────────────────────────────────────
(function (root) {
  'use strict';

  const GUEST_OFF_MS = 3 * 60 * 1000;          // guest mode ends after 3 min of only Fred
  const MANUAL_MAX_MS = 2 * 60 * 60 * 1000;    // "demo mode" by hand lasts at most 2 h
  const FRAGMENT_LOW_WORDS = 4;                // low confidence and ≤ 4 words → background
  const FRAGMENT_FOREIGN_WORDS = 3;            // ≤ 3 words in another language, not sure → background
  const GUEST_AUTO_MAX_MS = 30 * 60 * 1000;    // on by itself → off after at most 30 min
  const MIN_OTHER_SECONDS = 2;                 // an "other" tag on less speech than this is not sure
  const MIN_OTHER_WORDS = 3;                   // …nor on fewer words ("Hannibal.")
  const OTHER_LINES_TO_START = 2;              // two sure other-voice lines…
  const OTHER_WINDOW_MS = 2 * 60 * 1000;       // …within 2 min switch it on

  const words = (t) => String(t || '').trim().split(/\s+/).filter(Boolean);

  // Noises and filler, not words for him. "ok", "yes", "ja", "nee" are NOT here:
  // they are real answers.
  const NOISE = /^(?:[\s,.!?…'"-]|huh|hu+h|uh+|um+|hm+|mm+|mhm|ah+|oh+|ooh+|oo+gh|ugh|ahem|eh+|ha|haha|hah|hehe?|he|hi hi|woo+|wow|whoa|la+|na+|music|applause|laughter|grazius|tsk|pff+|pfft|shh+)+$/i;
  const isNoise = (text) => !!String(text || '').trim() && NOISE.test(String(text || '').replace(/-/g, ' '));

  const toLang = (l) => ({ en: 'english', nl: 'dutch', fr: 'french', es: 'spanish' }[String(l || '').toLowerCase()] || String(l || '').toLowerCase() || null);

  // Should this line be dropped as background audio (TV, a game, a call)?
  //   input: { text, confidence: 'high'|'medium'|'low'|null, lang, convLanguage,
  //            mentionsName, wake, pending, repliesToQuestion }
  //   → { drop: bool, reason }
  function backgroundFragment(input = {}) {
    const text = String(input.text || '').trim();
    const n = words(text).length;
    if (!n) return { drop: true, reason: 'empty' };
    if (input.mentionsName) return { drop: false, reason: 'his name' };
    if (input.pending) return { drop: false, reason: 'his question is open' };
    if (isNoise(text)) return { drop: true, reason: 'only noises' };
    if (input.wake || input.repliesToQuestion) return { drop: false, reason: input.wake ? 'wake word' : 'reply to his question' };
    if (input.confidence === 'low' && n <= FRAGMENT_LOW_WORDS) return { drop: true, reason: `short unsure fragment (${n} words)` };
    const lang = toLang(input.lang);
    const conv = toLang(input.convLanguage) || 'english';
    if (lang && lang !== conv && n <= FRAGMENT_FOREIGN_WORDS && input.confidence !== 'high') {
      return { drop: true, reason: `short ${lang} fragment, not the language he is spoken to in` };
    }
    return { drop: false, reason: '' };
  }

  // "Hannibal, demo mode" · "guest mode on/off" · "gastmodus aan/uit" · "the demo is over"
  // → 'on' | 'off' | null
  function guestCommand(text) {
    const t = String(text || '').toLowerCase();
    if (/\b(?:demo|guest|guests|gast|gasten|invité|invitado)s?\s*(?:mode|modus|mood|mod)\b.{0,12}\b(?:off|uit|stop|weg|done|over|klaar)\b|\b(?:end|stop|exit|leave|quit|turn off|switch off)\b.{0,8}\b(?:demo|guest)\s*(?:mode|modus|mood)?\b|\b(?:the |de )?demo is (?:over|done|klaar)\b|\b(?:guests?|gasten) (?:are|zijn) (?:gone|weg)\b/.test(t)) return 'off';
    if (/\b(?:demo|guest|gast)\s*(?:mode|modus|mood)\b|\b(?:i'?m|we'?re|i am|we are) (?:giving|doing) a demo\b|\b(?:i have|i've got|there are) (?:a )?guests?\b|\bik (?:heb|krijg) (?:gasten|bezoek)\b/.test(t)) return 'on';
    return null;
  }

  // Is the WHOLE line a plain on/off switch ("guest mode off", "Hannibal, put
  // guest mood off", "turn off demo mode", "the demo is over")? Only such a line
  // may skip the name check in guest mode. A sentence that merely mentions guests
  // ("Robert, I have guests coming tomorrow", "I think guest mode is broken")
  // is not a switch (Codex review of #76). → 'on' | 'off' | null
  const LEAD = /^(?:(?:hey|hi|ok|okay|yo)[\s,]+)?(?:h?an{1,2}[aie]b[aeiuo]?l{1,2}e?|hannibal|hanibal|hannible|annibal|aníbal)\b[\s,.!?:]*/i;
  const MODE = '(?:guest|guests|demo|gast|gasten)\\s*(?:mode|mood|modus)';
  const DIRECT = new RegExp('^(?:please\\s+)?(?:(?:can|could|will) you\\s+)?(?:'
    + `(?:put|turn|switch|set|zet|go to|start)?\\s*(?:the\\s+|de\\s+)?${MODE}\\s*(?:on|off|aan|uit|now)?`
    + `|(?:turn|switch|zet)\\s+(?:on|off|aan|uit)\\s+(?:the\\s+|de\\s+)?${MODE}`
    + `|(?:end|stop|exit|quit)\\s+(?:the\\s+|de\\s+)?${MODE}`
    + '|(?:the\\s+|de\\s+)?demo is (?:over|done|klaar)|(?:the\\s+)?guests are gone|de gasten zijn weg'
    + ')(?:\\s+(?:please|now|thanks|thank you))?$', 'i');
  function directGuestSwitch(text) {
    const t = String(text || '').trim().replace(LEAD, '').replace(/[.,!?…]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!t || !DIRECT.test(t)) return null;
    return guestCommand(t);
  }

  // The guest-mode state. observe() every heard line; isOn() when deciding.
  //
  // 2 Dec 2026: guest mode switched on while Fred was alone. A bare "Hannibal."
  // (about a second of audio) gave his voice model too little to go on and was
  // tagged "other" (sim 0.05-0.11), which turned guest mode on and kept it on.
  // So now:
  //   • only a SURE other voice counts: tagged "other", at least
  //     MIN_OTHER_SECONDS of speech and MIN_OTHER_WORDS words;
  //   • switching on by itself takes OTHER_LINES_TO_START such lines within
  //     OTHER_WINDOW_MS (one stray line is not a guest), or someone on camera;
  //   • on by itself, it lasts at most autoMaxMs (then off; a guest who is still
  //     talking switches it on again), and goes off after offAfterMs without
  //     another voice;
  //   • setManual(true/false) is Fred's own switch (voice, tool or the desk toggle).
  function createGuestMode({
    offAfterMs = GUEST_OFF_MS, manualMaxMs = MANUAL_MAX_MS, autoMaxMs = GUEST_AUTO_MAX_MS,
    minOtherSeconds = MIN_OTHER_SECONDS, minOtherWords = MIN_OTHER_WORDS,
    otherLinesToStart = OTHER_LINES_TO_START, otherWindowMs = OTHER_WINDOW_MS,
  } = {}) {
    let lastOtherAt = null;     // last time a sure second voice / person was noticed
    let autoOnAt = null;        // when it switched on by itself
    let recentOthers = [];      // sure other-voice lines while it was off
    let manualOnAt = null;      // "demo mode" by hand
    let manualOffAt = null;     // "guest mode off" by hand: holds while the guests stay
    let why = '';
    let lastOn = false;         // what observe() saw last time (for the 'off' event)

    const manualOn = (now) => manualOnAt != null && now - manualOnAt < manualMaxMs;
    const offHeld = (now) => manualOffAt != null && now - manualOffAt < manualMaxMs;
    const autoOn = (now) => lastOtherAt != null && now - lastOtherAt < offAfterMs && (autoOnAt == null || now - autoOnAt < autoMaxMs);
    function isOn(now = Date.now()) {
      if (manualOn(now)) return true;
      if (offHeld(now)) return false;
      return autoOn(now);
    }
    // Is this line a sure other voice? (seconds / words unknown → not held against it)
    function sureOther(speaker, seconds, words) {
      if (speaker !== 'other') return false;
      if (seconds != null && Number(seconds) < minOtherSeconds) return false;
      if (words != null && Number(words) < minOtherWords) return false;
      return true;
    }
    // → 'on' when this line switched it on, 'off' when it just ran out, else null
    function observe({ speaker, seconds, words, text, othersInFrame, aloneOnCamera, now = Date.now() } = {}) {
      const was = lastOn;
      if (words == null && text != null) words = String(text).trim().split(/\s+/).filter(Boolean).length;
      // Ran out (time limit or quiet): start clean, so the next guest has to be heard again.
      if (!manualOn(now) && (autoOnAt != null || lastOtherAt != null) && !autoOn(now)) { autoOnAt = null; lastOtherAt = null; recentOthers = []; }
      // A "guest mode off" holds while the same guests are around; once the room
      // has been only Fred for offAfterMs, the next guest switches it on again.
      if (manualOffAt != null && (!offHeld(now) || lastOtherAt == null || now - lastOtherAt >= offAfterMs)) manualOffAt = null;
      // The camera sees only Fred (10 Dec): guest mode that switched on BY ITSELF
      // ends right away (it stayed on for minutes after one camera blip and
      // ignored Fred's own clear voice at 0.54). "Demo mode" by hand stays.
      if (aloneOnCamera === true && !manualOn(now) && (autoOnAt != null || lastOtherAt != null)) { autoOnAt = null; lastOtherAt = null; recentOthers = []; }
      const camera = Number(othersInFrame) > 0;
      // The camera sees only Fred (10 Dec): a voice that is not his is the TV,
      // a video or a phone on speaker, not a guest. It doesn't switch guest
      // mode on (that made his own short "Yes." count for nothing all morning).
      const voice = sureOther(speaker, seconds, words) && aloneOnCamera !== true;
      if (voice || camera) {
        const already = autoOn(now);
        if (already || camera) {
          if (!already) autoOnAt = now;
          lastOtherAt = now; why = camera && !voice ? 'someone else on camera' : 'another voice';
        } else {
          recentOthers = recentOthers.filter((t) => now - t < otherWindowMs).concat(now);
          if (recentOthers.length >= otherLinesToStart) { lastOtherAt = now; autoOnAt = now; recentOthers = []; why = 'another voice'; }
        }
      }
      const is = isOn(now);
      lastOn = is;
      if (!was && is) return 'on';
      if (was && !is) return 'off';
      return null;
    }
    function setManual(on, now = Date.now()) {
      if (on) { manualOnAt = now; manualOffAt = null; why = 'demo mode (asked)'; }
      else { manualOnAt = null; manualOffAt = now; lastOtherAt = now; autoOnAt = null; recentOthers = []; why = ''; }
      lastOn = isOn(now);
      return state(now);
    }
    function state(now = Date.now()) {
      const on = isOn(now);
      const manual = manualOn(now);
      return {
        on,
        manual,
        why: on ? why : '',
        // auto: off after this many seconds without another voice / at the latest
        offInS: on && !manual ? Math.max(0, Math.round((offAfterMs - (now - lastOtherAt)) / 1000)) : null,
        maxInS: on && !manual && autoOnAt != null ? Math.max(0, Math.round((autoMaxMs - (now - autoOnAt)) / 1000)) : null,
        // manual "demo mode" ends by itself after this many seconds
        manualInS: manual ? Math.max(0, Math.round((manualMaxMs - (now - manualOnAt)) / 1000)) : null,
        heldOff: !on && offHeld(now),
      };
    }
    return { observe, isOn, setManual, state };
  }

  const api = { backgroundFragment, guestCommand, directGuestSwitch, createGuestMode, isNoise, GUEST_OFF_MS, GUEST_AUTO_MAX_MS, MIN_OTHER_SECONDS, MIN_OTHER_WORDS, OTHER_LINES_TO_START, FRAGMENT_LOW_WORDS, FRAGMENT_FOREIGN_WORDS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Ears = api;
})(typeof window !== 'undefined' ? window : globalThis);
