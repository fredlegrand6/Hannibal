// ─────────────────────────────────────────────────────────────────────────
// OUTLOOK MAIL — Fred's mail is Microsoft 365 (Outlook) since Dec 2026; Zoho is
// switched off (MAIL_PROVIDER=zoho brings the old IMAP scripts back).
//
// Talks to Microsoft Graph with Fred's own sign-in, done once: in the browser on
// the Mac (auth code + PKCE to http://localhost; the Revalis tenant blocks the
// device-code flow) or, where allowed, with a device code. No
// password is ever stored. The tokens live in ONE file, encrypted (AES-256-GCM,
// key from .env) and readable by Fred's user only; the access token is renewed
// by itself with the refresh token, so after that one sign-in it keeps working.
//
// Env (.env):
//   OUTLOOK_CLIENT_ID   the Application (client) ID of Fred's Azure app registration
//   OUTLOOK_TENANT_ID   the Directory (tenant) ID (or "organizations")
//   OUTLOOK_TOKEN_KEY   optional secret for the token file (else BODY_LINK_TOKEN)
//   OUTLOOK_TOKEN_FILE  optional path (desk: ~/Library/Application Support/Hannibal/outlook-token.json,
//                       server: data/outlook-token.json)
//   OUTLOOK_SIGNATURE   optional, added under every mail he sends (\n for new lines)
//
// Same answers as the Zoho scripts had, so nothing upstream changes:
//   inbox()            { ok, unread, messages:[{ from, subject, time, unread, uid, account }] }
//   readBody(uid)      { ok, from, from_email, subject, date, body, account }
//   triage(days, n)    { ok, unread_total, days, messages:[{ uid, from, from_email, subject, date, to_me_directly, newsletter, preview, account }] }
//   waiting(h, days)   { ok, messages:[{ uid, from, from_email, subject, age_hours, to_me_directly, newsletter, preview, account }] }
//   reply({uid,to,body}) / write({to,subject,body}) / seen(uid)
// uid = the Graph message id (immutable, so it survives moving the mail).
// Sending only happens after Fred's yes at the confirmation gate (catalog confirm:true).
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPES = 'offline_access User.Read Mail.ReadWrite Mail.Send';
// What a (new) sign-in asks for: mail plus the rest of Microsoft 365 (microsoft365.js,
// calendar-sync.js). The app registration "Hannibal" has these admin-consented, so a
// renewed token carries them all, even one that was first signed in with mail only.
const M365_SCOPES = 'Calendars.ReadWrite Contacts.Read People.Read User.ReadBasic.All Files.Read.All Sites.Read.All '
  + 'Chat.Read ChatMessage.Send Chat.Create Tasks.ReadWrite Notes.ReadWrite';
const SIGNIN_SCOPES = `${SCOPES} ${M365_SCOPES}`;
const ACCOUNT = 'outlook';
const VALID_ADDR = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;

function defaultTokenFile(env = process.env) {
  if (env.OUTLOOK_TOKEN_FILE) return env.OUTLOOK_TOKEN_FILE;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Hannibal', 'outlook-token.json');
  return path.join(os.homedir(), '.hannibal', 'outlook-token.json');
}

// ── the token file: encrypted at rest, 0600 ──
function keyOf(env) {
  const secret = env.OUTLOOK_TOKEN_KEY || env.BODY_LINK_TOKEN || '';
  return secret ? crypto.createHash('sha256').update('hannibal-outlook:' + secret).digest() : null;
}
function seal(obj, key) {
  const json = JSON.stringify(obj);
  if (!key) return JSON.stringify({ v: 1, plain: obj });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(json, 'utf8'), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
}
function unseal(text, key) {
  const box = JSON.parse(text);
  if (box.plain) return box.plain;
  if (!key) throw new Error('the Outlook token file is locked: OUTLOOK_TOKEN_KEY / BODY_LINK_TOKEN is missing from .env');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8'));
}

