// SPEAKER ID — who is talking: Fred, someone else, or not sure.
//
// Fred enrols his voice once (a guided round of eight sentences in his four
// languages, "Hannibal, learn my voice"). Each sentence becomes a voiceprint
// (speaker-embed.py, an ECAPA speaker model that runs on the Mac); their average
// is Fred's voice. A sentence that doesn't match the others (the TV talked over
// it) is left out. "Hannibal, learn my voice better" adds a new round to the
// samples he already has (up to MAX_SAMPLES), "learn my voice" starts over.
// From then on every clip the speech server hears is compared with it:
//   fred    — clearly Fred's voice            (with a confidence, e.g. 0.92)
//   other   — clearly someone else (a guest, Robert, the TV, a call on speaker)
//   unknown — too short to tell (a "yes", "ja"), in between, or not enrolled yet
// Thresholds on the similarity with Fred's voice (cosine, ECAPA):
//   ≥ FRED_SIM (0.45)  → fred       ≤ OTHER_SIM (0.25) → other
//   in between         → unknown, why 'in between' (a medium score: counts as
//                        Fred only with his name or the wake word, src/addressee.js)
// "unknown" because the line is too short or nothing is learned yet is treated
// like Fred, so before enrolment Hannibal behaves exactly as he did before.
//
// Stored locally, never on GitHub (data/ is committed, so it is NOT in data/):
//   voiceprint  ~/Library/Application Support/Hannibal/voiceprint.json   (HANNIBAL_VOICEPRINT)
//   recent tags ~/Library/Logs/Hannibal/who-said.log                     (HANNIBAL_WHO_LOG)
// Tuning: HANNIBAL_SPEAKER_FRED (default 0.45), HANNIBAL_SPEAKER_OTHER (0.25),
//         HANNIBAL_SPEAKER_ID=0 turns tagging off (everything "unknown").
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DIM = 192;
const MIN_TAG_SECONDS = 1.0;      // shorter than this ("yes", "ja") → unknown
const SURE_OTHER_SECONDS = 2.5;   // "someone else" only on at least this much speech
const MIN_ENROL_SECONDS = 1.5;    // an enrolment sentence must be at least this long
const MIN_ENROL_SAMPLES = 5;      // of the eight sentences, at least five good ones
const MAX_SAMPLES = 40;           // "learn my voice better" keeps adding, up to this
const OUTLIER_SIM = 0.5;          // an enrolment clip this far from the others is left out
const CHUNK_SECONDS = 3;          // free talk is cut into 3-second samples
const TALK_SECONDS = 30;          // "talk to me normally for about 30 seconds"

// A 16 kHz mono 16-bit wav (as toWav16k makes it) → CHUNK_SECONDS pieces of the
// speech in it (the padding left out), each a wav of its own.
function chunks(wav) {
  const data = wav.subarray(44 + Math.round(0.4 * 32000), Math.max(44, wav.length - Math.round(0.3 * 32000)));
  const size = CHUNK_SECONDS * 32000;
  const out = [];
  for (let i = 0; i + size * 0.66 <= data.length; i += size) out.push(wavOf(data.subarray(i, Math.min(data.length, i + size))));
  return out;
}
function wavOf(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
const PAD_SECONDS = 0.7;          // stt-server's toWav16k adds 0.4 s before + 0.3 s after
const MAX_LOG_LINES = 2000;

// The sentences Fred reads during enrolment: his four languages, so his voice
// is learned the way he really talks.
const ENROL_SENTENCES = [
  'Hannibal, what is on my calendar for tomorrow morning?',
  'Send a message to Jay that I will be there in twenty minutes.',
  'Goedemorgen Hannibal, zet de muziek wat zachter alsjeblieft.',
  'Bonjour, rappelle-moi d\'appeler Jean-Marc cet après-midi.',
  'Buenos días, ¿qué tiempo va a hacer hoy en Ibiza?',
  'Hannibal, open Spotify and play something relaxed.',
  'Kun je morgen om tien uur een afspraak met Robert in mijn agenda zetten?',
  'Read me my last three emails, and tell me which one is the most urgent.',
];

const defaultPrintFile = () => process.env.HANNIBAL_VOICEPRINT
  || path.join(os.homedir(), 'Library', 'Application Support', 'Hannibal', 'voiceprint.json');
const defaultLogFile = () => process.env.HANNIBAL_WHO_LOG
  || path.join(os.homedir(), 'Library', 'Logs', 'Hannibal', 'who-said.log');

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}

