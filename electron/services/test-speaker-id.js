// TEST — who is talking (speaker-id.js) + the speech server passing it on.
// Run: node electron/services/test-speaker-id.js   (no Python, no model: a fake voice embedder)
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSpeakerId, classify, cosine, speechSeconds, ENROL_SENTENCES, MIN_ENROL_SAMPLES } = require('./speaker-id');
const stt = require('./stt-server');

let n = 0;
const pending = [];
const t = (name, fn) => pending.push([name, fn]);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-who-'));
// A fake "voice": byte 44 of the wav says whose voice it is; the clip length is real.
const voice = (who) => { const v = new Array(192).fill(0); v[who] = 1; v[(who + 7) % 192] = 0.3; return v; };
// The audio is a loud tone throughout (all of it "voice"); byte 44 is then set to the speaker.
const wav = (who, seconds) => { const b = Buffer.alloc(44 + Math.round((seconds + 0.7) * 32000)); for (let i = 44; i + 1 < b.length; i += 2) b.writeInt16LE((i / 2) % 2 ? 3000 : -3000, i); b[44] = who; return b; };
const fakeEmbed = async (w) => {
  const who = w[44];
  if (who === 0) return voice(0);                                         // Fred
  if (who === 1) { const v = voice(0); v[0] = 0.9; v[50] = 0.35; return v; } // Fred, another day
  return voice(who);                                                      // someone else
};
const make = (over = {}) => createSpeakerId({ embed: fakeEmbed, printFile: path.join(tmp, `print-${Math.random()}.json`), logFile: path.join(tmp, `who-${Math.random()}.log`), log: () => {}, ...over });

t('a long clip with one short word of voice in it is not a sure other voice (7 Dec gate "Yes.")', async () => {
  const { voicedSeconds } = require('./speaker-id');
  // 10 s of quiet room sound with 0.6 s of loud voice in the middle.
  const b = Buffer.alloc(44 + 10 * 32000);
  for (let i = 0; i < 10 * 16000; i++) b.writeInt16LE((i % 2 ? 1 : -1) * (i > 5 * 16000 && i < 5.6 * 16000 ? 4000 : 150), 44 + i * 2);
  const v = voicedSeconds(b);
  assert.ok(v > 0.5 && v < 0.7, v);
  // A word under 5% of the clip (0.4 s / 0.2 s in 10 s) still sets the loudness reference.
  for (const word of [0.4, 0.2]) {
    const c = Buffer.alloc(44 + 10 * 32000);
    for (let i = 0; i < 10 * 16000; i++) c.writeInt16LE((i % 2 ? 1 : -1) * (i > 5 * 16000 && i < (5 + word) * 16000 ? 4000 : 150), 44 + i * 2);
    const w = voicedSeconds(c);
    assert.ok(w > word - 0.1 && w < word + 0.1, `${word} s word → ${w}`);
  }
  b[44] = 9;   // someone else, by the fake model
  const s = make();
  s.enrolStart(); for (let i = 0; i < 5; i++) await s.enrolAdd(wav(0, 2)); s.enrolFinish();
  const r = await s.tag(b);
  assert.strictEqual(r.tag, 'unknown', JSON.stringify(r));
  assert.strictEqual((await s.tag(wav(9, 3))).tag, 'other', 'real long talk by someone else is still other');
});

t('similarity → fred / other / unknown with a score', () => {
  assert.deepStrictEqual(classify(0.56).tag, 'fred');
  assert.ok(classify(0.56).score >= 0.9, classify(0.56));
  assert.strictEqual(classify(0.05).tag, 'other');
  assert.strictEqual(classify(0.21).tag, 'other');
  assert.strictEqual(classify(0.35).tag, 'unknown');
  // The chosen thresholds (1 Dec 2026): fred from 0.45, other up to 0.25.
  assert.strictEqual(classify(0.45).tag, 'fred');
  assert.strictEqual(classify(0.44).tag, 'unknown');
  assert.strictEqual(classify(0.44).why, 'in between');
  assert.strictEqual(classify(0.26).tag, 'unknown');
  assert.strictEqual(classify(0.25).tag, 'other');
  assert.strictEqual(classify(0.5, { fredSim: 0.55, otherSim: 0.3 }).tag, 'unknown', 'tunable');
  assert.ok(Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-9);
  assert.strictEqual(cosine([1, 0], [0, 1]), 0);
  assert.ok(Math.abs(speechSeconds(wav(0, 2)) - 2) < 0.01);
});

