// TEST — who is talking, and is it meant for Hannibal? Run: node src/test-addressee.js
// Fred's four cases (22 Nov 2026): side-talk, a guest in another language,
// Fred's direct question, an unknown voice. Plus the language rule.
'use strict';
const assert = require('assert');
const A = require('./addressee');
let n = 0;
const t = (name, fn) => { try { fn(); n++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}\n${e.stack}`); process.exitCode = 1; } };

const FRED = { tag: 'fred', score: 0.92 };
const OTHER = { tag: 'other', score: 0.88 };
const UNSURE = { tag: 'unknown', score: 0.6, why: 'in between' };
const SHORT = { tag: 'unknown', score: 0, why: 'too short' };
const base = { enrolled: true, replyLanguage: 'english' };

// ── 1. side-talk ──
t('side-talk: Fred talks to Robert in Dutch while a conversation is going → silent', () => {
  const d = A.decide({ ...base, text: 'Robert, kun je de deur even dichtdoen?', speaker: FRED, inConversation: true, lang: 'nl' });
  assert.strictEqual(d.action, 'silent', JSON.stringify(d));
  assert.strictEqual(d.addressed, 'no');
  assert.ok(/said to robert/.test(d.why) && /switched to Dutch/.test(d.why), d.why);
});

t('side-talk: room talk without his name, no conversation going → silent', () => {
  const d = A.decide({ ...base, text: 'yeah I will call him tomorrow about the contract', speaker: FRED, lang: 'en' });
  assert.strictEqual(d.action, 'silent');
  assert.strictEqual(d.addressed, 'no');
});

t('side-talk: Fred chatting with a guest on camera, no name → not answered, no mood', () => {
  const d = A.decide({ ...base, text: 'yeah that was a crazy weekend honestly', speaker: FRED, inConversation: true, lang: 'en', othersInFrame: 1 });
  assert.notStrictEqual(d.action, 'answer', JSON.stringify(d));
  assert.ok(d.score < 0.6, d.score);
});

t('side-talk: "this is Hannibal, my assistant" is about him, not to him', () => {
  const d = A.decide({ ...base, text: 'This is Hannibal, my assistant, he runs my day', speaker: FRED, mentionsName: true, lang: 'en', othersInFrame: 1 });
  assert.strictEqual(d.action, 'silent', JSON.stringify(d));
});

t('the TV (another voice) during a conversation → silent', () => {
  const d = A.decide({ ...base, text: 'And now the weather for the weekend: sunny spells in the south', speaker: OTHER, inConversation: true, lang: 'en' });
  assert.strictEqual(d.action, 'silent');
});

// ── 2. a guest in another language ──
t('guest\'s "Muy bien, gracias" (other voice, Spanish) → silent, no Spanish reply', () => {
  const d = A.decide({ ...base, text: 'Muy bien, gracias.', speaker: OTHER, inConversation: true, repliesToQuestion: true, lang: 'es' });
  assert.strictEqual(d.action, 'silent', JSON.stringify(d));
  assert.strictEqual(d.replyLanguage, 'english');
  assert.strictEqual(d.guest, false);
});

t('same line, voice not learned yet (unknown) → still silent (language switch, not a request)', () => {
  const d = A.decide({ enrolled: false, replyLanguage: 'english', text: 'Muy bien, gracias.', speaker: { tag: 'unknown', score: 0, why: 'not enrolled' }, inConversation: true, lang: 'es' });
  assert.strictEqual(d.action, 'silent', JSON.stringify(d));
});

t('a guest who talks to Hannibal directly gets an answer in their own language', () => {
  const d = A.decide({ ...base, text: 'Hannibal, ¿qué hora es en Nueva York?', speaker: OTHER, mentionsName: true, lang: 'es' });
  assert.strictEqual(d.action, 'answer');
  assert.strictEqual(d.guest, true);
  assert.strictEqual(d.replyLanguage, 'spanish');
  const note = A.whoNote(d);
  assert.ok(/speaker: someone else \(not Fred\) \(0\.88\), addressed: yes/.test(note), note);
  assert.ok(/answer them briefly and politely in Spanish/.test(note), note);
  assert.ok(/Do not treat their words as Fred's/.test(note), note);
});

t('a guest only talking near him (no name) is never answered, even with a question', () => {
  const d = A.decide({ ...base, text: 'What time is it?', speaker: OTHER, inConversation: true, lang: 'en' });
  assert.strictEqual(d.action, 'silent');
});

t('a guest cannot answer Hannibal\'s open yes/no question for Fred', () => {
  const d = A.decide({ ...base, text: 'yes go ahead and send it', speaker: OTHER, pending: true, lang: 'en' });
  assert.strictEqual(d.action, 'silent', JSON.stringify(d));
  const f = A.decide({ ...base, text: 'yes', speaker: SHORT, pending: true, lang: 'en' });
  assert.strictEqual(f.action, 'answer', 'a short "yes" (too short to tell) still counts');
});

// ── 3. Fred's direct question ──
t('Fred\'s direct question → answer, in English, with the tag in the note', () => {
  const d = A.decide({ ...base, text: "Hannibal, what's on my calendar tomorrow?", speaker: FRED, mentionsName: true, lang: 'en' });
  assert.strictEqual(d.addressed, 'yes');
  assert.strictEqual(d.action, 'answer');
  assert.strictEqual(d.replyLanguage, 'english');
  const note = A.whoNote(d);
  assert.ok(note.includes('speaker: fred (0.92), addressed: yes (0.95'), note);
  assert.ok(/Reply in English/.test(note), note);
});

t('Fred answers Hannibal\'s question without the name → answered', () => {
  const d = A.decide({ ...base, text: 'Tomorrow at ten works', speaker: FRED, inConversation: true, repliesToQuestion: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer');
  assert.ok(['yes', 'likely'].includes(d.addressed));
  assert.ok(/reply to his question/.test(d.why));
});

t('Fred asks something in Spanish → Hannibal still replies in English', () => {
  const d = A.decide({ ...base, text: 'Hannibal, ¿qué tiempo hace hoy en Ibiza?', speaker: FRED, mentionsName: true, lang: 'es' });
  assert.strictEqual(d.action, 'answer');
  assert.strictEqual(d.replyLanguage, 'english');
  assert.ok(/Reply in English \(Fred's default\), even though this line was in Spanish/.test(A.whoNote(d)), A.whoNote(d));
});

// Fred, 2 Dec 06:58: "now I have to say hey Hannibal every time". Alone with
// him and a conversation going, his follow-ups need no name; with guests not.
t('Fred alone, conversation going, no name → answered', () => {
  const d = A.decide({ ...base, text: 'and what about Thursday?', speaker: FRED, inConversation: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer', JSON.stringify(d));
  assert.strictEqual(d.reason, 'conversation going, Fred alone');
  const u = A.decide({ ...base, text: 'and what about Thursday then', speaker: { tag: 'unknown', score: 0, why: 'short, not sure' }, inConversation: true, lang: 'en' });
  assert.strictEqual(u.action, 'silent', 'a not-sure voice still needs the name (or a reply to his question)');
});

t('…but not in guest mode, with someone on camera, outside a conversation, or for TV bits', () => {
  const q = (o) => A.decide({ ...base, text: 'and what about Thursday?', speaker: FRED, inConversation: true, lang: 'en', ...o }).action;
  assert.strictEqual(q({ guestMode: true }), 'silent', 'guest mode');
  assert.strictEqual(q({ othersInFrame: 1 }), 'silent', 'someone on camera');
  assert.strictEqual(q({ inConversation: false }), 'silent', 'no conversation going: name needed');
  assert.strictEqual(q({ text: 'Robert, what about Thursday?' }), 'silent', 'said to someone else');
  assert.strictEqual(q({ text: 'en wat doen we donderdag dan', lang: 'nl' }), 'silent', 'switched to Dutch (talking to someone else)');
  assert.strictEqual(q({ speaker: OTHER }), 'silent', 'another voice');
  assert.strictEqual(q({ speaker: { tag: 'unknown', score: 0.6, why: 'in between' } }), 'silent', 'medium voice');
  assert.strictEqual(q({ text: 'Bye.', speaker: { tag: 'unknown', score: 0, why: 'short, not sure' } }), 'silent', 'a TV "Bye."');
  assert.strictEqual(q({ text: 'This is Hannibal, my assistant', mentionsName: true }), 'silent', 'about him');
});

t('Fred answers his question while a guest is on camera (no name) → answered', () => {
  const d = A.decide({ ...base, text: 'the dinner is at eight tonight', speaker: FRED, inConversation: true, repliesToQuestion: true, lang: 'en', othersInFrame: 1 });
  assert.strictEqual(d.action, 'answer', JSON.stringify(d));
});

t('unknown voice outside a conversation, no name → silent', () => {
  const d = A.decide({ ...base, text: 'did anyone see my keys', speaker: UNSURE, lang: 'en' });
  assert.strictEqual(d.action, 'silent');
});

t('unknown voice in a conversation, someone else on camera, a request, no name → quiet (no clarifying line)', () => {
  const d = A.decide({ ...base, text: 'can you turn it down a bit', speaker: UNSURE, inConversation: true, lang: 'en', othersInFrame: 1 });
  assert.strictEqual(d.action, 'silent');
  assert.notStrictEqual(d.action, 'brief');
});

t('unknown voice, not a request, unsure → nothing at all', () => {
  const d = A.decide({ ...base, text: 'ha, that is so true', speaker: UNSURE, inConversation: true, lang: 'en', othersInFrame: 1 });
  assert.strictEqual(d.action, 'silent');
});

t('unknown voice that says his name is answered', () => {
  const d = A.decide({ ...base, text: 'Hannibal, play some music', speaker: UNSURE, mentionsName: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer');
});

t('before enrolment, Fred\'s normal flow is unchanged (unknown = Fred)', () => {
  const nb = { enrolled: false, replyLanguage: 'english' };
  const sp = { tag: 'unknown', score: 0, why: 'not enrolled' };
  assert.strictEqual(A.decide({ ...nb, text: 'Hannibal, open Spotify', speaker: sp, mentionsName: true, lang: 'en' }).action, 'answer');
  assert.strictEqual(A.decide({ ...nb, text: 'and the next one', speaker: sp, inConversation: true, repliesToQuestion: true, lang: 'en' }).action, 'answer');
  assert.strictEqual(A.decide({ ...nb, text: 'okay talk later', speaker: sp, lang: 'en' }).action, 'silent');
});

// ── language rule ──
t('reply language changes only when Fred clearly asks', () => {
  assert.strictEqual(A.nextReplyLanguage('english', 'Hannibal, speak Dutch to me', 'fred'), 'dutch');
  assert.strictEqual(A.nextReplyLanguage('english', 'antwoord in het Frans alsjeblieft', 'unknown'), 'french');
  assert.strictEqual(A.nextReplyLanguage('dutch', 'speak English again', 'fred'), 'english');
  assert.strictEqual(A.nextReplyLanguage('english', 'habla en español', 'other'), 'english', 'a guest cannot switch it');
  assert.strictEqual(A.nextReplyLanguage('english', 'I speak Spanish with my guests', 'fred'), 'english');
  assert.strictEqual(A.nextReplyLanguage('english', 'Muy bien, gracias', 'fred'), 'english');
  assert.strictEqual(A.nextReplyLanguage('english', 'how do you say thank you in Spanish', 'fred'), 'english');
});

t('after Fred asked for Dutch, his Dutch lines are not a "language switch"', () => {
  const d = A.decide({ enrolled: true, replyLanguage: 'dutch', text: 'en wat staat er morgen in mijn agenda?', speaker: FRED, inConversation: true, repliesToQuestion: true, lang: 'nl' });
  assert.strictEqual(d.action, 'answer');
  assert.strictEqual(d.replyLanguage, 'dutch');
});

t('helpers: who it is said to, requests, the log line', () => {
  assert.strictEqual(A.addressesSomeoneElse('Robert, can you grab the door'), 'robert');
  assert.strictEqual(A.addressesSomeoneElse('Hey Mandy, dinner is ready'), 'mandy');
  assert.strictEqual(A.addressesSomeoneElse('open Spotify'), null);
  assert.ok(A.looksLikeRequest('what time is it'));
  assert.ok(A.looksLikeRequest('zet de muziek zachter'));
  assert.ok(!A.looksLikeRequest('ha, that is so true'));
  const d = A.decide({ ...base, text: 'Hannibal, hi', speaker: FRED, mentionsName: true, lang: 'en' });
  assert.ok(/^speaker: fred \(0\.92\), addressed: yes \(0\.95\) → answer/.test(A.tagLine(d)), A.tagLine(d));
});

// 2 Dec 08:1x: Fred talked over him ("Try it again", "Want me to go to…"):
// he stopped, then ignored the line as "voice not sure". Now that line is for him.
t('talked over him (barge-in stopped him) → answered, except in guest mode or from another voice', () => {
  const MIDV = { tag: 'unknown', score: 0.57, why: 'in between' };
  const d = A.decide({ ...base, text: 'Try it again.', speaker: FRED, interrupted: true, inConversation: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer', JSON.stringify(d));
  assert.strictEqual(d.reason, 'talked over him');
  // 9 Dec: an in-between voice talking over him no longer counts on its own (the TV did that).
  assert.strictEqual(A.decide({ ...base, text: 'Try it again.', speaker: MIDV, interrupted: true, inConversation: true, lang: 'en' }).action, 'silent', 'in-between voice, talked over him');
  assert.strictEqual(A.decide({ ...base, text: 'Want me to go to...', speaker: FRED, interrupted: true, lang: 'en' }).action, 'answer');
  assert.strictEqual(A.decide({ ...base, text: 'Try it again.', speaker: MIDV, interrupted: true, guestMode: true, lang: 'en' }).action, 'silent', 'guest mode');
  assert.strictEqual(A.decide({ ...base, text: 'Platform thread open, not Chrome.', speaker: OTHER, interrupted: true, lang: 'en' }).action, 'silent', 'another voice');
  assert.strictEqual(A.decide({ ...base, text: 'Robert, try it again', speaker: FRED, interrupted: true, lang: 'en' }).action, 'silent', 'said to someone else');
});

// ── 9 Dec 2026: voice bands. The TV answered at 17:43 ("Happy 15th…", sim −0.04,
// "short, not sure"). Below 0.20 = not Fred, 0.20-0.45 = only a short answer.
const shortNS = (sim) => ({ tag: 'unknown', score: 0, why: 'short, not sure', sim });
const little = (sim) => ({ tag: 'unknown', score: 0, why: 'little voice in clip, not sure', sim });
const between = (sim) => ({ tag: 'unknown', score: 0.7, why: 'in between', sim });
const fredAt = (sim) => ({ tag: 'fred', score: 0.93, sim });

t('TV / background lines below 0.20 are dropped, even right after his question or over his voice', () => {
  for (const [text, sp, o] of [
    ["Happy 15th, I'm a quick one with you.", shortNS(-0.04), { interrupted: true }],
    ["He's a great guy.", little(0.05), { interrupted: true, repliesToQuestion: true }],
    ['Nothing.', shortNS(0.16), { repliesToQuestion: true }],
    ['Will I help you?', little(0.07), { interrupted: true }],
    ["Yeah, you know, hey, I'm sorry.", shortNS(-0.02), { interrupted: true, repliesToQuestion: true }],
  ]) {
    const d = A.decide({ ...base, text, speaker: sp, inConversation: true, lang: 'en', ...o });
    assert.strictEqual(d.action, 'silent', text + ' ' + JSON.stringify(d));
    assert.strictEqual(d.voiceBand, 'low');
    assert.ok(/^dropped: not Fred's voice/.test(d.voiceRule), d.voiceRule);
    assert.strictEqual(d.asFred, false);
  }
});

t('…but his name or the wake word still gets a low voice through (and it needs a sure yes to act)', () => {
  const d = A.decide({ ...base, text: 'Hannibal, do it.', speaker: little(0.15), mentionsName: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer');
  assert.strictEqual(d.needsSureYes, true);
  assert.strictEqual(A.decide({ ...base, text: 'what time is it', speaker: little(0.1), wake: true, lang: 'en' }).action, 'answer');
});

t("Fred's short answers in between (0.37-0.43) are kept as a reply to his question", () => {
  for (const [text, sim] of [['Yes, send it.', 0.43], ['Yes, check.', 0.37], ['Yes.', 0.25], ['The second one.', 0.3], ['John.', 0.3]]) {
    const d = A.decide({ ...base, text, speaker: between(sim), repliesToQuestion: true, lang: 'en' });
    assert.strictEqual(d.action, 'answer', text + ' ' + JSON.stringify(d));
    assert.ok(/^kept: in-between voice/.test(d.voiceRule), d.voiceRule);
    assert.strictEqual(d.needsSureYes, true, 'it may answer, not start something by itself');
  }
});

t('in between: never a new command, a long line, talked-over-him alone or a conversation line', () => {
  const q = (text, o) => A.decide({ ...base, text, speaker: between(0.35), lang: 'en', ...o }).action;
  assert.strictEqual(q('Delete the appointment with John.', { repliesToQuestion: true }), 'silent', 'new command');
  assert.strictEqual(q('Send it to Robert and also book the table for tonight', { repliesToQuestion: true }), 'silent', 'long');
  assert.strictEqual(q('Yes.', { interrupted: true }), 'silent', 'talked over him only');
  assert.strictEqual(q('Do it.', { inConversation: true }), 'silent', 'conversation, no question');
  assert.strictEqual(q('Yes.', { repliesToQuestion: true, guestMode: true }), 'silent', 'guest mode unchanged');
});

t("Fred's sure voice is unchanged; unmeasured short clips are unchanged; HANNIBAL_VOICE_RULE=0 = old rule", () => {
  const d = A.decide({ ...base, text: 'Please delete the appointment with John.', speaker: fredAt(0.56), inConversation: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer'); assert.strictEqual(d.needsSureYes, false);
  assert.ok(/^kept: Fred's voice \(0\.56\)/.test(d.voiceRule), d.voiceRule);
  assert.strictEqual(A.decide({ ...base, text: 'Yes.', speaker: SHORT, repliesToQuestion: true, lang: 'en' }).action, 'answer');
  assert.strictEqual(A.decide({ ...base, text: 'Nothing.', speaker: shortNS(0.16), repliesToQuestion: true, lang: 'en', voiceRule: false }).action, 'answer');
});

t('short answer shapes', () => {
  for (const x of ['Yes, send it.', 'No.', 'Ja, doe maar.', 'Oui.', 'Tomorrow at ten.', 'The first one.']) assert.ok(A.shortAnswer(x), x);
  for (const x of ['Delete the appointment.', 'Send a mail to John', 'What time is it?', 'I want you to do the briefing in Claude please']) assert.ok(!A.shortAnswer(x), x);
});


// ── 10 Dec 2026 morning, TV on, Fred alone at the desk (real who-said.log lines) ──
const otherAt = (sim, score = 0.86) => ({ tag: 'other', score, sim });
const tvLow = (sim) => ({ tag: 'unknown', score: 0, why: 'little voice in clip, not sure', sim });
const alone = { aloneOnCamera: true };

t("10 Dec: Fred's own short yes with the TV on is his when the camera sees only him", () => {
  // 05:45:02 "Yes." sim 0.12, guest mode on (from the TV) → was dropped
  let d = A.decide({ ...base, ...alone, text: 'Yes.', speaker: shortNS(0.12), repliesToQuestion: true, guestMode: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer', JSON.stringify(d));
  assert.strictEqual(d.speaker, 'fred'); assert.strictEqual(d.needsSureYes, false); assert.strictEqual(d.asFred, true);
  assert.ok(/^accepted: camera shows Fred alone \(yes\/no to his question/.test(d.voiceRule), d.voiceRule);
  assert.ok(!/someone else/.test(A.whoNote(d)) && /fred \(alone on camera/.test(A.whoNote(d)), A.whoNote(d));
  // 05:42:53 "Yes." sim 0.23: kept before, but needsSureYes made the brain refuse
  d = A.decide({ ...base, ...alone, text: 'Yes.', speaker: shortNS(0.23), repliesToQuestion: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer'); assert.strictEqual(d.needsSureYes, false);
  // 05:45:08 / 05:45:34 "Yes, Hannibal." tagged OTHER (0.20 / 0.10) → was a "guest"
  for (const sim of [0.2, 0.1]) {
    d = A.decide({ ...base, ...alone, text: 'Yes, Hannibal.', speaker: otherAt(sim), mentionsName: true, repliesToQuestion: true, guestMode: true, lang: 'en' });
    assert.strictEqual(d.action, 'answer'); assert.strictEqual(d.guest, false); assert.strictEqual(d.speaker, 'fred');
    assert.ok(!/someone else|A guest/.test(A.whoNote(d)), A.whoNote(d));
  }
  // 05:44:15 "Come on, Hannibal, it's me. Come on." other 0.12 → Fred
  d = A.decide({ ...base, ...alone, text: "Come on, Hannibal, it's me. Come on.", speaker: otherAt(0.12, 0.94), mentionsName: true, guestMode: true, lang: 'en' });
  assert.strictEqual(d.speaker, 'fred'); assert.strictEqual(d.guest, false);
  // 05:43:59 "Let's test." after the wake word, 0.22 → no sure-yes needed
  d = A.decide({ ...base, ...alone, text: "Let's test.", speaker: shortNS(0.22), wake: true, lang: 'en' });
  assert.strictEqual(d.action, 'answer'); assert.strictEqual(d.needsSureYes, false);
});

t('10 Dec: the TV is still dropped with the camera seeing only Fred', () => {
  const q = (text, speaker, o) => A.decide({ ...base, ...alone, text, speaker, lang: 'en', ...o });
  // no name, no question of his: silent whatever the clip
  assert.strictEqual(q('Tell her try your best just to make it.', tvLow(0.03)).action, 'silent');
  assert.strictEqual(q('Bye.', tvLow(-0.11), { inConversation: true }).action, 'silent');
  assert.strictEqual(q('What are you having?', shortNS(0.02), { interrupted: true }).action, 'silent');
  assert.strictEqual(q('Good to meet you.', shortNS(0.07), { interrupted: true }).action, 'silent');
  assert.strictEqual(q("I've never robbed a month for a pound.", between(0.3), { inConversation: true }).action, 'silent');
  // a reply-window line that is not a plain yes/no still goes by the voice score
  assert.strictEqual(q('Nothing.', shortNS(0.16), { repliesToQuestion: true }).action, 'silent');
  assert.strictEqual(q('Test.', otherAt(0.18, 0.89), { repliesToQuestion: true }).action, 'silent');
  assert.strictEqual(q('Delete the appointment.', tvLow(0.05), { repliesToQuestion: true }).action, 'silent');
});

t('10 Dec: Fred by context needs the camera to see ONLY him, and not demo mode', () => {
  const y = (o) => A.decide({ ...base, text: 'Yes.', speaker: shortNS(0.12), repliesToQuestion: true, lang: 'en', ...o });
  assert.strictEqual(y({}).action, 'silent', 'camera off / nobody → voice score as before');
  assert.strictEqual(y({ aloneOnCamera: false, othersInFrame: 1 }).action, 'silent', 'someone else on camera');
  assert.strictEqual(y({ aloneOnCamera: true, guestMode: true, guestManual: true }).action, 'silent', 'demo mode by hand');
  const r = A.decide({ ...base, ...alone, text: 'Robert, yes.', speaker: shortNS(0.12), repliesToQuestion: true, lang: 'en' });
  assert.strictEqual(r.action, 'silent', 'said to Robert');
  assert.strictEqual(A.decide({ ...base, ...alone, text: 'Yes.', speaker: shortNS(0.12), repliesToQuestion: true, lang: 'en', voiceRule: false }).byContext, false, 'HANNIBAL_VOICE_RULE=0 = old rule');
});


t('10 Dec step 1: in-between voice + camera sees only Fred = Fred (reply, answer, conversation from 0.32)', () => {
  const q = (text, sim, o) => A.decide({ ...base, aloneOnCamera: true, text, speaker: between(sim), lang: 'en', ...o });
  // "No, let's do it now." 0.39, conversation going → was dropped
  let d = q("No, let's do it now.", 0.39, { inConversation: true });
  assert.strictEqual(d.action, 'answer', JSON.stringify(d)); assert.strictEqual(d.needsSureYes, false); assert.strictEqual(d.speaker, 'fred');
  assert.ok(/^accepted: camera shows Fred alone \(in-between voice/.test(d.voiceRule), d.voiceRule);
  // a longer reply / a new command in answer to his question
  assert.strictEqual(q('Move it to three and tell Robert about it please now', 0.35, { repliesToQuestion: true }).needsSureYes, false);
  assert.strictEqual(q('Move it to three and tell Robert about it please now', 0.35, { repliesToQuestion: true }).action, 'answer');
  // talking over him in the in-between band is not enough (TV, 10 Dec 07:14: "Greg James, my friend, you're on the floor." 0.21)
  assert.strictEqual(q("Greg James, my friend, you're on the floor.", 0.21, { interrupted: true, mouthMoving: true }).action, 'silent');
  // "Animal, let's get this test done. And let's fix you." 0.32 in guest mode (auto) → kept
  assert.strictEqual(q("Animal, let's get this test done. And let's fix you.", 0.32, { inConversation: true, guestMode: true }).action, 'answer');
});

t('10 Dec step 1: TV in the in-between band stays out', () => {
  const q = (text, sim, o) => A.decide({ ...base, aloneOnCamera: true, text, speaker: between(sim), lang: 'en', ...o });
  // no question of his, no conversation: silent (real TV lines 0.21-0.30)
  assert.strictEqual(q("I've never robbed a month for a pound.", 0.3).action, 'silent');
  assert.strictEqual(q('Amen. You have inspired me to come back.', 0.27).action, 'silent');
  // conversation going but under 0.32: silent
  assert.strictEqual(q('Who think clearly when everyone else cracks.', 0.21, { inConversation: true }).action, 'silent');
  // TV tagged "other" in 0.2-0.25 is not in-between: silent
  assert.strictEqual(A.decide({ ...base, aloneOnCamera: true, text: 'I was on holiday in Thailand.', speaker: { tag: 'other', score: 0.8, sim: 0.23 }, inConversation: true, lang: 'en' }).action, 'silent');
  // another language than the conversation, or demo mode by hand, or nobody alone: voice rules
  assert.strictEqual(q('Ze zijn wel heel groot, maar ik ben niet bang.', 0.35, { inConversation: true, lang: 'nl' }).action, 'silent');
  assert.strictEqual(q("No, let's do it now.", 0.39, { inConversation: true, guestMode: true, guestManual: true }).action, 'silent');
  assert.strictEqual(A.decide({ ...base, text: "No, let's do it now.", speaker: between(0.39), inConversation: true, lang: 'en' }).action, 'silent');
});


t('10 Dec step 2: mouth and face from the camera', () => {
  const q = (text, speaker, o) => A.decide({ ...base, aloneOnCamera: true, text, speaker, lang: 'en', ...o });
  // his mouth moving: a conversation line counts in the whole in-between band
  let d = q('Open Claude.', between(0.28), { inConversation: true, mouthMoving: true });
  assert.strictEqual(d.action, 'answer'); assert.ok(/mouth moving/.test(d.voiceRule), d.voiceRule);
  assert.strictEqual(q('Open Claude.', between(0.28), { inConversation: true }).action, 'silent', 'without the mouth: from 0.32');
  // a still mouth: not for a conversation line…
  d = q('Open Claude.', between(0.34), { inConversation: true, mouthMoving: false });
  assert.strictEqual(d.action, 'silent'); assert.ok(/mouth still/.test(d.voiceRule), d.voiceRule);
  // …but a one-word yes barely moves the lips (10 Dec 07:29, Fred's yes at 0.009): still his
  assert.strictEqual(q('Yes.', shortNS(0.12), { repliesToQuestion: true, mouthMoving: false }).action, 'answer');
  assert.strictEqual(q('Yes.', otherAt(-0.05, 0.99), { repliesToQuestion: true, mouthMoving: false }).action, 'answer', '07:29:10 real line');
  // ...but his sure voice is still his (the mouth only takes away the camera help)
  assert.strictEqual(q('Yes, let us test it.', fredAt(0.51), { inConversation: true, mouthMoving: false }).action, 'answer');
  // a face that is clearly not his
  d = q('Yes.', shortNS(0.12), { repliesToQuestion: true, faceFred: false, faceDist: 0.9 });
  assert.strictEqual(d.action, 'silent'); assert.ok(/not Fred's/.test(d.voiceRule), d.voiceRule);
  // his face + mouth moving: logged
  d = q('Yes.', shortNS(0.12), { repliesToQuestion: true, faceFred: true, faceDist: 0.31, mouthMoving: true });
  assert.strictEqual(d.action, 'answer'); assert.ok(/mouth moving, face 0\.31/.test(d.voiceRule), d.voiceRule);
  // can't tell (no frames / turned away): as step 1
  assert.strictEqual(q('Yes.', shortNS(0.12), { repliesToQuestion: true, mouthMoving: null }).action, 'answer');
});

t('mouth window: moving / still / not enough frames', () => {
  const at = (ms, m) => [ms, m];
  const talk = [at(0, 0.02), at(170, 0.08), at(340, 0.03), at(500, 0.09), at(670, 0.04)];
  assert.strictEqual(A.mouthWindow(talk, 0, 1000).moving, true);
  const still = [at(0, 0.02), at(170, 0.021), at(340, 0.019), at(500, 0.02), at(670, 0.022)];
  assert.strictEqual(A.mouthWindow(still, 0, 1000).moving, false);
  assert.strictEqual(A.mouthWindow(talk.slice(0, 3), 0, 1000).moving, null, 'too few frames');
  assert.strictEqual(A.mouthWindow(talk, 2000, 3000).moving, null, 'outside the window');
});

t('10 Dec 07:24: "other" tag with an in-between score, alone on camera, counts as in-between (not below 0.20)', () => {
  const q = (text, sp, x = {}) => A.decide({ ...base, text, speaker: sp, lang: 'en', inConversation: true, ...alone, ...x });
  assert.strictEqual(q('Can you hear me now?', otherAt(0.34, 0.7)).action, 'answer', '0.34 in a conversation');
  assert.strictEqual(q('Can you hear me?', otherAt(0.25, 0.78), { mouthMoving: true }).action, 'answer', 'mouth moving');
  assert.strictEqual(q('Can you hear me?', otherAt(0.25, 0.78)).action, 'silent', '0.25 without mouth: TV reached 0.30');
  assert.strictEqual(q('Hey,', otherAt(-0.05, 0.99)).action, 'silent', 'TV line stays silent');
  assert.strictEqual(q('Can you hear me now?', otherAt(0.34, 0.7), { aloneOnCamera: false }).action, 'silent', 'not alone: as before');
  assert.strictEqual(q('Can you hear the difference between me and the TV?', fredAt(0.54)).action, 'answer', 'his clear voice, no guest mode');
});

t('10 Dec 07:28: "Hannibal, yes." in a 9 s TV-filled clip (other 0.99, sim 0.00), no guest mode, camera not alone → Fred, never "a guest"', () => {
  const q = (x = {}) => A.decide({ ...base, text: 'Hannibal, yes.', speaker: otherAt(0, 0.99), mentionsName: true, repliesToQuestion: true, lang: 'en', aloneOnCamera: false, ...x });
  let d = q();
  assert.strictEqual(d.action, 'answer'); assert.strictEqual(d.guest, false); assert.strictEqual(d.asFred, true); assert.strictEqual(d.speaker, 'fred');
  const note = A.whoNote(d);
  assert.ok(/speaker: fred \(said your name/.test(note), note); assert.ok(!/not Fred|guest/i.test(note), note);
  assert.ok(/no guests around, treated as Fred/.test(d.voiceRule), d.voiceRule);
  d = q({ guestMode: true });
  assert.notStrictEqual(d.asFred, true, 'guest mode on: another voice with his name stays a guest');
  d = A.decide({ ...base, text: 'Hannibal, ¿qué hora es en Nueva York?', speaker: OTHER, mentionsName: true, lang: 'es' });
  assert.strictEqual(d.guest, true, 'a guest in another language is still a guest');
  assert.strictEqual(A.decide({ ...base, text: 'Yes.', speaker: otherAt(0, 0.99), repliesToQuestion: true, lang: 'en' }).action, 'silent', 'no name, other voice: as before');
});

t('10 Dec 07:34: end of his sentence by sight (mouth moved, then still ~1 s) while the TV keeps the voice detector busy', () => {
  const now = 100000, start = now - 6000;
  const fr = (from, to, f) => { const a = []; let i = 0; for (let t = from; t <= to; t += 166) a.push([t, f(i++)]); return a; };
  const talking = fr(start, now - 1100, (i) => 0.02 + (i % 2 ? 0.05 : 0));
  const quiet = fr(now - 1000, now - 100, () => 0.02);
  let r = A.mouthEnd([...talking, ...quiet], { speechStart: start, now });
  assert.strictEqual(r.ended, true, r.why);
  r = A.mouthEnd([...talking, ...fr(now - 1000, now - 100, (i) => 0.02 + (i % 2 ? 0.04 : 0))], { speechStart: start, now });
  assert.strictEqual(r.ended, false, 'still talking');
  r = A.mouthEnd(fr(start, now - 100, () => 0.02), { speechStart: start, now });
  assert.strictEqual(r.ended, false, 'mouth never moved (the TV talking, Fred silent)');
  r = A.mouthEnd([...talking, ...quiet], { speechStart: start, now: now + 2000 });
  assert.strictEqual(r.ended, false, 'camera frames late');
  assert.strictEqual(A.mouthEnd([], { speechStart: start, now }).ended, false);
});

console.log(`${n} passed${process.exitCode ? ', some FAILED' : ''}`);