// ── text helpers (pure) ──
function htmlToText(html) {
  let t = String(html || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ');
  t = t.replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, '\n').replace(/<[^>]+>/g, ' ');
  for (const [a, b] of [['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&nbsp;', ' '], ['&quot;', '"'], ['&#39;', "'"]]) t = t.split(a).join(b);
  t = t.replace(/[ \t]+/g, ' ').split('\n').map((l) => l.trim()).join('\n');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}
function escHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// The new part of a mail: drop quoted history (same rules as zoho-mail.py).
function preview(body, n = 300) {
  const lines = [];
  for (const ln of String(body || '').split(/\r?\n/)) {
    const s = ln.trim();
    if (s.startsWith('>')) continue;
    if (/^(On .+wrote:|Op .+schreef.*:|Le .+a écrit\s*:|El .+escribió:|-----\s*Original Message|From: .+|Van: .+|De : .+)$/i.test(s)) break;
    lines.push(s);
  }
  const t = lines.join(' ').replace(/\s+/g, ' ').trim();
  return t.slice(0, n) + (t.length > n ? '…' : '');
}
const addrOf = (r) => String((r && r.emailAddress && r.emailAddress.address) || '').trim().toLowerCase();
const nameOf = (r) => String((r && r.emailAddress && (r.emailAddress.name || r.emailAddress.address)) || '').trim();
// Who a reply goes to: Reply-To if set, else From.
function replyTarget(m) {
  const rt = (m.replyTo || []).map(addrOf).find(Boolean);
  return rt || addrOf(m.from) || addrOf(m.sender);
}
const BULK_HEADERS = ['list-unsubscribe', 'list-id', 'feedback-id', 'x-ses-outgoing', 'x-sg-eid', 'x-mailgun-sid', 'x-msfbl',
  'x-report-abuse', 'x-transmail', 'x-stripe-eid', 'x-campaign', 'x-mc-user', 'precedence'];
