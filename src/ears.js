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
    if (/\b(?:demo|guest|guests|gast|gasten|invité|invitado)s?\s*(?:mode|modus)\b.{0,12}\b(?:off|uit|stop|weg|done|over|klaar)\b|\b(?:end|stop|exit|leave|quit)\b.{0,8}\b(?:demo|guest)\s*(?:mode|modus)?\b|\b(?:the |de )?demo is (?:over|done|klaar)\b|\b(?:guests?|gasten) (?:are|zijn) (?:gone|weg)\b/.test(t)) return 'off';
    if (/\b(?:demo|guest|gast)\s*(?:mode|modus)\b|\b(?:i'?m|we'?re|i am|we are) (?:giving|doing) a demo\b|\b(?:i have|i've got|there are) (?:a )?guests?\b|\bik (?:heb|krijg) (?:gasten|bezoek)\b/.test(t)) return 'on';
    return null;
  }

  // The guest-mode state. observe() every heard line; isOn() when deciding.
  function createGuestMode({ offAfterMs = GUEST_OFF_MS, manualMaxMs = MANUAL_MAX_MS } = {}) {
    let lastOtherAt = null;     // last time a second voice / person was noticed
    let manualOnAt = null;      // "demo mode" by hand
    let why = '';

    let manualOffAt = null;     // "guest mode off" by hand: holds while the guests stay
    const offHeld = (now) => manualOffAt != null && now - manualOffAt < manualMaxMs;
    function isOn(now = Date.now()) {
      if (manualOnAt != null && now - manualOnAt < manualMaxMs) return true;
      if (offHeld(now)) return false;
      return lastOtherAt != null && now - lastOtherAt < offAfterMs;
    }
    // → 'on' when this line switched it on, 'off' when it just ran out, else null
    function observe({ speaker, othersInFrame, now = Date.now() } = {}) {
      const was = lastOn;
      // A "guest mode off" holds while the same guests are around; once the room
      // has been only Fred for offAfterMs, the next guest switches it on again.
      if (manualOffAt != null && (!offHeld(now) || lastOtherAt == null || now - lastOtherAt >= offAfterMs)) manualOffAt = null;
      if (speaker === 'other') { lastOtherAt = now; why = 'another voice'; }
      else if (Number(othersInFrame) > 0) { lastOtherAt = now; why = 'someone else on camera'; }
      const is = isOn(now);
      lastOn = is;
      if (!was && is) return 'on';
      if (was && !is) return 'off';
      return null;
    }
    let lastOn = false;         // what observe() saw last time (for the 'off' event)
    function setManual(on, now = Date.now()) {
      if (on) { manualOnAt = now; manualOffAt = null; why = 'demo mode (asked)'; }
      else { manualOnAt = null; manualOffAt = now; lastOtherAt = now; why = ''; }
      lastOn = isOn(now);
    }
    function state(now = Date.now()) {
      const on = isOn(now);
      return {
        on,
        manual: manualOnAt != null && now - manualOnAt < manualMaxMs,
        why: on ? why : '',
        offInS: on && !(manualOnAt != null && now - manualOnAt < manualMaxMs) ? Math.max(0, Math.round((offAfterMs - (now - lastOtherAt)) / 1000)) : null,
      };
    }
    return { observe, isOn, setManual, state };
  }

  const api = { backgroundFragment, guestCommand, createGuestMode, isNoise, GUEST_OFF_MS, FRAGMENT_LOW_WORDS, FRAGMENT_FOREIGN_WORDS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Ears = api;
})(typeof window !== 'undefined' ? window : globalThis);
