// SPEAKER PIN — which speaker Hannibal talks on at the desk.
//
// What went wrong (2 Dec 2026): his voice followed the Mac's default output.
// The Realtek USB speaker box on Fred's desk renegotiates its format about a
// second after Hannibal's echo cancelling starts, the engine stopped, and the
// "recovery" played the sentence again on the Mac's default output: the
// MacBook speakers, which Fred can't hear. Five dropouts in 30 minutes.
//
// Now Fred can pin a speaker (desk app SPEAKER panel, or "Hannibal, use the
// Realtek speaker"). The voice helper (native/voice-io) plays on that speaker
// only, whatever the Mac's default is. If it is gone, he shows his words on
// screen and says nothing, instead of talking into a speaker nobody hears.
//   ~/Library/Application Support/Hannibal/speaker.json   { uid, name, at }
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

function defaultFile() {
  return process.env.HANNIBAL_SPEAKER_FILE || path.join(os.homedir(), 'Library', 'Application Support', 'Hannibal', 'speaker.json');
}

function createSpeakerPref({ file = defaultFile(), now = () => new Date() } = {}) {
  function get() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return j && j.uid ? { uid: String(j.uid), name: String(j.name || ''), at: j.at || null } : null;
    } catch (_) { return null; }
  }
  function set(uid, name) {
    if (!uid) { try { fs.unlinkSync(file); } catch (_) {} return null; }
    const v = { uid: String(uid), name: String(name || ''), at: now().toISOString() };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(v, null, 2));
    return v;
  }
  return { get, set, file };
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Spoken words for kinds of speakers, in EN / NL / FR / ES.
const KIND_WORDS = [
  { re: /\b(macbook|laptop|built ?in|ingebouwd|interne?|luidsprekers? van de mac|haut parleurs? du mac)\b/, transport: 'built-in' },
  { re: /\b(screen|monitor|display|scherm|ecran|pantalla|tv|odyssey|samsung|philips)\b/, transport: 'screen' },
  { re: /\b(usb|desk speakers?|bureau ?speakers?|box(en)?|realtek)\b/, transport: 'USB' },
  { re: /\b(airpods|headphones?|koptelefoon|bluetooth|casque|auriculares)\b/, transport: 'Bluetooth' },
];
const FOLLOW_WORDS = /\b(default|follow( the)? mac|whatever the mac|unpin|no pin|geen vaste|standaard|par defaut|por defecto|any speaker|elke speaker)\b/;

// Find the speaker Fred means. → { device } | { follow: true } | { none: reason, options }
function matchSpeaker(outputs, query) {
  const outs = (outputs || []).filter((o) => o && o.uid);
  const q = norm(query);
  if (!q) return { none: 'which speaker?', options: outs.map((o) => o.name) };
  if (FOLLOW_WORDS.test(q)) return { follow: true };
  const exact = outs.find((o) => norm(o.name) === q || o.uid === query);
  if (exact) return { device: exact };
  const words = q.split(' ').filter((w) => w.length > 1 && !['the', 'de', 'het', 'le', 'la', 'el', 'speaker', 'speakers', 'luidspreker', 'luidsprekers'].includes(w));
  const scored = outs.map((o) => {
    const n = norm(o.name);
    return { o, s: words.filter((w) => n.includes(w)).length };
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  if (scored.length && (scored.length === 1 || scored[0].s > scored[1].s)) return { device: scored[0].o };
  for (const k of KIND_WORDS) {
    if (!k.re.test(q)) continue;
    const of = outs.filter((o) => o.transport === k.transport);
    if (of.length === 1) return { device: of[0] };
  }
  return { none: scored.length ? 'more than one speaker fits' : 'no speaker by that name', options: outs.map((o) => o.name) };
}

// The answer to "Hannibal, which speaker are you on?" — plain words.
function describe(st) {
  if (!st || !st.helper) return { ok: true, summary: 'My echo-cancelling voice helper is not running, so I speak through the app on the Mac\'s default output' + (st && st.macDefault ? ` (${st.macDefault}).` : '.'), ...(st || {}) };
  const names = (st.outputs || []).map((o) => o.name);
  let summary;
  if (st.pinned && st.pinnedPresent) summary = `I'm on ${st.pinnedName || 'your pinned speaker'}. It's pinned, so I stay there even when the Mac's sound switches${st.macDefault && st.macDefault !== st.pinnedName ? ` (the Mac itself is on ${st.macDefault} right now)` : ''}.`;
  else if (st.pinned) summary = `My pinned speaker, ${st.pinnedName || 'the one you chose'}, is not connected, so I'm showing my words on screen instead of talking. Plug it back in, or pin another one.`;
  else summary = `I'm on ${st.macDefault || 'the Mac\'s default output'}: no speaker is pinned, so I follow the Mac. Say "use the … speaker" to pin one.`;
  if (names.length) summary += ` Speakers I can see: ${names.join(', ')}.`;
  return { ok: true, ...st, summary };
}

module.exports = { createSpeakerPref, matchSpeaker, describe, norm };