function mean(vectors) {
  const out = new Array(vectors[0].length).fill(0);
  for (const v of vectors) for (let i = 0; i < v.length; i++) out[i] += v[i] / vectors.length;
  const n = Math.sqrt(out.reduce((s, x) => s + x * x, 0)) || 1;
  return out.map((x) => x / n);
}

// Seconds of real audio in a 16 kHz mono 16-bit wav from toWav16k (padding removed).
function speechSeconds(wav) {
  const bytes = Buffer.isBuffer(wav) ? wav.length : 0;
  return Math.max(0, (bytes - 44) / 32000 - PAD_SECONDS);
}

// Seconds in the clip that really carry a voice: 20 ms frames at least a
// quarter as loud as the loudest part (and not near-silent). The yes/no gate
// records from the moment it starts listening, so a one-word "Yes." came in as a
// 10 s clip of mostly room sound, scored sim 0.06 and was thrown away as
// "another voice" (7 Dec, "book it?"). Only used to doubt an "other" tag.
const FRAME = 320;            // 20 ms at 16 kHz
const MIN_VOICE_RMS = 100;
function voicedSeconds(wav) {
  if (!Buffer.isBuffer(wav) || wav.length < 44 + FRAME * 2) return 0;
  const n = Math.floor((wav.length - 44) / 2);
  const rms = [];
  for (let f = 0; f + FRAME <= n; f += FRAME) {
    let sum = 0;
    for (let i = f; i < f + FRAME; i++) { const x = wav.readInt16LE(44 + i * 2); sum += x * x; }
    rms.push(Math.sqrt(sum / FRAME));
  }
  if (!rms.length) return 0;
  // The loudest part, not a 95th percentile: one "ja" can be under 5% of a 14 s
  // gate clip, and then the 95th percentile is room sound (Codex, PR #90).
  const sorted = [...rms].sort((a, b) => a - b);
  const loud = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.995))];
  const bar = Math.max(MIN_VOICE_RMS, loud * 0.25);
  return rms.filter((r) => r >= bar).length * FRAME / 16000;
}

// Similarity with Fred's voice → the tag, and how sure (0..1).
// Measured on Fred's Mac 2026-11-22: Fred vs Fred ≈ 0.56 (two single clips; a
// clip against the averaged voiceprint scores higher), other voices ≈ -0.08 …
// 0.21. fred from 0.45 up, other from 0.25 down, in between = unknown.
const envNum = (k, d) => { const v = Number(process.env[k]); return process.env[k] != null && process.env[k] !== '' && !Number.isNaN(v) ? v : d; };
const THRESHOLDS = () => ({ fredSim: envNum('HANNIBAL_SPEAKER_FRED', 0.45), otherSim: envNum('HANNIBAL_SPEAKER_OTHER', 0.25) });
function classify(sim, { fredSim = THRESHOLDS().fredSim, otherSim = THRESHOLDS().otherSim, slope = 12 } = {}) {
  const mid = (fredSim + otherSim) / 2;
  const pFred = 1 / (1 + Math.exp(-(sim - mid) * slope));
  if (sim >= fredSim) return { tag: 'fred', score: round2(pFred) };
  if (sim <= otherSim) return { tag: 'other', score: round2(1 - pFred) };
  return { tag: 'unknown', score: round2(Math.max(pFred, 1 - pFred)), why: 'in between' };
}
const round2 = (x) => Math.round(x * 100) / 100;

