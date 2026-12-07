// ─────────────────────────────────────────────────────────────────────────
// MICROSOFT 365 — the rest of Fred's Office suite next to his Outlook mail:
// contacts + colleagues, OneDrive / SharePoint files (find, read, summarise
// Word / Excel / PowerPoint / PDF), Teams chats, To Do tasks and OneNote.
//
// Same sign-in as the mail (outlook-mail.js, Entra app "Hannibal", delegated
// permissions admin-consented for Revalis Group). Nothing here asks for a
// password; a missing permission says "connect Outlook" once.
//
// Safety: reads run straight away. Teams messages only go out after Fred's yes
// (catalog confirm:true, never remembered). To Do / OneNote additions are
// Fred's own lists and notes, like Hannibal's notes.add, so they need no yes.
//
// Every call answers { ok:false, error } instead of throwing.
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const { htmlToText, escHtml } = require('./outlook-mail');
const { extractText } = require('./office-text');

const MAX_TEXT = 10000;                 // characters of a document per read (ask again with from=… for more)
const MAX_FILE = 30 * 1024 * 1024;      // bigger files are not downloaded

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const words = (s) => fold(s).replace(/[^a-z0-9@.]+/g, ' ').trim().split(' ').filter(Boolean);
// Every word of the query appears at the start of a word in the text.
function matches(text, query) {
  const t = ' ' + fold(text).replace(/[^a-z0-9@.]+/g, ' ') + ' ';
  return words(query).every((w) => t.includes(' ' + w));
}
const odq = (s) => String(s || '').replace(/'/g, "''");
const day = (iso) => String(iso || '').slice(0, 10);
const shortDate = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};
const when = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};

// Which Microsoft 365 part needs which permission (for status()).
const PARTS = {
  contacts: ['Contacts.Read', 'People.Read', 'User.ReadBasic.All'],
  files: ['Files.Read.All', 'Sites.Read.All'],
  teams: ['Chat.Read', 'ChatMessage.Send', 'Chat.Create'],
  todo: ['Tasks.ReadWrite'],
  onenote: ['Notes.ReadWrite'],
  calendar: ['Calendars.ReadWrite'],
};

