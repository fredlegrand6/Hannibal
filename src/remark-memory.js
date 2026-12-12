// ─────────────────────────────────────────────────────────────────────────
// REMARK MEMORY: Hannibal knows what he said on his own, and doesn't repeat it.
//
// Fred, 12 Dec 2026: Hannibal said "Nice detail on that box, Fred." three times
// without Fred saying anything, then told Fred he never said it. Speaking on his
// own initiative is fine, but he must KNOW he did it (and why), and not say the
// same thing again and again.
//
//   • isRepeat(recent, cand, now)  → was this (nearly) said already, about the
//     same thing, in the last HANNIBAL_REMARK_REPEAT_MIN minutes (default 60)?
//   • noteText(line, why)          → the line handed to the brain, so his next
//     turn has it as his own words, with what triggered it.
// Pure functions: node src/test-remark-memory.js
// ─────────────────────────────────────────────────────────────────────────
(function (root) {
  'use strict';

  const STOP = new Set(('a an the this that these those it its is are was be been on in at of to for with and or but '
    + 'your you yours his her he she him my me i we our there here just so very really nice cool great good love '
    + 'fred hey oh looks look looking like see seeing got have has some any one thing bit little what that\'s it\'s '
    + 'you\'re there\'s').split(/\s+/));

  function words(s) {
    return String(s || '').toLowerCase()
      .replace(/[^a-z0-9à-ÿ'\s-]/g, ' ')
      .split(/[\s-]+/)
      .map((w) => w.replace(/^'+|'+$/g, '').replace(/'s$/, ''))
      .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
      .filter((w) => w && !STOP.has(w));
  }

  // Shared words / the smaller set: "box" vs "cardboard box on the desk" = 1.
  function overlap(a, b) {
    const A = new Set(words(a)), B = new Set(words(b));
    if (!A.size || !B.size) return 0;
    let n = 0;
    for (const w of A) if (B.has(w)) n++;
    return n / Math.min(A.size, B.size);
  }

  const windowMs = () => {
    const env = typeof process !== 'undefined' && process.env ? process.env.HANNIBAL_REMARK_REPEAT_MIN : undefined;
    const m = parseFloat(env);
    return (Number.isFinite(m) && m >= 0 ? m : 60) * 60000;
  };

  // recent: [{ text, referent, ts }]; cand: { text, referent }.
  // Same thing seen (referent overlap ≥ 0.5) or nearly the same words (≥ 0.6).
  function isRepeat(recent, cand, now = Date.now(), win = windowMs()) {
    if (!cand || !cand.text) return { repeat: false };
    for (const r of recent || []) {
      if (!r || now - (r.ts || 0) > win) continue;
      const sameText = String(r.text || '').trim().toLowerCase() === String(cand.text).trim().toLowerCase();
      const ref = cand.referent && r.referent ? overlap(cand.referent, r.referent) : 0;
      const say = overlap(cand.text, r.text);
      if (sameText || ref >= 0.5 || say >= 0.6) {
        return { repeat: true, prev: r, why: sameText ? 'same words' : ref >= 0.5 ? `same thing (${r.referent})` : 'nearly the same words' };
      }
    }
    return { repeat: false };
  }

  // Keep the list short and within the window.
  function remember(recent, item, now = Date.now(), win = windowMs(), max = 20) {
    const list = (recent || []).filter((r) => r && now - (r.ts || 0) <= win);
    list.push({ text: String(item.text || ''), referent: String(item.referent || ''), ts: item.ts || now });
    return list.slice(-max);
  }

  // Why he spoke, in words the brain can repeat to Fred.
  function whyFor(source, { referent = '', what = '', reason = '' } = {}) {
    if (source === 'camera') {
      if (/^fred arriving$/i.test(referent)) return 'Fred had just walked back in after being away (a welcome-back greeting)';
      return referent ? `the camera showed: ${referent}` : 'something you saw on the camera';
    }
    if (source === 'screen') return what ? `you noticed on his screen that he seemed stuck: ${what}` : 'something you noticed on his screen';
    return reason || 'your own initiative';
  }

  function noteText(line, why) {
    const l = String(line || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    const w = String(why || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    return `You said this out loud on your own, Fred had not spoken to you: "${l}"${w ? `. Why: ${w}` : ''}. `
      + 'These are your own words: if he asks about it, own it and say what made you say it. Never claim he said it. '
      + 'When Fred asks "why did he say …", "why did Hannibal say …" or quotes these words, "he" is YOU.';
  }

  const api = { words, overlap, isRepeat, remember, whyFor, noteText, windowMs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RemarkMemory = api;
})(typeof window !== 'undefined' ? window : globalThis);
