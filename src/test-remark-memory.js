// TEST — Hannibal knows what he said on his own, and doesn't repeat it.
// Run: node src/test-remark-memory.js
// Fred, 12 Dec 2026: "Nice detail on that box, Fred." three times, unprompted,
// then "you never said that" when Fred asked about it.
'use strict';
const assert = require('assert');
const path = require('path');
const RM = require('./remark-memory');

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('  ok ', name); };

(async () => {
  const T0 = Date.parse('2026-12-12T06:00:00+01:00');

  await t('the same box remark is a repeat (same words, or the same box in other words)', () => {
    const recent = [{ text: 'Nice detail on that box, Fred.', referent: 'the cardboard box on the desk', ts: T0 }];
    assert.ok(RM.isRepeat(recent, { text: 'Nice detail on that box, Fred.', referent: 'box' }, T0 + 60000).repeat);
    assert.ok(RM.isRepeat(recent, { text: 'That box has a cool design.', referent: 'the box behind Fred' }, T0 + 5 * 60000).repeat);
    assert.ok(RM.isRepeat(recent, { text: 'Nice detail on that box Fred', referent: '' }, T0 + 60000).repeat, 'nearly the same words');
  });

  await t('something new is not a repeat', () => {
    const recent = [{ text: 'Nice detail on that box, Fred.', referent: 'the cardboard box on the desk', ts: T0 }];
    assert.ok(!RM.isRepeat(recent, { text: 'New hoodie, Fred?', referent: 'grey hoodie' }, T0 + 60000).repeat);
    assert.ok(!RM.isRepeat(recent, { text: 'Coffee time?', referent: 'a mug in his hand' }, T0 + 60000).repeat);
  });

  await t('after the hour it may come up again', () => {
    const recent = [{ text: 'Nice detail on that box, Fred.', referent: 'box', ts: T0 }];
    assert.ok(!RM.isRepeat(recent, { text: 'Nice detail on that box, Fred.', referent: 'box' }, T0 + 61 * 60000).repeat);
  });

  await t('remember keeps the list short and drops old ones', () => {
    let list = [{ text: 'old', referent: 'x', ts: T0 - 2 * 3600000 }];
    for (let i = 0; i < 30; i++) list = RM.remember(list, { text: `line ${i}`, referent: `thing ${i}` }, T0 + i);
    assert.strictEqual(list.length, 20);
    assert.ok(!list.some((r) => r.text === 'old'));
  });

  await t('the note tells the brain these are his own words, and why', () => {
    const why = RM.whyFor('camera', { referent: 'the cardboard box on the desk' });
    const note = RM.noteText('Nice detail on that box, Fred.', why);
    assert.match(note, /You said this out loud on your own, Fred had not spoken to you: "Nice detail on that box, Fred\."/);
    assert.match(note, /Why: the camera showed: the cardboard box on the desk/);
    assert.match(note, /Never claim he said it/);
    assert.match(note, /"why did he say …".*"he" is YOU/, 'third person = him (12 Dec: "Why did he say he\'s thinking deep?")');
    assert.match(RM.whyFor('camera', { referent: 'Fred arriving' }), /walked back in/);
    assert.match(RM.whyFor('screen', { what: 'a failing build' }), /screen.*failing build/);
  });

  await t('the brain gets the remark with the next turn, and keeps it in the history', async () => {
    const brain = require(path.join('..', 'electron', 'services', 'claude-brain'));
    process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test';
    const seen = [];
    brain._setClient({ beta: { messages: { stream: (req) => { seen.push(JSON.stringify(req.messages)); return { on() {}, abort() {}, finalMessage: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} }) }; } } } });
    brain.resetHistory();
    const quiet = console.log; console.log = () => {};
    try {
      assert.ok(brain.noteSaid(RM.noteText('Nice detail on that box, Fred.', RM.whyFor('camera', { referent: 'the cardboard box on the desk' }))));
      assert.ok(!brain.noteSaid('  '));
      await brain.chat({ system: 's', user: 'What box?' }, () => {});
      await brain.chat({ system: 's', user: 'and?' }, () => {});
    } finally { console.log = quiet; }
    assert.match(seen[0], /Nice detail on that box, Fred\./);
    assert.match(seen[0], /the camera showed: the cardboard box on the desk/);
    assert.match(seen[1], /Nice detail on that box, Fred\./, 'still there a turn later (in the history)');
    assert.strictEqual((seen[1].match(/Nice detail on that box/g) || []).length, 1, 'once, not repeated');
  });

  await t('presence loop: the same box three times → said once', async () => {
    const { createPresence } = require(path.join('..', 'electron', 'services', 'agent', 'presence'));
    const sent = [];
    let clock = T0;
    const p = createPresence({
      ollamaUrl: 'http://x', emit: (ch, d) => { if (ch === 'presence:remark') sent.push(d); }, now: () => clock,
      invoke: async () => ({ ok: true, b64: 'AAAA' }),
      assess: async () => ({ notable: true, interest: 0.9, say: 'Nice detail on that box, Fred.', referent: 'the box on the desk' }),
    });
    p.setConfig({ speakMinGapMs: 0 });
    const quiet = console.log; console.log = () => {};
    try {
      for (let i = 0; i < 3; i++) { await p.tick(); clock += 2 * 60000; }
    } finally { console.log = quiet; }
    assert.strictEqual(sent.length, 1, `said ${sent.length} times`);
    assert.strictEqual(p.status().recentRemarks.length, 1);
  });

  console.log(`remark-memory: ${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