function createMicrosoft365({ outlook, env = process.env, log = (...a) => console.log('[m365]', ...a) } = {}) {
  const graph = outlook && outlook.graph ? outlook.graph : async () => { throw new Error('Microsoft 365 is not connected (no Outlook sign-in)'); };
  const tz = () => env.HANNIBAL_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Amsterdam';
  let myId = null;
  const me = async () => {
    if (myId) return myId;
    const j = await graph('GET', '/me?$select=id,mail,userPrincipalName,displayName');
    myId = { id: j.id, address: String(j.mail || j.userPrincipalName || '').toLowerCase(), name: j.displayName || '' };
    return myId;
  };

  // ── status ──
  async function status() {
    const st = await outlook.status();
    if (!st.connected) return { ok: true, connected: false, reason: st.reason };
    const have = new Set(outlook.grantedScopes ? await outlook.grantedScopes() : []);
    const parts = {};
    for (const [k, need] of Object.entries(PARTS)) parts[k] = need.every((s) => have.has(s)) ? 'ready' : `missing ${need.filter((s) => !have.has(s)).join(', ')}`;
    return { ok: true, connected: true, account: st.account, parts };
  }

  // ── contacts + colleagues ──
  async function findPeople(query, limit = 8) {
    const q = String(query || '').trim();
    if (!q) throw new Error('who? give a name');
    const f = odq(q);
    const [contacts, people, users] = await Promise.all([
      graph('GET', `/me/contacts?$top=15&$select=displayName,emailAddresses,mobilePhone,businessPhones,homePhones,companyName,jobTitle`
        + `&$filter=${encodeURIComponent(`startswith(displayName,'${f}') or startswith(givenName,'${f}') or startswith(surname,'${f}')`)}`).catch(() => ({ value: [] })),
      graph('GET', `/me/people?$top=15&$search=${encodeURIComponent(`"${q.replace(/"/g, '')}"`)}&$select=displayName,scoredEmailAddresses,phones,companyName,jobTitle,personType`).catch(() => ({ value: [] })),
      graph('GET', `/users?$top=10&$count=true&$search=${encodeURIComponent(`"displayName:${q.replace(/"/g, '')}"`)}&$select=displayName,mail,userPrincipalName,jobTitle,mobilePhone,businessPhones`,
        null, { ConsistencyLevel: 'eventual' }).catch(() => ({ value: [] })),
    ]);
    const out = new Map();
    const add = (p) => {
      if (!p.name) return;
      const key = (p.emails[0] || fold(p.name)).toLowerCase();
      const had = out.get(key);
      if (!had) { out.set(key, p); return; }
      for (const k of ['emails', 'phones']) had[k] = [...new Set([...had[k], ...p[k]])];
      had.company = had.company || p.company; had.job = had.job || p.job;
      had.source = had.source.includes(p.source) ? had.source : `${had.source}+${p.source}`;
    };
    for (const c of contacts.value || []) add({ name: c.displayName, emails: (c.emailAddresses || []).map((e) => e.address).filter(Boolean),
      phones: [c.mobilePhone, ...(c.businessPhones || []), ...(c.homePhones || [])].filter(Boolean), company: c.companyName || '', job: c.jobTitle || '', source: 'contacts' });
    for (const u of users.value || []) add({ name: u.displayName, emails: [u.mail || u.userPrincipalName].filter(Boolean),
      phones: [u.mobilePhone, ...(u.businessPhones || [])].filter(Boolean), company: 'Revalis Group (colleague)', job: u.jobTitle || '', source: 'company' });
    for (const p of people.value || []) {
      if (!matches(p.displayName, q) && !(p.scoredEmailAddresses || []).some((e) => matches(e.address, q))) continue;
      add({ name: p.displayName, emails: (p.scoredEmailAddresses || []).map((e) => e.address).filter(Boolean),
        phones: (p.phones || []).map((x) => x.number).filter(Boolean), company: p.companyName || '', job: p.jobTitle || '', source: 'mailed with' });
    }
    const list = [...out.values()].filter((p) => matches(`${p.name} ${p.emails.join(' ')}`, q)).slice(0, limit);
    return { ok: true, count: list.length, people: list };
  }

  // ── OneDrive / SharePoint files ──
  const fileId = (driveId, itemId) => `${driveId}:${itemId}`;
  function shapeItem(r, summary) {
    const pr = r.parentReference || {};
    return { id: fileId(pr.driveId, r.id), name: r.name, modified: shortDate(r.lastModifiedDateTime),
      by: (r.lastModifiedBy && r.lastModifiedBy.user && r.lastModifiedBy.user.displayName) || '',
      where: pr.path ? decodeURIComponent(String(pr.path).replace(/^.*root:/, '')) || '/' : (pr.siteId ? 'SharePoint' : 'OneDrive'),
      size_kb: r.size != null ? Math.round(r.size / 1024) : undefined, url: r.webUrl,
      ...(summary ? { snippet: htmlToText(summary).replace(/\s+/g, ' ').slice(0, 240) } : {}) };
  }
  async function findFiles(query, limit = 10) {
    const q = String(query || '').trim();
    const n = Math.min(Math.max(Number(limit) || 10, 1), 25);
    if (!q) {
      const r = await graph('GET', `/me/drive/recent?$top=${n}`);
      return { ok: true, recent: true, files: (r.value || []).filter((x) => !x.folder).map((x) => shapeItem(x.remoteItem ? { ...x.remoteItem, name: x.name || x.remoteItem.name } : x)) };
    }
    try {
      const r = await graph('POST', '/search/query', { requests: [{ entityTypes: ['driveItem'], query: { queryString: q }, from: 0, size: n }] });
      const hits = ((((r.value || [])[0] || {}).hitsContainers || [])[0] || {}).hits || [];
      const files = hits.map((h) => shapeItem(h.resource || {}, h.summary)).filter((f) => f.name && !/:undefined$/.test(f.id));
      return { ok: true, files };
    } catch (e) {
      log('search/query failed, falling back to OneDrive search:', e.message);
      const r = await graph('GET', `/me/drive/root/search(q='${encodeURIComponent(odq(q))}')?$top=${n}`);
      return { ok: true, files: (r.value || []).filter((x) => !x.folder).map((x) => shapeItem(x)) };
    }
  }
  async function readFile(id, from = 0) {
    const m = String(id || '').trim().match(/^([^:]+):(.+)$/);
    if (!m) throw new Error('give the file id from files.find');
    const base = `/drives/${encodeURIComponent(m[1])}/items/${encodeURIComponent(m[2])}`;
    const meta = await graph('GET', `${base}?$select=name,size,file,folder,webUrl,lastModifiedDateTime`, null, {}, { notFound: 'that file is not there any more (moved or deleted?)' });
    if (meta.folder) throw new Error(`${meta.name} is a folder, not a file`);
    if (meta.size > MAX_FILE) throw new Error(`${meta.name} is too big to read (${Math.round(meta.size / 1048576)} MB); open it on screen instead`);
    const legacy = /\.(doc|xls|ppt)$/i.test(meta.name);
    // Old Office formats: Microsoft turns them into a PDF for us first.
    const res = await graph('GET', `${base}/content${legacy ? '?format=pdf' : ''}`, null, {}, { raw: true, timeoutMs: 60000 });
    const buf = Buffer.from(await res.arrayBuffer());
    const got = extractText(buf, legacy ? meta.name.replace(/\.\w+$/, '.pdf') : meta.name);
    if (!got.ok) return { ok: false, error: `${meta.name}: ${got.error}`, url: meta.webUrl };
    const start = Math.max(0, Math.floor(Number(from) || 0));
    const text = got.text.slice(start, start + MAX_TEXT);
    const more = start + MAX_TEXT < got.text.length;
    return { ok: true, name: meta.name, kind: got.kind, modified: shortDate(meta.lastModifiedDateTime), url: meta.webUrl,
      total_chars: got.text.length, from: start, text, ...(more ? { next_from: start + MAX_TEXT, note: 'there is more: call again with from=next_from' } : {}) };
  }

  // ── Teams chats ──
  async function chatList(top = 50) {
    const [withPreview, withMembers] = await Promise.all([
      graph('GET', `/me/chats?$top=${top}&$expand=lastMessagePreview&$orderby=${encodeURIComponent('lastMessagePreview/createdDateTime desc')}`).catch(() => null),
      graph('GET', `/me/chats?$top=${top}&$expand=members`),
    ]);
    const self = await me();
    const members = new Map((withMembers.value || []).map((c) => [c.id, c]));
    const order = withPreview ? withPreview.value : withMembers.value;
    return (order || []).map((c) => {
      const full = members.get(c.id) || c;
      const others = (full.members || []).filter((x) => x.userId !== self.id).map((x) => x.displayName).filter(Boolean);
      const name = c.topic || others.join(', ') || '(chat)';
      const lp = c.lastMessagePreview;
      return { id: c.id, name, type: c.chatType, people: others,
        ...(lp ? { last: { from: (lp.from && lp.from.user && lp.from.user.displayName) || '', time: when(lp.createdDateTime),
          text: lp.body ? htmlToText(lp.body.content).replace(/\s+/g, ' ').slice(0, 160) : '' } } : {}) };
    });
  }
  async function chats(limit = 15) {
    const list = await chatList(50);
    return { ok: true, chats: list.slice(0, Math.min(Math.max(Number(limit) || 15, 1), 50)) };
  }
  // A chat by name: the 1:1 with that person first, then group chats by topic or members.
  async function resolveChat(to) {
    const q = String(to || '').trim();
    if (!q) throw new Error('which chat? give a person or chat name');
    const list = await chatList(50);
    const exact = list.find((c) => c.id === q);
    if (exact) return { chat: exact };
    const hits = list.filter((c) => matches(`${c.name} ${c.people.join(' ')}`, q));
    const ones = hits.filter((c) => c.type === 'oneOnOne');
    if (ones.length === 1) return { chat: ones[0] };
    if (hits.length === 1) return { chat: hits[0] };
    if (hits.length > 1) return { choices: hits.slice(0, 6).map((c) => ({ id: c.id, name: c.name, type: c.type })) };
    return { none: true };
  }
  async function readChat(to, limit = 15) {
    const r = await resolveChat(to);
    if (r.choices) return { ok: false, error: `more than one chat fits "${to}"; ask Fred which`, choices: r.choices };
    if (r.none) return { ok: false, error: `no Teams chat with "${to}"` };
    const n = Math.min(Math.max(Number(limit) || 15, 1), 50);
    const j = await graph('GET', `/chats/${encodeURIComponent(r.chat.id)}/messages?$top=${n}&$orderby=${encodeURIComponent('createdDateTime desc')}`);
    const messages = (j.value || []).filter((m) => m.messageType === 'message' && !m.deletedDateTime).map((m) => ({
      from: (m.from && m.from.user && m.from.user.displayName) || (m.from && m.from.application && m.from.application.displayName) || '?',
      time: when(m.createdDateTime), text: htmlToText(m.body && m.body.content).slice(0, 1500),
      ...(m.attachments && m.attachments.length ? { attachments: m.attachments.map((a) => a.name).filter(Boolean) } : {}) })).reverse();
    return { ok: true, chat: r.chat.name, chat_id: r.chat.id, messages };
  }
  // Only ever reached after Fred's yes. A new 1:1 chat is started only for exactly one colleague.
  async function sendChat({ to, text, chat_id: chatId } = {}) {
    const body = String(text || '').trim();
    if (!body) throw new Error('empty message');
    let chat;
    const r = await resolveChat(chatId || to);
    if (r.chat) chat = r.chat;
    else if (r.choices) return { ok: false, error: `more than one chat fits "${to}"; nothing sent. Ask Fred which`, choices: r.choices };
    else {
      const found = await graph('GET', `/users?$top=5&$count=true&$search=${encodeURIComponent(`"displayName:${String(to).replace(/"/g, '')}"`)}&$select=id,displayName,mail`,
        null, { ConsistencyLevel: 'eventual' });
      const users = (found.value || []).filter((u) => matches(u.displayName, to));
      if (users.length !== 1) return { ok: false, error: users.length ? `${users.length} colleagues are called "${to}"; nothing sent. Ask Fred which` : `no Teams chat or colleague called "${to}"; nothing sent`,
        ...(users.length ? { choices: users.map((u) => ({ name: u.displayName, email: u.mail })) } : {}) };
      const self = await me();
      const bind = (id) => ({ '@odata.type': '#microsoft.graph.aadUserConversationMember', roles: ['owner'], 'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${id}')` });
      const c = await graph('POST', '/chats', { chatType: 'oneOnOne', members: [bind(self.id), bind(users[0].id)] });
      chat = { id: c.id, name: users[0].displayName, type: 'oneOnOne' };
    }
    const html = escHtml(body).replace(/\r?\n/g, '<br>');
    const sent = await graph('POST', `/chats/${encodeURIComponent(chat.id)}/messages`, { body: { contentType: 'html', content: html } });
    log(`Teams message sent to ${chat.name}`);
    return { ok: true, sent_to: chat.name, chat_id: chat.id, id: sent.id };
  }

  // ── To Do ──
  async function todoLists() {
    const j = await graph('GET', '/me/todo/lists');
    return j.value || [];
  }
  async function pickList(name) {
    const lists = await todoLists();
    if (!lists.length) throw new Error('no To Do lists found');
    if (!name) return lists.find((l) => l.wellknownListName === 'defaultList') || lists[0];
    const l = lists.find((x) => fold(x.displayName) === fold(name)) || lists.find((x) => matches(x.displayName, name));
    if (!l) throw new Error(`no To Do list called "${name}" (there are: ${lists.map((x) => x.displayName).join(', ')})`);
    return l;
  }
  const shapeTask = (t, l) => ({ id: `${l.id}:${t.id}`, title: t.title, list: l.displayName,
    ...(t.dueDateTime ? { due: day(t.dueDateTime.dateTime) } : {}), ...(t.importance === 'high' ? { important: true } : {}),
    ...(t.status === 'completed' ? { done: true } : {}) });
  async function todoList(list, includeDone = false) {
    const lists = list ? [await pickList(list)] : await todoLists();
    const out = [];
    for (const l of lists.slice(0, 8)) {
      const filter = includeDone ? '' : `&$filter=${encodeURIComponent("status ne 'completed'")}`;
      const j = await graph('GET', `/me/todo/lists/${encodeURIComponent(l.id)}/tasks?$top=50${filter}`).catch(() => ({ value: [] }));
      for (const t of j.value || []) out.push(shapeTask(t, l));
    }
    out.sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
    return { ok: true, count: out.length, tasks: out.slice(0, 60) };
  }
  async function todoAdd({ title, due, list, note } = {}) {
    const t = String(title || '').replace(/\s+/g, ' ').trim();
    if (!t) throw new Error('the task needs a title');
    if (due && !/^\d{4}-\d{2}-\d{2}$/.test(String(due))) throw new Error('due must be YYYY-MM-DD');
    const l = await pickList(list);
    const task = await graph('POST', `/me/todo/lists/${encodeURIComponent(l.id)}/tasks`, {
      title: t.slice(0, 255),
      ...(due ? { dueDateTime: { dateTime: `${due}T00:00:00`, timeZone: tz() } } : {}),
      ...(note ? { body: { contentType: 'text', content: String(note) } } : {}) });
    return { ok: true, added: shapeTask(task, l) };
  }
  async function todoComplete(which) {
    const q = String(which || '').trim();
    if (!q) throw new Error('which task?');
    let target;
    const m = q.match(/^([^:]+):(.+)$/);
    if (m && !/\s/.test(q) && q.length > 40) target = { listId: m[1], id: m[2] };
    else {
      const open = (await todoList(null)).tasks.filter((t) => matches(t.title, q));
      if (open.length !== 1) return { ok: false, error: open.length ? `${open.length} open tasks fit "${q}"; ask Fred which` : `no open task like "${q}"`, ...(open.length ? { choices: open.slice(0, 6) } : {}) };
      const [listId, id] = [open[0].id.slice(0, open[0].id.indexOf(':')), open[0].id.slice(open[0].id.indexOf(':') + 1)];
      target = { listId, id };
    }
    const t = await graph('PATCH', `/me/todo/lists/${encodeURIComponent(target.listId)}/tasks/${encodeURIComponent(target.id)}`, { status: 'completed' });
    return { ok: true, done: t.title };
  }

  // ── OneNote ──
  async function onenoteFind(query, limit = 10) {
    const j = await graph('GET', `/me/onenote/pages?$top=100&$select=id,title,lastModifiedDateTime,links&$orderby=${encodeURIComponent('lastModifiedDateTime desc')}`
      + '&$expand=parentSection($select=displayName),parentNotebook($select=displayName)');
    const n = Math.min(Math.max(Number(limit) || 10, 1), 30);
    const pages = (j.value || []).filter((p) => !query || matches(`${p.title} ${(p.parentSection || {}).displayName || ''} ${(p.parentNotebook || {}).displayName || ''}`, query))
      .slice(0, n).map((p) => ({ id: p.id, title: p.title || '(untitled)', modified: shortDate(p.lastModifiedDateTime),
        where: [(p.parentNotebook || {}).displayName, (p.parentSection || {}).displayName].filter(Boolean).join(' › '),
        url: p.links && p.links.oneNoteWebUrl && p.links.oneNoteWebUrl.href }));
    return { ok: true, pages };
  }
  async function onenoteRead(id) {
    if (!id) throw new Error('give the page id from onenote.find');
    const res = await graph('GET', `/me/onenote/pages/${encodeURIComponent(id)}/content`, null, {}, { raw: true, notFound: 'that OneNote page is not there any more' });
    const html = await res.text();
    const title = ((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
    const text = htmlToText(html.replace(/<title>[\s\S]*?<\/title>/i, ''));
    return { ok: true, title, text: text.slice(0, MAX_TEXT), ...(text.length > MAX_TEXT ? { cut: true } : {}) };
  }
  async function onenoteAdd({ title, text, section } = {}) {
    const t = String(title || '').trim();
    if (!t || !String(text || '').trim()) throw new Error('a note needs a title and text');
    let path = '/me/onenote/pages';
    if (section) {
      const s = await graph('GET', '/me/onenote/sections?$select=id,displayName&$top=100');
      const hit = (s.value || []).find((x) => fold(x.displayName) === fold(section)) || (s.value || []).find((x) => matches(x.displayName, section));
      if (!hit) throw new Error(`no OneNote section called "${section}"`);
      path = `/me/onenote/sections/${encodeURIComponent(hit.id)}/pages`;
    }
    const html = `<!DOCTYPE html><html><head><title>${escHtml(t)}</title><meta name="created" content="${new Date().toISOString()}" /></head><body>`
      + String(text).split(/\n{2,}/).map((p) => `<p>${escHtml(p).replace(/\n/g, '<br/>')}</p>`).join('') + '</body></html>';
    const page = await graph('POST', path, html, { 'Content-Type': 'text/html' }, { text: true });
    return { ok: true, added: t, id: page.id, url: page.links && page.links.oneNoteWebUrl && page.links.oneNoteWebUrl.href };
  }

  const safe = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { return { ok: false, error: e.message } } };
  return {
    status: safe(status),
    findPeople: safe(findPeople),
    findFiles: safe(findFiles), readFile: safe(readFile),
    chats: safe(chats), readChat: safe(readChat), sendChat: safe(sendChat),
    todoList: safe(todoList), todoAdd: safe(todoAdd), todoComplete: safe(todoComplete),
    onenoteFind: safe(onenoteFind), onenoteRead: safe(onenoteRead), onenoteAdd: safe(onenoteAdd),
  };
}

// The IPC channels (desk + server), same handlers both sides.
function registerMicrosoft365(ipcMain, m365) {
  ipcMain.handle('m365:status', () => m365.status());
  ipcMain.handle('m365:people', (_e, query, limit) => m365.findPeople(query, limit));
  ipcMain.handle('m365:files-find', (_e, query, limit) => m365.findFiles(query, limit));
  ipcMain.handle('m365:files-read', (_e, id, from) => m365.readFile(id, from));
  ipcMain.handle('m365:teams-chats', (_e, limit) => m365.chats(limit));
  ipcMain.handle('m365:teams-read', (_e, chat, limit) => m365.readChat(chat, limit));
  ipcMain.handle('m365:teams-send', (_e, to, text, chatId) => m365.sendChat({ to, text, chat_id: chatId }));
  ipcMain.handle('m365:todo-list', (_e, list, includeDone) => m365.todoList(list, includeDone));
  ipcMain.handle('m365:todo-add', (_e, title, due, list, note) => m365.todoAdd({ title, due, list, note }));
  ipcMain.handle('m365:todo-complete', (_e, task) => m365.todoComplete(task));
  ipcMain.handle('m365:onenote-find', (_e, query, limit) => m365.onenoteFind(query, limit));
  ipcMain.handle('m365:onenote-read', (_e, id) => m365.onenoteRead(id));
  ipcMain.handle('m365:onenote-add', (_e, title, text, section) => m365.onenoteAdd({ title, text, section }));
}

module.exports = { createMicrosoft365, registerMicrosoft365, matches, PARTS };