t('before enrolment every line is "unknown" (Hannibal behaves as before)', async () => {
  const s = make();
  assert.strictEqual(s.status().enrolled, false);
  assert.deepStrictEqual(await s.tag(wav(0, 3)), { tag: 'unknown', score: 0, why: 'not enrolled' });
});

t('guided enrolment: eight sentences, at least five good ones, too-short ones refused, voiceprint saved locally', async () => {
  const s = make();
  assert.strictEqual(ENROL_SENTENCES.length, 8);
  assert.strictEqual(MIN_ENROL_SAMPLES, 5);
  s.enrolStart();
  const short = await s.enrolAdd(wav(0, 0.8));
  assert.strictEqual(short.ok, false); assert.strictEqual(short.why, 'too short');
  for (let i = 0; i < 4; i++) assert.ok((await s.enrolAdd(wav(i % 2, 2.5))).ok);
  assert.strictEqual(s.enrolFinish().ok, false, 'needs at least 5 good sentences');
  const fifth = await s.enrolAdd(wav(0, 2.5));
  assert.ok(fifth.ok && typeof fifth.sim === 'number' && fifth.sim > 0.9, JSON.stringify(fifth));   // match score logged
  assert.strictEqual(s.status().enrolling.count, 5);
  const f = s.enrolFinish();
  assert.ok(f.ok, JSON.stringify(f)); assert.strictEqual(f.samples, 5);
  assert.ok(fs.existsSync(s.printFile));
  const saved = JSON.parse(fs.readFileSync(s.printFile, 'utf8'));
  assert.strictEqual(saved.centroid.length, 192);
  assert.strictEqual(saved.embeddings.length, 5, 'the separate samples are kept, so he can add to them later');
  assert.ok(!s.printFile.includes(`${path.sep}data${path.sep}`), 'never in data/ (that folder goes to GitHub)');
  // A restart reads it back.
  const again = make({ printFile: s.printFile });
  assert.strictEqual(again.status().enrolled, true);
});

t('enrolment leaves out a sentence the TV talked over', async () => {
  const s = make();
  s.enrolStart();
  for (let i = 0; i < 5; i++) await s.enrolAdd(wav(i % 2, 2.5));
  await s.enrolAdd(wav(9, 2.5));                        // someone else
  const f = s.enrolFinish();
  assert.ok(f.ok, JSON.stringify(f));
  assert.strictEqual(f.samples, 5); assert.strictEqual(f.dropped, 1);
  assert.strictEqual((await s.tag(wav(9, 2.5))).tag, 'other');
});

t('enrolment refuses a round that is not one voice', async () => {
  const s = make();
  s.enrolStart();
  for (const w of [0, 9, 20, 30, 40, 50]) await s.enrolAdd(wav(w, 2.5));
  const f = s.enrolFinish();
  assert.strictEqual(f.ok, false); assert.ok(/one voice/.test(f.why), f.why);
  assert.strictEqual(s.status().enrolled, false);
});

t('"learn my voice better" adds to the samples he has', async () => {
  const s = make();
  s.enrolStart(); for (let i = 0; i < 5; i++) await s.enrolAdd(wav(0, 2)); s.enrolFinish();
  const st = s.enrolStart({ add: true });
  assert.strictEqual(st.adding, true); assert.strictEqual(st.have, 5);
  for (let i = 0; i < 5; i++) await s.enrolAdd(wav(1, 2));
  assert.strictEqual(s.status().enrolling.count, 5);
  const f = s.enrolFinish();
  assert.ok(f.ok, JSON.stringify(f)); assert.strictEqual(f.samples, 10);
});

