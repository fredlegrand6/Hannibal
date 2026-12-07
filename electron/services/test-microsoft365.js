// node electron/services/test-microsoft365.js — Microsoft 365 parts (microsoft365.js) and document reading (office-text.js), with a fake Graph.
'use strict';
const assert = require('assert');
const zlib = require('zlib');
const { createMicrosoft365, matches } = require('./microsoft365');
const { extractText } = require('./office-text');
const catalog = require('./agent/catalog');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

// A tiny zip writer (deflate) to make real .docx/.xlsx/.pptx files for the reader.
function zip(files) {
  const locals = [], centrals = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8'); const data = zlib.deflateRawSync(raw); const nm = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, data); centrals.push(ch, nm); off += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

// Fake Graph: routes by method + path prefix.
function fakeGraph(routes) {
  const calls = [];
  const graph = async (method, p, body, headers, opts = {}) => {
    calls.push({ method, p, body, headers });
    for (const [k, fn] of routes) {
      const [m, pre] = k.split(' ');
      if (m === method && p.startsWith(pre)) {
        const out = await fn(p, body);
        if (opts.raw) return { arrayBuffer: async () => out, text: async () => String(out) };
        return out;
      }
    }
    throw new Error(`no route for ${method} ${p}`);
  };
  return { graph, calls };
}
const outlookWith = (graph, scopes = []) => ({ graph, status: async () => ({ connected: true, account: 'fred@revalis.example' }), grantedScopes: async () => scopes });

(async () => {
  console.log('microsoft 365');

  await test('Word, Excel and PowerPoint files are read as text', () => {
    const docx = zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Contract HTS</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Price: € 12.500 &amp; VAT</w:t></w:r></w:p></w:body></w:document>' });
    const d = extractText(docx, 'HTS.docx');
    assert.ok(d.ok && d.kind === 'Word' && /Contract HTS\nPrice: € 12\.500 & VAT/.test(d.text), JSON.stringify(d));
    const xlsx = zip({ 'xl/workbook.xml': '<workbook><sheets><sheet name="Budget" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>Item</t></si><si><t>Cost</t></si><si><t>Rent</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1450</v></c></row></sheetData></worksheet>' });
    const x = extractText(xlsx, 'budget.xlsx');
    assert.ok(x.ok && /Sheet: Budget/.test(x.text) && /Item \| Cost\nRent \| 1450/.test(x.text), x.text);
    const pptx = zip({ 'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Roadmap</a:t></a:r></a:p></p:sld>', 'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Revalis Housing</a:t></a:r></a:p></p:sld>',
      'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:p><a:r><a:t>say hello</a:t></a:r></a:p></p:notes>' });
    const p = extractText(pptx, 'deck.pptx');
    assert.ok(p.ok && p.text.indexOf('Revalis Housing') < p.text.indexOf('Roadmap') && /notes: say hello/.test(p.text), p.text);
  });

  await test('a simple PDF is read; old .doc and unknown files say why not', () => {
    const content = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 712 Td (Invoice 2026-114) Tj T* (Total EUR 980) Tj ET'));
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj << /Length ' + content.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'), content, Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]);
    const r = extractText(pdf, 'invoice.pdf');
    assert.ok(r.ok && /Invoice 2026-114/.test(r.text) && /Total EUR 980/.test(r.text), JSON.stringify(r));
    assert.ok(!extractText(Buffer.from('x'), 'old.doc').ok);
    assert.ok(/can't read \.zip/.test(extractText(Buffer.from('x'), 'a.zip').error));
  });

  await test('people: contacts, colleagues and people he mails with, merged by address', async () => {
    const { graph } = fakeGraph([
      ['GET /me/contacts', () => ({ value: [{ displayName: 'Jay Legrand', emailAddresses: [{ address: 'jay@example.com' }], mobilePhone: '+316' }] })],
      ['GET /me/people', () => ({ value: [{ displayName: 'Jay Legrand', scoredEmailAddresses: [{ address: 'jay@example.com' }], phones: [] }, { displayName: 'Jaap Smit', scoredEmailAddresses: [{ address: 'jaap@x.nl' }] }] })],
      ['GET /users', () => ({ value: [] })],
    ]);
    const m = createMicrosoft365({ outlook: outlookWith(graph), log: () => {} });
    const r = await m.findPeople('Jay');
    assert.ok(r.ok, r.error);
    assert.strictEqual(r.people.length, 1);
    assert.deepStrictEqual([r.people[0].emails, r.people[0].phones, r.people[0].source], [['jay@example.com'], ['+316'], 'contacts+mailed with']);
  });

  await test('files: search hits get an id that files.read takes; long text comes in parts', async () => {
    const big = zip({ 'word/document.xml': `<w:p><w:r><w:t>${'a'.repeat(12000)}</w:t></w:r></w:p>` });
    const { graph } = fakeGraph([
      ['POST /search/query', () => ({ value: [{ hitsContainers: [{ hits: [{ summary: 'the <c0>HTS</c0> deal', resource: { id: 'I1', name: 'HTS.docx', webUrl: 'https://x', lastModifiedDateTime: '2026-12-01T10:00:00Z', parentReference: { driveId: 'b!D1' } } }] }] }] })],
      ['GET /drives/b!D1/items/I1/content', () => big],
      ['GET /drives/b!D1/items/I1', () => ({ name: 'HTS.docx', size: big.length, file: {}, webUrl: 'https://x' })],
    ]);
    const m = createMicrosoft365({ outlook: outlookWith(graph), log: () => {} });
    const f = await m.findFiles('HTS');
    assert.ok(f.ok, f.error);
    assert.deepStrictEqual([f.files[0].id, f.files[0].name, f.files[0].snippet], ['b!D1:I1', 'HTS.docx', 'the HTS deal']);
    const r = await m.readFile(f.files[0].id);
    assert.ok(r.ok, r.error);
    assert.strictEqual(r.text.length, 10000); assert.strictEqual(r.next_from, 10000);
    const r2 = await m.readFile(f.files[0].id, r.next_from);
    assert.strictEqual(r2.text.length, 2000); assert.ok(!r2.next_from);
  });

  await test('Teams: a name finds the 1:1 chat; two matching chats send nothing', async () => {
    const chats = { value: [
      { id: 'c1', chatType: 'oneOnOne', members: [{ userId: 'me', displayName: 'Fred' }, { userId: 'u1', displayName: 'Jay Legrand' }] },
      { id: 'c2', chatType: 'group', topic: 'Mutuele launch', members: [{ userId: 'me', displayName: 'Fred' }, { userId: 'u1', displayName: 'Jay Legrand' }, { userId: 'u2', displayName: 'Tom' }] },
      { id: 'c3', chatType: 'oneOnOne', members: [{ userId: 'me', displayName: 'Fred' }, { userId: 'u3', displayName: 'Tom Bakker' }] },
      { id: 'c4', chatType: 'oneOnOne', members: [{ userId: 'me', displayName: 'Fred' }, { userId: 'u4', displayName: 'Tom de Vries' }] },
    ] };
    const { graph, calls } = fakeGraph([
      ['GET /me?', () => ({ id: 'me', mail: 'fred@revalis.example' })],
      ['GET /me/chats', () => chats],
      ['POST /chats/c1/messages', () => ({ id: 'msg1' })],
    ]);
    const m = createMicrosoft365({ outlook: outlookWith(graph), log: () => {} });
    const sent = await m.sendChat({ to: 'Jay', text: 'Ready <for> launch?\nCall me' });
    assert.ok(sent.ok, sent.error);
    assert.strictEqual(sent.sent_to, 'Jay Legrand');
    const post = calls.find((c) => c.method === 'POST');
    assert.strictEqual(post.body.body.content, 'Ready &lt;for&gt; launch?<br>Call me');
    const amb = await m.sendChat({ to: 'Tom', text: 'hi' });
    assert.strictEqual(amb.ok, false);
    assert.ok(amb.choices.length >= 2);
    assert.strictEqual(calls.filter((c) => c.method === 'POST').length, 1, 'nothing more sent');
  });

  await test('To Do: open tasks listed soonest first; complete by words only when one task fits', async () => {
    const { graph, calls } = fakeGraph([
      ['GET /me/todo/lists/L1/tasks', () => ({ value: [{ id: 't1', title: 'Send HTS offer', dueDateTime: { dateTime: '2026-12-09T00:00:00' } }, { id: 't2', title: 'Book Ibiza flight', dueDateTime: { dateTime: '2026-12-08T00:00:00' } }] })],
      ['GET /me/todo/lists', () => ({ value: [{ id: 'L1', displayName: 'Tasks', wellknownListName: 'defaultList' }] })],
      ['PATCH /me/todo/lists/L1/tasks/t2', (_p, b) => ({ id: 't2', title: 'Book Ibiza flight', status: b.status })],
    ]);
    const m = createMicrosoft365({ outlook: outlookWith(graph), log: () => {} });
    const l = await m.todoList();
    assert.deepStrictEqual(l.tasks.map((t) => t.title), ['Book Ibiza flight', 'Send HTS offer']);
    const d = await m.todoComplete('ibiza');
    assert.deepStrictEqual(d, { ok: true, done: 'Book Ibiza flight' });
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.body.status === 'completed'));
  });

  await test('status names what each part still misses', async () => {
    const m = createMicrosoft365({ outlook: outlookWith(async () => ({}), ['Mail.Send', 'Files.Read.All', 'Sites.Read.All']), log: () => {} });
    const s = await m.status();
    assert.strictEqual(s.parts.files, 'ready');
    assert.ok(/missing Chat.Read/.test(s.parts.teams));
  });

  await test('catalog: Teams sends need Fred\'s yes every time; reads do not', () => {
    const by = (n) => catalog.TOOLS.find((t) => t.name === n);
    assert.strictEqual(by('teams.send').confirm, true);
    assert.strictEqual(by('teams.send').permission.ceiling, 'never');
    for (const n of ['people.find', 'files.find', 'files.read', 'teams.chats', 'teams.read', 'todo.list', 'onenote.find', 'onenote.read', 'm365.status', 'calendar.sync']) assert.strictEqual(by(n).side_effect, 'read', n);
    assert.ok(matches('Jay Legrand', 'jay'));
    assert.ok(!matches('Ajay', 'jay'));
  });

  console.log(`\n${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
  if (failed) process.exitCode = 1;
})();
