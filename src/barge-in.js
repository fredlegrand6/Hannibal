// BARGE-IN — Fred can cut Hannibal off mid-sentence just by talking.
//
// The mic tap (src/audio-tap.js) keeps running while Hannibal speaks. When the
// mic level jumps and stays up, that is a candidate. The slice goes to Whisper,
// and Hannibal stops only if what was heard is really Fred:
//   • it is NOT just his own voice coming back through the speakers (most of the
//     heard words appear in what he was saying), and
//   • it has his name, a stop word, or a few words of its own.
// The pure parts (level watcher, echo check, decision) are tested in node:
// src/test-barge-in.js.
(function (root) {
  'use strict';

  const STOP = /\b(?:stop+(?:ping)?|wait|hold on|enough|quiet|shut up|be quiet|never ?mind|ok(?:ay)? ok(?:ay)?|wacht(?: even)?|stop maar|genoeg|stil|laat maar|arr[eê]te|attends|tais[- ]toi|chut|para|espera|basta|c[aá]llate|vale vale)\b/i;

  const words = (t) => String(t || '').toLowerCase().normalize('NFC')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean);

  // Share of the heard words that he was saying himself (0..1).
  function echoShare(heard, spoken) {
    const h = words(heard);
    if (!h.length) return 1;
    const said = new Set(words(Array.isArray(spoken) ? spoken.join(' ') : spoken));
    return h.filter((w) => said.has(w)).length / h.length;
  }

  // Should he stop talking? heard: Whisper text of the slice; spoken: his recent sentences.
  // → { barge, why, stopOnly }
  // A low-confidence clip or one in Icelandic / another script is the TV or a
  // game, not Fred ("Er að því sér að þau?" stopped him on 1 Dec): only his
  // name or a stop word can cut him off then.
  const FOREIGN = /[ðþÐÞ]|[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
  function decide(heard, spoken, { mentionsName, confidence } = {}) {
    const text = String(heard || '').trim();
    const w = words(text);
    if (!w.length) return { barge: false, why: 'nothing heard' };
    // His name or a stop word wins even inside a clip full of his own echo
    // (unless he was saying that word himself).
    const said = Array.isArray(spoken) ? spoken.join(' ') : String(spoken || '');
    const named = typeof mentionsName === 'function' && mentionsName(text) && !mentionsName(said);
    if (named) return { barge: true, why: 'name', stopOnly: STOP.test(text) && w.length <= 4 };
    if (STOP.test(text) && !STOP.test(said)) return { barge: true, why: 'stop word', stopOnly: w.length <= 3 };
    const echo = echoShare(text, spoken);
    if (echo >= 0.6) return { barge: false, why: `own voice (${Math.round(echo * 100)}%)` };
    if (w.length >= 3 && echo < 0.35) {
      if (FOREIGN.test(text)) return { barge: false, why: 'not one of his languages' };
      if (confidence === 'low') return { barge: false, why: 'unsure, maybe the TV' };
      return { barge: true, why: 'Fred talking', stopOnly: false };
    }
    return { barge: false, why: 'too little' };
  }

  // A stop word he wasn't saying himself ("stop", "wacht", "attends").
  function isStop(heard, spoken) {
    const said = Array.isArray(spoken) ? spoken.join(' ') : String(spoken || '');
    return STOP.test(String(heard || '')) && !STOP.test(said);
  }

  // Level watcher: feed it frames (RMS per ~50 ms). It reports 'onset' when the
  // level stays above the bar for onsetMs, then 'done' after quietMs of quiet or
  // maxMs of talking. The bar sits well above the room and his own echo.
  function createWatcher({ frameMs = 50, onsetMs = 250, quietMs = 400, maxMs = 2000, minBar = 0.02, factor = 3 } = {}) {
    let floor = 0, floorN = 0, loud = 0, dip = 0, quiet = 0, active = false, talkMs = 0;
    const bar = () => Math.max(minBar, floor * factor);
    return {
      get active() { return active; },
      get bar() { return bar(); },
      // Learn the level while nobody is talking over him (his echo + the room).
      learn(level) { floorN++; floor += (level - floor) / Math.min(floorN, 40); },
      reset() { loud = 0; dip = 0; quiet = 0; active = false; talkMs = 0; },
      push(level) {
        if (!active) {
          // Speech has short gaps (and a mic tick can come up empty): a dip under
          // 150 ms keeps the run going; a longer one starts over.
          if (level > bar()) { loud += frameMs; dip = 0; }
          else { dip += frameMs; if (dip > 150) { loud = 0; this.learn(level); } }
          if (loud >= onsetMs) { active = true; talkMs = loud; quiet = 0; return 'onset'; }
          return null;
        }
        talkMs += frameMs;
        if (level > bar() * 0.6) quiet = 0; else quiet += frameMs;
        if (quiet >= quietMs) return 'done';
        if (talkMs >= maxMs) return 'long';
        return null;
      },
    };
  }

  function rms(samples) {
    let s = 0; for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i];
    return Math.sqrt(s / Math.max(1, samples.length));
  }

  const api = { decide, isStop, echoShare, createWatcher, rms, STOP };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BargeIn = api;
})(typeof window !== 'undefined' ? window : globalThis);
