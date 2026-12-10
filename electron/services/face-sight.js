// ─────────────────────────────────────────────────────────────────────────
// FACE SIGHT — what the camera says about who is talking (10 Dec 2026).
//
// Fred's brief: "recognise me by sight, not only by voice score". With the TV
// on, a one-second "Yes" from Fred scores like the TV (0.10-0.23), so the
// voice score can't decide on short lines. The camera can add two things:
//   • is the one face at the desk Fred's? (face prints from "learn my face",
//     native/face-follow; Apple Vision feature prints, a distance per face)
//   • is that face's MOUTH MOVING while the words come in? A TV line while
//     Fred sits quietly has his face in frame but a still mouth.
// The face finder (native/face-follow) sends one JSON line per frame (6 fps):
//   {"t":<epoch s>,"faces":[{"x","y","w","h","m":<mouth open / face height>,"d":<face-print distance>}],
//    "bodies":[...],"fp":{"n":<prints learned>,"thr":<match distance>}}
// This keeps the last ~15 s and answers "alone? Fred's face? mouth moving
// between t0 and t1?". Plain functions: node electron/services/test-face-sight.js
// ─────────────────────────────────────────────────────────────────────────
'use strict';

// The mouth rule itself lives in src/addressee.js (mouthWindow), shared with the desk window.
const { mouthWindow, MOUTH_MOVING, MOUTH_STILL, MOUTH_MIN_FRAMES } = require('../../src/addressee');
const KEEP_MS = 15000;
const FACE_FRESH_MS = 5000;       // a face-print result counts for this long (Fred's "cache a few seconds")

function createSight({ keepMs = KEEP_MS, moving = MOUTH_MOVING, still = MOUTH_STILL, minFrames = MOUTH_MIN_FRAMES, faceFreshMs = FACE_FRESH_MS } = {}) {
  let frames = [];                // { at (ms), count, mouth (main face) | null }
  let lastFace = null;            // { at, d } last face-print distance of the main face
  let prints = { n: 0, thr: null };

  // The main face: the biggest (closest to the camera = Fred at the desk).
  function mainFace(faces) {
    let best = null;
    for (const f of faces || []) if (!best || (f.w * f.h) > (best.w * best.h)) best = f;
    return best;
  }

  function see(j, now = Date.now()) {
    const at = j && Number.isFinite(Number(j.t)) ? Number(j.t) * 1000 : now;
    const faces = (j && j.faces) || [];
    const bodies = (j && j.bodies) || [];
    const f = mainFace(faces);
    frames.push({ at, count: Math.max(faces.length, bodies.length), faces: faces.length, mouth: f && Number.isFinite(Number(f.m)) ? Number(f.m) : null });
    if (f && Number.isFinite(Number(f.d))) lastFace = { at, d: Number(f.d) };
    if (j && j.fp) prints = { n: Number(j.fp.n) || 0, thr: Number.isFinite(Number(j.fp.thr)) ? Number(j.fp.thr) : null };
    const cut = at - keepMs;
    while (frames.length && frames[0].at < cut) frames.shift();
  }

  // Is the main face Fred's? true / false / null (not learned, no fresh result).
  // Only a CLEAR mismatch (twice the match distance) says false: feature prints
  // are a general picture match, so a borderline one is not held against him.
  function fredFace(now = Date.now()) {
    if (!prints.n || prints.thr == null || !lastFace || now - lastFace.at > faceFreshMs) return { fred: null, d: lastFace ? lastFace.d : null };
    if (lastFace.d <= prints.thr) return { fred: true, d: lastFace.d };
    if (lastFace.d > 2 * prints.thr) return { fred: false, d: lastFace.d };
    return { fred: null, d: lastFace.d };
  }

  // Mouth between t0 and t1 (ms): moving / still / null (can't say).
  function mouth(t0, t1) {
    return mouthWindow(frames.filter((x) => x.mouth != null).map((x) => [x.at, x.mouth]), t0, t1, { moving, still, minFrames });
  }

  // What the desk window polls (room:people): people in frame now, face match,
  // and the last few seconds of mouth samples so it can judge the line's window.
  function state(now = Date.now(), { mouthMs = 10000 } = {}) {
    const last = frames[frames.length - 1];
    if (!last || now - last.at > 3000) return null;
    const face = fredFace(now);
    return {
      count: last.count, faces: last.faces, at: last.at,
      fred: face.fred, faceDist: face.d, printsLearned: prints.n, printThr: prints.thr,
      mouth: frames.filter((x) => x.at >= now - mouthMs && x.mouth != null).map((x) => [Math.round(x.at), Math.round(x.mouth * 1000) / 1000]),
    };
  }

  return { see, mouth, fredFace, state };
}

module.exports = { createSight, MOUTH_MOVING, MOUTH_STILL, MOUTH_MIN_FRAMES, FACE_FRESH_MS };