// The Python helper, kept running so each clip costs ~30 ms, not a model load.
function createPythonEmbedder({
  python = process.env.HANNIBAL_PYTHON || '/opt/homebrew/bin/python3',
  script = path.join(__dirname, 'speaker-embed.py'),
  log = (...a) => console.log('[speaker]', ...a),
  timeoutMs = 8000,
} = {}) {
  let child = null, buf = '', seq = 0, dead = false;
  const waiting = new Map();
  function start() {
    if (child || dead) return;
    try { child = spawn(python, [script], { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { dead = true; log('could not start:', e.message); return; }
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { const j = JSON.parse(line); const w = waiting.get(j.id); if (w) { waiting.delete(j.id); w(j); } } catch (_) {}
      }
    });
    child.stderr.on('data', (d) => { const s = String(d).trim(); if (/\[speaker-embed\]/.test(s)) log(s.replace(/^.*\[speaker-embed\]\s*/, '')); });
    child.on('error', (e) => { log('helper error:', e.message); dead = true; });
    child.on('exit', (code) => {
      child = null;
      for (const [, w] of waiting) w({ ok: false, error: `helper exited ${code}` });
      waiting.clear();
      if (!dead) setTimeout(start, 3000);
    });
    child.stdin.on('error', () => {});
  }
  function ask(msg) {
    start();
    if (!child) return Promise.resolve({ ok: false, error: 'helper not running' });
    const id = ++seq;
    return new Promise((resolve) => {
      const t = setTimeout(() => { waiting.delete(id); resolve({ ok: false, error: 'timeout' }); }, timeoutMs);
      waiting.set(id, (j) => { clearTimeout(t); resolve(j); });
      child.stdin.write(JSON.stringify({ id, ...msg }) + '\n');
    });
  }
  async function embed(wav) {
    const f = path.join(os.tmpdir(), `hannibal-who-${process.pid}-${Date.now()}-${seq}.wav`);
    try {
      fs.writeFileSync(f, wav);
      const j = await ask({ wav: f });
      return j && j.ok && Array.isArray(j.emb) ? j.emb : null;
    } finally { fs.unlink(f, () => {}); }
  }
  // Wait until the model is loaded (first time: downloaded). Long timeout on purpose.
  function ready(ms = 180000) {
    start();
    if (!child) return Promise.resolve(false);
    const id = ++seq;
    return new Promise((resolve) => {
      const t = setTimeout(() => { waiting.delete(id); resolve(false); }, ms);
      waiting.set(id, (j) => { clearTimeout(t); resolve(!!(j && j.ok)); });
      child.stdin.write(JSON.stringify({ id, ping: true }) + '\n');
    });
  }
  function stop() { dead = true; try { child && child.kill(); } catch (_) {} }
  return { embed, start, ready, stop };
}

