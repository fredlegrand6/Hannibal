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
  ['fred',  'conversation', false, true],  ['fred',  'conversation', true, false],   // alone: no name needed (2 Dec)
  ['short', 'conversation', false, false], ['none',  'conversation', false, false],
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

t('never a "brief" clarifying line any more', () => {
  for (const conf of ['low', 'medium', 'high']) {
    const d = A.decide({ ...base, text: 'can you turn it down a bit', speaker: MID, inConversation: true, othersInFrame: 1, lang: 'en', confidence: conf });
    assert.strictEqual(d.action, 'silent', JSON.stringify(d));
  }
});

// ── guest mode on / off ──
t('guest mode: on with a second voice (two sure lines), off after 3 minutes of only Fred', () => {
  const g = E.createGuestMode();
  const t0 = 1_000_000;
  assert.strictEqual(g.observe({ speaker: 'fred', now: t0 }), null);
  assert.strictEqual(g.isOn(t0), false);
  assert.strictEqual(g.observe({ speaker: 'other', now: t0 + 500 }), null, 'one stray line is not a guest');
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
  g.observe({ speaker: 'other', now: quiet + 500 });
  assert.strictEqual(g.observe({ speaker: 'other', now: quiet + 1000 }), 'on');
});

// 2 Dec 2026: Fred alone, his bare "Hannibal." tagged "other" (sim 0.05-0.11)
// switched guest mode on, and "put guest mode off" was then ignored.
t('2 Dec: a short "Hannibal." tagged other does not switch guest mode on', () => {
  const g = E.createGuestMode();
  for (let i = 0; i < 6; i++) {
    assert.strictEqual(g.observe({ speaker: 'other', seconds: 1.1, text: 'Hannibal.', now: i * 20000 }), null);
    assert.strictEqual(g.observe({ speaker: 'other', seconds: 3.5, text: 'Hannibal.', now: i * 20000 + 5000 }), null, 'one word is not sure');
    assert.strictEqual(g.observe({ speaker: 'other', seconds: 1.4, text: 'Hey Hannibal, have you', now: i * 20000 + 9000 }), null, 'under 2 s is not sure');
  }
  assert.strictEqual(g.isOn(130000), false);
  // A real guest talking: two longer lines.
  g.observe({ speaker: 'other', seconds: 2.6, text: 'Do some shopping later on today', now: 200000 });
  assert.strictEqual(g.observe({ speaker: 'other', seconds: 3.1, text: 'and then we go to the beach', now: 230000 }), 'on');
});

t('two sure other lines must fall within 2 minutes', () => {
  const g = E.createGuestMode();
  g.observe({ speaker: 'other', seconds: 3, words: 5, now: 0 });
  assert.strictEqual(g.observe({ speaker: 'other', seconds: 3, words: 5, now: 2 * 60000 + 1 }), null);
  assert.strictEqual(g.observe({ speaker: 'other', seconds: 3, words: 5, now: 2 * 60000 + 30000 }), 'on');
});

t('on by itself: off after 30 min at the latest, even with another voice now and then', () => {
  const g = E.createGuestMode();
  g.observe({ speaker: 'other', now: 0 }); g.observe({ speaker: 'other', now: 1000 });
  assert.strictEqual(g.isOn(1000), true);
  for (let s = 60000; s < 30 * 60000; s += 60000) { g.observe({ speaker: 'other', now: s }); assert.strictEqual(g.isOn(s), true, `on at ${s}`); }
  assert.strictEqual(g.state(29 * 60000).maxInS, 60 + 1);
  assert.strictEqual(g.isOn(30 * 60000 + 1001), false, 'time limit');
  assert.strictEqual(g.observe({ speaker: 'fred', now: 30 * 60000 + 2000 }), 'off');
  // The guest is still talking: it has to be heard again (two lines) to come back on.
  assert.strictEqual(g.observe({ speaker: 'other', now: 30 * 60000 + 5000 }), null);
  assert.strictEqual(g.observe({ speaker: 'other', now: 30 * 60000 + 8000 }), 'on');
});

