// VOICE PLAYER — Hannibal's voice must never go quiet until a restart.
//
// What went wrong (22 Nov 2026): every sentence waited for the audio's "ended"
// event, with no time limit. When the Mac slept, or a speaker came or went
// (Philips monitor asleep, USB-C audio), the page's AudioContext stopped
// running, "ended" never came, and his whole voice queue sat behind that one
// sentence. Text kept coming; sound only came back after a restart, because
// only a restart made a fresh AudioContext.
//
// This module holds the parts that make playback safe, so they can be tested
// in node with fakes (src/test-voice-player.js):
//   • createAudioOut — owns the output AudioContext: resumes it with a time
//     limit, rebuilds it when it is stuck, closed, or the speakers changed
//     (devicechange) or the Mac woke up. A new AudioContext follows the Mac's
//     current output device.
//   • playBuffer     — plays one clip with a start watchdog (no sound within a
//     few seconds = a dropout) and a duration-based time limit. Stop works
//     instantly even when the audio output is dead.
//   • createSpeaker  — one sentence, stage by stage (tts → decode → play), each
//     with a time limit. A failure is logged with its stage, recovered
//     (rebuild the output) and retried once; then the sentence is skipped.
//   • runQueue       — plays sentences in order; one bad sentence can never
//     hold up the ones after it. A silence of more than ~300 ms between two
//     sentences of one reply is reported (onGap → voice.dropouts "gaps").
//
// Pinned speaker (2 Dec 2026): when Fred pinned a speaker, his voice goes
// there or nowhere. The helper answers { missing } when it is unplugged, and
// the page only plays when it can reach that same speaker (setSinkId). Else
// the sentence is shown on screen (onMissing) — never played on the MacBook
// speakers nobody is listening to.
(function (root) {
  'use strict';

  class VoiceDrop extends Error {
    constructor(stage, message) { super(message); this.stage = stage; this.name = 'VoiceDrop'; }
  }

  const realTimers = {
    now: () => Date.now(),
    setTimeout: (f, ms) => setTimeout(f, ms),
    clearTimeout: (t) => clearTimeout(t),
    setInterval: (f, ms) => setInterval(f, ms),
    clearInterval: (t) => clearInterval(t),
  };

  // How long one clip may take: its own length plus a margin, never forever.
  const HARD_CAP_MS = 90000;
  function clipLimitMs(durationMs) {
    const d = Number(durationMs);
    if (!(d > 0)) return 30000;
    return Math.min(HARD_CAP_MS, Math.round(d + Math.max(2500, d * 0.25)));
  }

  function withTimeout(promise, ms, stage, what, timers = realTimers) {
    let t;
    return new Promise((resolve, reject) => {
      t = timers.setTimeout(() => reject(new VoiceDrop(stage, `${what || stage} took longer than ${ms} ms`)), ms);
      Promise.resolve(promise).then(
        (v) => { timers.clearTimeout(t); resolve(v); },
        (e) => { timers.clearTimeout(t); reject(e instanceof VoiceDrop ? e : new VoiceDrop(stage, (e && e.message) || String(e))); });
    });
  }

  // ── the output AudioContext ──────────────────────────────────────────────
  // sinkName() → the pinned speaker's name ('' = follow the Mac). The page
  // output is pointed at the output device whose label contains that name.
  function createAudioOut({ makeContext, mediaDevices = null, log = () => {}, resumeMs = 1500, timers = realTimers, onDeviceChange = () => {}, sinkName = () => '' } = {}) {
    let ctx = null, dirty = '', deviceLabel = '', builds = 0, outs = [];
    // Pointing the page at the pinned speaker: 'none' (no pin) | 'pending' | 'ok' | 'failed'.
    // Only 'ok' lets the page play while a speaker is pinned (Codex review).
    let sinkState = 'none', sinkWait = null;

    const sinkFor = (name) => {
      const n = String(name || '').toLowerCase();
      return n ? outs.find((o) => o.deviceId !== 'default' && String(o.label || '').toLowerCase().includes(n)) : null;
    };
    function build(why) {
      const old = ctx; ctx = null;
      if (old) { try { const p = old.close(); if (p && p.catch) p.catch(() => {}); } catch (_) {} }
      ctx = makeContext();
      builds++; dirty = '';
      const want = sinkName();
      const sink = sinkFor(want);
      sinkWait = null;
      if (!want) sinkState = 'none';
      else if (!sink || typeof ctx.setSinkId !== 'function') sinkState = 'failed';
      else {
        sinkState = 'pending';
        const mine = ctx;
        sinkWait = Promise.resolve().then(() => mine.setSinkId(sink.deviceId)).then(
          () => { if (ctx === mine) sinkState = 'ok'; },
          (e) => { if (ctx === mine) sinkState = 'failed'; log(`could not point the voice at ${want}: ${e && e.message}`); });
      }
      if (why) log(`audio output rebuilt (${why}) → ${sink ? sink.label : (deviceLabel || 'default output')}`);
      const mine = ctx;
      try { mine.onstatechange = () => { if (ctx === mine && mine.state !== 'running') log(`audio output is ${mine.state}`); }; } catch (_) {}
      return ctx;
    }

    async function resume(c) {
      if (c.state === 'running') return true;
      try { await withTimeout(c.resume(), resumeMs, 'play', 'resuming the audio output', timers); } catch (_) {}
      return c.state === 'running';
    }

    // A running output, or the best we could do (the start watchdog catches the rest).
    async function ensure() {
      if (!ctx) build('');
      else if (ctx.state === 'closed') build('it was closed');
      else if (dirty) build(dirty);
      if (sinkWait) { try { await withTimeout(sinkWait, resumeMs, 'play', 'choosing the speaker', timers); } catch (_) {} if (sinkState === 'pending') sinkState = 'failed'; }
      if (await resume(ctx)) return ctx;
      build(`it was stuck "${ctx.state}"`);
      await resume(ctx);
      return ctx;
    }

    async function refreshDevice() {
      if (!mediaDevices || !mediaDevices.enumerateDevices) return deviceLabel;
      try {
        outs = (await mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
        const d = outs.find((o) => o.deviceId === 'default') || outs[0];
        deviceLabel = d ? String(d.label || '').replace(/^Default - /, '') : '';
      } catch (_) {}
      return deviceLabel;
    }

    function deviceChanged() {
      dirty = 'speakers changed';
      refreshDevice().then((l) => { log(`speakers changed → ${l || 'unknown'}`); try { onDeviceChange(l); } catch (_) {} });
    }
    if (mediaDevices && mediaDevices.addEventListener) mediaDevices.addEventListener('devicechange', deviceChanged);
    refreshDevice();

    return {
      ensure,
      current: () => (ctx && ctx.state !== 'closed' ? ctx : build('')),   // for decoding (works on a suspended context)
      rebuild: (why) => build(why || 'asked'),
      markDirty: (why) => { dirty = why || 'asked'; },
      deviceChanged,
      refreshDevice,
      // Can the page reach the pinned speaker? (no pin = always)
      // Can the page reach the pinned speaker? (no pin = always). Before the
      // output is built this is "the speaker is listed"; after, the sink must have been set.
      canReach: (name) => !name || (!!sinkFor(name) && sinkState !== 'failed'),
      get sinkState() { return sinkState; },
      device: () => { const s = sinkFor(sinkName()); return s ? s.label : (deviceLabel || 'default output'); },
      get builds() { return builds; },
    };
  }

  // ── one clip on a context ─────────────────────────────────────────────────
  // → { promise (resolves {ok} or {stopped}, rejects VoiceDrop), stop() }
  function playBuffer(ctx, audioBuf, { limitMs = 0, startMs = 2500, tickMs = 200, connect = null, timers = realTimers } = {}) {
    let stopFn = () => {};
    const promise = new Promise((resolve, reject) => {
      let done = false, iv = null, cleanup = () => {};
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      const finish = (err, res) => {
        if (done) return; done = true;
        if (iv !== null) timers.clearInterval(iv);
        try { src.onended = null; } catch (_) {}
        if (err || (res && res.stopped)) { try { src.stop(); } catch (_) {} }
        try { cleanup(); } catch (_) {}
        if (err) reject(err); else resolve(res);
      };
      src.onended = () => finish(null, { ok: true });
      stopFn = () => finish(null, { ok: false, stopped: true });
      try {
        cleanup = (connect ? connect(src, ctx) : (src.connect(ctx.destination), null)) || (() => {});
        src.start();
      } catch (e) { finish(new VoiceDrop('play', `could not start the clip: ${e.message}`)); return; }
      const t0 = timers.now(), c0 = ctx.currentTime;
      const limit = limitMs || clipLimitMs((audioBuf.duration || 0) * 1000);
      let started = false;
      iv = timers.setInterval(() => {
        const el = timers.now() - t0;
        if (!started && ctx.currentTime > c0 + 0.02) started = true;
        if (!started && el >= startMs) finish(new VoiceDrop('play', `no sound started within ${el} ms (audio output "${ctx.state}")`));
        else if (el >= limit) finish(new VoiceDrop('play', `clip never finished (${el} ms, limit ${limit} ms)`));
      }, tickMs);
    });
    return { promise, stop: () => stopFn() };
  }

  // ── one sentence, stage by stage ──────────────────────────────────────────
  // tts(text) → bytes · decode(bytes) → AudioBuffer · playVio(bytes, ms) → {ok|stopped|error,retryable}
  // (used while useVio() says the helper is on)
  // prepare() → a running output (may take a while: resume / rebuild)
  // playPage(audioBuf, ctx) → playBuffer handle · recover(why) → rebuilds the output
  // onDrop({ stage, error, recovered, path, text }) — one entry per failure
  //
  // Cancellation: every speak() takes the speaker's generation when it starts;
  // stop() bumps it. After EVERY wait (voice request, decode, recovery,
  // preparing the output, the helper) the sentence checks it and gives up
  // without playing anything, so a "Hannibal stop" during any of them is honoured.
  // pageAllowed() → false while a pinned speaker can't be reached by the page:
  // the sentence goes to onMissing(text) (on screen) instead of a wrong speaker.
  function createSpeaker({ tts, decode, playVio = null, useVio = () => !!playVio, prepare = null, playPage, recover = async () => {}, onDrop = () => {}, pageAllowed = () => true, onMissing = () => {}, ttsMs = 45000, decodeMs = 8000, timers = realTimers } = {}) {
    let current = null, generation = 0;

    async function speak(text, { prefetched = null, isCurrent = () => true } = {}) {
      const myGen = generation;
      const cut = () => myGen !== generation || !isCurrent();
      const said = String(text || '').slice(0, 80);
      const missing = (why) => { try { onMissing(String(text || ''), why); } catch (_) {} return { missing: true }; };
      const drop = (stage, e, recovered, path = 'page') => { try { onDrop({ stage, error: (e && e.message) || String(e), recovered, path, text: said }); } catch (_) {} };

      // 1. TTS request
      let bytes = null, ttsErr = null;
      for (let attempt = 0; attempt < 2 && !bytes; attempt++) {
        try {
          const b = await withTimeout(attempt === 0 && prefetched ? prefetched : tts(text), ttsMs, 'tts', 'the voice request', timers);
          if (!b || !b.byteLength) throw new VoiceDrop('tts', 'no audio came back');
          bytes = b;
        } catch (e) {
          if (cut()) return { stopped: true };
          if (!ttsErr) ttsErr = e;
          if (/longer than/.test(e.message)) break;   // already waited long enough: skip
        }
      }
      if (cut()) return { stopped: true };
      if (ttsErr) drop('tts', ttsErr, !!bytes);
      if (!bytes) return { dropped: 'tts' };

      // 2. decode
      let audioBuf = null;
      for (let attempt = 0; attempt < 2 && !audioBuf; attempt++) {
        try {
          const ab = bytes.buffer ? bytes.buffer.slice(bytes.byteOffset || 0, (bytes.byteOffset || 0) + bytes.byteLength) : bytes;
          audioBuf = await withTimeout(decode(ab), decodeMs, 'decode', 'decoding the voice', timers);
        } catch (e) {
          if (cut()) return { stopped: true };
          if (attempt === 0) { await recover('decode failed'); if (cut()) return { stopped: true }; continue; }
          drop('decode', e, false); return { dropped: 'decode' };
        }
      }
      if (cut()) return { stopped: true };
      const ms = Math.round((audioBuf.duration || 0) * 1000);

      // 3a. the echo-cancelling helper (desk only); a device change gets one more go there
      // (the helper itself already carries on mid-sentence after most device changes)
      if (playVio && useVio()) {
        const startedAt = timers.now();
        let r = await playVio(bytes, ms);
        if (r && r.retryable && !r.ok && !r.stopped && !r.missing && !cut()) r = await playVio(bytes, ms);
        if (r && (r.ok || r.stopped)) return r.ok ? { ok: true, path: 'helper', startedAt } : { stopped: true };
        if (cut()) return { stopped: true };
        if (r && r.missing) return missing(r.error || 'pinned speaker missing');
        if (!pageAllowed()) { drop('play', new Error((r && r.error) || 'no answer from the voice helper'), false, 'helper'); return missing('the page cannot reach the pinned speaker'); }
        drop('play', new Error((r && r.error) || 'no answer from the voice helper'), true, 'helper');   // the page plays it instead
      }
      if (!pageAllowed()) return missing('the page cannot reach the pinned speaker');

      // 3b. the page, with one recovery + retry
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (cut()) return { stopped: true };
        let h;
        try {
          let ctx = null;
          if (prepare) {
            ctx = await prepare();               // resume / rebuild the output: can take a moment
            if (cut()) return { stopped: true }; // stopped meanwhile: play nothing
            if (!pageAllowed()) return missing('the page could not switch to the pinned speaker');
          }
          const startedAt = timers.now();
          h = await playPage(audioBuf, ctx);
          if (cut()) { try { h.stop(); } catch (_) {} return { stopped: true }; }
          current = h;
          const r = await h.promise;
          if (r && r.stopped) return { stopped: true };
          if (lastErr) drop(lastErr.stage || 'play', lastErr, true);
          return { ok: true, path: 'page', startedAt };
        } catch (e) {
          if (cut()) return { stopped: true };
          lastErr = e;
          if (attempt === 0) { await recover(e.message); if (cut()) return { stopped: true }; }
        } finally { if (current === h) current = null; }
      }
      drop(lastErr.stage || 'play', lastErr, false);
      await recover('a sentence was skipped');   // the next sentence starts on a fresh output
      return { dropped: lastErr.stage || 'play' };
    }

    // "Hannibal stop": cut the sound now, and the sentence in flight gives up.
    function stop() { generation++; if (current) { try { current.stop(); } catch (_) {} current = null; } }

    return { speak, stop, get playing() { return !!current; }, get generation() { return generation; } };
  }

  // ── the sentence queue ────────────────────────────────────────────────────
  // next() → item | undefined · more() → may more items still come
  // A sentence that somehow exceeds itemCapMs is abandoned (stage "queue") so
  // the queue never stays locked; waiting for more text is capped by idleCapMs.
  // generation() (the speaker's): a stop bumps it, and the queue then ends and
  // calls clear() so nothing queued behind the stopped sentence plays.
  // Gaps: after a sentence ends, the next one should start at once. The time
  // from "it could have started" (the previous one ended, and this one was
  // already queued) to "it started" (speak's startedAt) over gapMs → onGap.
  async function runQueue({ next, more, speak, isCurrent = () => true, generation = () => 0, clear = () => {}, onDrop = () => {}, onAbandon = () => {}, onGap = () => {}, gapMs = 300, itemCapMs = 150000, idleCapMs = 120000, pollMs = 40, timers = realTimers }) {
    let idleSince = timers.now(), played = 0, dropped = 0, gen = generation(), lastEnd = 0, gaps = 0;
    const sleep = (ms) => new Promise((r) => timers.setTimeout(r, ms));
    const live = () => isCurrent() && generation() === gen;
    while (live()) {
      const item = next();
      if (!item) {
        if (!more()) break;
        if (timers.now() - idleSince > idleCapMs) { try { onDrop({ stage: 'queue', error: `waited ${idleCapMs} ms for the rest of the reply`, recovered: false }); } catch (_) {} break; }
        await sleep(pollMs); continue;
      }
      const ready = Math.max(lastEnd, Number(item && item.queuedAt) || 0);
      try {
        const r = await withTimeout(speak(item), itemCapMs, 'queue', 'one sentence', timers);
        if (r && r.dropped) dropped++; else if (r && r.ok) played++;
        if (r && r.ok && lastEnd && r.startedAt) {
          const gap = r.startedAt - ready;
          if (gap > gapMs) { gaps++; try { onGap({ gapMs: gap, text: String((item && item.text) || '').slice(0, 80), path: r.path }); } catch (_) {} }
        }
        lastEnd = r && r.ok ? timers.now() : 0;
      } catch (e) {
        dropped++; lastEnd = 0;
        try { onAbandon(); } catch (_) {}
        gen = generation();                     // our own cut-off, not Fred's stop: carry on
        try { onDrop({ stage: 'queue', error: e.message, recovered: false, text: String((item && item.text) || '').slice(0, 80) }); } catch (_) {}
      }
      idleSince = timers.now();
    }
    const cancelled = !live();
    // Stopped (not just a newer reply taking over, which owns the queue now): drop what was waiting.
    if (generation() !== gen) { try { clear(); } catch (_) {} }
    return { played, dropped, gaps, ...(cancelled ? { cancelled: true } : {}) };
  }

  const api = { VoiceDrop, clipLimitMs, withTimeout, createAudioOut, playBuffer, createSpeaker, runQueue, HARD_CAP_MS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VoicePlayer = api;
})(typeof window !== 'undefined' ? window : globalThis);