t('free talk: about 30 seconds of Fred talking normally is enough (cut into 3-second samples)', async () => {
  const { TALK_SECONDS, chunks } = require('./speaker-id');
  assert.strictEqual(TALK_SECONDS, 30);
  // A long clip whose every byte says whose voice it is (the fake embedder reads byte 44 of each piece).
  const long = (who, seconds) => { const b = Buffer.alloc(44 + Math.round((seconds + 0.7) * 32000), who); b.write('RIFF', 0); return b; };
  assert.strictEqual(chunks(long(0, 12)).length, 4);
  const s = make();
  s.enrolStart();
  const a = await s.enrolAdd(long(0, 12));
  assert.ok(a.ok); assert.strictEqual(a.added, 4); assert.strictEqual(a.enough, false);
  assert.ok(Math.abs(a.total - 12) < 0.01, a.total);
  await s.enrolAdd(long(0, 10));
  const c = await s.enrolAdd(long(1, 9));
  assert.strictEqual(c.enough, true, JSON.stringify(c));
  const f = s.enrolFinish();
  assert.ok(f.ok, JSON.stringify(f));
  assert.ok(f.samples >= 9, f.samples);
  assert.strictEqual((await s.tag(wav(1, 2.5))).tag, 'fred');
  assert.strictEqual((await s.tag(wav(9, 2.5))).tag, 'other');
});

t('after enrolment: Fred → fred, another voice → other, a short "yes" → unknown', async () => {
  const s = make();
  s.enrolStart();
  for (let i = 0; i < 5; i++) await s.enrolAdd(wav(0, 2));
  s.enrolFinish();
  const fred = await s.tag(wav(1, 2.5));
  assert.strictEqual(fred.tag, 'fred', JSON.stringify(fred));
  assert.ok(fred.score >= 0.75);
  const guest = await s.tag(wav(9, 2.5));
  assert.strictEqual(guest.tag, 'other', JSON.stringify(guest));
  assert.ok(guest.score >= 0.75);
  assert.deepStrictEqual(await s.tag(wav(9, 0.6)), { tag: 'unknown', score: 0, why: 'too short', seconds: 0.6 });
});

t('no voice model on the Mac → unknown, never an error', async () => {
  const s = make({ embed: async () => null });
  s.enrolStart();
  const r = await s.enrolAdd(wav(0, 2));
  assert.strictEqual(r.ok, false); assert.strictEqual(r.why, 'voice model not available');
  const s2 = make();
  s2.enrolStart(); for (let i = 0; i < 5; i++) await s2.enrolAdd(wav(0, 2)); s2.enrolFinish();
  const broken = make({ printFile: s2.printFile, embed: async () => { throw new Error('boom'); } });
  assert.strictEqual((await broken.tag(wav(0, 2))).tag, 'unknown');
});

t('re-enrol replaces the old voice; forget deletes it', async () => {
  const s = make();
  s.enrolStart(); for (let i = 0; i < 5; i++) await s.enrolAdd(wav(0, 2)); s.enrolFinish();
  s.enrolStart(); for (let i = 0; i < 5; i++) await s.enrolAdd(wav(9, 2)); s.enrolFinish();
  assert.strictEqual((await s.tag(wav(9, 2))).tag, 'fred');
  s.forget();
  assert.strictEqual(s.status().enrolled, false);
  assert.ok(!fs.existsSync(s.printFile));
});