t('the time limits can be set (HANNIBAL_GUEST_OFF_MIN / HANNIBAL_GUEST_MAX_MIN)', () => {
  const g = E.createGuestMode({ offAfterMs: 60000, autoMaxMs: 5 * 60000 });
  g.observe({ speaker: 'other', now: 0 }); g.observe({ speaker: 'other', now: 1000 });
  assert.strictEqual(g.isOn(60000), true);
  assert.strictEqual(g.isOn(61001), false, 'off after 1 min without another voice');
  const s = g.state(30000);
  assert.strictEqual(s.offInS, 31);
  assert.strictEqual(s.maxInS, 271);
});

t('setManual (voice, voice.guestMode tool, desk toggle) returns the new state', () => {
  const g = E.createGuestMode();
  g.observe({ speaker: 'other', now: 0 }); g.observe({ speaker: 'other', now: 1000 });
  const off = g.setManual(false, 2000);
  assert.strictEqual(off.on, false); assert.strictEqual(off.heldOff, true);
  const on = g.setManual(true, 3000);
  assert.strictEqual(on.on, true); assert.strictEqual(on.manual, true); assert.strictEqual(on.manualInS, 2 * 60 * 60 - 0);
});

t('guest commands', () => {
  for (const s of ['Hannibal, demo mode', 'guest mode on', "I'm giving a demo", 'gastmodus aan', 'I have guests']) assert.strictEqual(E.guestCommand(s), 'on', s);
  for (const s of ['guest mode off', 'demo mode off', 'the demo is over', 'end guest mode', 'gastmodus uit', 'the guests are gone',
    'Put guest mode off.', 'Hey Hannibal, put guest mood off.', 'turn off guest mode', 'switch off guest mode']) assert.strictEqual(E.guestCommand(s), 'off', s);
  assert.strictEqual(E.guestCommand('guest mood on'), 'on');
  for (const s of ['what is on my calendar', 'demonstrate this to me', 'guest list for Friday']) assert.strictEqual(E.guestCommand(s), null, s);
});

