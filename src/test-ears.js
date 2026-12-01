// TEST — Hannibal's ears with guests (1 Dec 2026 brief): speaker × addressed ×
// wake word × language, guest mode, background fragments. Run: node src/test-ears.js
'use strict';
const assert = require('assert');
const A = require('./addressee');
const E = require('./ears');
const NameGate = require('./name-gate');
let n = 0;
const t = (name, fn) => { try { fn(); n++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}\n${e.stack}`); process.exitCode = 1; } };

const FRED = { tag: 'fred', score: 0.92 };
const OTHER = { tag: 'other', score: 0.88 };
const MID = { tag: 'unknown', score: 0.6, why: 'in between' };        // a medium score
const SHORT = { tag: 'unknown', score: 0, why: 'too short' };
const NONE = { tag: 'unknown', score: 0, why: 'not enrolled' };
const base = { enrolled: true, replyLanguage: 'english' };
const guest = { ...base, guestMode: true, othersInFrame: 1 };
const named = (text) => ({ text, mentionsName: NameGate.mentionsName(text) });

// ── the matrix: speaker × addressed (name / wake / reply / nothing) × guest mode ──
const cases = [
  // speaker, how addressed,                     guest mode → answer?
  ['fred',  'name',        false, true],  ['fred',  'name',        true, true],
  ['fred',  'wake',        false, true],  ['fred',  'wake',        true, true],
  ['fred',  'reply',       false, true],  ['fred',  'reply',       true, true],
  ['fred',  'conversation', false, true], ['fred',  'conversation', true, false],
  ['fred',  'nothing',     false, false], ['fred',  'nothing',     true, false],
  ['other', 'name',        false, true],  ['other', 'name',        true, true],
  ['other', 'wake',        true, false],
  ['other', 'reply',       false, false], ['other', 'reply',       true, false],
  ['other', 'conversation', false, false], ['other', 'conversation', true, false],
  ['mid',   'name',        true, true],   ['mid',   'wake',        true, true],
  ['mid',   'reply',       true, false],  ['mid',   'conversation', true, false],
  ['short', 'pending',     true, true],   ['short', 'reply',       true, true],
  ['none',  'reply',       true, true],   ['none',  'nothing',     true, false],
];
const SPK = { fred: FRED, other: OTHER, mid: MID, short: SHORT, none: NONE };
const HOW = {
  name: { text: 'Hannibal, what is on my calendar tomorrow?', mentionsName: true },
  wake: { text: 'what is on my calendar tomorrow?', wake: true },
  reply: { text: 'tomorrow at ten works for me', inConversation: true, repliesToQuestion: true },
  pending: { text: 'yes', pending: true, inConversation: true },
  conversation: { text: 'and what about Thursday afternoon?', inConversation: true },
  nothing: { text: 'and what about Thursday afternoon?' },
};
for (const [spk, how, inGuest, want] of cases) {
  t(`matrix: ${spk} voice, ${how}, guest mode ${inGuest ? 'on' : 'off'} → ${want ? 'answer' : 'quiet'}`, () => {
    const d = A.decide({ ...(inGuest ? guest : base), ...HOW[how], speaker: SPK[spk], lang: 'en' });
    assert.strictEqual(d.action === 'answer', want, JSON.stringify(d));
    if (inGuest) assert.notStrictEqual(d.action, 'brief', 'never a clarifying line in guest mode');
    assert.ok(d.reason, 'every decision says why');
  });
}

t('medium-score voice counts as Fred only with his name or the wake word', () => {
  assert.strictEqual(A.decide({ ...base, ...HOW.name, speaker: MID, lang: 'en' }).asFred, true);
  assert.strictEqual(A.decide({ ...base, ...HOW.wake, speaker: MID, lang: 'en' }).asFred, true);
  assert.strictEqual(A.decide({ ...base, ...HOW.conversation, speaker: MID, lang: 'en' }).asFred, false);
  assert.strictEqual(A.decide({ ...base, ...HOW.conversation, speaker: FRED, lang: 'en' }).asFred, true);
  assert.strictEqual(A.decide({ ...base, ...HOW.conversation, speaker: OTHER, lang: 'en' }).asFred, false);
  assert.strictEqual(A.decide({ ...base, ...HOW.conversation, speaker: SHORT, lang: 'en' }).asFred, true, 'too short to tell = as before');
});

// ── the demo on 1 Dec: Fred talking Dutch to his guests ──
t('demo: Fred explains in Dutch to a guest, no name → quiet, no clarifying question', () => {
  for (const text of ['Kijk, bijvoorbeeld, dan ziet hij dit niet. Als ik hem dan wil kopiëren, plakken.', 'Ik doe altijd knippen. Nee, dat is veel beter.', 'Wat hebben jullie vandaag gedaan?']) {
    const d = A.decide({ ...guest, text, speaker: FRED, inConversation: true, lang: 'nl' });
    assert.strictEqual(d.action, 'silent', `${text} → ${JSON.stringify(d)}`);
  }
});

t('demo: Fred just answered him a moment ago (no question asked) → a follow-up without the name stays quiet in guest mode', () => {
  const d = A.decide({ ...guest, text: 'Have a little look through your eyes. What do you see?', speaker: NONE, inConversation: true, lang: 'en' });
  assert.strictEqual(d.action, 'silent', JSON.stringify(d));
  // The same line with his name is answered.
  const e = A.decide({ ...guest, ...named('Hannibal, have a little look through your eyes. What do you see?'), speaker: NONE, lang: 'en' });
  assert.strictEqual(e.action, 'answer');
});

t('demo: a guest asks Hannibal directly by name → answered in their language', () => {
  const d = A.decide({ ...guest, ...named('Hannibal, ¿qué hora es en Nueva York?'), speaker: OTHER, lang: 'es' });
  assert.strictEqual(d.action, 'answer'); assert.strictEqual(d.replyLanguage, 'spanish');
});

t('demo: a guest cannot answer his question for Fred', () => {
  const d = A.decide({ ...guest, text: 'yes, go ahead', speaker: OTHER, inConversation: true, repliesToQuestion: true, lang: 'en' });
  assert.strictEqual(d.action, 'silent');
  assert.ok(/another voice/.test(d.reason), d.reason);
});

t('"his name said about him" is still not to him in guest mode', () => {
  const d = A.decide({ ...guest, text: 'This is Hannibal, my assistant', mentionsName: true, speaker: FRED, lang: 'en' });
  assert.strictEqual(d.action, 'silent', JSON.stringify(d));
});

t('outside guest mode: no "brief" clarifying line for a fragment or an unsure line', () => {
  const frag = A.decide({ ...base, text: 'what is it?', speaker: MID, inConversation: true, othersInFrame: 1, lang: 'en' });
  assert.strictEqual(frag.action, 'silent', JSON.stringify(frag));
  const low = A.decide({ ...base, text: 'can you turn it down a bit', speaker: MID, inConversation: true, othersInFrame: 1, lang: 'en', confidence: 'low' });
  assert.strictEqual(low.action, 'silent', JSON.stringify(low));
  const ok = A.decide({ ...base, text: 'can you turn it down a bit', speaker: MID, inConversation: true, othersInFrame: 1, lang: 'en', confidence: 'high' });
  assert.strictEqual(ok.action, 'brief', 'a clear request still gets one short line');
});

// ── guest mode on / off ──
t('guest mode: on with a second voice, off after 3 minutes of only Fred', () => {
  const g = E.createGuestMode();
  const t0 = 1_000_000;
  assert.strictEqual(g.observe({ speaker: 'fred', now: t0 }), null);
  assert.strictEqual(g.isOn(t0), false);
  assert.strictEqual(g.observe({ speaker: 'other', now: t0 + 1000 }), 'on');
  assert.strictEqual(g.state(t0 + 1000).why, 'another voice');
  assert.strictEqual(g.observe({ speaker: 'fred', now: t0 + 120000 }), null, 'still on after 2 min');
  assert.strictEqual(g.isOn(t0 + 120000), true);
  assert.strictEqual(g.observe({ speaker: 'fred', now: t0 + 1000 + 3 * 60000 + 1 }), 'off');
  assert.strictEqual(g.isOn(t0 + 1000 + 3 * 60000 + 1), false);
});

t('guest mode: someone else on camera switches it on too; each new sign keeps it on', () => {
  const g = E.createGuestMode();
  assert.strictEqual(g.observe({ speaker: 'fred', othersInFrame: 1, now: 0 }), 'on');
  assert.strictEqual(g.state(0).why, 'someone else on camera');
  g.observe({ speaker: 'other', now: 170000 });
  assert.strictEqual(g.isOn(170000 + 170000), true);
});

t('guest mode by hand: "Hannibal, demo mode" stays on with only Fred; "guest mode off" ends it', () => {
  const g = E.createGuestMode();
  g.setManual(true, 0);
  assert.strictEqual(g.isOn(30 * 60000), true);
  assert.strictEqual(g.state(30 * 60000).manual, true);
  assert.strictEqual(g.isOn(2 * 60 * 60000 + 1), false, 'by hand lasts at most 2 h');
  g.setManual(true, 0); g.observe({ speaker: 'other', now: 1000 });
  g.setManual(false, 2000);
  assert.strictEqual(g.isOn(2000), false);
});

t('"guest mode off" holds while the guests are still on camera; a new guest after a quiet spell turns it on again', () => {
  const g = E.createGuestMode();
  g.observe({ speaker: 'fred', othersInFrame: 1, now: 0 });
  assert.strictEqual(g.isOn(0), true);
  g.setManual(false, 1000);
  for (let s = 2000; s < 10 * 60000; s += 5000) { g.observe({ speaker: 'other', othersInFrame: 1, now: s }); assert.strictEqual(g.isOn(s), false, `still off at ${s}`); }
  // Guests gone: 3 min of only Fred, then someone new arrives.
  const quiet = 10 * 60000 + 3 * 60000 + 1;
  g.observe({ speaker: 'fred', othersInFrame: 0, now: quiet });
  assert.strictEqual(g.observe({ speaker: 'other', now: quiet + 1000 }), 'on');
});

t('guest commands', () => {
  for (const s of ['Hannibal, demo mode', 'guest mode on', "I'm giving a demo", 'gastmodus aan', 'I have guests']) assert.strictEqual(E.guestCommand(s), 'on', s);
  for (const s of ['guest mode off', 'demo mode off', 'the demo is over', 'end guest mode', 'gastmodus uit', 'the guests are gone']) assert.strictEqual(E.guestCommand(s), 'off', s);
  for (const s of ['what is on my calendar', 'demonstrate this to me', 'guest list for Friday']) assert.strictEqual(E.guestCommand(s), null, s);
});

// ── background audio / language ──
t('background: short unsure fragments, noises and a stray other-language bit are dropped', () => {
  const bg = (text, o = {}) => E.backgroundFragment({ text, confidence: 'medium', lang: 'en', convLanguage: 'english', ...o });
  assert.strictEqual(bg('Huh.').drop, true);
  assert.strictEqual(bg('Ahem.').drop, true);
  assert.strictEqual(bg('Woo-woo-woo-woo-woo-woo.').drop, true);
  assert.strictEqual(bg('Ha ha ha.').drop, true);
  assert.strictEqual(bg('Music').drop, true);
  assert.strictEqual(bg('Good lady there.', { confidence: 'low' }).drop, true);
  assert.strictEqual(bg('Muy bien, gracias.', { lang: 'es' }).drop, true, 'a stray Spanish fragment');
  assert.strictEqual(bg('Grazius.', { lang: 'it' }).drop, true);
  // kept:
  assert.strictEqual(bg('Muy bien, gracias.', { lang: 'es', confidence: 'high' }).drop, false, 'a clear line stays for the addressee check');
  assert.strictEqual(bg('Hannibal, que hora es', { lang: 'es', mentionsName: true, confidence: 'low' }).drop, false, 'his name is never dropped');
  assert.strictEqual(bg('ja', { lang: 'nl', pending: true, confidence: 'low' }).drop, false, 'an answer to his open question is never dropped');
  assert.strictEqual(bg('Okay.').drop, false, '"okay" is a real answer');
  assert.strictEqual(bg('oui', { lang: 'fr', repliesToQuestion: true }).drop, false);
  assert.strictEqual(bg('Zet de muziek wat zachter alsjeblieft', { lang: 'nl', confidence: 'low' }).drop, false, 'a full sentence is left to the other checks');
  assert.strictEqual(bg('Ja, dat klopt', { lang: 'nl', convLanguage: 'dutch' }).drop, false, 'the language he is spoken to in');
});

t('language: Fred asking in Dutch with his name is answered (in English); a guest in Spanish without it is not', () => {
  const nl = A.decide({ ...guest, ...named('Hannibal, wat staat er morgen in mijn agenda?'), speaker: FRED, lang: 'nl' });
  assert.strictEqual(nl.action, 'answer'); assert.strictEqual(nl.replyLanguage, 'english');
  const es = A.decide({ ...base, text: 'Muy bien, gracias, y tú?', speaker: OTHER, inConversation: true, lang: 'es' });
  assert.strictEqual(es.action, 'silent');
});

// ── the wake word and "Hannibal stop" still work ──
t('wake word: "Hannibal" (and its mishearings) still wakes him, also in guest mode', () => {
  for (const s of ['Hannibal, open Spotify', 'Annable, what time is it', 'Hey Hannibal.', 'They handle, play music']) {
    assert.ok(NameGate.mentionsName(s), s);
    const d = A.decide({ ...guest, text: s, mentionsName: true, speaker: NONE, lang: 'en' });
    assert.strictEqual(d.action, 'answer', s);
    assert.strictEqual(E.backgroundFragment({ text: s, mentionsName: true, confidence: 'low', lang: 'en' }).drop, false);
  }
});

t('"Hannibal stop" is never dropped as a fragment', () => {
  const s = 'Hannibal stop';
  assert.ok(NameGate.mentionsName(s));
  assert.strictEqual(E.backgroundFragment({ text: s, mentionsName: true, confidence: 'low', lang: 'es' }).drop, false);
  assert.strictEqual(A.decide({ ...guest, text: s, mentionsName: true, speaker: MID, lang: 'en' }).action, 'answer');
});

t('the log line shows guest mode and every decision has a reason', () => {
  const d = A.decide({ ...guest, text: 'nice weather today', speaker: FRED, lang: 'en' });
  assert.ok(/\{guest mode\}$/.test(A.tagLine(d)), A.tagLine(d));
  assert.strictEqual(d.reason, 'guest mode: no name');
});

console.log(`${n} passed${process.exitCode ? ', some FAILED' : ''}`);