const ROBOT_SENDER = /^(no-?reply|do-?not-?reply|noreply|notifications?|notification|mailer|mailer-daemon|wordpress|billing|invoice|support|info|news|newsletter|hello|team|account|accounts|security|authentication|alerts?)[^@]*@/i;
function headersOf(m) {
  const h = {};
  for (const x of m.internetMessageHeaders || []) h[String(x.name || '').toLowerCase()] = String(x.value || '');
  return h;
}
function isNewsletter(h) { return Boolean(h['list-unsubscribe'] || h['list-id']); }
function isBulk(m) {
  const h = headersOf(m);
  if (BULK_HEADERS.some((k) => k in h) || Object.keys(h).some((k) => k.startsWith('x-mailgun'))) return true;
  if ((h['auto-submitted'] || 'no').toLowerCase() !== 'no') return true;
  if ((h['return-path'] || '').toLowerCase().includes('bounce')) return true;
  return ROBOT_SENDER.test(addrOf(m.from));
}
function shortTime(iso, now = new Date()) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const same = d.toDateString() === now.toDateString();
  return same ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
}
function longTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function createOutlookMail(opts = {}) {
  const env = opts.env || process.env;
  const fetchFn = opts.fetch || ((...a) => fetch(...a));
  const tokenFile = opts.tokenFile || defaultTokenFile(env);
  const now = opts.now || (() => Date.now());
  const log = opts.log || ((...a) => console.log('[outlook]', ...a));
  const clientId = () => String(env.OUTLOOK_CLIENT_ID || '').trim();
  const tenant = () => String(env.OUTLOOK_TENANT_ID || 'organizations').trim();
  const signature = () => String(env.OUTLOOK_SIGNATURE || '').replace(/\\n/g, '\n');
  const authUrl = (p) => `https://login.microsoftonline.com/${encodeURIComponent(tenant())}/oauth2/v2.0/${p}`;

  let tok = null;          // { access_token, refresh_token, expires_at, account }
  let refreshing = null;
  let me = null;           // { address, name }
  let pendingLogin = null; // device-code sign-in in progress

  function loadTokens() {
    if (tok) return tok;
    try { tok = unseal(fs.readFileSync(tokenFile, 'utf8'), keyOf(env)); } catch (e) {
      if (e.code !== 'ENOENT') log('token file unreadable:', e.message);
      tok = null;
    }
    return tok;
  }
  function saveTokens(t) {
    tok = t;
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    const tmp = tokenFile + '.tmp';
    fs.writeFileSync(tmp, seal(t, keyOf(env)), { mode: 0o600 });
    fs.renameSync(tmp, tokenFile);
    try { fs.chmodSync(tokenFile, 0o600); } catch (_) {}
  }
  async function form(url, fields) {
    const res = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(), signal: AbortSignal.timeout(20000) });
    let j = {};
    try { j = await res.json(); } catch (_) {}
    return { status: res.status, j };
  }
  function keep(j) {
    const t = { access_token: j.access_token, refresh_token: j.refresh_token || (tok && tok.refresh_token),
      expires_at: now() + (Number(j.expires_in) || 3600) * 1000, account: (tok && tok.account) || '' };
    saveTokens(t);
    return t;
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const t = loadTokens();
      if (!t || !t.refresh_token) throw new Error('Outlook is not connected yet: say "connect Outlook" to sign in once');
      const { status, j } = await form(authUrl('token'), { client_id: clientId(), grant_type: 'refresh_token', refresh_token: t.refresh_token, scope: SCOPES });
      if (status !== 200 || !j.access_token) {
        log('refresh failed', status, j.error || '', String(j.error_description || '').split('\n')[0]);
        if (j.error === 'invalid_grant') throw new Error('the Outlook sign-in has expired: say "connect Outlook" to sign in again');
        throw new Error(`Outlook sign-in refresh failed (${j.error || status})`);
      }
      return keep(j);
    })();
    try { return await refreshing; } finally { refreshing = null; }
  }
  async function accessToken() {
    if (!clientId()) throw new Error('OUTLOOK_CLIENT_ID is not set in .env');
    const t = loadTokens();
    if (!t) throw new Error('Outlook is not connected yet: say "connect Outlook" to sign in once');
    if (t.access_token && t.expires_at - now() > 120000) return t.access_token;
    return (await refresh()).access_token;
  }

  // One Graph call; on a 401 the token is renewed once and the call repeated.
  // opts.raw: hand back the Response itself (file downloads); opts.text: send body as is.
  async function graph(method, p, body, extraHeaders = {}, gopts = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const at = attempt === 0 ? await accessToken() : (await refresh()).access_token;
      const json = body != null && !gopts.text;
      const res = await fetchFn(p.startsWith('http') ? p : GRAPH + p, {
        method, signal: AbortSignal.timeout(gopts.timeoutMs || 30000),
        headers: { Authorization: `Bearer ${at}`, Prefer: 'IdType="ImmutableId"', ...(json ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders },
        ...(body != null ? { body: json ? JSON.stringify(body) : body } : {}),
      });
      if (res.status === 401 && attempt === 0) continue;
      // 403 with a token issued before new permissions were granted: a fresh
      // token carries them, so renew once and try again.
      if (res.status === 403 && attempt === 0 && !gopts.noRetry403) continue;
      if (gopts.raw && res.ok) return res;
      if (res.status === 202 || res.status === 204) return {};
      let j = {};
      try { j = await res.json(); } catch (_) {}
      if (!res.ok) {
        const msg = (j.error && (j.error.message || j.error.code)) || `HTTP ${res.status}`;
        if (res.status === 404) {
          const e = new Error(gopts.notFound || 'that message is not in the Outlook mailbox any more'); e.status = 404; throw e;
        }
        if (res.status === 403) {
          const e = new Error(`Microsoft 365 refused this (${msg}). Hannibal may need to sign in again once: say "connect Outlook"`); e.status = 403; throw e;
        }
        const e = new Error(`Outlook: ${msg}`); e.status = res.status; throw e;
      }
      return j;
    }
    throw new Error('Outlook sign-in was refused');
  }
  const mid = (uid) => {
    const s = String(uid || '').trim().replace(/^outlook:/, '');
    if (!s) throw new Error('No message UID provided');
    return encodeURIComponent(s);
  };
  async function whoAmI() {
    if (me) return me;
    const j = await graph('GET', '/me?$select=mail,userPrincipalName,displayName');
    me = { address: String(j.mail || j.userPrincipalName || '').toLowerCase(), name: j.displayName || '' };
    return me;
  }

  // ── sign in once (device code) ──
  async function connect({ onDone } = {}) {
    if (!clientId()) return { ok: false, error: 'OUTLOOK_CLIENT_ID is not set in .env yet (Fred makes the Azure app registration first)' };
    if (pendingLogin && pendingLogin.expires > now()) return { ok: true, pending: true, code: pendingLogin.code, url: pendingLogin.url, message: pendingLogin.message };
    const { status, j } = await form(authUrl('devicecode'), { client_id: clientId(), scope: SIGNIN_SCOPES });
    if (status !== 200 || !j.device_code) return { ok: false, error: `Microsoft refused the sign-in: ${j.error_description ? String(j.error_description).split('\n')[0] : j.error || status}` };
    const login = { code: j.user_code, url: j.verification_uri || 'https://microsoft.com/devicelogin', message: j.message,
      expires: now() + (Number(j.expires_in) || 900) * 1000 };
    pendingLogin = login;
    login.done = (async () => {
      let wait = Math.max(Number(j.interval) || 5, 2) * 1000;
      while (now() < login.expires) {
        await new Promise((r) => setTimeout(r, opts.pollMs != null ? opts.pollMs : wait));
        const r = await form(authUrl('token'), { client_id: clientId(), grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: j.device_code });
        if (r.status === 200 && r.j.access_token) {
          tok = null; me = null;
          keep(r.j);
          let account = '';
          try { account = (await whoAmI()).address; tok.account = account; saveTokens(tok); } catch (_) {}
          log(`connected${account ? ' as ' + account : ''}`);
          pendingLogin = null;
          const res = { ok: true, account };
          if (onDone) try { onDone(res); } catch (_) {}
          return res;
        }
        const err = r.j.error;
        if (err === 'authorization_pending') continue;
        if (err === 'slow_down') { wait += 5000; continue; }
        pendingLogin = null;
        const res = { ok: false, error: err === 'authorization_declined' ? 'the sign-in was declined' : `sign-in failed (${err || r.status})` };
        log(res.error);
        if (onDone) try { onDone(res); } catch (_) {}
        return res;
      }
      pendingLogin = null;
      return { ok: false, error: 'the sign-in code expired before it was used' };
    })();
    return { ok: true, pending: true, code: login.code, url: login.url, message: login.message, done: login.done };
  }
  // Sign in once in the browser on this machine (authorization code + PKCE,
  // redirect to http://localhost). Used where the tenant blocks the device-code
  // flow (Revalis has security defaults on: AADSTS530035).
  async function connectBrowser({ openUrl, onDone, port = 0 } = {}) {
    if (!clientId()) return { ok: false, error: 'OUTLOOK_CLIENT_ID is not set in .env yet' };
    const http = require('http');
    const b64u = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const verifier = b64u(crypto.randomBytes(48));
    const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
    const state = b64u(crypto.randomBytes(16));
    let finish;
    const done = new Promise((r) => { finish = r; });
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://localhost');
      if (u.pathname !== '/') { res.writeHead(404); return res.end(); }
      const end = (ok, text) => { res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<html><body style="font-family:-apple-system,sans-serif;padding:40px"><h2>${ok ? 'Hannibal is connected to Outlook.' : 'Not connected'}</h2><p>${escHtml(text)}</p><p>You can close this tab.</p></body></html>`); };
      let result;
      if (u.searchParams.get('state') !== state) { end(false, 'state mismatch'); return; }
      if (u.searchParams.get('error')) {
        result = { ok: false, error: `${u.searchParams.get('error')}: ${String(u.searchParams.get('error_description') || '').split('\n')[0]}` };
      } else {
        const r = await form(authUrl('token'), { client_id: clientId(), grant_type: 'authorization_code', code: u.searchParams.get('code') || '',
          redirect_uri: redirect, code_verifier: verifier, scope: SIGNIN_SCOPES });
        if (r.status === 200 && r.j.access_token) {
          tok = null; me = null;
          keep(r.j);
          let account = '';
          try { account = (await whoAmI()).address; tok.account = account; saveTokens(tok); } catch (_) {}
          log(`connected${account ? ' as ' + account : ''}`);
          result = { ok: true, account };
        } else {
          result = { ok: false, error: `sign-in failed (${r.j.error || r.status}${r.j.error_description ? ': ' + String(r.j.error_description).split('\n')[0] : ''})` };
        }
      }
      end(result.ok, result.ok ? `Signed in as ${result.account}.` : result.error);
      server.close();
      clearTimeout(timer);
      if (onDone) try { onDone(result); } catch (_) {}
      finish(result);
    });
    await new Promise((r, j) => { server.once('error', j); server.listen(port, '127.0.0.1', r); });
    const redirect = `http://localhost:${server.address().port}`;
    const timer = setTimeout(() => { server.close(); finish({ ok: false, error: 'nobody signed in within 10 minutes' }); }, 600000);
    const url = authUrl('authorize') + '?' + new URLSearchParams({ client_id: clientId(), response_type: 'code', redirect_uri: redirect,
      response_mode: 'query', scope: SIGNIN_SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account' }).toString();
    if (openUrl) try { openUrl(url); } catch (_) {}
    return { ok: true, pending: true, url, done };
  }
  // The Microsoft 365 permissions the current sign-in carries (from the token itself).
  let renewedForScopes = false;
  async function grantedScopes() {
    const scp = (at) => { try { return String(JSON.parse(Buffer.from(at.split('.')[1], 'base64url').toString()).scp || '').split(/\s+/).filter(Boolean); } catch (_) { return []; } };
    let have = scp(await accessToken());
    // A token from before the Microsoft 365 permissions were granted: one fresh token picks them up.
    if (!renewedForScopes && M365_SCOPES.split(' ').some((x) => !have.includes(x))) {
      renewedForScopes = true;
      try { have = scp((await refresh()).access_token); } catch (_) {}
    }
    return have;
  }
  async function status() {
    if (!clientId()) return { ok: true, connected: false, reason: 'OUTLOOK_CLIENT_ID is not set in .env' };
    if (!loadTokens()) return { ok: true, connected: false, reason: 'not signed in yet', pending: Boolean(pendingLogin) };
    try { const w = await whoAmI(); return { ok: true, connected: true, account: w.address }; } catch (e) { return { ok: true, connected: false, reason: e.message }; }
  }

  // ── reads ──
  async function inbox(count = Number(env.MAIL_COUNT) || 5) {
    const [box, list] = await Promise.all([
      graph('GET', '/me/mailFolders/inbox?$select=unreadItemCount'),
      graph('GET', `/me/mailFolders/inbox/messages?$top=${count}&$orderby=receivedDateTime desc&$select=id,from,subject,receivedDateTime,isRead`),
    ]);
    const messages = (list.value || []).map((m) => ({ from: nameOf(m.from) || '(unknown)', subject: m.subject || '(no subject)',
      time: shortTime(m.receivedDateTime), unread: !m.isRead, uid: m.id, account: ACCOUNT }));
    return { ok: true, unread: box.unreadItemCount || 0, messages };
  }
  async function readBody(uid) {
    const m = await graph('GET', `/me/messages/${mid(uid)}?$select=from,replyTo,sender,subject,receivedDateTime,body`, null,
      { Prefer: 'IdType="ImmutableId", outlook.body-content-type="text"' });
    const body = m.body && m.body.contentType === 'html' ? htmlToText(m.body.content) : String((m.body && m.body.content) || '').trim();
    return { ok: true, from: nameOf(m.from) || addrOf(m.from), from_email: replyTarget(m), subject: m.subject || '(no subject)',
      date: longTime(m.receivedDateTime), body, account: ACCOUNT };
  }
  async function triage(days = 3, limit = 20) {
    const since = new Date(now() - days * 86400000).toISOString();
    const [box, list, w] = await Promise.all([
      graph('GET', '/me/mailFolders/inbox?$select=unreadItemCount'),
      graph('GET', `/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since} and isRead eq false`)}`
        + `&$orderby=receivedDateTime desc&$top=${limit}&$select=id,from,replyTo,sender,subject,receivedDateTime,toRecipients,bodyPreview,internetMessageHeaders`),
      whoAmI().catch(() => ({ address: '' })),
    ]);
    const messages = (list.value || []).map((m) => ({
      uid: m.id, from: nameOf(m.from) || addrOf(m.from), from_email: replyTarget(m), subject: m.subject || '(no subject)',
      date: longTime(m.receivedDateTime), to_me_directly: Boolean(w.address) && (m.toRecipients || []).some((r) => addrOf(r) === w.address),
      newsletter: isNewsletter(headersOf(m)), preview: preview(m.bodyPreview), account: ACCOUNT,
    }));
    return { ok: true, unread_total: box.unreadItemCount || 0, days, messages };
  }
  // Mail from real people, to Fred directly, unanswered for minHours or more
  // (nothing in Sent Items to that address since it came).
  async function waiting(minHours = 48, maxDays = 7, limit = 15) {
    const since = new Date(now() - maxDays * 86400000).toISOString();
    const w = await whoAmI();
    const list = await graph('GET', `/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}`
      + '&$orderby=receivedDateTime desc&$top=80&$select=id,from,replyTo,sender,subject,receivedDateTime,toRecipients,bodyPreview,internetMessageHeaders');
    const sent = await graph('GET', `/me/mailFolders/sentitems/messages?$filter=${encodeURIComponent(`sentDateTime ge ${since}`)}`
      + '&$orderby=sentDateTime desc&$top=200&$select=toRecipients,ccRecipients,sentDateTime').catch(() => ({ value: [] }));
    const sentTo = (addr, after) => (sent.value || []).some((s) => new Date(s.sentDateTime) >= after
      && [...(s.toRecipients || []), ...(s.ccRecipients || [])].some((r) => addrOf(r) === addr));
    const items = [];
    for (const m of list.value || []) {
      if (isBulk(m)) continue;
      if (!(m.toRecipients || []).some((r) => addrOf(r) === w.address)) continue;
      const frm = replyTarget(m);
      if (!frm || frm === w.address) continue;
      const when = new Date(m.receivedDateTime);
      const age = (now() - when.getTime()) / 3600000;
      if (!(age >= minHours)) continue;
      if (sentTo(frm, when)) continue;
      items.push({ uid: m.id, from: nameOf(m.from) || frm, from_email: frm, subject: m.subject || '(no subject)', age_hours: Math.round(age),
        to_me_directly: true, newsletter: false, preview: preview(m.bodyPreview), account: ACCOUNT });
      if (items.length >= limit) break;
    }
    return { ok: true, messages: items };
  }

  // What Fred sent since a time (thread-checker.js: a reply can close a
  // "decide whether to reply" thread). Read-only.
  async function sentSince(sinceIso, limit = 50) {
    const since = new Date(Date.parse(sinceIso) || now() - 86400000).toISOString();
    // Oldest first, all pages (up to 5); more: true = the caller continues from the last one next time.
    let page = await graph('GET', `/me/mailFolders/sentitems/messages?$filter=${encodeURIComponent(`sentDateTime ge ${since}`)}`
      + `&$orderby=sentDateTime asc&$top=${Math.min(Math.max(Number(limit) || 50, 1), 100)}&$select=id,conversationId,subject,toRecipients,ccRecipients,sentDateTime,bodyPreview`);
    const all = [...(page.value || [])];
    for (let i = 0; i < 4 && page['@odata.nextLink']; i += 1) { page = await graph('GET', page['@odata.nextLink']); all.push(...(page.value || [])); }
    const who = (r) => ({ name: nameOf(r), address: addrOf(r) });
    return { ok: true, more: Boolean(page['@odata.nextLink']), messages: all.map((m) => ({
      id: m.id, conversation: m.conversationId || '', subject: m.subject || '', sent: m.sentDateTime,
      to: [...(m.toRecipients || []), ...(m.ccRecipients || [])].map(who), preview: preview(m.bodyPreview, 160),
    })) };
  }

  // ── writes (only reached after Fred's yes) ──
  async function seen(uid) {
    await graph('PATCH', `/me/messages/${mid(uid)}`, { isRead: true });
    return { ok: true };
  }
  async function reply({ uid, to, body } = {}) {
    const want = String(to || '').trim().toLowerCase();
    if (!uid || !String(body || '').trim()) throw new Error('need uid and body');
    const orig = await graph('GET', `/me/messages/${mid(uid)}?$select=from,replyTo,sender,subject`);
    const target = replyTarget(orig);
    if (!want || want !== target) throw new Error(`reply would go to ${target}, not ${want || '(nobody)'} — not sent`);
    // A real Outlook reply: threaded, the original quoted under it, kept in Sent Items.
    const draft = await graph('POST', `/me/messages/${mid(uid)}/createReply`, {});
    try {
      const sig = signature();
      const mine = escHtml(String(body).trimEnd() + (sig ? '\n\n' + sig : '')).replace(/\r?\n/g, '<br>');
      const quoted = draft.body && draft.body.content ? String(draft.body.content) : '';
      const html = /<body[^>]*>/i.test(quoted) ? quoted.replace(/<body([^>]*)>/i, `<body$1><div>${mine}</div><br>`) : `<div>${mine}</div><br>${quoted}`;
      // Exactly who Fred approved: the sender, nobody else.
      await graph('PATCH', `/me/messages/${encodeURIComponent(draft.id)}`, {
        body: { contentType: 'HTML', content: html },
        toRecipients: [{ emailAddress: { address: target } }], ccRecipients: [], bccRecipients: [] });
      await graph('POST', `/me/messages/${encodeURIComponent(draft.id)}/send`);
    } catch (e) {
      graph('DELETE', `/me/messages/${encodeURIComponent(draft.id)}`).catch(() => {});
      throw e;
    }
    graph('PATCH', `/me/messages/${mid(uid)}`, { isRead: true }).catch(() => {});
    const subj = String(orig.subject || '').trim();
    return { ok: true, sent_to: target, subject: /^(re|aw|antw)\s*:/i.test(subj) ? subj : `Re: ${subj}`, account: ACCOUNT };
  }
  async function write({ to, subject, body } = {}) {
    const addr = String(to || '').trim();
    if (!VALID_ADDR.test(addr)) throw new Error(`not one valid email address: ${JSON.stringify(addr)}`);
    if (!String(body || '').trim()) throw new Error('empty body');
    const sig = signature();
    await graph('POST', '/me/sendMail', { saveToSentItems: true, message: {
      subject: String(subject || ''), body: { contentType: 'Text', content: String(body).trimEnd() + (sig ? '\n\n' + sig : '') + '\n' },
      toRecipients: [{ emailAddress: { address: addr } }] } });
    return { ok: true, sent_to: addr, subject: String(subject || ''), account: ACCOUNT };
  }

  // Every call answers { ok:false, error } instead of throwing (like the old scripts).
  const safe = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { return { ok: false, error: e.message } } };
  return {
    tokenFile,
    graph, whoAmI, grantedScopes,   // for microsoft365.js and calendar-sync.js (they throw; wrap them)
    connect, connectBrowser, status: safe(status),
    inbox: safe(inbox), readBody: safe(readBody), triage: safe(triage), waiting: safe(waiting), sentSince: safe(sentSince),
    seen: safe(seen), reply: safe(reply), write: safe(write),
  };
}

module.exports = { createOutlookMail, defaultTokenFile, preview, htmlToText, escHtml, replyTarget, isBulk, seal, unseal, keyOf, SCOPES, SIGNIN_SCOPES, M365_SCOPES };