// Codex review of #76: only a line that is nothing but the switch may skip the
// name check in guest mode; a sentence that mentions guests is not a switch.
t('direct guest switch: plain on/off lines only, not a mention of guests', () => {
  for (const [s, want] of [['guest mode off', 'off'], ['Put guest mode off.', 'off'], ['Hey Hannibal, put guest mood off.', 'off'],
    ['turn off guest mode', 'off'], ['switch off the guest mode please', 'off'], ['the demo is over', 'off'], ['end guest mode', 'off'],
    ['gastmodus uit', 'off'], ['Hannibal, demo mode', 'on'], ['Guest mode on.', 'on'], ['turn on guest mode', 'on']]) {
    assert.strictEqual(E.directGuestSwitch(s), want, s);
  }
  for (const s of ['Robert, I have guests coming tomorrow', 'I have guests coming tomorrow', 'I think guest mode is broken',
    'guest mode is not working right', 'we talked about demo mode yesterday', 'Hannibal, why is guest mode on?', 'guest list for Friday']) {
    assert.strictEqual(E.directGuestSwitch(s), null, s);
  }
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

// ── 2 Dec: the lines that got through on 1 Dec ──
const B = require('./barge-in');
t('1 Dec false wakes: "Er að því sér að þau?", "Bye.", "Go, you, you, Pauline." are not for him', () => {
  for (const text of ['Er að því sér að þau?', 'Bye.', 'Go, you, you, Pauline.']) {
    assert.strictEqual(NameGate.mentionsName(text), false, `no "Hannibal" in ${text}`);
    // heard over his voice: no wake any more, only "Hannibal" or a reply to his question counts
    const d = A.decide({ ...base, text, speaker: NONE, inConversation: true, lang: 'en' });
    assert.strictEqual(d.action, 'silent', `${text} → ${JSON.stringify(d)}`);
  }
  // Over his voice, the TV can't cut him off any more:
  assert.strictEqual(B.decide('Er að því sér að þau?', ['Sure, going back to sleep now.'], { mentionsName: NameGate.mentionsName, confidence: 'medium' }).barge, false);
  assert.strictEqual(B.decide('Go, you, you, Pauline.', ['Sure, going back to sleep now.'], { mentionsName: NameGate.mentionsName, confidence: 'low' }).barge, false);
  // …but Fred still can: his name, a stop word, or a clear sentence of his own.
  assert.strictEqual(B.decide('Hannibal stop', ['Sure, going back to sleep now.'], { mentionsName: NameGate.mentionsName, confidence: 'low' }).barge, true);
  assert.strictEqual(B.decide('wait wait', ['Sure, going back to sleep now.'], { mentionsName: NameGate.mentionsName, confidence: 'low' }).barge, true);
  assert.strictEqual(B.decide('no I meant the meeting on Thursday', ['Sure, going back to sleep now.'], { mentionsName: NameGate.mentionsName, confidence: 'high' }).barge, true);
});

t('a reply without his name counts only when his last line was a question (the controller keeps it to 15 s)', () => {
  const yes = A.decide({ ...base, text: 'Let\'s do it.', speaker: NONE, inConversation: true, repliesToQuestion: true, lang: 'en' });
  assert.strictEqual(yes.action, 'answer'); assert.strictEqual(yes.reason, 'reply to his question');
  const no = A.decide({ ...base, text: 'Let\'s ask Claude.', speaker: NONE, inConversation: true, lang: 'en' });
  assert.strictEqual(no.action, 'silent');
  const toRobert = A.decide({ ...base, text: 'Robert, can you get the door', speaker: FRED, repliesToQuestion: true, lang: 'en' });
  assert.strictEqual(toRobert.action, 'silent', 'said to someone else is not a reply to him');
});

t('the mic opened by hand (not always-listen) is for him', () => {
  const d = A.decide({ ...base, text: 'what time is it', speaker: NONE, micOpened: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer'); assert.strictEqual(d.reason, 'mic opened for him');
  assert.strictEqual(A.decide({ ...base, text: 'what time is it', speaker: OTHER, micOpened: true, lang: 'en' }).action, 'silent', 'still not a clearly other voice');
});

t('English with a Dutch-sounding tag from Whisper is not a "language switch" any more (server tags it en)', () => {
  const { tagLanguage } = require('../electron/services/stt-filter');
  assert.strictEqual(tagLanguage('dutch', 'I was wondering, how is your ears doing now, now that we updated them?'), 'en');
  assert.strictEqual(tagLanguage('dutch', 'Hey Hannibal, go back to sleep.'), 'en');
  assert.strictEqual(tagLanguage('english', 'Ja, dat is heel goed, doe maar'), 'nl');
  assert.strictEqual(tagLanguage('french', 'Bonjour'), 'fr', 'too few words: keep Whisper\'s guess');
});

t('the log line shows guest mode and every decision has a reason', () => {
  const d = A.decide({ ...guest, text: 'nice weather today', speaker: FRED, lang: 'en' });
  assert.ok(/\{guest mode\}$/.test(A.tagLine(d)), A.tagLine(d));
  assert.strictEqual(d.reason, 'guest mode: no name, not a reply to his question');
});


t('10 Dec: TV voices do not switch guest mode on while the camera sees only Fred; a person on camera still does', () => {
  const g = E.createGuestMode();
  const tv = { speaker: 'other', seconds: 6, words: 12, aloneOnCamera: true };
  for (let i = 0; i < 5; i++) assert.strictEqual(g.observe({ ...tv, now: 1000 + i * 10000 }), null);
  assert.strictEqual(g.isOn(60000), false);
  assert.strictEqual(g.observe({ speaker: 'other', seconds: 6, words: 12, othersInFrame: 1, now: 70000 }), 'on');
  const h = E.createGuestMode();   // camera off / unknown: voices still count as before
  h.observe({ speaker: 'other', seconds: 6, words: 12, now: 1000 });
  assert.strictEqual(h.observe({ speaker: 'other', seconds: 6, words: 12, now: 5000 }), 'on');
});

t('10 Dec 07:23: guest mode from a camera blip ends as soon as the camera sees only Fred; demo mode by hand stays', () => {
  const g = E.createGuestMode();
  assert.strictEqual(g.observe({ speaker: 'unknown', othersInFrame: 1, now: 0 }), 'on');
  assert.strictEqual(g.observe({ speaker: 'fred', aloneOnCamera: true, now: 30000 }), 'off');
  assert.strictEqual(g.isOn(31000), false);
  const h = E.createGuestMode();
  h.setManual(true, 0);
  h.observe({ speaker: 'fred', aloneOnCamera: true, now: 30000 });
  assert.strictEqual(h.isOn(31000), true, 'demo mode by hand');
});

console.log(`${n} passed${process.exitCode ? ', some FAILED' : ''}`);