t('recent tags for debugging: what was heard, who, for me?, what he did', () => {
  const s = make();
  s.record({ text: 'Hannibal, what is on my calendar?', speaker: 'fred', speakerScore: 0.92, addressed: 'yes', addressedScore: 0.95, action: 'answer', why: 'his name' });
  s.record({ text: 'Muy bien, gracias.', speaker: 'other', speakerScore: 0.88, addressed: 'no', addressedScore: 0.2, action: 'silent', why: 'other voice, switched to Spanish', lang: 'es' });
  s.record({ text: 'can you turn it down', speaker: 'unknown', speakerScore: 0.6, addressed: 'unsure', addressedScore: 0.45, action: 'brief', why: 'others on camera' });
  const r = s.recent(10);
  assert.strictEqual(r.tags.length, 3);
  assert.strictEqual(r.tags[1].speaker, 'other');
  assert.strictEqual(r.tags[1].action, 'silent');
  assert.ok(r.summary.startsWith('Last 3 lines: 1 Fred, 1 someone else, 1 not sure; answered 2, stayed quiet on 1, dropped 0'), r.summary);
  assert.ok(/NOT learned yet/.test(r.summary), 'says plainly when his voice is not learned');
  s.record({ text: 'Hvað er nýtt man?', speaker: 'unknown', action: 'drop', reason: 'heard as icelandic, not one of his languages', heardAs: 'icelandic', confidence: 'medium', guestMode: true, addressed: 'no' });
  const d = s.recent(1).tags[0];
  assert.strictEqual(d.action, 'drop'); assert.strictEqual(d.heardAs, 'icelandic'); assert.strictEqual(d.guestMode, true);
  assert.ok(/icelandic/.test(d.reason));
  assert.deepStrictEqual(s.recent(1).thresholds, { fredSim: 0.45, otherSim: 0.25 });
});

t('speech server: every transcript carries the speaker tag', async () => {
  const fakeSpeaker = { tag: async () => ({ tag: 'other', score: 0.88, sim: 0.1 }) };
  const loud = Buffer.alloc(44 + 32000 * 3);
  for (let i = 44; i < loud.length - 1; i += 2) loud.writeInt16LE(Math.round(Math.sin(i / 9) * 9000), i);
  const r = await stt.transcribe(Buffer.from('x'), 'es', 'en', {
    toWav: async () => loud,
    inference: async () => ({ text: 'Muy bien, gracias.', segments: [{ text: 'Muy bien, gracias.', avg_logprob: -0.2, no_speech_prob: 0.01 }] }),
    speaker: fakeSpeaker, logDrop: () => {},
  });
  assert.strictEqual(r.text, 'Muy bien, gracias.');
  assert.deepStrictEqual(r.speaker, { tag: 'other', score: 0.88, sim: 0.1 });
  assert.strictEqual(r.language, 'es');
});

t('language lock: a line heard as Icelandic (TV, a game) is dropped, not redone into English', async () => {
  const loud = Buffer.alloc(44 + 32000 * 3);
  for (let i = 44; i < loud.length - 1; i += 2) loud.writeInt16LE(Math.round(Math.sin(i / 9) * 9000), i);
  const drops = [];
  const calls = [];
  const engine = (auto, redo) => async (_w, lang) => {
    calls.push(lang);
    const text = lang === 'auto' ? auto : redo;
    return { text, detected_language: lang === 'auto' ? 'icelandic' : lang, segments: [{ text, avg_logprob: -0.3, no_speech_prob: 0.02 }] };
  };
  const base = { toWav: async () => loud, speaker: { tag: async () => ({ tag: 'unknown', score: 0, why: 'not enrolled' }) }, logDrop: (d) => drops.push(d), allowed: ['en', 'nl', 'fr', 'es'], foreignMode: '' };
  const r = await stt.transcribe(Buffer.from('x'), 'auto', 'en', { ...base, inference: engine('Hvað er nýtt man?', 'What is new, man?') });
  assert.strictEqual(r.text, '');
  assert.strictEqual(r.dropped, 'language');
  assert.strictEqual(r.heardAs, 'icelandic');
  assert.strictEqual(r.heardText, 'Hvað er nýtt man?');
  assert.ok(drops.some((d) => d.reason === 'language' && /icelandic/.test(d.detail)), JSON.stringify(drops));
  // …but a line with his name in it is kept (an accent can fool the language guess).
  const k = await stt.transcribe(Buffer.from('x'), 'auto', 'en', { ...base, inference: engine('Hannibal, wat is de tijd', 'Hannibal, what time is it?') });
  assert.strictEqual(k.text, 'Hannibal, what time is it?');
  assert.strictEqual(k.heardAs, 'icelandic');
  // Fred's own languages pass untouched, no second pass.
  calls.length = 0;
  const nl = await stt.transcribe(Buffer.from('x'), 'auto', 'en', { ...base, inference: async () => ({ text: 'Zet de muziek zachter.', detected_language: 'dutch', segments: [{ text: 'Zet de muziek zachter.', avg_logprob: -0.2, no_speech_prob: 0.01 }] }) });
  assert.strictEqual(nl.text, 'Zet de muziek zachter.');
  assert.strictEqual(nl.language, 'nl', 'always a language code');
  // HANNIBAL_STT_FOREIGN=redo: the old behaviour.
  const old = await stt.transcribe(Buffer.from('x'), 'auto', 'en', { ...base, foreignMode: 'redo', inference: engine('Hún er hann.', 'She is him.') });
  assert.strictEqual(old.text, 'She is him.');
  assert.deepStrictEqual(stt.languageLock({ detected: 'korean', redoText: 'hello there' }).keep, false);
});

