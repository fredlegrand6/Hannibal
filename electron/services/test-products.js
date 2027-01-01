// node electron/services/test-products.js
'use strict';
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { createProductStore } = require('./products');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'products-'));
const file = path.join(dir, 'products.json');
const s = createProductStore({ file, now: () => Date.parse('2027-01-05T10:00:00Z') });

// Money never leaks out of the normal list.
assert.ok(!/4000|monthly|per_month/.test(JSON.stringify(s.list())), 'list() holds an amount');
assert.deepStrictEqual(s.list().products.map((p) => p.earning), [true, false, false, false]);
assert.strictEqual(s.money().per_month_eur, 4000);
// An update doesn't echo the amount either.
let r = s.update({ name: 'voicesynq', monthly: '500', state: 'Selling' });
assert.ok(r.ok && r.product.earning && !/500/.test(JSON.stringify(r)));
assert.strictEqual(s.money().per_month_eur, 4500);
assert.strictEqual(s.list().products[1].updated, '2027-01-05');
// Names: part of a name works, a wrong one never creates a product by accident.
assert.ok(s.update({ name: 'housing', next: 'Call Margreet' }).ok);
assert.strictEqual(s.update({ name: 'synq', next: 'x' }).ok, false, 'ambiguous name must be refused');
assert.strictEqual(s.update({ name: 'Voice thing', next: 'x' }).ok, false);
assert.ok(s.update({ name: 'NewApp', add: true }).ok);
// Bad values are refused and change nothing.
for (const bad of ['lots', '', -5, NaN]) assert.strictEqual(s.update({ name: 'VakSynq', monthly: bad }).ok, false, String(bad));
assert.strictEqual(s.update({ name: 'BedSynq', free_until: '1 July' }).ok, false);
assert.strictEqual(s.money().per_month_eur, 4500);
// All or nothing: one bad value and nothing of the change stays.
const before = JSON.stringify(s.snapshot());
assert.strictEqual(s.update({ name: 'Housing', monthly: 9999, free_until: 'July' }).ok, false);
assert.strictEqual(s.update({ name: 'Brand New', add: true, monthly: 'lots' }).ok, false);
assert.strictEqual(s.first({ items: 'A | B', done: 9 }).ok, false);
assert.strictEqual(JSON.stringify(s.snapshot()), before);
// On and off the screen.
assert.ok(s.update({ name: 'ZeroChat', on_screen: true }).on_screen);
assert.ok(s.update({ name: 'ZeroChat', on_screen: false }).on_screen === false);
// The do-first list.
assert.ok(s.first({ done: 2 }).do_first[1].done);
assert.ok(!s.first({ undone: 2 }).do_first[1].done);
assert.strictEqual(s.first({ done: 9 }).ok, false);
assert.strictEqual(s.first({ items: 'One | Two' }).do_first.length, 2);
// Survives a restart, and the desk copy takes the server's whole list.
const again = createProductStore({ file });
assert.strictEqual(again.money().per_month_eur, 4500);
const desk = createProductStore({ file: path.join(dir, 'desk.json') });
assert.ok(desk.replaceAll(again.snapshot()).ok);
assert.deepStrictEqual(desk.snapshot(), again.snapshot());
assert.strictEqual(desk.replaceAll({}).ok, false);
// A damaged file is kept aside.
fs.writeFileSync(file, '{oops');
assert.ok(createProductStore({ file }).list().products.length === 4 && fs.existsSync(`${file}.broken`));
fs.rmSync(dir, { recursive: true });
// The tools reach the store through the same path Claude's calls take.
const { makeIpcInvoker } = require('./agent/executor'); const catalog = require('./agent/catalog');
const { updateArgs, firstArgs, UPDATE_ARGS, FIRST_ARGS } = require('./products');
assert.deepStrictEqual(catalog.getTool('products.update').params.map((p) => p.name), UPDATE_ARGS);
assert.deepStrictEqual(catalog.getTool('products.first').params.map((p) => p.name), FIRST_ARGS);
const calls = []; const invoke = makeIpcInvoker({ 'products:update': (_e, ...a) => calls.push(updateArgs(...a)), 'products:first': (_e, ...a) => calls.push(firstArgs(...a)) });
Promise.all([invoke('products.update', { name: 'VakSynq', on_screen: false }), invoke('products.first', { done: 1 })]).then(() => {
  assert.deepStrictEqual(calls, [{ name: 'VakSynq', on_screen: false }, { done: 1 }]);
  assert.deepStrictEqual(updateArgs({ name: 'A', next: 'b' }), { name: 'A', next: 'b' });
  console.log('products: all tests passed');
}).catch((e) => { console.error(e); process.exit(1); });