function createSpeakerId({
  embed = null,                         // async (wav) → number[] | null
  printFile = defaultPrintFile(),
  logFile = defaultLogFile(),
  now = () => new Date(),
  enabled = process.env.HANNIBAL_SPEAKER_ID !== '0',
  log = (...a) => console.log('[speaker]', ...a),
} = {}) {
  let print = null;
  let enrol = null;                     // { samples: [emb], kept: n (from before), startedAt, sims: [] }
  let writes = 0;

  function loadPrint() {
    try {
      const j = JSON.parse(fs.readFileSync(printFile, 'utf8'));
      if (Array.isArray(j.centroid) && j.centroid.length === DIM) print = j;
    } catch (_) { print = null; }
  }
  loadPrint();

  function status() {
    return {
      ok: true, enabled, enrolled: !!print,
      samples: print ? print.samples : 0,
      enrolledAt: print ? print.created : null,
      quality: print ? print.quality : null,
      enrolling: enrol ? { count: enrol.samples.length - enrol.kept, of: ENROL_SENTENCES.length, adding: enrol.kept > 0, seconds: round2(enrol.seconds || 0) } : null,
      sentences: ENROL_SENTENCES,
      thresholds: THRESHOLDS(),
    };
  }

  // One clip → { tag, score, sim?, why? }. Never throws.
  async function tag(wav) {
    if (!enabled) return { tag: 'unknown', score: 0, why: 'off' };
    if (!print) return { tag: 'unknown', score: 0, why: 'not enrolled' };
    const secs = speechSeconds(wav);
    if (secs < MIN_TAG_SECONDS) return { tag: 'unknown', score: 0, why: 'too short', seconds: round2(secs) };
    let emb = null;
    try { emb = embed ? await embed(wav) : null; } catch (_) { emb = null; }
    if (!emb) return { tag: 'unknown', score: 0, why: 'voice model not available', seconds: round2(secs) };
    const sim = cosine(emb, print.centroid);
    const c = classify(sim);
    // On a short clip the voice model is unsure: Fred's own "Hey Hannibal." and
    // "Good." came back as sim 0.13-0.22 and were ignored as another voice
    // (2 Dec). Under SURE_OTHER_SECONDS an "other" is only "not sure".
    if (c.tag === 'other' && secs < SURE_OTHER_SECONDS) return { tag: 'unknown', score: 0, why: 'short, not sure', sim: round2(sim), seconds: round2(secs) };
    // A long clip with only a word or two of voice in it (the yes/no gate's
    // recording) is just as unsure.
    if (c.tag === 'other') {
      const voiced = voicedSeconds(wav);
      if (voiced < SURE_OTHER_SECONDS) return { tag: 'unknown', score: 0, why: 'little voice in clip, not sure', sim: round2(sim), seconds: round2(secs), voiced: round2(voiced) };
    }
    // seconds: guest mode only believes an "other" tag on enough speech (src/ears.js)
    return { ...c, sim: round2(sim), seconds: round2(secs) };
  }

  // { add: true } keeps the samples he already has ("learn my voice better").
  function enrolStart({ add = false } = {}) {
    const old = add && print ? (Array.isArray(print.embeddings) && print.embeddings.length ? print.embeddings : [print.centroid]) : [];
    enrol = { samples: old.slice(-MAX_SAMPLES), kept: Math.min(old.length, MAX_SAMPLES), startedAt: now().toISOString(), sims: [], seconds: 0 };
    return { ok: true, sentences: ENROL_SENTENCES, adding: enrol.kept > 0, have: enrol.kept };
  }

  // One recorded piece of Fred talking. A long piece (free talk, "talk to me
  // for 30 seconds") is cut into CHUNK_SECONDS parts, each its own sample.
  async function enrolAdd(wav) {
    if (!enrol) enrolStart();
    const count = () => enrol.samples.length - enrol.kept;
    const secs = speechSeconds(wav);
    const total = () => round2(enrol.seconds || 0);
    if (secs < MIN_ENROL_SECONDS) return { ok: false, why: 'too short', seconds: round2(secs), count: count(), total: total() };
    const parts = secs >= CHUNK_SECONDS * 1.5 ? chunks(wav) : [wav];
    let added = 0; let lastSim = null;
    for (const part of parts) {
      let emb = null;
      try { emb = embed ? await embed(part) : null; } catch (_) { emb = null; }
      if (!emb) continue;
      // How well this piece matches what he has so far (logged, for tuning).
      const sim = enrol.samples.length ? round2(cosine(emb, mean(enrol.samples))) : null;
      enrol.samples.push(emb);
      enrol.sims.push(sim);
      lastSim = sim; added++;
      log(`enrol sample ${count()}: ${parts.length > 1 ? `part of ${round2(secs)} s` : `${round2(secs)} s`}${sim != null ? `, match with the others ${sim}` : ''}`);
    }
    if (!added) return { ok: false, why: 'voice model not available', count: count(), total: total() };
    enrol.seconds = (enrol.seconds || 0) + secs;
    return { ok: true, seconds: round2(secs), sim: lastSim, added, count: count(), of: ENROL_SENTENCES.length, total: total(), enough: (enrol.seconds || 0) >= TALK_SECONDS && count() >= MIN_ENROL_SAMPLES };
  }

  function enrolFinish() {
    const fresh = enrol ? enrol.samples.length - enrol.kept : 0;
    if (!enrol || fresh < MIN_ENROL_SAMPLES) {
      return { ok: false, why: `need at least ${MIN_ENROL_SAMPLES} good sentences`, count: fresh };
    }
    // Leave out a clip that doesn't sound like the rest (someone else talked
    // over it): compare each one with the average of all the OTHER clips.
    let samples = enrol.samples.slice();
    const dropped = [];
    if (samples.length >= 3) {
      const keep = samples.filter((s, i) => {
        const others = samples.filter((_, j) => j !== i);
        const sim = cosine(s, mean(others));
        if (sim < OUTLIER_SIM) { dropped.push(round2(sim)); return false; }
        return true;
      });
      if (keep.length >= MIN_ENROL_SAMPLES) samples = keep;
      else return { ok: false, why: "the sentences don't sound like one voice (a noisy room, or someone talking over you?)", count: fresh, dropped };
    }
    samples = samples.slice(-MAX_SAMPLES);
    const centroid = mean(samples);
    const sims = samples.map((s) => cosine(s, centroid));
    const quality = round2(sims.reduce((a, b) => a + b, 0) / sims.length);
    const r5 = (v) => v.map((x) => Math.round(x * 1e5) / 1e5);
    const next = {
      version: 2, model: 'speechbrain/spkrec-ecapa-voxceleb', created: now().toISOString(),
      samples: samples.length, quality, worst: round2(Math.min(...sims)), dropped: dropped.length,
      centroid: r5(centroid), embeddings: samples.map(r5),
    };
    try {
      fs.mkdirSync(path.dirname(printFile), { recursive: true });
      fs.writeFileSync(printFile, JSON.stringify(next));
    } catch (e) { return { ok: false, why: `could not save: ${e.message}` }; }
    print = next; enrol = null;
    log(`Fred's voice learned from ${next.samples} sentences (match ${quality}, worst ${next.worst}${dropped.length ? `, left out ${dropped.length} that didn't match: ${dropped.join(', ')}` : ''})`);
    return { ok: true, samples: next.samples, quality, worst: next.worst, dropped: dropped.length };
  }

  function enrolCancel() { enrol = null; return { ok: true }; }
  function forget() { print = null; enrol = null; try { fs.unlinkSync(printFile); } catch (_) {} return { ok: true }; }

  // The renderer reports what it decided for each line (who, for me?, what it did).
  function record(d = {}) {
    const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
    const e = {
      t: now().toISOString(),
      text: clean(d.text, 120),
      speaker: ['fred', 'other', 'unknown'].includes(d.speaker) ? d.speaker : 'unknown',
      speakerScore: Number(d.speakerScore) || 0,
      addressed: clean(d.addressed, 10) || 'no',
      addressedScore: Number(d.addressedScore) || 0,
      action: clean(d.action, 10) || 'silent',
      why: clean(d.why, 120),
    };
    if (d.lang) e.lang = clean(d.lang, 12);
    if (d.sim != null) e.sim = Number(d.sim);
    if (d.reason) e.reason = clean(d.reason, 120);
    if (d.confidence) e.confidence = clean(d.confidence, 8);
    if (d.guestMode != null) e.guestMode = !!d.guestMode;
    if (d.speakerWhy) e.speakerWhy = clean(d.speakerWhy, 30);
    if (d.heardAs) e.heardAs = clean(d.heardAs, 20);
    if (d.voiceRule) e.voiceRule = clean(d.voiceRule, 160);   // why kept / dropped under the voice bands (9 Dec)
    if (d.voiceBand) e.voiceBand = clean(d.voiceBand, 12);
    if (Number.isFinite(Number(d.seconds)) && d.seconds != null) e.seconds = Number(d.seconds);   // clip length (10 Dec: slow answers with the TV on)
    if (d.alone != null) e.alone = !!d.alone;   // camera saw only Fred (Fred by context, 10 Dec)
    if (d.mouth != null) e.mouth = d.mouth === true ? 'moving' : d.mouth === false ? 'still' : String(d.mouth).slice(0, 8);   // his mouth while the line was said
    if (Number.isFinite(Number(d.mouthRange)) && d.mouthRange != null) e.mouthRange = Number(d.mouthRange);
    if (Number.isFinite(Number(d.face)) && d.face != null) e.face = Number(d.face);   // distance to his face prints
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, JSON.stringify(e) + '\n');
      if (++writes % 100 === 0) {
        const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
        if (lines.length > MAX_LOG_LINES) fs.writeFileSync(logFile, lines.slice(-MAX_LOG_LINES).join('\n') + '\n');
      }
    } catch (_) {}
    return e;
  }

  function recent(n = 20) {
    let items = [];
    try {
      items = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    } catch (_) {}
    items = items.slice(-Math.max(1, Math.min(200, Number(n) || 20)));
    const by = (k, v) => items.filter((x) => x[k] === v).length;
    const notLearned = items.filter((x) => x.speakerWhy === 'not enrolled').length;
    let summary = items.length
      ? `Last ${items.length} lines: ${by('speaker', 'fred')} Fred, ${by('speaker', 'other')} someone else, ${by('speaker', 'unknown')} not sure; `
        + `answered ${by('action', 'answer') + by('action', 'brief')}, stayed quiet on ${by('action', 'silent')}, dropped ${by('action', 'drop')} (other language or background noise)`
        + `${items.some((x) => x.voiceBand === 'low') ? `; ${by('voiceBand', 'low')} not his voice (under 0.20)` : ''}`
        + `${items.some((x) => x.guestMode) ? `; guest mode was on for ${items.filter((x) => x.guestMode).length}` : ''}.`
      : 'No lines tagged yet.';
    if (!print) summary += " Fred's voice is NOT learned yet, so every line is \"not sure\": say \"Hannibal, learn my voice\".";
    else if (notLearned) summary += ` ${notLearned} of these were before his voice was learned.`;
    return { ok: true, enrolled: !!print, samples: print ? print.samples : 0, quality: print ? print.quality : null, thresholds: THRESHOLDS(), summary, tags: items };
  }

  return { status, tag, enrolStart, enrolAdd, enrolFinish, enrolCancel, forget, record, recent, printFile, logFile };
}

module.exports = { createSpeakerId, createPythonEmbedder, classify, cosine, mean, speechSeconds, voicedSeconds, chunks, THRESHOLDS, TALK_SECONDS, CHUNK_SECONDS, ENROL_SENTENCES, MIN_TAG_SECONDS, SURE_OTHER_SECONDS, MIN_ENROL_SECONDS, MIN_ENROL_SAMPLES, MAX_SAMPLES };