// 2 Dec 06:30: Fred's "Hey Hannabo." and "Ás Bæn." heard as Icelandic and
// dropped; his "Good." (1.4 s) tagged another voice and ignored.
t('2 Dec: nearly-his-name and Fred\'s own voice survive the language lock; TV Icelandic still does not', () => {
  for (const w of ['Hey Hannabo.', 'Hanniba', 'Hannibel', 'Annibal']) assert.strictEqual(stt.nearName(w), true, w);
  for (const w of ['Ás Bæn.', 'Einat.', 'Hún er hann.', 'Er að því sér að þau?', 'Handa', 'Anna', 'Hvað er nýtt man?', 'Hannah']) assert.strictEqual(stt.nearName(w), false, w);
  assert.strictEqual(stt.languageLock({ detected: 'icelandic', firstText: 'Hey Hannabo.', redoText: 'Hey Hannabo.' }).keep, true);
  assert.strictEqual(stt.fixNearName('Hey Hannabo.'), 'Hey Hannibal.');
  assert.strictEqual(stt.languageLock({ detected: 'icelandic', firstText: 'Einat.', redoText: 'I need it.', speaker: { tag: 'fred' } }).keep, true, "Fred's voice");
  assert.strictEqual(stt.languageLock({ detected: 'icelandic', firstText: 'Hún er hann.', redoText: 'Who are you.', speaker: { tag: 'unknown' } }).keep, false, 'not sure → still dropped');
  assert.strictEqual(stt.languageLock({ detected: 'icelandic', firstText: 'Hún er hann.', redoText: 'Who are you.', speaker: { tag: 'other' } }).keep, false);
});

t('a short clip is never "someone else", only "not sure"; a longer one still is', async () => {
  const s = make();
  s.enrolStart();
  for (let i = 0; i < 5; i++) await s.enrolAdd(wav(0, 2));
  s.enrolFinish();
  const short = await s.tag(wav(9, 1.4));
  assert.strictEqual(short.tag, 'unknown', JSON.stringify(short));
  assert.strictEqual(short.why, 'short, not sure');
  assert.strictEqual((await s.tag(wav(9, 3))).tag, 'other');
  assert.strictEqual((await s.tag(wav(1, 1.4))).tag, 'fred', 'Fred on a short clip is still Fred');
});

