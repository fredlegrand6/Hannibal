// ─────────────────────────────────────────────────────────────────────────
// TEST — cutting the token bill (3 Dec 2026): model router, local Ollama
// brain, token meter, and how the brain lays out the prompt for the cache.
// Offline: fake Claude client, fake Ollama, temp files.
// Run:  node electron/services/test-token-cut.js
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const Module = require('module');

class APIError extends Error { constructor(m, status) { super(m); this.status = status; } }
const fakeSdk = function Anthropic() {};
Object.assign(fakeSdk, { APIError, AuthenticationError: class extends APIError {}, PermissionDeniedError: class extends APIError {},
  RateLimitError: class extends APIError {}, APIConnectionError: class extends APIError {}, NotFoundError: class extends APIError {} });
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === '@anthropic-ai/sdk' ? fakeSdk : origLoad.call(this, req, ...rest); };

const router = require('./model-router');
const local = require('./local-brain');
const { createTokenMeter, costOf, mergeReports } = require('./token-meter');
const brain = require('./claude-brain');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hannibal-token-cut-'));
let seq = 0;
const file = () => path.join(TMP, `f${seq++}.json`);
const sysText = (s) => (Array.isArray(s) ? s.map((b) => b.text).join('\n') : String(s || ''));

// Start from Fred's defaults, whatever this shell has set.
for (const k of Object.keys(process.env)) if (/^(CLAUDE_|HANNIBAL_|OLLAMA_)/.test(k)) delete process.env[k];

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n      ${e.stack || e.message}`); process.exitCode = 1; }
}

// A fake Claude: replies come from `script` (one per request); every request is kept.
function fakeClaude(script, requests) {
  return { beta: { messages: {
    stream: (req) => {
      requests.push(JSON.parse(JSON.stringify(req)));
      const next = script.shift() || { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Ok.' }] };
      const h = {};
      return {
        on: (ev, fn) => { h[ev] = fn; },
        finalMessage: async () => {
          if (next.throw) throw next.throw;
          for (const b of next.content || []) if (b.type === 'text' && h.text) h.text(b.text);
          return { model: req.model, usage: next.usage || { input_tokens: 10, output_tokens: 5 }, ...next };
        },
        abort() {},
      };
    },
    create: async () => ({ content: [{ type: 'text', text: '{}' }], usage: {} }),
  } } };
}
const okTool = async (name) => ({ tool: name.replace(/__/g, '.'), status: 'ok', content: '{"ok":true}' });

(async () => {
  console.log('Model router');
  await test('small talk, jokes, thanks, "stop" and short confirmations → Haiku', () => {
    for (const t of ['hi', 'Thanks!', 'good morning Hannibal', 'ok', 'how are you', 'how do you feel?', 'Feeling?', 'I mean, how are you feeling?',
      'tell me a joke', 'another one', 'yes, please do', 'thank you, let me stop you there', 'stop', 'no thanks', 'ok, go ahead', 'yes please',
      'do you feel cheaper?', 'dank je wel', 'merci', 'Hannibal, that\'s enough']) assert.strictEqual(router.route({ user: t }).tier, 'haiku', t);
  });
  await test('normal questions and single tool jobs → Sonnet', () => {
    for (const t of ["what's on my calendar tomorrow", 'read my latest mail', 'remind me at 5 to call Jay', 'what time is it in Ibiza',
      'how many tokens did you use today', 'add a note: call the notary', 'yes send it', 'should I take the deal?', 'I miss my wife today',
      'tell me about the history of Ibiza', 'any ideas for dinner?', 'write a short reply to Mandy saying I am late'])
      assert.strictEqual(router.route({ user: t }).tier, 'sonnet', t);
  });
  await test('Opus only for heavy work: computer control, code/PR review, long drafting, brainstorms', () => {
    for (const t of ['review PR 83', 'can you look over the code in the brain', 'write a brief for Claude Code about the token fix',
      "let's brainstorm Date Night features", 'draft a proposal for HTS', 'click the send button on my screen',
      'open chrome and fill in the form', 'put it on the left screen and click save']) assert.strictEqual(router.route({ user: t }).tier, 'opus', t);
  });
  await test('decided fresh each turn: no Opus for a long line or because the last turn was on Opus', () => {
    const now = Date.now();
    assert.strictEqual(router.route({ user: Array(40).fill('word').join(' ') }).tier, 'sonnet', 'long is not heavy');
    assert.strictEqual(router.route({ user: 'yes', prev: { tier: 'opus', at: now - 30000, asked: true }, now }).tier, 'haiku');
    assert.strictEqual(router.route({ user: 'and the second one', prev: { tier: 'opus', at: now - 60000 }, now }).tier, 'sonnet');
    assert.strictEqual(router.route({ user: 'hi', context: 'x'.repeat(50000) }).tier, 'haiku', 'a big context changes nothing');
  });
  await test('"think hard" always means Opus with more effort, in his four languages', () => {
    for (const t of ['think hard about this', 'hi, think really hard', 'denk goed na over de prijs', 'réfléchis bien', 'piensa bien']) {
      const r = router.route({ user: t });
      assert.strictEqual(r.tier, 'opus', t); assert.strictEqual(r.thinkHard, true, t);
    }
  });
  await test('plain media / volume / timer lines → local, but not when the ears were unsure or with anything else in it', () => {
    for (const t of ['pause the music', 'skip this song', 'turn it up a bit', 'volume to 30', 'mute', 'set a timer for 10 minutes', 'Hannibal, next track please'])
      assert.strictEqual(router.route({ user: t }).tier, 'local', t);
    assert.notStrictEqual(router.route({ user: 'pause the music', context: 'SPEECH-TO-TEXT: confidence low.' }).tier, 'local');
    assert.notStrictEqual(router.route({ user: 'pause the music and mail Jay that I am late' }).tier, 'local');
    assert.notStrictEqual(router.route({ user: 'pause the music', localOn: false }).tier, 'local');
    assert.notStrictEqual(router.route({ user: 'pause the music', toolsOn: false }).tier, 'local');
  });
  await test('mid-turn: Haiku reaching for a tool → Sonnet; the hands → Opus', () => {
    assert.strictEqual(router.escalate('haiku', [{ name: 'calendar__events' }]), 'sonnet');
    assert.strictEqual(router.escalate('sonnet', [{ name: 'computer__click' }]), 'opus');
    assert.strictEqual(router.escalate('sonnet', [{ name: 'computer__screen' }]), 'sonnet', 'only looking is fine');
    assert.strictEqual(router.escalate('sonnet', [{ name: 'mail__inbox' }]), 'sonnet');
  });
  await test('models and effort per tier come from .env', () => {
    const c = router.tierConfig({ CLAUDE_MODEL_SONNET: 'claude-sonnet-x', CLAUDE_EFFORT_OPUS: 'medium', HANNIBAL_ROUTER: '0' });
    assert.strictEqual(c.models.sonnet, 'claude-sonnet-x');
    assert.strictEqual(c.models.haiku, 'claude-haiku-5-5');
    assert.strictEqual(c.models.opus, 'claude-opus-5-5');
    assert.strictEqual(c.effort.opus, 'medium');
    assert.strictEqual(c.effort.think, 'high');
    assert.strictEqual(c.router, false);
  });

  console.log('Local brain (Ollama)');
  const ollama = (out) => async () => ({ ok: true, json: async () => ({ message: { content: JSON.stringify(out) }, prompt_eval_count: 90, eval_count: 12 }) });
  const names = new Set(['spotify__pause', 'spotify__next', 'mac__volumeUp', 'mac__volumeSet', 'reminders__add']);
  await test('runs the action Ollama picks and answers like the desk does', async () => {
    const ran = [];
    const r = await local.tryLocal({ text: 'pause the music', toolNames: names, ollamaUrl: 'http://x', fetchImpl: ollama({ action: 'pause' }),
      runTool: async (n, i) => { ran.push([n, i]); return { tool: 'spotify.pause', status: 'ok', content: '{}' }; } });
    assert.ok(r && r.ok); assert.strictEqual(r.text, 'Paused.'); assert.deepStrictEqual(ran, [['spotify__pause', {}]]);
    const v = await local.tryLocal({ text: 'volume to 30', toolNames: names, ollamaUrl: 'http://x', fetchImpl: ollama({ action: 'volume_set', level: 30 }), runTool: okTool });
    assert.strictEqual(v.text, 'Volume 30.');
  });
  await test('a timer becomes a reminder at the right minute on his clock', async () => {
    let input = null;
    const t0 = Date.UTC(2026, 11, 3, 9, 0, 10);
    const r = await local.tryLocal({ text: 'set a timer for 10 minutes for pasta', toolNames: names, ollamaUrl: 'http://x', now: () => t0,
      localStamp: (ms) => new Date(ms).toISOString().slice(0, 16), fetchImpl: ollama({ action: 'timer', minutes: 10, label: 'pasta' }),
      runTool: async (n, i) => { input = i; return { tool: 'reminders.add', status: 'ok', content: '{}' }; } });
    assert.strictEqual(r.text, '10 minute timer set for pasta.');
    assert.deepStrictEqual(input, { message: 'Timer: pasta', at: '2026-12-03T09:10' });
  });
  await test('anything odd goes to Claude: none, a mismatch, wrong numbers, tool missing or failing, Ollama down', async () => {
    const run = (text, out, extra = {}) => local.tryLocal({ text, toolNames: names, ollamaUrl: 'http://x', fetchImpl: ollama(out), runTool: okTool, localStamp: () => 'x', ...extra });
    assert.strictEqual(await run('pause the music', { action: 'none' }), null);
    assert.strictEqual(await run('turn it up', { action: 'next' }), null, 'volume words, media action');
    assert.strictEqual(await run('volume to 30', { action: 'volume_set', level: 80 }), null, 'number must match his words');
    assert.strictEqual(await run('set a timer for 10 minutes', { action: 'timer', minutes: 5 }), null);
    assert.strictEqual(await run('mute', { action: 'mute' }), null, 'mute tool not available here');
    assert.strictEqual(await run('pause', { action: 'pause' }, { runTool: async () => ({ tool: 'spotify.pause', status: 'error', is_error: true, content: 'no' }) }), null);
    assert.strictEqual(await run('pause', { action: 'pause' }, { fetchImpl: async () => { throw new Error('down'); } }), null);
  });
  await test('the exact action must match his words: no unmute for "mute", no play or skip for "pause"', async () => {
    const all = new Set([...names, 'mac__volumeMute', 'mac__volumeUnmute']);
    let ran = 0;
    const run = (text, out) => local.tryLocal({ text, toolNames: all, ollamaUrl: 'http://x', fetchImpl: ollama(out), runTool: async (n) => { ran += 1; return { tool: n, status: 'ok' }; } });
    assert.strictEqual(await run('mute', { action: 'unmute' }), null);
    assert.strictEqual(await run('pause the music', { action: 'play' }), null);
    assert.strictEqual(await run('pause the music', { action: 'next' }), null);
    assert.strictEqual(await run('turn it down', { action: 'volume_up' }), null);
    assert.strictEqual(await run('go back a song', { action: 'next' }), null);
    assert.strictEqual(ran, 0, 'no tool ran');
    assert.ok(await run('mute', { action: 'mute' }));
    assert.ok(await run('play the next song', { action: 'next' }));
  });
  await test('timers in seconds or half minutes go to Claude, never rounded', async () => {
    const run = (text, out) => local.tryLocal({ text, toolNames: names, ollamaUrl: 'http://x', fetchImpl: ollama(out), runTool: okTool, localStamp: () => 'x' });
    assert.strictEqual(await run('set a timer for 30 seconds', { action: 'timer', minutes: 0.5 }), null);
    assert.strictEqual(await run('set a timer for 2 and a half minutes', { action: 'timer', minutes: 2.5 }), null);
    assert.ok(await run('set a timer for half an hour', { action: 'timer', minutes: 30 }));
  });

  console.log('Token meter');
  await test('counts tokens and dollars per model per day, and says it in a sentence', () => {
    const f = file();
    let t = Date.UTC(2026, 11, 3, 10);
    const m = createTokenMeter({ filePath: f, now: () => t, tz: () => 'Europe/Amsterdam' });
    m.record('claude-sonnet-5-5', { input: 1000, output: 200, cacheRead: 20000, cacheWrite: 3000 });
    m.countTurn('claude-sonnet-5-5');
    m.record('claude-opus-5-5', { input: 500, output: 400, cacheRead: 0, cacheWrite: 16000, cacheWrite1h: 16000 }, { turn: true });
    m.record('local:qwen2.5:7b', { input: 90, output: 12 }, { turn: true });
    const r = m.report(1);
    const s = r.days[0].models['claude-sonnet-5-5'];
    assert.deepStrictEqual([s.calls, s.turns, s.input, s.output, s.cacheRead, s.cacheWrite], [1, 1, 1000, 200, 20000, 3000]);
    // sonnet: 1000*2 + 200*10 + 20000*0.1 + 3000*2.5 = 13500 → $0.0135
    assert.strictEqual(Math.round(s.cost * 1e6), 13500);
    // opus: 500*4 + 400*20 + 16000*8 (1h write) = 138000 → $0.138
    assert.strictEqual(Math.round(r.days[0].models['claude-opus-5-5'].cost * 1e6), 138000);
    assert.strictEqual(r.days[0].models['local:qwen2.5:7b'].cost, 0);
    assert.ok(/^Today: \$0\.15 in total\. opus-5-5: 1 turns/.test(r.summary), r.summary);
    m.flush();
    const again = createTokenMeter({ filePath: f, now: () => t, tz: () => 'Europe/Amsterdam' });
    assert.strictEqual(again.report(1).days[0].models['claude-sonnet-5-5'].calls, 1, 'kept on disk');
    t += 86400000;
    assert.ok(/^Today: nothing used\. Yesterday: \$0\.15/.test(again.report(2).summary));
  });
  await test('desk and server numbers add up', () => {
    const a = { ok: true, where: 'desk', days: [{ date: '2026-12-03', models: { 'claude-sonnet-5-5': { calls: 1, turns: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: 0.5 } }, totalUsd: 0.5 }] };
    const b = { ok: true, where: 'server', days: [{ date: '2026-12-03', models: { 'claude-sonnet-5-5': { calls: 2, turns: 2, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: 0.25 } }, totalUsd: 0.25 }] };
    const m = mergeReports(a, b);
    assert.strictEqual(m.days[0].models['claude-sonnet-5-5'].turns, 3);
    assert.strictEqual(m.days[0].totalUsd, 0.75);
    assert.strictEqual(costOf('claude-unknown-9', { input: 5 }), null);
  });

  console.log('The brain: routing, cache layout, lighter history');
  process.env.ANTHROPIC_API_KEY = 'test-key';
  delete process.env.HANNIBAL_ROUTER;
  const meter = createTokenMeter();
  brain.setMeter(meter);
  brain._setFactStore({ renderCore: () => '\n\nWHAT YOU KNOW: Jay is Fred\'s son.', relevant: async () => [], renderRelevant: () => '' });
  brain.registerClaudeBrain({ handle: () => {} }, { runTool: okTool });

  await test('each turn goes to the routed model with its own effort; "think hard" gets Opus at high effort', async () => {
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([], reqs));
    await brain.chat({ system: 'You are Hannibal.', user: 'hi' }, () => {});
    await brain.chat({ system: 'You are Hannibal.', user: 'what is on my calendar tomorrow' }, () => {});
    await brain.chat({ system: 'You are Hannibal.', user: 'think hard about the Revalis pricing' }, () => {});
    await brain.chat({ system: 'You are Hannibal.', user: 'review PR 83' }, () => {});
    assert.deepStrictEqual(reqs.map((r) => r.model), ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5-5']);
    assert.deepStrictEqual(reqs.map((r) => r.output_config.effort), ['low', 'low', 'high', 'low']);
    assert.ok(!reqs[0].fallbacks && !reqs[0].betas, 'Haiku has no server-side fallback');
    assert.strictEqual(reqs[1].fallbacks, 'default');
  });
  await test('lessons ride in the always-on part with the core facts, right after them', async () => {
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([], reqs));
    brain.setLessons({ renderForPrompt: () => '\n\nLESSONS YOU LEARNED:\n- [L1] When Fred says I saw something, I don\'t deny it.' });
    await brain.chat({ system: 'You are Hannibal.', user: 'what is on my calendar tomorrow' }, () => {});
    brain.setLessons(null);
    const core = reqs[0].system[1].text;
    assert.ok(core.indexOf('Jay is Fred') < core.indexOf('LESSONS YOU LEARNED') && /don't deny it/.test(core));
    assert.ok(/lessons__note/.test(reqs[0].system[0].text) && /never change one yourself/.test(reqs[0].system[0].text));
  });
  await test('prompt cache layout: persona + guide cached for an hour, the core after it, a marker on the end of the history', async () => {
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([], reqs));
    await brain.chat({ system: 'You are Hannibal.', user: 'what is on my calendar tomorrow' }, () => {});
    await brain.chat({ system: 'You are Hannibal.', user: 'and on friday' }, () => {});
    const [a, b] = reqs;
    assert.ok(Array.isArray(a.system) && a.system.length === 2);
    assert.deepStrictEqual(a.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.ok(/^You are Hannibal\./.test(a.system[0].text) && /confirmed with Fred by voice/.test(a.system[0].text));
    assert.ok(/Jay is Fred's son/.test(a.system[1].text) && !a.system[1].cache_control);
    assert.deepStrictEqual(a.system, b.system, 'system is byte-identical between turns');
    assert.deepStrictEqual(a.cache_control, { type: 'ephemeral' });
    const lastHist = b.messages[2];
    assert.strictEqual(lastHist.role, 'assistant');
    assert.deepStrictEqual(lastHist.content[lastHist.content.length - 1].cache_control, { type: 'ephemeral' });
    const marks = JSON.stringify(b).split('cache_control').length - 1;
    assert.ok(marks <= 4, `at most 4 cache markers, got ${marks}`);
  });
  await test('a finished turn goes into the history lighter: short note, no thinking, the "done outside" lines kept', async () => {
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([{ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: 'Two meetings.' }] }], reqs));
    brain.noteEvent('sent a WhatsApp to Mandy');
    const big = 'Context: early morning. You are Hannibal… '.repeat(80);
    await brain.chat({ system: 'S', user: 'what is on my calendar tomorrow', context: big }, () => {});
    await brain.chat({ system: 'S', user: 'and on friday' }, () => {});
    const sent = reqs[0].messages[1].content;
    assert.ok(sent.includes('Context: early morning') && sent.length > 3000, 'the turn itself sees the full note');
    const kept = reqs[1].messages[1];
    assert.strictEqual(kept.role, 'system');
    assert.ok(/^Now: /.test(kept.content) && /Done outside this chat/.test(kept.content) && /sent a WhatsApp to Mandy/.test(kept.content), kept.content);
    assert.ok(!/Context: early morning/.test(kept.content) && kept.content.length < 300, kept.content);
    assert.ok(!JSON.stringify(reqs[1].messages.slice(0, 3)).includes('"thinking"'), 'no thinking replayed from earlier turns');
    assert.deepStrictEqual(reqs[1].messages[2].content.map((x) => x.type), ['text']);
  });
  await test('HANNIBAL_KEEP_TURN_NOTES=1 keeps the full notes', async () => {
    process.env.HANNIBAL_KEEP_TURN_NOTES = '1';
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([], reqs));
    await brain.chat({ system: 'S', user: 'what is on my calendar', context: 'Context: full note here' }, () => {});
    await brain.chat({ system: 'S', user: 'and tomorrow' }, () => {});
    assert.ok(/Context: full note here/.test(reqs[1].messages[1].content));
    delete process.env.HANNIBAL_KEEP_TURN_NOTES;
  });
  await test('Haiku refuses → asked again on Sonnet; a tool call moves the turn up', async () => {
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([{ stop_reason: 'refusal', content: [] }], reqs));
    const r = await brain.chat({ system: 'S', user: 'hello' }, () => {});
    assert.ok(r.ok); assert.deepStrictEqual(reqs.map((x) => x.model), ['claude-haiku-5-5', 'claude-sonnet-5-5']);
    brain.resetHistory();
    const reqs2 = [];
    brain._setClient(fakeClaude([
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'c1', name: 'computer__click', input: { x: 1, y: 2 } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Clicked.' }] }], reqs2));
    const r2 = await brain.chat({ system: 'S', user: 'can you press the blue button' }, () => {});
    assert.ok(r2.ok); assert.deepStrictEqual(reqs2.map((x) => x.model), ['claude-sonnet-5-5', 'claude-opus-5-5']);
  });
  await test('a cheaper model failing is tried again on Opus once', async () => {
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([{ throw: new fakeSdk.NotFoundError('model not found', 404) }], reqs));
    const r = await brain.chat({ system: 'S', user: 'what is on my calendar' }, () => {});
    assert.ok(r.ok, JSON.stringify(r)); assert.deepStrictEqual(reqs.map((x) => x.model), ['claude-sonnet-5-5', 'claude-opus-5-5']);
  });
  await test('a cheaper model that comes back with nothing (unsure) is asked again on Opus', async () => {
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([{ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '...' }] }], reqs));
    const r = await brain.chat({ system: 'S', user: 'what is on my calendar' }, () => {});
    assert.ok(r.ok && r.text === 'Ok.', JSON.stringify(r)); assert.deepStrictEqual(reqs.map((x) => x.model), ['claude-sonnet-5-5', 'claude-opus-5-5']);
  });
  await test('HANNIBAL_ROUTER=0: every turn on CLAUDE_MODEL / CLAUDE_EFFORT, as before', async () => {
    process.env.HANNIBAL_ROUTER = '0';
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([], reqs));
    await brain.chat({ system: 'S', user: 'hi' }, () => {});
    await brain.chat({ system: 'S', user: 'pause the music' }, () => {});
    assert.deepStrictEqual(reqs.map((x) => [x.model, x.output_config.effort]), [['claude-opus-5-5', 'low'], ['claude-opus-5-5', 'low']]);
    delete process.env.HANNIBAL_ROUTER;
  });
  await test('a plain media command runs on Ollama, lands in the history, and costs nothing', async () => {
    brain.resetHistory();
    const reqs = [];
    brain._setClient(fakeClaude([], reqs));
    const origFetch = globalThis.fetch;
    process.env.OLLAMA_URL = 'http://ollama';
    globalThis.fetch = ollama({ action: 'pause' });
    const toolDefsMod = require('./claude-tools');
    const origDefs = toolDefsMod.toolDefinitions;
    try {
      let said = '';
      const r = await brain.chat({ system: 'S', user: 'pause the music' }, (t) => { said += t; });
      assert.ok(r.ok && r.tier === 'local', JSON.stringify(r));
      assert.strictEqual(said, 'Paused.');
      assert.strictEqual(reqs.length, 0, 'Claude was not asked');
      await brain.chat({ system: 'S', user: 'what is on my calendar' }, () => {});
      const replay = JSON.stringify(reqs[0].messages);
      assert.ok(/pause the music/.test(replay) && /Paused\./.test(replay), 'Claude knows what happened');
      // Ollama down → Claude (Sonnet) takes the same line.
      globalThis.fetch = async () => { throw new Error('down'); };
      await brain.chat({ system: 'S', user: 'skip this song' }, () => {});
      assert.strictEqual(reqs[reqs.length - 1].model, 'claude-sonnet-5-5');
    } finally { globalThis.fetch = origFetch; toolDefsMod.toolDefinitions = origDefs; delete process.env.OLLAMA_URL; }
  });
  await test('every Claude call is counted on the model that answered', async () => {
    const today = meter.report(1).days[0].models;
    assert.ok(today['claude-sonnet-5-5'].calls > 0 && today['claude-haiku-5-5'].calls > 0 && today['claude-opus-5-5'].calls > 0);
    assert.ok(today['local:qwen2.5:7b'] && today['local:qwen2.5:7b'].turns === 1);
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
})();
