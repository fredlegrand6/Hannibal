// node src/test-cockpit.mjs: the pure parts of the main screen.
import assert from 'node:assert';
import fs from 'node:fs';
const code = fs.readFileSync(new URL('./cockpit.js', import.meta.url), 'utf8');
const { namedProduct, serverState } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const names = ['Revalis Housing', 'VoiceSynq', 'BedSynq'];
assert.strictEqual(namedProduct('how is voice synq doing?', names), 'VoiceSynq');
assert.strictEqual(namedProduct('and Housing?', names), 'Revalis Housing');
assert.strictEqual(namedProduct('BedSynq or VoiceSynq', names), null);
assert.strictEqual(namedProduct('what is stuck', names), null);
assert.strictEqual(serverState(null).cls, 'wait');
assert.strictEqual(serverState({ ok: false }).cls, 'down');
assert.strictEqual(serverState({ ok: true, cpu: 20, ramPct: 50, gpu: null }).cls, '');
assert.strictEqual(serverState({ ok: true, cpu: 99, ramPct: 50, gpu: null }).cls, 'busy');
assert.match(serverState({ ok: true, cpu: 5, ramPct: 95, gpu: { temp: 90 } }).note, /memory, graphics/);
console.log('cockpit: all tests passed');