t('Icelandic never gets through, even when Whisper was told to write English (barge-in clips)', async () => {
  const loud = Buffer.alloc(44 + 32000 * 3);
  for (let i = 44; i < loud.length - 1; i += 2) loud.writeInt16LE(Math.round(Math.sin(i / 9) * 9000), i);
  const drops = [];
  const said = (text) => async () => ({ text, segments: [{ text, avg_logprob: -0.9, no_speech_prob: 0.1 }] });
  const base = { toWav: async () => loud, speaker: { tag: async () => ({ tag: 'unknown', score: 0, why: 'not enrolled' }) }, logDrop: (d) => drops.push(d) };
  for (const text of ['Er að því sér að þau?', 'Hún er hann.', 'Hvað er nýtt man?']) {
    for (const mode of ['', 'redo']) {
      const r = await stt.transcribe(Buffer.from('x'), 'en', 'en', { ...base, foreignMode: mode, inference: said(text) });
      assert.strictEqual(r.text, '', `${text} (${mode || 'lock'}) → ${JSON.stringify(r)}`);
      assert.strictEqual(r.dropped, 'language');
      assert.strictEqual(r.heardAs, 'icelandic');
    }
  }
  assert.ok(drops.every((d) => d.reason === 'language'));
  const named = await stt.transcribe(Buffer.from('x'), 'en', 'en', { ...base, inference: said('Hannibal, Пожалуйста') });
  assert.strictEqual(named.text, 'Hannibal, Пожалуйста', 'his name keeps a line');
});

t("Fred's English is tagged English even when Whisper guesses Dutch", async () => {
  const loud = Buffer.alloc(44 + 32000 * 3);
  for (let i = 44; i < loud.length - 1; i += 2) loud.writeInt16LE(Math.round(Math.sin(i / 9) * 9000), i);
  const base = { toWav: async () => loud, speaker: { tag: async () => ({ tag: 'unknown', score: 0 }) }, logDrop: () => {}, allowed: ['en', 'nl', 'fr', 'es'], foreignMode: '' };
  const dutchGuess = (text) => async () => ({ text, detected_language: 'dutch', segments: [{ text, avg_logprob: -0.2, no_speech_prob: 0.01 }] });
  for (const text of ['I was wondering, how is your ears doing now, now that we updated them?', 'Hey Hannibal, go back to sleep.']) {
    const r = await stt.transcribe(Buffer.from('x'), 'auto', 'en', { ...base, inference: dutchGuess(text) });
    assert.strictEqual(r.text, text);
    assert.strictEqual(r.language, 'en', text);
  }
  const nl = await stt.transcribe(Buffer.from('x'), 'auto', 'en', { ...base, inference: dutchGuess('Zet de muziek wat zachter alsjeblieft') });
  assert.strictEqual(nl.language, 'nl');
  const short = await stt.transcribe(Buffer.from('x'), 'auto', 'en', { ...base, inference: dutchGuess('Oké.') });
  assert.strictEqual(short.language, 'nl', 'too few words to overrule Whisper');
});

t('speech server: /speaker routes (status, log, recent)', async () => {
  const s = make();
  const call = (method, p, body) => new Promise((resolve) => {
    const { EventEmitter } = require('events');
    const req = new EventEmitter(); req.method = method;
    const res = {};
    const send = (code, obj) => resolve({ code, obj });
    stt.speakerRoute(req, res, new URL(`http://x${p}`), send, { speaker: s, toWav: async (b) => b });
    setImmediate(() => { if (body) req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
  });
  assert.strictEqual((await call('GET', '/speaker/status')).obj.enrolled, false);
  assert.strictEqual((await call('POST', '/speaker/log', { text: 'hi', speaker: 'fred', action: 'answer', addressed: 'yes' })).obj.ok, true);
  const rec = await call('GET', '/speaker/recent?n=5');
  assert.strictEqual(rec.obj.tags.length, 1);
  assert.strictEqual(rec.obj.tags[0].text, 'hi');
  assert.strictEqual((await call('GET', '/speaker/nope')).code, 404);
});

(async () => {
  for (const [name, fn] of pending) {
    try { await fn(); n++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}\n${e.stack}`); process.exitCode = 1; }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${n} passed${process.exitCode ? ', some FAILED' : ''}`);
})();
