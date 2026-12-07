// ─────────────────────────────────────────────────────────────────────────
// TEST: Outlook mail (outlook-mail.js) with a fake Microsoft Graph. Offline,
// temp files only. Run:  node electron/services/test-outlook-mail.js
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { createOutlookMail, preview, htmlToText, seal, unseal, keyOf } = require('./outlook-mail');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hannibal-outlook-'));
const NOW = Date.parse('2026-12-07T09:00:00Z');
const H = 3600000;
const ENV = { OUTLOOK_CLIENT_ID: 'cid', OUTLOOK_TENANT_ID: 'tid', BODY_LINK_TOKEN: 'secret-link', OUTLOOK_SIGNATURE: 'Fred\\nRevalis' };
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}\n`, e); process.exitCode = 1; }
}

const addr = (a, n) => ({ emailAddress: { address: a, name: n || a } });
const MSGS = {
  m1: { id: 'AAMk/1+x=', from: addr('jm@hts.example', 'Jean-Marc'), replyTo: [], toRecipients: [addr('fred@revalis.example')], subject: 'Contract HTS',
    receivedDateTime: new Date(NOW - 50 * H).toISOString(), isRead: false, bodyPreview: 'Can you confirm the contract?\n> old stuff', internetMessageHeaders: [] },
  m2: { id: 'AAMk2', from: addr('news@shop.example', 'Shop'), replyTo: [addr('reply@shop.example')], toRecipients: [addr('fred@revalis.example')], subject: 'Sale',
    receivedDateTime: new Date(NOW - 60 * H).toISOString(), isRead: false, bodyPreview: 'Big sale', internetMessageHeaders: [{ name: 'List-Unsubscribe', value: '<x>' }] },
  m3: { id: 'AAMk3', from: addr('pat@vendor.example', 'Pat'), replyTo: [], toRecipients: [addr('fred@revalis.example')], subject: 'Offer',
    receivedDateTime: new Date(NOW - 70 * H).toISOString(), isRead: true, bodyPreview: 'Offer inside', internetMessageHeaders: [] },
};

function fakeGraph({ tokenExpired = false } = {}) {
  const calls = [];
  let accessOk = tokenExpired ? 'new-at' : 'at-1';
  let tokenCalls = 0;
  const reply = (status, body) => ({ status, ok: status < 300, json: async () => body });
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url, body: init.body, headers: init.headers || {} });
    if (url.includes('login.microsoftonline.com')) {
      const f = new URLSearchParams(init.body);
      assert.ok(url.includes('/tid/'), 'tenant from .env');
      assert.strictEqual(f.get('client_id'), 'cid');
      if (url.endsWith('/devicecode')) return reply(200, { device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://microsoft.com/devicelogin', interval: 1, expires_in: 900 });
      tokenCalls += 1;
      if (f.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') {
        if (tokenCalls === 1) return reply(400, { error: 'authorization_pending' });
        return reply(200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
      }
      if (f.get('grant_type') === 'authorization_code') {
        assert.ok(f.get('code_verifier') && f.get('redirect_uri').startsWith('http://localhost:'));
        return reply(f.get('code') === 'good' ? 200 : 400, f.get('code') === 'good' ? { access_token: 'at-1', refresh_token: 'rt-b', expires_in: 3600 } : { error: 'invalid_grant' });
      }
      assert.strictEqual(f.get('grant_type'), 'refresh_token');
      accessOk = 'new-at';
      return reply(200, { access_token: 'new-at', refresh_token: 'rt-2', expires_in: 3600 });
    }
    if (init.headers.Authorization !== `Bearer ${accessOk}`) return reply(401, { error: { code: 'InvalidAuthenticationToken' } });
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname.replace('/v1.0', ''));
    if (p === '/me') return reply(200, { mail: 'Fred@Revalis.example', displayName: 'Fred' });
    if (p === '/me/mailFolders/inbox') return reply(200, { unreadItemCount: 7 });
    if (p === '/me/mailFolders/inbox/messages') {
      const unreadOnly = (u.searchParams.get('$filter') || '').includes('isRead eq false');
      return reply(200, { value: Object.values(MSGS).filter((m) => !unreadOnly || !m.isRead) });
    }
    if (p === '/me/mailFolders/sentitems/messages') return reply(200, { value: [{ sentDateTime: new Date(NOW - 65 * H).toISOString(), toRecipients: [addr('pat@vendor.example')] }] });
    const msg = Object.values(MSGS).find((m) => p === `/me/messages/${m.id}`);
    if (msg && method === 'GET') return reply(200, { ...msg, body: { contentType: 'html', content: '<p>Hello&nbsp;Fred</p><p>Line 2</p>' } });
    if (msg && method === 'PATCH') return reply(200, {});
    if (p === `/me/messages/${MSGS.m1.id}/createReply`) return reply(201, { id: 'draft/1', body: { contentType: 'html', content: '<html><body><div>quoted original</div></body></html>' } });
    if (p === '/me/messages/draft/1' && method === 'PATCH') return reply(200, {});
    if (p === '/me/messages/draft/1/send') return reply(202, null);
    if (p === '/me/sendMail') return reply(202, null);
    return reply(404, { error: { code: 'ErrorItemNotFound' } });
  };
  return { fetch, calls };
}

function mailWith(fake, file, extra = {}) {
  return createOutlookMail({ env: ENV, fetch: fake.fetch, tokenFile: file, now: () => NOW, log: () => {}, pollMs: 1, ...extra });
}
function seedToken(file, t) { fs.writeFileSync(file, seal(t, keyOf(ENV)), { mode: 0o600 }); }

(async () => {
  console.log('outlook-mail');

  await t('token file is encrypted, 0600, and never holds the token in plain text', async () => {
    const fake = fakeGraph();
    const file = path.join(TMP, 'a', 'tok.json');
    const mail = mailWith(fake, file);
    const r = await mail.connect();
    assert.strictEqual(r.code, 'ABCD-1234');
    const done = await r.done;
    assert.deepStrictEqual(done, { ok: true, account: 'fred@revalis.example' });
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('rt-1') && !raw.includes('at-1'), 'no token in clear text');
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(unseal(raw, keyOf(ENV)).refresh_token, 'rt-1');
    assert.throws(() => unseal(raw, keyOf({ BODY_LINK_TOKEN: 'other' })));
    assert.strictEqual((await mail.status()).connected, true);
  });

  await t('browser sign-in (auth code + PKCE, localhost): state checked, token saved encrypted', async () => {
    const fake = fakeGraph();
    const file = path.join(TMP, 'br', 'tok.json');
    const mail = mailWith(fake, file);
    let opened = '';
    const r = await mail.connectBrowser({ openUrl: (u) => { opened = u; } });
    const u = new URL(opened);
    assert.ok(u.href.startsWith('https://login.microsoftonline.com/tid/oauth2/v2.0/authorize?'));
    assert.strictEqual(u.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(u.searchParams.get('scope').includes('Mail.Send'));
    const back = new URL(u.searchParams.get('redirect_uri'));
    const bad = await fetch(`${back.origin}/?code=good&state=wrong`);
    assert.strictEqual(bad.status, 400);
    const ok = await fetch(`${back.origin}/?code=good&state=${u.searchParams.get('state')}`);
    assert.match(await ok.text(), /connected to Outlook/);
    assert.deepStrictEqual(await r.done, { ok: true, account: 'fred@revalis.example' });
    assert.strictEqual(unseal(fs.readFileSync(file, 'utf8'), keyOf(ENV)).refresh_token, 'rt-b');
  });

  await t('expired access token is renewed by itself (refresh token), and the new one is saved', async () => {
    const fake = fakeGraph({ tokenExpired: true });
    const file = path.join(TMP, 'b.json');
    seedToken(file, { access_token: 'old', refresh_token: 'rt-1', expires_at: NOW - 1000 });
    const ib = await mailWith(fake, file).inbox();
    assert.strictEqual(ib.ok, true, ib.error);
    assert.strictEqual(unseal(fs.readFileSync(file, 'utf8'), keyOf(ENV)).refresh_token, 'rt-2');
    assert.strictEqual(fake.calls.filter((c) => c.url.includes('/token')).length, 1, 'one refresh, not one per call');
  });

  await t('a 401 mid-way (token revoked early) is refreshed once and retried', async () => {
    const fake = fakeGraph({ tokenExpired: true });
    const file = path.join(TMP, 'c.json');
    seedToken(file, { access_token: 'stale', refresh_token: 'rt-1', expires_at: NOW + 3600000 });
    const ib = await mailWith(fake, file).inbox();
    assert.strictEqual(ib.ok, true, ib.error);
  });

  await t('not connected → a clear answer, not a crash', async () => {
    const mail = mailWith(fakeGraph(), path.join(TMP, 'none.json'));
    const r = await mail.inbox();
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /connect Outlook/);
    const m2 = createOutlookMail({ env: {}, tokenFile: path.join(TMP, 'none.json'), log: () => {} });
    assert.match((await m2.triage()).error, /OUTLOOK_CLIENT_ID/);
  });

  const ready = () => {
    const fake = fakeGraph();
    const file = path.join(TMP, `r${Math.random()}.json`);
    seedToken(file, { access_token: 'at-1', refresh_token: 'rt-1', expires_at: NOW + 3600000 });
    return { fake, mail: mailWith(fake, file) };
  };

  await t('inbox: same shape as before, every message marked account outlook', async () => {
    const { mail } = ready();
    const ib = await mail.inbox();
    assert.strictEqual(ib.unread, 7);
    assert.strictEqual(ib.messages[0].from, 'Jean-Marc');
    assert.strictEqual(ib.messages[0].uid, 'AAMk/1+x=');
    assert.ok(ib.messages.every((m) => m.account === 'outlook'));
    assert.strictEqual(ib.messages[2].unread, false);
  });

  await t('triage: unread only, reply address, newsletter flag, to-me flag, preview without quotes', async () => {
    const { mail, fake } = ready();
    const tr = await mail.triage(3, 20);
    assert.strictEqual(tr.unread_total, 7);
    assert.strictEqual(tr.messages.length, 2);
    const [jm, shop] = tr.messages;
    assert.strictEqual(jm.from_email, 'jm@hts.example');
    assert.strictEqual(jm.to_me_directly, true);
    assert.strictEqual(jm.preview, 'Can you confirm the contract?');
    assert.strictEqual(shop.from_email, 'reply@shop.example', 'Reply-To wins');
    assert.strictEqual(shop.newsletter, true);
    assert.ok(tr.messages.every((m) => m.account === 'outlook'));
    const q = fake.calls.find((c) => c.url.includes('isRead'));
    assert.ok(decodeURIComponent(q.url).includes('receivedDateTime ge 2026-12-04T09:00:00.000Z and isRead eq false'));
  });

  await t('readBody: ids with / + = work, html turned into text', async () => {
    const { mail, fake } = ready();
    const b = await mail.readBody('AAMk/1+x=');
    assert.strictEqual(b.ok, true, b.error);
    assert.strictEqual(b.body, 'Hello Fred\nLine 2');
    assert.strictEqual(b.from_email, 'jm@hts.example');
    assert.strictEqual(b.account, 'outlook');
    assert.ok(fake.calls.at(-1).url.includes('AAMk%2F1%2Bx%3D'));
    assert.strictEqual((await mail.readBody('nope')).ok, false);
  });

  await t('markRead patches isRead', async () => {
    const { mail, fake } = ready();
    assert.deepStrictEqual(await mail.seen('AAMk2'), { ok: true });
    const c = fake.calls.at(-1);
    assert.strictEqual(c.method, 'PATCH');
    assert.deepStrictEqual(JSON.parse(c.body), { isRead: true });
  });

  await t('reply: refused when "to" is not the original sender (nothing created, nothing sent)', async () => {
    const { mail, fake } = ready();
    const r = await mail.reply({ uid: 'AAMk/1+x=', to: 'someone@else.example', body: 'Hi' });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /not sent/);
    assert.ok(!fake.calls.some((c) => c.method === 'POST'));
  });

  await t('reply: threaded Outlook reply only to the sender, text + signature above the quote, then sent', async () => {
    const { mail, fake } = ready();
    const r = await mail.reply({ uid: 'AAMk/1+x=', to: 'JM@hts.example', body: 'Yes, <confirmed>.\nSee you' });
    assert.deepStrictEqual(r, { ok: true, sent_to: 'jm@hts.example', subject: 'Re: Contract HTS', account: 'outlook' });
    const patch = fake.calls.find((c) => c.method === 'PATCH' && c.url.includes('draft'));
    const b = JSON.parse(patch.body);
    assert.deepStrictEqual(b.toRecipients, [{ emailAddress: { address: 'jm@hts.example' } }]);
    assert.deepStrictEqual(b.ccRecipients, []);
    assert.ok(b.body.content.includes('Yes, &lt;confirmed&gt;.<br>See you<br><br>Fred<br>Revalis'));
    assert.ok(b.body.content.indexOf('See you') < b.body.content.indexOf('quoted original'));
    assert.ok(fake.calls.some((c) => c.method === 'POST' && c.url.endsWith('/send')));
  });

  await t('write: one valid address, saved in Sent Items, signature added', async () => {
    const { mail, fake } = ready();
    assert.strictEqual((await mail.write({ to: 'a@b.example, c@d.example', subject: 'x', body: 'y' })).ok, false);
    assert.strictEqual((await mail.write({ to: 'a@b.example', subject: 'x', body: '  ' })).ok, false);
    assert.ok(!fake.calls.some((c) => c.url.endsWith('/sendMail')));
    const r = await mail.write({ to: 'a@b.example', subject: 'Hello', body: 'Body' });
    assert.deepStrictEqual(r, { ok: true, sent_to: 'a@b.example', subject: 'Hello', account: 'outlook' });
    const m = JSON.parse(fake.calls.at(-1).body);
    assert.strictEqual(m.saveToSentItems, true);
    assert.strictEqual(m.message.body.content, 'Body\n\nFred\nRevalis\n');
  });

  await t('waiting: people only, not newsletters, not the ones he already answered', async () => {
    const { mail } = ready();
    const w = await mail.waiting(48, 7);
    assert.deepStrictEqual(w.messages.map((m) => m.from_email), ['jm@hts.example']);
    assert.strictEqual(w.messages[0].age_hours, 50);
  });

  await t('helpers', async () => {
    assert.strictEqual(preview('Hi\nOp ma 1 dec schreef Jan:\nold'), 'Hi');
    assert.strictEqual(htmlToText('<style>x</style>A<br>B'), 'A\nB');
  });

  await t('info-handlers: mail channels go to Outlook unless MAIL_PROVIDER=zoho', async () => {
    const { registerInfo } = require('./info-handlers');
    const handlers = {};
    const ipc = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const seenCalls = [];
    const outlook = new Proxy({}, { get: (_, k) => async (...a) => { seenCalls.push([k, ...a]); return { ok: true, via: 'outlook' }; } });
    const info = registerInfo(ipc, { python: 'python3', outlook, env: { ...ENV } });
    assert.strictEqual((await handlers['mail:inbox']()).via, 'outlook');
    await handlers['mail:triage'](null, 99, 99);
    await handlers['mail:read-body'](null, 'u1');
    await handlers['mail:seen'](null, 'u1');
    await handlers['mail:reply'](null, 'u1', 'x@y.z', 'hi');
    await handlers['mail:write'](null, 'x@y.z', 's', 'b');
    await info.waitingMail(48, 7);
    assert.deepStrictEqual(seenCalls.map((c) => c[0]), ['inbox', 'triage', 'readBody', 'seen', 'reply', 'write', 'waiting']);
    assert.deepStrictEqual(seenCalls[1], ['triage', 30, 40]);
    assert.ok(handlers['mail:connect']);
  });

  await t('catalog: mail tools say Outlook, connectOutlook exists, sends still need Fred\'s yes', async () => {
    const catalog = require('./agent/catalog');
    const by = (n) => catalog.TOOLS.find((x) => x.name === n) || catalog.getTool(n);
    for (const n of ['mail.reply', 'mail.write']) assert.strictEqual(by(n).confirm, true);
    assert.ok(by('mail.connectOutlook'));
    assert.ok(!/zoho/i.test(JSON.stringify(['mail.inbox', 'mail.triage', 'mail.reply', 'mail.write', 'mail.markRead'].map(by))));
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
  fs.rmSync(TMP, { recursive: true, force: true });
})();
