// ─────────────────────────────────────────────────────────────────────────
// TOOL CATALOG — the single source of truth for every action Hannibal can
// currently perform. (Agent loop, Stage 1.)
//
// This file ONLY DESCRIBES capabilities that already exist elsewhere in the
// codebase — it changes no behavior and executes nothing. Later stages read it:
//   • the Planner (Stage 2) may ONLY compose plans from tools listed here.
//   • the Executor (Stage 3+) maps a tool's `via` field to the real invocation
//     and uses `side_effect` to decide what runs automatically (read) vs. what
//     needs Fred's confirmation (write).
//
// WHERE EACH TOOL ACTUALLY LIVES (kept faithful, nothing relocated):
//   • electron/main.js                    — most IPC handlers (mail, calendar,
//                                            web, vision, lists, persistence)
//   • electron/services/system-control.js — 'browser-action' + 'mac-control'
//   • electron/services/imap-mail.py /
//     imap-read-body.py                   — old Zoho IMAP (only with MAIL_PROVIDER=zoho); mail is Outlook (outlook-mail.js)
//   • src/voice-controller.js (renderer)  — Qdrant memory + LLM translation
//
// SIDE-EFFECT RULE (how 'read' vs 'write' was assigned — applied consistently):
//   read  = observes / retrieves only, or a trivially-reversible UI or device
//           toggle. Makes no outbound communication, deletes/overwrites no
//           PERSISTENT data, spends nothing, runs no arbitrary code.
//   write = sends/posts outbound (mail, WhatsApp, iMessage), creates / deletes /
//           overwrites persistent data (data/*.json, Qdrant), spends money,
//           runs arbitrary code (shell, taught skills), force-quits an app
//           (may discard unsaved work), or triggers a page action in the
//           browser (form submit / link click).
//   (Clipboard + the macOS clipboard are treated as ephemeral scratch, so
//    clipboard writes stay 'read' — they need no confirmation.)
//
// TWO PLANNER/GATE FLAGS (added Stage 1b):
//   planner_safe — defaults to true (omitted). Only mac.shell and skills.execute
//                  set it false: still usable by a direct command, but the
//                  Planner must NEVER compose them into a plan. Use plannerTools().
//   confirm      — present on every write tool. true  → Stage 4's confirmation
//                  gate fires before executing (external/consequential actions).
//                  false → internal housekeeping write, runs without a prompt.
//                  (Read tools have no confirm, except clipboard.set which carries
//                   confirm:false for completeness.) Use confirmRequired(name).
//
// SUPABASE / n8n — read this before adding tools for them:
//   • There is NO Supabase-backed query action today. "Supabase" exists only as
//     a Chrome bookmark URL (browser-action bookmark|supabase). Nothing in the
//     app authenticates to or queries a Supabase project.
//   • n8n is INBOUND ONLY. electron/services/cc-ingest.js runs an HTTP listener
//     that RECEIVES Claude Code session events pushed FROM an n8n workflow over
//     Tailscale. Hannibal never calls out to an n8n workflow, so there is no
//     outbound n8n tool to catalog. (See `notes` export at the bottom.)
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const SIDE_EFFECT = { READ: 'read', WRITE: 'write' };

// Which process / service actually does the work.
const EXECUTOR = {
  MAIN: 'electron-main',       // IPC handler in main.js / system-control.js (osascript, shell, fetch, spawn)
  RENDERER: 'electron-renderer', // function in src/voice-controller.js (HTTP to GEX131 Qdrant / Ollama)
  SSH: 'ssh',                  // spawned by main, but the work runs on GEX131 over SSH
  N8N: 'n8n',                  // an n8n workflow (none outbound today — see header)
};

// Every entry:
//   name        — stable dotted id the planner/executor reference
//   domain      — grouping for humans
//   description — one line: what it does
//   params      — [{ name, type, required, desc?, enum? }]  (type ∈ string|number|boolean|object|array|enum)
//   side_effect — SIDE_EFFECT.READ | SIDE_EFFECT.WRITE
//   executor    — EXECUTOR.*
//   via         — concrete invocation today (IPC channel + action, or renderer fn)
//   note?       — caveat worth carrying forward
const TOOLS = [
  // ═══════════════════════ MAIL (Outlook / Microsoft 365) ═══════════════════════
  { name: 'mail.inbox', domain: 'mail',
    description: "Fred's Outlook inbox: unread count + latest messages.",
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mail:inbox' },
    returns: '{ ok, unread, messages:[{ from, subject, time, unread, uid, account }] }  (messages[0] = newest)',
    note: 'Mail is Outlook (Microsoft 365, via Microsoft Graph in outlook-mail.js). His old mailbox is switched off. If it says Outlook is not connected, offer mail.connectOutlook.' },
  { name: 'mail.readBody', domain: 'mail',
    description: 'Read the full body of one message by its uid.',
    params: [{ name: 'uid', type: 'string', required: true, desc: 'uid from mail.inbox / mail.triage (copy it exactly)' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mail:read-body' },
    returns: '{ ok, from (display name), from_email (use this as a reply recipient), subject, date, body, account }',
    note: 'For a reply, send to {{N.from_email}}, not {{N.from}}.' },
  { name: 'mail.send', domain: 'mail',
    description: 'Open a pre-filled compose window via a mailto: URL.',
    params: [
      { name: 'to', type: 'string', required: true },
      { name: 'subject', type: 'string', required: false },
      { name: 'body', type: 'string', required: false },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'email-send' },
    // ask-once-generalize: remember per RECIPIENT, exact match. Capped at
    // cancel-beat even though mailto only opens a draft today — protects the
    // future SMTP version, which would actually send.
    permission: { key: 'to', match: 'exact', ceiling: 'cancel-beat' },
    note: 'Opens the default mail client compose window (mailto:); does NOT auto-send. Outbound → write. Prefer mail.reply / mail.write, which really send from Outlook.' },
  { name: 'mail.triage', domain: 'mail',
    description: "Fred's unread Outlook mail from the last few days, with sender, subject and a short preview of each, to tell him what matters.",
    params: [
      { name: 'days', type: 'number', required: false, desc: 'how many days back (default 3)' },
      { name: 'limit', type: 'number', required: false, desc: 'max messages (default 20)' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mail:triage' },
    returns: '{ ok, unread_total, messages:[{ uid, from, from_email, subject, date, to_me_directly, newsletter, preview, account }] }',
    note: 'Use this first for "what\'s in my mail / anything important". Lead with what needs Fred (clients, money, deadlines, people he knows), '
      + 'skip newsletters and notifications unless asked. Read a full mail with mail.readBody before drafting a reply.' },
  { name: 'mail.reply', domain: 'mail',
    description: "Send a reply from Fred's Outlook address to one email (threaded, quotes the original, saved in Sent Items).",
    params: [
      { name: 'uid', type: 'string', required: true, desc: 'uid from mail.triage / mail.inbox (copy it exactly)' },
      { name: 'to', type: 'string', required: true, desc: 'the sender address to reply to (from_email); the send is refused if it does not match the original sender' },
      { name: 'body', type: 'string', required: true, desc: "the reply text in Fred's voice, in the language of the original mail, signed as Fred" },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN,
    via: { channel: 'mail:reply' },
    permission: { ceiling: 'never' },
    returns: '{ ok, sent_to, subject }',
    note: 'Really sends. Fred hears or reads the full draft and says yes first, every time. Draft first, then call this once he likes it.' },
  { name: 'mail.write', domain: 'mail',
    description: "Send a new email from Fred's Outlook address to one recipient (saved in Sent Items).",
    params: [
      { name: 'to', type: 'string', required: true, desc: 'one email address (from a mail he received, a contact or Fred himself)' },
      { name: 'subject', type: 'string', required: true },
      { name: 'body', type: 'string', required: true },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN,
    via: { channel: 'mail:write' },
    permission: { ceiling: 'never' },
    returns: '{ ok, sent_to, subject }',
    note: 'Really sends. Never guess an address. Fred approves the full text first, every time.' },
  { name: 'mail.markRead', domain: 'mail',
    description: 'Mark one Outlook email as read (when Fred has dealt with it or says skip).',
    params: [{ name: 'uid', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'mail:seen' },
    returns: '{ ok }' },
  { name: 'mail.connectOutlook', domain: 'mail',
    description: 'Sign Hannibal in to Fred\'s Outlook (Microsoft 365) once, or check that he is signed in.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mail:connect' },
    returns: '{ ok, connected, account } or { ok, connected:false, code, url, say }',
    note: 'Use when Fred says "connect Outlook" or a mail tool says Outlook is not connected / the sign-in expired. '
      + 'Tell Fred the code and the link (say) exactly; he signs in on any device and Hannibal picks it up by himself. No password is ever asked.' },
  { name: 'mail.checkAppleMail', domain: 'mail',
    description: 'LEGACY: unread count + latest senders/subjects from Apple Mail.app.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'email-check' },
    note: 'Reads Apple Mail, not Outlook. Prefer mail.inbox. Kept for completeness.' },

  // ═══════════════════════ MICROSOFT 365 (same sign-in as Outlook mail; microsoft365.js) ═══════════════════════
  { name: 'm365.status', domain: 'm365',
    description: "Which parts of Fred's Microsoft 365 Hannibal can use (contacts, files, Teams, To Do, OneNote, calendar).",
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:status' },
    returns: '{ ok, connected, account, parts:{ contacts, files, teams, todo, onenote, calendar: "ready" | "missing …" } }' },
  { name: 'people.find', domain: 'm365',
    description: "Find someone's email address and phone in Fred's Outlook contacts, his Revalis colleagues and people he mails with.",
    params: [{ name: 'name', type: 'string', required: true, desc: 'a name or part of one, e.g. "Jay"' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:people' },
    returns: '{ ok, people:[{ name, emails, phones, company, job, source }] }',
    note: 'Use before mail.write when Fred names a person. Several matches: ask Fred which one, never guess.' },
  { name: 'files.find', domain: 'm365',
    description: "Search Fred's OneDrive and SharePoint (Word, Excel, PowerPoint, PDF…) by name or content; empty query = his recent files.",
    params: [
      { name: 'query', type: 'string', required: false, desc: 'words from the name or content, e.g. "HTS contract"' },
      { name: 'limit', type: 'number', required: false, desc: 'default 10' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:files-find' },
    returns: '{ ok, files:[{ id, name, modified, by, where, url, snippet? }] }' },
  { name: 'files.read', domain: 'm365',
    description: 'Read the text of one OneDrive/SharePoint file (Word, Excel, PowerPoint, PDF, text) to summarise it or answer from it.',
    params: [
      { name: 'id', type: 'string', required: true, desc: 'the id from files.find (copy it exactly)' },
      { name: 'from', type: 'number', required: false, desc: 'start at this character (the next_from of an earlier read)' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:files-read' },
    returns: '{ ok, name, kind, modified, url, total_chars, text, next_from? }',
    note: 'Up to 10,000 characters per read. Summarise in a few spoken sentences unless Fred asks for detail.' },
  { name: 'teams.chats', domain: 'm365',
    description: "Fred's recent Microsoft Teams chats with the last message of each.",
    params: [{ name: 'limit', type: 'number', required: false, desc: 'default 15' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:teams-chats' },
    returns: '{ ok, chats:[{ id, name, type, people, last:{ from, time, text } }] }' },
  { name: 'teams.read', domain: 'm365',
    description: 'Read the latest messages of one Teams chat (by person or chat name, or its id).',
    params: [
      { name: 'chat', type: 'string', required: true, desc: 'a person or chat name, or the id from teams.chats' },
      { name: 'limit', type: 'number', required: false, desc: 'default 15' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:teams-read' },
    returns: '{ ok, chat, chat_id, messages:[{ from, time, text }] } (oldest first)' },
  { name: 'teams.send', domain: 'm365',
    description: 'Send a Teams chat message from Fred to one person or chat (starts a 1:1 chat with a colleague if there is none).',
    params: [
      { name: 'to', type: 'string', required: true, desc: 'the person or chat name as Fred will hear it' },
      { name: 'text', type: 'string', required: true, desc: "the exact message in Fred's voice" },
      { name: 'chat_id', type: 'string', required: false, desc: 'the id from teams.chats when you have it' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:teams-send' },
    permission: { ceiling: 'never' },
    returns: '{ ok, sent_to, chat_id }',
    note: 'Really sends. Fred hears the full text and who gets it and says yes first, every time. If several chats fit, nothing is sent: ask him which.' },
  { name: 'todo.list', domain: 'm365',
    description: "Fred's open Microsoft To Do tasks (all lists, or one), soonest due first.",
    params: [
      { name: 'list', type: 'string', required: false, desc: 'a list name; default all lists' },
      { name: 'include_done', type: 'boolean', required: false },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:todo-list' },
    returns: '{ ok, tasks:[{ id, title, list, due?, important? }] }' },
  { name: 'todo.add', domain: 'm365',
    description: "Add a task to Fred's Microsoft To Do (default list unless he names one).",
    params: [
      { name: 'title', type: 'string', required: true },
      { name: 'due', type: 'string', required: false, desc: 'YYYY-MM-DD' },
      { name: 'list', type: 'string', required: false },
      { name: 'note', type: 'string', required: false },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:todo-add' },
    returns: '{ ok, added:{ id, title, list, due? } }',
    note: 'For a task Fred wants in To Do. A reminder at a time is reminders.add.' },
  { name: 'todo.complete', domain: 'm365',
    description: 'Tick off one To Do task as done.',
    params: [{ name: 'task', type: 'string', required: true, desc: 'the id from todo.list, or words from its title' }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:todo-complete' },
    returns: '{ ok, done }' },
  { name: 'onenote.find', domain: 'm365',
    description: "Find pages in Fred's OneNote by title, section or notebook; empty = the latest pages.",
    params: [
      { name: 'query', type: 'string', required: false },
      { name: 'limit', type: 'number', required: false, desc: 'default 10' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:onenote-find' },
    returns: '{ ok, pages:[{ id, title, modified, where, url }] }' },
  { name: 'onenote.read', domain: 'm365',
    description: 'Read one OneNote page.',
    params: [{ name: 'id', type: 'string', required: true, desc: 'the id from onenote.find' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:onenote-read' },
    returns: '{ ok, title, text }' },
  { name: 'onenote.add', domain: 'm365',
    description: "Write a new page in Fred's OneNote (default section unless he names one).",
    params: [
      { name: 'title', type: 'string', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'section', type: 'string', required: false },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'm365:onenote-add' },
    returns: '{ ok, added, url }',
    note: 'Only when Fred asks for it in OneNote; quick notes stay notes.add.' },
  { name: 'calendar.sync', domain: 'calendar',
    description: "Sync Fred's iCloud and Outlook calendars now (it also runs by itself every 5 minutes), or say how the last sync went.",
    params: [{ name: 'what', type: 'string', required: false, desc: '"status" = only report the last run' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'calendar:sync' },
    returns: '{ ok, toOutlook:{ created, updated, deleted }, toICloud:{…}, originalsMoved, originalsDeleted, errors }',
    note: 'Two-way: copies are linked to their originals; meetings with other people are never moved or cancelled from a copy.' },

  // ═══════════════════════ CALENDAR ═══════════════════════
  { name: 'calendar.events', domain: 'calendar',
    description: "Fred's calendar events from today onwards (Apple Calendar: all his iCloud calendars). Default today + tomorrow; ask for more days to see further ahead or check for clashes before booking.",
    params: [{ name: 'days', type: 'number', required: false, desc: 'how many days from today, 1-31 (default 2)' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'calendar:events' },
    returns: '{ ok, events:[{ id, ts, endTs?, time, allDay, title, calendar, day:"today"|"tomorrow"|"Monday 24 November", repeats?, occurrence?, reminder? }] } (id, and for a repeat its occurrence, are what calendar.delete and calendar.move need; reminder = its linked reminder that is still to come)',
    note: 'CalDAV REPORT on every iCloud calendar (caldav.js, ICLOUD_EMAIL + app-specific ICLOUD_APP_PW in .env); Nextcloud if only that is set.' },
  { name: 'calendar.add', domain: 'calendar',
    description: "Book an event in Fred's calendar (Apple Calendar), e.g. a meeting you just agreed on. Just call it: before Fred is asked, it checks for you that the time has not passed, that nothing clashes, which calendar (Werk unless Fred names another), and offers a reminder. When it comes back with status \"question\" nothing was booked: ask Fred exactly that question, then call again with his answer. Never move a time to another day yourself. Fred always confirms before it is booked.",
    params: [
      { name: 'title', type: 'string', required: true, desc: 'e.g. "Call with Jean-Marc about HTS"' },
      { name: 'start', type: 'string', required: true, desc: 'local time YYYY-MM-DDTHH:MM, or YYYY-MM-DD for an all-day event (Fred\'s own words like "tomorrow at 2pm" also work)' },
      { name: 'minutes', type: 'number', required: false, desc: 'length in minutes (default 60)' },
      { name: 'location', type: 'string', required: false },
      { name: 'notes', type: 'string', required: false },
      { name: 'calendar', type: 'string', required: false, desc: 'only when Fred names one, e.g. "Privé"; default Werk' },
      { name: 'remind_minutes', type: 'number', required: false, desc: 'a reminder this many minutes before (e.g. 15), linked to the event; 0 = Fred wants none. Leave out until Fred has answered the reminder question.' },
      { name: 'said', type: 'string', required: false, desc: 'Fred\'s own words for the day and time, e.g. "2pm", "tomorrow at 11", "next Friday"' },
      { name: 'allow_clash', type: 'boolean', required: false, desc: 'true only after Fred said to keep a time that clashes' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, permission: { ceiling: 'never' }, executor: EXECUTOR.MAIN,
    preflight: true, preflight_optional: true,
    via: { channel: 'calendar:add' },
    returns: '{ ok, verified, id, title, when, calendar, reminder?, done } — or status "question" with ask (nothing booked yet)',
    note: 'CalDAV PUT of one new VEVENT (If-None-Match: *), then read back: ok only when the calendar shows it exactly as booked.' },
  { name: 'calendar.delete', domain: 'calendar',
    description: "Delete (cancel) an event from Fred's calendar. Give its id from calendar.events, or describe it the way Fred did: find = who or what (\"call with Jay\"), day = his words (\"tomorrow\", \"tomorrow at 11\"). If several match, or it repeats, it comes back with status \"question\": ask Fred exactly that, then call again with the id (and for a repeat, scope \"this\" or \"all\"). Its linked reminder is cancelled with it. Fred always confirms first.",
    params: [
      { name: 'id', type: 'string', required: false, desc: 'the event id from calendar.events (or leave out and use find + day)' },
      { name: 'title', type: 'string', required: false, desc: 'the event title as calendar.events gave it' },
      { name: 'when', type: 'string', required: false, desc: 'when it is, as calendar.events gave it (day + time), for the question to Fred' },
      { name: 'occurrence', type: 'string', required: false, desc: 'repeating events only: the occurrence value calendar.events gave for that repeat' },
      { name: 'scope', type: 'string', required: false, desc: 'repeating events only, after Fred chose: "this" (just that repeat) or "all" (the whole series)' },
      { name: 'find', type: 'string', required: false, desc: 'Fred\'s description: the person or title words, e.g. "call with Jay"' },
      { name: 'day', type: 'string', required: false, desc: 'Fred\'s words for the day (and time), e.g. "tomorrow", "Friday at 11"' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, permission: { ceiling: 'never' }, executor: EXECUTOR.MAIN,
    preflight: true, preflight_optional: true,
    via: { channel: 'calendar:delete' },
    returns: '{ ok, verified, deleted, only?, calendar, reminder?, done } — or status "question" with ask',
    note: 'CalDAV DELETE with If-Match; one repeat is skipped with an EXDATE in the series instead. Refuses when the id belongs to another title or a read-only calendar. Read back after.' },
  { name: 'calendar.move', domain: 'calendar',
    description: "Move an event in Fred's calendar to a new time (and optionally a new length). Give its id from calendar.events, or describe it (find + day) like calendar.delete. Before Fred is asked, the new time is checked (not passed, no clash). For a repeating event Fred chooses just this one (scope \"this\") or the whole series (scope \"all\"). Its linked reminder moves with it. Status \"question\" = ask Fred exactly that, then call again. Fred always confirms first.",
    params: [
      { name: 'id', type: 'string', required: false, desc: 'the event id from calendar.events (or leave out and use find + day)' },
      { name: 'start', type: 'string', required: true, desc: 'new local time YYYY-MM-DDTHH:MM, or YYYY-MM-DD for all day (Fred\'s words also work)' },
      { name: 'minutes', type: 'number', required: false, desc: 'new length in minutes (default: keep the old length)' },
      { name: 'title', type: 'string', required: false, desc: 'the event title as calendar.events gave it' },
      { name: 'occurrence', type: 'string', required: false, desc: 'repeating events only: the occurrence value calendar.events gave for that repeat' },
      { name: 'scope', type: 'string', required: false, desc: 'repeating events only, after Fred chose: "this" or "all" (the whole series)' },
      { name: 'find', type: 'string', required: false, desc: 'Fred\'s description of the event, e.g. "call with Jay"' },
      { name: 'day', type: 'string', required: false, desc: 'Fred\'s words for the day the event is on now, e.g. "tomorrow"' },
      { name: 'said', type: 'string', required: false, desc: 'Fred\'s own words for the NEW day and time' },
      { name: 'allow_clash', type: 'boolean', required: false, desc: 'true only after Fred said to keep a time that clashes' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, permission: { ceiling: 'never' }, executor: EXECUTOR.MAIN,
    preflight: true, preflight_optional: true,
    via: { channel: 'calendar:move' },
    returns: '{ ok, verified, title, when, only?, calendar, reminder?, done } — or status "question" with ask',
    note: 'Rewrites DTSTART/DTEND of the stored event (If-Match), bumps SEQUENCE; keeps everything else (alarms, notes, invitees). Read back after.' },
  { name: 'calendar.todaysEventsAppleCal', domain: 'calendar',
    description: "LEGACY: today's events read from Apple Calendar.app.",
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'todays-events' },
    note: 'Reads local Calendar.app, not Nextcloud. Prefer calendar.events.' },

  // ═══════════════════════ MESSAGING ═══════════════════════
  { name: 'contacts.find', domain: 'messaging',
    description: "Look someone up by name in Fred's Contacts and in WhatsApp's own contacts and chats: names and phone numbers. Use it before whatsapp.send to get the exact person and number.",
    params: [{ name: 'query', type: 'string', required: true, desc: 'a name or part of one, e.g. "Jay"' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'contacts:find' },
    returns: '{ ok, people:[{ name, number, source:"contacts"|"whatsapp", phones? }] }' },
  { name: 'whatsapp.send', domain: 'messaging',
    description: "Send a WhatsApp message from Fred's Mac. Look the person up with contacts.find first and pass their full name and number. Fred always confirms first. If a name matches several people, ask Fred which one; never guess.",
    params: [
      { name: 'contact', type: 'string', required: true, desc: 'full name as contacts.find gave it' },
      { name: 'message', type: 'string', required: true, desc: 'the exact text to send, in Fred\'s voice' },
      { name: 'number', type: 'string', required: false, desc: 'the number from contacts.find, e.g. "+31612345678"' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, permission: { ceiling: 'never' }, executor: EXECUTOR.MAIN,
    via: { channel: 'whatsapp:send' },
    returns: '{ ok, verified, to, number }',
    note: 'Opens whatsapp://send?phone=…&text=… (exactly that chat), presses Return, then checks the message shows as sent. '
      + 'Replaces the old search-box UI scripting, which could open the wrong chat.' },
  { name: 'whatsapp.search', domain: 'messaging',
    description: 'Open WhatsApp and search for a contact (does not send anything).',
    params: [{ name: 'contact', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'whatsapp-search' } },
  { name: 'whatsapp.debugUi', domain: 'messaging',
    description: "Dump WhatsApp's accessibility tree (debugging aid).",
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'whatsapp-debug-ui' } },
  { name: 'imessage.send', domain: 'messaging',
    description: 'Send an iMessage to a known contact or explicit number.',
    params: [
      { name: 'contact', type: 'string', required: false, desc: 'name in built-in map; or use number' },
      { name: 'number', type: 'string', required: false, desc: 'phone number, overrides contact' },
      { name: 'message', type: 'string', required: true },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'imessage-send' },
    note: 'Contact→number map is hardcoded with placeholder numbers in system-control.js.' },

  // ═══════════════════════ APPS ═══════════════════════
  { name: 'app.open', domain: 'apps',
    description: 'Launch/focus an app by spoken or typed name (alias + fuzzy match).',
    params: [{ name: 'name', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'open-app' } },
  { name: 'app.openInEditor', domain: 'apps',
    description: 'Open a project folder in a dev tool (Cursor/VS Code) or launch Claude Code in Terminal.',
    params: [
      { name: 'editor', type: 'enum', required: true, enum: ['claude', 'cc', 'cursor', 'code', 'vscode'] },
      { name: 'project', type: 'string', required: true, desc: 'name (fuzzy across common roots) or explicit path' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'open-in-editor' } },
  { name: 'app.quit', domain: 'apps',
    description: 'Quit an app (graceful AppleScript quit, pkill fallback).',
    params: [{ name: 'name', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'quit-app' },
    // ask-once-generalize: remember per APP NAME, exact. Quitting an app is
    // low-stakes and reversible (relaunch), so it may reach true auto (via a
    // second deliberate opt-in). (app.open/switch/hide are reads — never gated.)
    permission: { key: 'name', match: 'exact', ceiling: 'auto' },
    note: 'pkill fallback can force-kill and discard unsaved work → write.' },
  { name: 'app.list', domain: 'apps',
    description: 'List visible (non-background) running apps.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'list-apps' } },
  { name: 'app.switch', domain: 'apps',
    description: 'Bring an app to the front.',
    params: [{ name: 'name', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'switch-app' } },
  { name: 'app.hide', domain: 'apps',
    description: 'Hide an app.',
    params: [{ name: 'name', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'hide-app' } },
  { name: 'app.minimize', domain: 'apps',
    description: "Minimize all of an app's windows.",
    params: [{ name: 'name', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'minimize' } },

  // ═══════════════════════ FILES (Spotlight + fs) ═══════════════════════
  { name: 'file.search', domain: 'files',
    description: 'Spotlight file search by name, with type/location filters; returns structured JSON hits.',
    params: [
      { name: 'query', type: 'string', required: true },
      { name: 'type', type: 'enum', required: false, enum: ['all', 'pdf', 'doc'] },
      { name: 'location', type: 'enum', required: false, enum: ['all', 'downloads', 'desktop', 'documents', 'projects'] },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'file-search' } },
  { name: 'file.list', domain: 'files',
    description: 'List a folder (formatted), sorted by recent/name/size.',
    params: [
      { name: 'folder', type: 'string', required: false, desc: 'defaults to ~' },
      { name: 'sort', type: 'enum', required: false, enum: ['recent', 'name', 'size'] },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'file-list' } },
  { name: 'file.recent', domain: 'files',
    description: 'Recently changed files in the home tree (Spotlight date predicate).',
    params: [
      { name: 'hours', type: 'number', required: false, desc: 'lookback window, default 24' },
      { name: 'type', type: 'enum', required: false, enum: ['all', 'pdf', 'doc', 'code'] },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'file-recent' } },
  { name: 'file.read', domain: 'files',
    description: 'Read a text file as UTF-8 (200 KB cap) for the LLM to read/summarize.',
    params: [{ name: 'path', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'file-read' } },
  { name: 'file.open', domain: 'files',
    description: 'Open a file/path with the default app (LaunchServices).',
    params: [{ name: 'path', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'file-open' } },
  { name: 'file.findByName', domain: 'files',
    description: 'LEGACY: plain mdfind by name, top 10 paths as text.',
    params: [{ name: 'name', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'find-file' },
    note: 'Superseded by file.search (structured JSON).' },
  { name: 'file.openFolder', domain: 'files',
    description: 'Open a folder in Finder.',
    params: [{ name: 'path', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'open-folder' } },
  { name: 'file.openPath', domain: 'files',
    description: 'LEGACY: open a path with `open` (bare string).',
    params: [{ name: 'path', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'open-file' },
    note: 'Equivalent to file.open.' },
  { name: 'file.desktop', domain: 'files',
    description: 'List the top of ~/Desktop.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'desktop-files' } },
  { name: 'file.downloads', domain: 'files',
    description: 'List the newest items in ~/Downloads.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'downloads-files' } },
  { name: 'file.recentHome', domain: 'files',
    description: "LEGACY: files changed in ~ in the last day (text list).",
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'recent-files' },
    note: 'Superseded by file.recent.' },
  { name: 'file.trash', domain: 'files',
    description: 'Move a file to the Trash via Finder.',
    params: [{ name: 'path', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'trash' },
    // ask-once-generalize: PREFIX match on path, so "always for ~/Downloads"
    // generalizes to files under that folder. Recoverable (Trash, not hard
    // delete) so it may reach cancel-beat — never auto.
    permission: { key: 'path', match: 'prefix', ceiling: 'cancel-beat' } },

  // ═══════════════════════ VISION / SCREENSHOTS ═══════════════════════
  { name: 'vision.capture', domain: 'vision',
    description: 'Capture a frame (camera or screen[s]), downscale, return base64 for the vision model.',
    params: [{ name: 'kind', type: 'enum', required: false,
      enum: ['camera', 'screen', 'screen-laptop', 'screen-left', 'screen-right', 'screen-N'],
      desc: "defaults to 'screen' (all displays); 'screen-N' is 1-indexed" }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'voice:capture' },
    note: 'Needs Camera / Screen Recording TCC grants on the Electron binary.' },
  { name: 'screenshot.toDesktop', domain: 'vision',
    description: 'Save a full-screen screenshot to ~/Desktop.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'screenshot' } },
  { name: 'screenshot.toClipboard', domain: 'vision',
    description: 'Capture the screen to the clipboard.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'screenshot-clipboard' } },
  { name: 'screenshot.window', domain: 'vision',
    description: 'Capture a window to ~/Desktop (interactive picker).',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'mac-control', action: 'screenshot-window' } },

  // ═══════════════════════ COMPUTER CONTROL (Hannibal's hands) ═══════════════════════
  // Keyboard + mouse on any app (electron/services/computer/). Typing and clicking
  // in general are 'read' (trivially reversible UI input, like the clipboard), BUT
  // every call goes through computer preflight first: a Send/Delete/Pay/Submit/
  // Merge target, Enter in a chat app or Terminal, cmd+Enter, a password … turns
  // that one call into a confirm-first write (the same voice yes/no gate).
  //   preflight:true   → claude-tools asks the computer service before the gate
  //   claude_only:true → never offered to the Ollama planner (plannerTools())
  //   desk_only:true   → only from the desk chat, not Telegram / the phone
  { name: 'computer.screen', domain: 'computer',
    description: "Look at Fred's screen to operate apps: a screenshot of one display (default: where the front window is) plus the display list. Use it before clicking by position, and to check your work.",
    params: [{ name: 'display', type: 'string', required: false, desc: 'display number (1 = leftmost), "left", "right", "laptop", or "all"' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'computer', action: 'screen', raw: true },
    preflight: true, claude_only: true, desk_only: true, permission: { ceiling: 'never' },
    returns: '{ ok, display, image:{width,height}, b64 (the screenshot), front_app, displays:[{display,name}], how_to_click }' },
  { name: 'computer.click', domain: 'computer',
    description: 'Click a spot you saw in the LAST computer.screen picture of a display: x/y are pixels in that picture. Prefer computer.clickText when the thing has a visible label.',
    params: [
      { name: 'x', type: 'number', required: true, desc: 'pixels from the left of the screenshot' },
      { name: 'y', type: 'number', required: true, desc: 'pixels from the top of the screenshot' },
      { name: 'display', type: 'string', required: false, desc: 'the display number the screenshot was of (always pass it with several displays)' },
      { name: 'button', type: 'enum', required: false, enum: ['left', 'right'] },
      { name: 'double', type: 'boolean', required: false, desc: 'double-click' },
      { name: 'fred_asked_explicitly', type: 'boolean', required: false, desc: 'true ONLY when Fred explicitly asked you to work in System Settings / Keychain / a password manager' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'computer', action: 'click', raw: true },
    preflight: true, claude_only: true, desk_only: true, permission: { ceiling: 'never' },
    returns: '{ ok, verified (screen reacted), clicked:{label, display}, b64 (screenshot after) }',
    note: 'A click on a Send / Delete / Pay / Submit / Merge button is confirmed with Fred first, automatically.' },
  { name: 'computer.clickText', domain: 'computer',
    description: 'Click on-screen text or a labelled button/link/menu item, found through the accessibility tree or OCR, in any app on any display. The best way to click.',
    params: [
      { name: 'text', type: 'string', required: true, desc: 'the visible text or button label, e.g. "New Note"' },
      { name: 'app', type: 'string', required: false, desc: 'the app it is in (brought to the front first)' },
      { name: 'display', type: 'string', required: false, desc: 'limit the search to one display' },
      { name: 'index', type: 'number', required: false, desc: 'when several match: which one (1 = first in the list you got back)' },
      { name: 'double', type: 'boolean', required: false },
      { name: 'button', type: 'enum', required: false, enum: ['left', 'right'] },
      { name: 'fred_asked_explicitly', type: 'boolean', required: false, desc: 'true ONLY when Fred explicitly asked you to work in System Settings / Keychain / a password manager' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'computer', action: 'clickText', raw: true },
    preflight: true, claude_only: true, desk_only: true, permission: { ceiling: 'never' },
    returns: '{ ok, verified, clicked:{label, display}, b64 }  or { ok:false, ambiguous, options[] } / not found + closest texts' },
  { name: 'computer.type', domain: 'computer',
    description: 'Type text into the focused field of an app (long text is pasted; Fred\'s clipboard is put back). Give app to bring it to the front first.',
    params: [
      { name: 'text', type: 'string', required: true },
      { name: 'app', type: 'string', required: false, desc: 'app name, e.g. "Notes"' },
      { name: 'secret_ok', type: 'boolean', required: false, desc: 'true ONLY when Fred explicitly told you to type this password/secret' },
      { name: 'fred_asked_explicitly', type: 'boolean', required: false, desc: 'true ONLY when Fred explicitly asked you to work in System Settings / Keychain / a password manager' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'computer', action: 'type', raw: true },
    preflight: true, claude_only: true, desk_only: true, permission: { ceiling: 'never' },
    returns: '{ ok, verified (the text is in the field / on screen), how }',
    note: 'Never type passwords or secrets unless Fred explicitly said so. A new line in a chat app or Terminal is confirmed first.' },
  { name: 'computer.key', domain: 'computer',
    description: 'Press keys / shortcuts in the front app (or app): e.g. "cmd+n", "enter", "cmd+tab", "esc", "cmd+a, delete" (comma = one after the other).',
    params: [
      { name: 'keys', type: 'string', required: true },
      { name: 'app', type: 'string', required: false },
      { name: 'fred_asked_explicitly', type: 'boolean', required: false, desc: 'true ONLY when Fred explicitly asked you to work in System Settings / Keychain / a password manager' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'computer', action: 'key', raw: true },
    preflight: true, claude_only: true, desk_only: true, permission: { ceiling: 'never' },
    returns: '{ ok, verified (screen changed), pressed[], front_app, b64 }',
    note: 'Enter in chat apps / Terminal / browsers, cmd+Enter, cmd+Q, Delete outside a text box are confirmed with Fred first.' },
  { name: 'computer.scroll', domain: 'computer',
    description: 'Scroll the front window (or at a spot of the last screenshot).',
    params: [
      { name: 'direction', type: 'enum', required: true, enum: ['up', 'down', 'left', 'right'] },
      { name: 'amount', type: 'number', required: false, desc: 'lines, default 5' },
      { name: 'x', type: 'number', required: false }, { name: 'y', type: 'number', required: false },
      { name: 'display', type: 'string', required: false },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'computer', action: 'scroll', raw: true },
    preflight: true, claude_only: true, desk_only: true, permission: { ceiling: 'never' },
    returns: '{ ok, verified (it moved), b64 }' },
  { name: 'computer.pasteToClaudeCode', domain: 'computer',
    description: 'Put a brief/prompt into Fred\'s Claude Code session and send it: finds the session (Claude desktop app first — a Code session, a project chat or a project THREAD ("Steer this thread…"), also with several panes side by side — then Terminal/iTerm), checks it is idle (a thread is steered even while it works), pastes, sends, verifies. A named thread that is not open is opened by its name. Use ONLY when Fred asked to put something in Claude Code (his ask is the approval).',
    params: [
      { name: 'text', type: 'string', required: true, desc: 'the full text, exactly as Fred wants it sent' },
      { name: 'session', type: 'string', required: false, desc: 'which one: the thread name Fred said (e.g. "Support parent companies over customer BVs"), "project chat", a project name, or a number/name from the list you got back' },
      { name: 'wait_seconds', type: 'number', required: false, desc: 'when it is busy: how long to wait for it to finish (up to 900). Tell Fred you are waiting first.' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'computer', action: 'pasteToClaudeCode', raw: true },
    preflight: true, claude_only: true, desk_only: true, permission: { ceiling: 'never' },
    returns: '{ ok, verified, session, message }  or { busy:true } / { needs_choice:true, sessions[] }' },

  // ═══════════════════════ CAMERA STEERING (OBSBOT Tiny 3) ═══════════════════════
  // The 'hands' beside vision.capture's 'eyes'. Real control over OSC → OBSBOT
  // Center (electron/services/camera-control.js, channel 'camera:control').
  // side_effect READ for all: camera motion is a trivially-reversible device
  // toggle (recenter via camera.reset), same class as mac.volume*/brightness —
  // no confirmation gate. All planner-safe (read).
  { name: 'camera.aim', domain: 'camera',
    description: 'Nudge the OBSBOT gimbal. Relative nudge (default, RELIABLE); absolute degrees exist but are unreliable.',
    params: [
      { name: 'pan', type: 'number', required: false, desc: 'left(−)/right(+) nudge magnitude (device units)' },
      { name: 'tilt', type: 'number', required: false, desc: 'down(−)/up(+) nudge magnitude (device units)' },
      { name: 'mode', type: 'enum', required: false, enum: ['relative', 'absolute'], desc: "default 'relative' — 'absolute' is UNRELIABLE (scale off), avoid" },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'camera:control', action: 'aim' },
    note: 'Relative → SetGimbalUp/Down/Left/Right (working path; step tunable via HANNIBAL_OBSBOT_NUDGE_DEG). '
      + 'Absolute → SetGimMotorDegreeEx is kept but scale is unreliable (40→~190°). Aiming while AI-tracking is on gets '
      + 'yanked back to Fred — use camera.look, which releases the tracker first. Needs OSC enabled in OBSBOT Center.' },
  { name: 'camera.zoom', domain: 'camera',
    description: 'Set OBSBOT zoom to an absolute level (0–100) or step in/out.',
    params: [
      { name: 'level', type: 'number', required: false, desc: '0–100 absolute zoom' },
      { name: 'direction', type: 'enum', required: false, enum: ['in', 'out'], desc: 'relative ±25 step' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'camera:control', action: 'zoom' },
    note: 'OSC SetZoom. Pass level OR direction.' },
  { name: 'camera.track', domain: 'camera',
    description: "OBSBOT AI tracking = 'follow Fred'. auto → the camera finds & locks onto Fred itself; off → frees the gimbal for a manual look. auto+upper is the REST STATE.",
    params: [
      { name: 'mode', type: 'enum', required: true, enum: ['auto', 'off'] },
      { name: 'frame', type: 'enum', required: false, enum: ['upper', 'full'], desc: 'upper-body vs full-body framing' },
      { name: 'group', type: 'boolean', required: false, desc: 'track a group instead of one subject' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'camera:control', action: 'track' },
    note: "OSC Tiny/SetAiMode (ON value tunable via HANNIBAL_OBSBOT_AI_ON, default 1; [0]=off) + SetTrackingMode for framing. "
      + "This DRIVES the OBSBOT's own AI tracking rather than reimplementing it — that's how Hannibal 'finds you'. "
      + 'REST STATE: when not deliberately looking elsewhere, leave this at auto/upper so the camera keeps itself on Fred.' },
  { name: 'camera.preset', domain: 'camera',
    description: 'Recall a saved OBSBOT gimbal position preset (slot 1–9).',
    params: [{ name: 'slot', type: 'number', required: true, desc: 'preset slot 1–9' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'camera:control', action: 'preset' },
    note: 'OSC Tiny/TriggerPreset.' },
  { name: 'camera.reset', domain: 'camera',
    description: 'Recenter the OBSBOT gimbal (and zoom) to the neutral home position.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'camera:control', action: 'reset' },
    note: 'OSC General/ResetGimbal.' },
  { name: 'camera.status', domain: 'camera',
    description: 'Read current OBSBOT pan/tilt/zoom/mode (best-effort; degrades if OSC read-back is unconfigured).',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'camera:control', action: 'status' },
    returns: '{ ok, degraded, raw?, lastZoom?, note? }',
    note: 'OSC GetGimbalPosInfo/GetZoomInfo. Returns degraded:true unless OBSBOT Center OSC send-back points at us.' },
  { name: 'camera.look', domain: 'camera',
    description: "Deliberately glance somewhere then capture a frame — releases the tracker, nudges, sees, then auto-returns to Fred.",
    params: [
      { name: 'target', type: 'string', required: false, desc: 'free-text description of what to look at (for logs)' },
      { name: 'pan', type: 'number', required: false, desc: 'relative pan nudge (left −/right +, device units)' },
      { name: 'tilt', type: 'number', required: false, desc: 'relative tilt nudge (down −/up +, device units)' },
      { name: 'zoom', type: 'number', required: false, desc: 'absolute zoom 0–100' },
      { name: 'stay', type: 'boolean', required: false, desc: "default false → returns to Fred (auto/upper) after the glance; true = stay put" },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'camera:control', action: 'look' },
    returns: '{ ok, target, moved:{ trackOff?, aim?, zoom?, returnedToFred? }, restedOnFred, b64 }  (b64 = the captured frame)',
    note: 'STAP-2 cycle: track OFF → RELATIVE nudge (absolute is unreliable) → settle → reuse existing camera capture '
      + '(captureCameraFrame, same device as vision.capture) → track auto/upper so the camera falls back onto Fred. '
      + 'So "stay on me" is the default and "look over there" is a temporary excursion. Read-only.' },

  // ═══════════════════════ WEB ═══════════════════════
  { name: 'web.search', domain: 'web',
    description: 'Web search via the self-hosted SearXNG; returns top results as JSON.',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'web:search' },
    returns: '{ ok, results:[{ url, title, content }] }',
    note: 'SearXNG at gex131-1:8888; JSON format must be enabled in settings.yml.' },
  { name: 'web.fetch', domain: 'web',
    description: 'Fetch a URL and return title + plain text (HTML stripped, 200 KB cap).',
    params: [{ name: 'url', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'web:fetch' },
    returns: '{ ok, url, title, text }' },

  // ═══════════════════════ GEX131 / SYSTEM METRICS ═══════════════════════
  { name: 'gex131.metrics', domain: 'metrics',
    description: 'GPU/CPU/mem/net/uptime snapshot of GEX131 over a single SSH round-trip.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.SSH,
    via: { channel: 'system:metrics' },
    returns: '{ ok, ts, gpu, mem:{ used, total }, cpu:{ busy, total }, net:{ rx, tx }, uptime }',
    note: 'main spawns `ssh GEX131 <script>`; GPU is null while the NVIDIA driver is unloaded. cpu and net are counters since the server started, not a current load: busy/total is the average since then. Say it in plain words (healthy or not, memory, graphics card, how long it has been running).' },

  // ═══════════════════════ LOCAL MAC SYSTEM INFO (read) ═══════════════════════
  { name: 'mac.battery', domain: 'system',
    description: 'Battery percentage.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'battery' } },
  { name: 'mac.wifiStatus', domain: 'system',
    description: 'Current Wi-Fi network.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'wifi-status' } },
  { name: 'mac.diskSpace', domain: 'system',
    description: 'Root disk usage summary.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'disk-space' } },
  { name: 'mac.uptime', domain: 'system',
    description: 'System uptime.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'uptime' } },
  { name: 'mac.topCpu', domain: 'system',
    description: 'Top CPU-consuming processes.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'top-cpu' } },
  { name: 'mac.memoryUsage', domain: 'system',
    description: 'Memory pressure summary.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'memory-usage' } },
  { name: 'mac.ipAddress', domain: 'system',
    description: 'Primary local IP address.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'ip-address' } },

  // ═══════════════════════ MAC SYSTEM CONTROL (toggles) ═══════════════════════
  { name: 'mac.volumeUp', domain: 'control', description: 'Raise output volume ~10%.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'volume-up' } },
  { name: 'mac.volumeDown', domain: 'control', description: 'Lower output volume ~10%.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'volume-down' } },
  { name: 'mac.volumeSet', domain: 'control', description: 'Set output volume to a level (0-100).',
    params: [{ name: 'level', type: 'number', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'volume-set' } },
  { name: 'mac.volumeMute', domain: 'control', description: 'Mute output.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'volume-mute' } },
  { name: 'mac.volumeUnmute', domain: 'control', description: 'Unmute output.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'volume-unmute' } },
  { name: 'mac.volumeGet', domain: 'control', description: 'Report current volume + mute state.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'volume-get' } },
  { name: 'mac.brightnessUp', domain: 'control', description: 'Increase display brightness.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'brightness-up' } },
  { name: 'mac.brightnessDown', domain: 'control', description: 'Decrease display brightness.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'brightness-down' } },
  { name: 'mac.darkMode', domain: 'control', description: 'Set dark mode on/off.',
    params: [{ name: 'state', type: 'enum', required: true, enum: ['on', 'off'] }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'dark-mode' } },
  { name: 'mac.darkModeToggle', domain: 'control', description: 'Toggle dark mode.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'dark-mode-toggle' } },
  { name: 'mac.wifiToggle', domain: 'control', description: 'Turn Wi-Fi on/off.',
    params: [{ name: 'state', type: 'enum', required: true, enum: ['on', 'off'] }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'wifi-toggle' } },
  { name: 'mac.bluetoothToggle', domain: 'control', description: 'Turn Bluetooth on/off (needs blueutil).',
    params: [{ name: 'state', type: 'enum', required: true, enum: ['on', 'off'] }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'bluetooth-toggle' } },
  { name: 'mac.dndOn', domain: 'control', description: 'Turn on Focus / Do Not Disturb (Shortcut).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'dnd-on' } },
  { name: 'mac.dndOff', domain: 'control', description: 'Turn off Focus / Do Not Disturb (Shortcut).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'dnd-off' } },
  { name: 'mac.lock', domain: 'control', description: 'Lock the screen (display sleep).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'lock' } },
  { name: 'mac.sleep', domain: 'control', description: 'Put the machine to sleep.', params: [],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'sleep' },
    note: 'Disruptive system-state change → write.' },
  { name: 'mac.emptyTrash', domain: 'control', description: 'Empty the Trash (permanent delete).', params: [],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'empty-trash' },
    // Hard, irreversible delete → ceiling 'never': it ALWAYS asks, "always" is refused.
    permission: { ceiling: 'never' } },
  { name: 'mac.notify', domain: 'control', description: 'Show a macOS notification banner.',
    params: [{ name: 'message', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'notify' } },
  { name: 'mac.say', domain: 'control', description: 'Speak text with the macOS `say` command.',
    params: [{ name: 'text', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'say' } },
  { name: 'mac.shell', domain: 'control', description: 'Run an arbitrary shell command.',
    params: [{ name: 'command', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, planner_safe: false,
    executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'shell' },
    note: 'Arbitrary code execution → always write. planner_safe:false — usable by direct command, never composable into a plan.' },

  // ═══════════════════════ MEDIA / MUSIC ═══════════════════════
  { name: 'media.playPause', domain: 'media', description: 'Toggle play/pause (media key).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'play-pause' } },
  { name: 'media.nextTrack', domain: 'media', description: 'Next track (media key).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'next-track' } },
  { name: 'media.prevTrack', domain: 'media', description: 'Previous track (media key).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'prev-track' } },
  { name: 'spotify.play', domain: 'media', description: 'Spotify play.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'spotify-play' } },
  { name: 'spotify.pause', domain: 'media', description: 'Spotify pause.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'spotify-pause' } },
  { name: 'spotify.next', domain: 'media', description: 'Spotify next track.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'spotify-next' } },
  { name: 'spotify.prev', domain: 'media', description: 'Spotify previous track.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'spotify-prev' } },
  { name: 'spotify.current', domain: 'media', description: 'Name + artist of the current Spotify track.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'spotify-current' } },

  // ═══════════════════════ BROWSER (Google Chrome) ═══════════════════════
  { name: 'browser.open', domain: 'browser', description: 'Open a URL in Chrome.',
    params: [{ name: 'url', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'open' } },
  { name: 'browser.search', domain: 'browser', description: 'Google search in Chrome.',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'search' } },
  { name: 'browser.youtube', domain: 'browser', description: 'YouTube search in Chrome.',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'youtube' } },
  { name: 'browser.bookmark', domain: 'browser',
    description: 'Open a named bookmark (supabase, vercel, github, drive, docs, sheets, calendar, claude, chatgpt, n8n, lovable, notion, slack, twitter, linkedin, suite synq, mellow yellow, revalis, stripe).',
    params: [{ name: 'name', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'bookmark' },
    note: 'This is the ONLY place "supabase"/"n8n" appear as targets — just a URL, not a query.' },
  { name: 'browser.newTab', domain: 'browser', description: 'Open a new tab/window.',
    params: [{ name: 'which', type: 'string', required: false, desc: "pass 'new'" }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'tab' } },
  { name: 'browser.closeTab', domain: 'browser', description: 'Close the active tab.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'close-tab' } },
  { name: 'browser.closeBrowser', domain: 'browser', description: 'Quit Chrome (graceful).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'close-browser' } },
  { name: 'browser.nextTab', domain: 'browser', description: 'Switch to the next tab.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'next-tab' } },
  { name: 'browser.prevTab', domain: 'browser', description: 'Switch to the previous tab.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'prev-tab' } },
  { name: 'browser.gotoTab', domain: 'browser', description: 'Switch to tab N (1-indexed).',
    params: [{ name: 'index', type: 'number', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'goto-tab' } },
  { name: 'browser.back', domain: 'browser', description: 'History back.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'back' } },
  { name: 'browser.forward', domain: 'browser', description: 'History forward.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'forward' } },
  { name: 'browser.refresh', domain: 'browser', description: 'Reload the active tab.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'refresh' } },
  { name: 'browser.readPage', domain: 'browser', description: 'Return active tab title + URL.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'read-page' } },
  { name: 'browser.listTabs', domain: 'browser', description: 'List titles of open tabs.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'list-tabs' } },
  { name: 'browser.readContent', domain: 'browser', description: 'Extract main text of the active page (~3 KB).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'read-content' } },
  { name: 'browser.scrollDown', domain: 'browser', description: 'Scroll the page down.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'scroll-down' } },
  { name: 'browser.scrollUp', domain: 'browser', description: 'Scroll the page up.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'scroll-up' } },
  { name: 'browser.scrollTop', domain: 'browser', description: 'Jump to top of page.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'scroll-top' } },
  { name: 'browser.scrollBottom', domain: 'browser', description: 'Jump to bottom of page.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'scroll-bottom' } },
  { name: 'browser.typeInBrowser', domain: 'browser', description: 'Type text into the focused field (keystrokes).',
    params: [{ name: 'text', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'type-in-browser' },
    note: 'Can trigger page-side effects (submit) → write.' },
  { name: 'browser.clickLink', domain: 'browser', description: 'Click the first link/button matching text.',
    params: [{ name: 'text', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'click-link' },
    note: 'Triggers a page action → write.' },
  { name: 'browser.fillField', domain: 'browser', description: 'Fill a form field matched by label/name/id.',
    params: [
      { name: 'field', type: 'string', required: true },
      { name: 'value', type: 'string', required: true },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: true, executor: EXECUTOR.MAIN, via: { channel: 'browser-action', action: 'fill-field' },
    note: 'Mutates a web form → write.' },

  // ═══════════════════════ REMINDERS / TIMERS / NOTES ═══════════════════════
  { name: 'reminders.list', domain: 'reminders', description: 'Load persisted reminders.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'reminders:load' } },
  { name: 'reminders.save', domain: 'reminders', description: 'Replace the persisted reminders list (data/reminders.json).',
    params: [{ name: 'reminders', type: 'array', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'reminders:save' },
    note: 'Whole-list replace; to add one, load → append → save.' },
  // One-at-a-time reminder tools (electron/services/proactive.js) — what Claude uses.
  { name: 'reminders.add', domain: 'reminders',
    description: 'Set a spoken reminder for Fred at a specific local date and time.',
    params: [
      { name: 'message', type: 'string', required: true, desc: 'what to remind him about, e.g. "call Jay about the Mutuele launch"' },
      { name: 'at', type: 'string', required: true, desc: 'local date-time "YYYY-MM-DDTHH:MM" (work it out from the current date/time in the context)' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'reminders:add' },
    returns: '{ ok, id, message, when }',
    note: 'Fired aloud by the renderer tick, same as the voice reminder command.' },
  { name: 'reminders.cancel', domain: 'reminders',
    description: 'Cancel an upcoming reminder by id or by words in its message.',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'reminders:cancel' },
    returns: '{ ok, cancelled:[{ message, when }], note? }' },
  { name: 'reminders.place', domain: 'reminders',
    description: 'Remind Fred when he ARRIVES at or LEAVES a place (his iPhone watches the location), e.g. "remind me to buy milk when I get home", "when I land in Ibiza", "when I leave the office".',
    params: [
      { name: 'message', type: 'string', required: true, desc: 'what to remind him about' },
      { name: 'place', type: 'string', required: true, desc: 'a full street address, or a well-known place the iPhone can find on a map (city, airport, station, shop + town). For "home", "the office" etc. use the address from Fred\'s facts; if you don\'t know it, ask him first.' },
      { name: 'on', type: 'string', required: false, desc: '"arrive" (default) or "leave"' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'reminders:place' },
    returns: '{ ok, id, message, place, on }' },
  { name: 'reminders.places', domain: 'reminders',
    description: 'List the place reminders (arrive/leave) that are still waiting.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'reminders:places' },
    returns: '{ ok, reminders:[{ id, message, place, on }] }' },
  { name: 'reminders.cancelPlace', domain: 'reminders',
    description: 'Cancel a waiting place reminder by id or by words in its message or place.',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'reminders:cancelPlace' },
    returns: '{ ok, cancelled:{ message, place } }' },
  { name: 'nav.go', domain: 'reminders',
    description: 'Start turn-by-turn navigation in Google Maps on Fred\'s iPhone, e.g. "take me to Ibiza airport", "navigate home", "route to Jay\'s". Opens the route right away when the Hannibal app is on screen, otherwise sends a notification he taps to start. Returns the link too (give it to him on Telegram/desk).',
    params: [{ name: 'destination', type: 'string', required: true, desc: 'an address or a place Google Maps can find (name + town). For "home", "the office", someone\'s house: use the address from Fred\'s facts; ask if you don\'t know it.' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'nav:go' },
    returns: '{ ok, url, note }' },
  { name: 'nav.eta', domain: 'reminders',
    description: 'Drive time by car from where Fred\'s iPhone is now to a place, with live traffic: "how long to get home?", "am I going to be late for my 3 o\'clock?" (check the calendar for the appointment\'s place and start, then compare). To tell someone when he arrives, get this first, then send it with the WhatsApp tool (which asks Fred yes/no).',
    params: [{ name: 'destination', type: 'string', required: true, desc: 'an address or place (same rules as nav.go)' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'nav:eta' },
    returns: '{ ok, destination, minutes, drive, km, arriveAt, url }' },
  { name: 'meetings.find', domain: 'reminders',
    description: 'Search Fred\'s recorded meetings (recorded on his iPhone, transcribed and written up): "what did we agree with Jay on Monday?", "what did the HTS meeting say about prices?". Returns the write-up and the matching transcript lines.',
    params: [{ name: 'query', type: 'string', required: true, desc: 'names, company, topic words' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'meetings:find' },
    returns: '{ ok, meetings:[{ id, title, when, minutes, summary, lines }] }' },
  { name: 'meetings.recent', domain: 'reminders',
    description: 'List Fred\'s latest recorded meetings (title, when, length, status).',
    params: [{ name: 'limit', type: 'number', required: false }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'meetings:recent' },
    returns: '{ ok, meetings:[{ id, title, when, minutes, status }] }' },
  { name: 'meetings.retry', domain: 'reminders',
    description: 'Try again to transcribe and write up a meeting recording that failed (its audio was kept).',
    params: [{ name: 'query', type: 'string', required: false, desc: 'id or words from its title; empty = the latest failed one' }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'meetings:retry' },
    returns: '{ ok, note }' },
  { name: 'spots.save', domain: 'reminders',
    description: 'Photo memory: remember something WITH where Fred\'s iPhone is right now and (if he just sent one) the photo: "remember where I parked", "remember this wine", "remember this restaurant". Put your own description of the photo in note (label, brand, year, floor/spot number, colour…), so it can be found by words later.',
    params: [
      { name: 'label', type: 'string', required: true, desc: 'short: "where I parked", "the wine Château Musar 2017"' },
      { name: 'note', type: 'string', required: false, desc: 'details, incl. what the photo shows' },
      { name: 'with_photo', type: 'boolean', required: false, desc: 'keep the photo he sent in the last minutes (default true)' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'spots:save' },
    returns: '{ ok, id, label, place, destination, when, photo }' },
  { name: 'spots.find', domain: 'reminders',
    description: 'Find something Fred asked to remember: "where did I park?", "what was that wine?". Returns where (address + destination for nav.go), when, the note; the photo is shown in his iPhone app. To take him there, call nav.go with the destination.',
    params: [{ name: 'query', type: 'string', required: false, desc: 'words like "parked", "wine"; empty = the latest' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'spots:find' },
    returns: '{ ok, spots:[{ id, label, note, place, destination, when, photo }] }' },
  { name: 'spots.forget', domain: 'reminders',
    description: 'Forget a remembered spot/photo (by id or words).',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'spots:forget' },
    returns: '{ ok, forgot }' },
  { name: 'reminders.upcoming', domain: 'reminders',
    description: 'List the reminders that have not fired yet, soonest first, with readable times.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'reminders:upcoming' },
    returns: '{ ok, reminders:[{ id, message, when }] }' },
  { name: 'reminders.recent', domain: 'reminders',
    description: 'Check what happened to reminders lately: which went off (and when) and which are overdue and did NOT go off. Use it to check your own work, or when Fred asks if a reminder fired.',
    params: [{ name: 'hours', type: 'number', required: false, desc: 'how far back to look, default 48' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'reminders:recent' },
    returns: '{ ok, wentOff:[{ id, message, due, wentOff }], missed:[{ id, message, due, why }] }' },
  // ═══════════════════════ HIS OWN VOICE ═══════════════════════
  { name: 'voice.dropouts', domain: 'voice',
    description: "Check your own voice: every time your spoken voice failed (desk app or phone app), when, at which stage (tts = the voice request, decode, play, queue), the error, the speakers in use, and whether you recovered by yourself or skipped the sentence. Use it when Fred asks things like \"did your voice drop out today?\". Answer in plain words, no jargon.",
    params: [{ name: 'hours', type: 'number', required: false, desc: 'how far back to look; default: today since midnight' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'voice:dropouts' },
    returns: '{ ok, count, skipped, by_stage:{tts,decode,play,queue}, summary, dropouts:[{ t, where, stage, error, device, recovered, text }] }' },
  { name: 'voice.speaker', domain: 'voice',
    description: "Check which speaker you are talking on at the desk: the pinned speaker (if Fred pinned one) and whether it is connected, the Mac's own sound output, and every speaker you can see. Use it when Fred asks \"which speaker are you on?\", \"why can't I hear you?\" or similar. Answer in plain words with the summary.",
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'voice:speaker' },
    returns: '{ ok, summary, helper, pinned, pinnedName, pinnedPresent, macDefault, playingOn, outputs:[{ uid, name, transport, default }] }' },
  { name: 'voice.pinSpeaker', domain: 'voice',
    description: "Pin the speaker you talk on at the desk, when Fred asks (\"use the Realtek speaker\", \"talk on the monitor\", \"use the MacBook speakers\"). You then stay on that speaker whatever the Mac's sound does, and if it is unplugged you show your words on screen instead of talking elsewhere. name: the speaker as Fred said it, or 'default' to unpin and follow the Mac again. Check voice.speaker for the names if unsure.",
    params: [{ name: 'name', type: 'string', required: true, desc: "speaker name or kind (Realtek, monitor, MacBook, AirPods), or 'default' to follow the Mac" }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'voice:pin-speaker' },
    returns: '{ ok, summary, pinned, pinnedName, pinnedPresent, options? }' },
  { name: 'voice.who', domain: 'voice',
    description: "Check who you heard lately and what you did with it: for each recent spoken line, whether it was Fred's voice, someone else, or not sure (speaker score and raw similarity), whether it seemed meant for you (addressed score), the language heard, whether guest mode was on, and why you answered, stayed quiet, or dropped it (another language, background noise). Also says if Fred's voice is learned and the thresholds in use. Use it when Fred asks things like \"why did you answer that?\", \"who did you hear?\" or \"do you know my voice?\". Answer in plain words.",
    params: [{ name: 'n', type: 'number', required: false, desc: 'how many recent lines, default 20' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'voice:who' },
    returns: '{ ok, enrolled, samples, quality, thresholds:{fredSim,otherSim}, summary, tags:[{ t, text, speaker, speakerScore, sim, speakerWhy, addressed, addressedScore, action (answer|brief|silent|drop), why, reason, lang, heardAs, confidence, guestMode }] }' },
  { name: 'voice.learn', domain: 'voice',
    description: "Learn Fred's voice (so you can tell him apart from guests, the TV, others). Starts a short guided round at the desk right after your answer: Fred talks normally for about 30 seconds. Use it when Fred asks you to learn / relearn his voice, or when voice.who says his voice is not learned and he agrees. mode: 'new' (first time), 'again' (start over), 'better' (add to what you have), 'sentences' (he says 8 sentences back instead of free talk). Desk only.",
    params: [{ name: 'mode', type: 'string', required: false, desc: "new | again | better | sentences (default new)" }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'voice:learn' },
    returns: '{ ok, started, note }' },
  { name: 'voice.guestMode', domain: 'voice',
    description: "Switch guest mode on or off, or check it. In guest mode you only answer your name, the wake word or a reply to a question you just asked (for demos and visitors). It switches on by itself when another voice is clearly heard (two sure lines within 2 minutes) or someone else is on camera, and off after 3 minutes without another voice, or 30 minutes at the latest. Use on:'off' when Fred says 'guest mode off' / 'demo is over' / 'the guests are gone', on:'on' for 'guest mode on' / 'demo mode', on:'status' when he asks if it's on. Only for Fred, never for a guest. Desk only.",
    params: [{ name: 'on', type: 'string', required: true, desc: 'on | off | status' }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'voice:guest-mode' },
    returns: '{ ok, on, manual, why, offInS, maxInS, manualInS, note }' },
  // ── SIGHT (services/sight.js): what the desk camera sees, all day ──
  { name: 'sight.now', domain: 'vision',
    description: "What the desk camera sees right now, as your eyes describe it every few seconds: who is there, what Fred is doing, posture, expression, what he holds, what is on the desk. Usually you already have this in the situation note ('What you see through the desk camera right now'); use the tool only when you need the latest look. For a real picture use vision.capture. Desk only.",
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'sight:now' },
    returns: '{ ok, secondsAgo, now, summary, objects, focus, people }' },
  { name: 'sight.timeline', domain: 'vision',
    description: "Your visual diary of the desk camera (kept 14 days): what Fred was doing when, who was there, what he held, what was in view. Use it for 'what was I doing at three?', 'when did I get back?', 'how long have I been sitting here?', 'did anyone come in while I was out?', 'where did I leave / when did I last have the box / my glasses?'. Give from (and to) as HH:MM for a time or a stretch of the day, day for yesterday or a date, or query for a thing. Answer in a sentence or two; if a match is weak or old, say you're not sure.",
    params: [
      { name: 'query', type: 'string', required: false, desc: "a thing to look for, e.g. 'box', 'glasses', 'coffee', 'someone else'" },
      { name: 'from', type: 'string', required: false, desc: "HH:MM (or ISO). Alone = what was happening at that moment" },
      { name: 'to', type: 'string', required: false, desc: 'HH:MM (or ISO), end of the stretch' },
      { name: 'day', type: 'string', required: false, desc: "'today' (default), 'yesterday' or YYYY-MM-DD" },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'sight:timeline' },
    returns: '{ ok, entries:[line], from, to } | { ok, entry, summary } | { ok, query, found, entries:[{ day, line, summary }] }' },
  { name: 'sight.chattiness', domain: 'vision',
    description: "The dial for how often you speak up on your own about what you see. Use it when Fred says 'be quieter (today)', 'talk more', 'you can comment more', 'stop commenting on everything', 'only when it matters', 'normal again'. level: silent | quieter | normal | more, or 'status' to read the dial and what he has taught you (which kinds of remarks he welcomes or waves off). scope: 'today' (default, back to normal tomorrow) or 'always'. Confirm in a few words.",
    params: [
      { name: 'level', type: 'string', required: true, desc: 'silent | quieter | normal | more | status' },
      { name: 'scope', type: 'string', required: false, desc: "today (default) | always" },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'sight:chattiness' },
    returns: '{ ok, level, scope } | { ok, weights, liked, disliked, prefs, dial }' },
  { name: 'sight.prefer', domain: 'vision',
    description: "Remember how Fred wants you to use what you see, in his words, for your own judgement about speaking up: e.g. 'don't comment when I'm eating', 'remind me to stretch after an hour', 'greet visitors by name only if I introduce them'. remove:true forgets a matching one. Use it when he tells you such a rule about your remarks; confirm in a few words.",
    params: [
      { name: 'text', type: 'string', required: true, desc: 'the rule, short and in his words' },
      { name: 'remove', type: 'boolean', required: false, desc: 'true = forget this rule' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'sight:prefer' },
    returns: '{ ok, prefs:[text] }' },
  { name: 'timers.list', domain: 'timers', description: 'Load persisted timers.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'timers:load' } },
  { name: 'timers.save', domain: 'timers', description: 'Replace the persisted timers list (data/timers.json).',
    params: [{ name: 'timers', type: 'array', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'timers:save' } },
  { name: 'notes.list', domain: 'notes', description: 'Load persisted notes (data/notes.json).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'notes:load' } },
  // One-at-a-time note tools (electron/services/proactive.js) — what Claude uses.
  { name: 'notes.add', domain: 'notes',
    description: "Write a note for Fred (an idea, a number, something to keep). Saved in his notes, the same ones as the voice \"note that…\" command.",
    params: [{ name: 'text', type: 'string', required: true, desc: 'the note, complete and self-contained' }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'notes:add' }, returns: '{ ok, verified, id, text, when }' },
  { name: 'notes.find', domain: 'notes',
    description: "Read Fred's notes, newest first; with a query only the notes containing it.",
    params: [{ name: 'query', type: 'string', required: false }, { name: 'limit', type: 'number', required: false }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'notes:find' }, returns: '{ ok, total, notes:[{ id, text, when }] }' },
  { name: 'notes.remove', domain: 'notes',
    description: 'Remove one note, by its id (from notes.find) or by words in it. Fred confirms first.',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, permission: { ceiling: 'never' }, executor: EXECUTOR.MAIN,
    via: { channel: 'notes:remove' }, returns: '{ ok, verified, removed:{ id, text, when } }' },
  { name: 'notes.save', domain: 'notes', description: 'Replace the persisted notes list (data/notes.json).',
    params: [{ name: 'notes', type: 'array', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'notes:save' },
    note: 'Dictation/notes also get dual-written to Qdrant in the renderer (see memory.store).' },

  // ═══════════════════════ CLIPBOARD ═══════════════════════
  { name: 'clipboard.get', domain: 'clipboard', description: 'Read the macOS clipboard (pbpaste).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'mac-control', action: 'clipboard-get' } },
  { name: 'clipboard.set', domain: 'clipboard', description: 'Write text to the macOS clipboard (pbcopy).',
    params: [{ name: 'text', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'clipboard:set' },
    note: 'Clipboard is ephemeral scratch, so this stays read (no confirmation needed). A duplicate shell-based path exists as mac-control clipboard-set.' },

  // ═══════════════════════ COMPOSE (LLM text generation) ═══════════════════════
  { name: 'text.compose', domain: 'language',
    description: 'Draft text with the LLM from a context + instruction (e.g. an email reply body).',
    params: [
      { name: 'instruction', type: 'string', required: true, desc: 'what to write' },
      { name: 'context', type: 'string', required: false, desc: 'source material, often a {{N.path}} from an earlier read' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'text:compose' },
    returns: '{ ok, text }  (the drafted text is at .text)',
    note: 'READ-ONLY: pure text generation whose output FILLS a later param (e.g. mail.send body). '
      + 'It never sends anything — the gate still sits between the draft and any write that uses it.' },

  // ═══════════════════════ TRANSLATION ═══════════════════════
  { name: 'translate.text', domain: 'language',
    description: 'Translate text into a target language via the fast Ollama model.',
    params: [
      { name: 'text', type: 'string', required: true },
      { name: 'language', type: 'string', required: true, desc: 'e.g. dutch, french, english, spanish, german' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.RENDERER,
    via: { module: 'src/voice-controller.js', fn: 'translate' },
    note: 'Pure text transform (LLM call) → read.' },

  // ═══════════════════════ LONG-TERM MEMORY (Qdrant) ═══════════════════════
  { name: 'memory.query', domain: 'memory',
    description: 'Semantic search over the hannibal_memory Qdrant collection.',
    params: [
      { name: 'text', type: 'string', required: true },
      { name: 'limit', type: 'number', required: false, desc: 'default 3' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.RENDERER,
    via: { module: 'src/voice-controller.js', fn: 'queryMemory' },
    returns: '{ ok, results:[{ text, score }] }',
    note: 'Embeds via Ollama nomic-embed-text, searches Qdrant at gex131-1:6333 (768-dim, cosine).' },
  { name: 'memory.store', domain: 'memory',
    description: 'Embed and store a memory in the hannibal_memory Qdrant collection.',
    params: [
      { name: 'text', type: 'string', required: true },
      { name: 'metadata', type: 'object', required: false },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.RENDERER,
    via: { module: 'src/voice-controller.js', fn: 'storeMemory' } },
  // Saved FACTS (electron/services/memory-facts.js): short lasting facts that ride
  // in Claude's system prompt every turn — people, projects, preferences, decisions.
  { name: 'memory.remember', domain: 'memory',
    description: "Save one lasting fact about Fred's world (a person, project, preference, decision, place or routine) so Hannibal always knows it.",
    params: [
      { name: 'fact', type: 'string', required: true, desc: 'one short, self-contained fact, e.g. "HTS is a hotel group and Revalis Hospitality\'s first client"' },
      { name: 'category', type: 'enum', required: false, enum: ['person', 'project', 'preference', 'decision', 'place', 'routine', 'other'] },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'facts:remember' },
    returns: '{ ok, id, duplicate? }',
    note: 'Local data/memory-facts.json. A near-identical fact is updated, not duplicated.' },
  { name: 'memory.forget', domain: 'memory',
    description: 'Remove saved facts, by id (e.g. "f12") or by words they contain.',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'facts:forget' },
    returns: '{ ok, removed:[{ id, text }] }  (refuses if more than 5 facts match)' },
  // Past CONVERSATIONS (electron/services/conversation-journal.js): a summarized
  // diary of every stretch of conversation, desk and phone.
  // THREADS (electron/services/threads.js): each thing Fred and Hannibal are
  // working on, with its current status (open, in progress, waiting, done, dropped, snoozed).
  { name: 'memory.threads', domain: 'memory',
    description: "Find the threads (things Fred and you are working on) about a topic, by meaning, with their CURRENT status and the key steps so far. Use it when Fred asks what was said or decided about something, or before bringing something up.",
    params: [
      { name: 'query', type: 'string', required: false, desc: 'topic, person or project, e.g. "morning brief"; empty = the most recent threads' },
      { name: 'limit', type: 'number', required: false, desc: 'default 6' },
      { name: 'include_closed', type: 'boolean', required: false, desc: 'also done and dropped ones (default true)' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'threads:find' },
    returns: '{ ok, count, threads:[{ id, title, status, waiting_on?, until?, note, people, projects, updated, steps[] }] }' },
  { name: 'memory.threadChanges', domain: 'memory',
    description: "Threads Hannibal changed BY HIMSELF (closed, noted or marked unsure) from GitHub merges/deploys, mail Fred sent or the calendar, each with its source (PR number, mail, event) and the proof. Use for \"why did you close X?\", \"what changed by itself?\", \"why do you think that's done?\". If Fred says one is wrong, call memory.thread with his status (his word wins; that proof won't close it again).",
    params: [
      { name: 'query', type: 'string', required: false, desc: 'a thread, topic or PR number; empty = all recent changes' },
      { name: 'days', type: 'number', required: false, desc: 'how far back, default 7' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'threads:changes' },
    returns: '{ ok, count, changes:[{ when, thread, change, source, why, note, question? }] }' },
  { name: 'reflections.latest', domain: 'memory',
    description: "Hannibal's own reflection from last night (or a given day): his view of what matters most, patterns across days, stale or contradictory items with a proposed fix, things coming up that Fred hasn't prepared for, and questions for Fred. Each item has an id, says observed / inferred / guessed with a confidence, and cites its evidence. Use for \"show me last night's reflection\", \"what did you think about last night?\". Read it to Fred in plain words; questions are guesses to check, never facts.",
    params: [{ name: 'day', type: 'string', required: false, desc: 'YYYY-MM-DD; empty = the latest' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'reflections:latest' },
    returns: '{ ok, day, headline, items:[{ id, kind, text, proposal, basis, confidence, evidence }], closed, file }' },
  { name: 'reflections.run', domain: 'memory',
    description: 'Reflect now ("reflect now", "think it over"): Hannibal reviews the last week (diary, threads, facts, calendar, reminders, mail) and writes a fresh reflection. Read-only: it never sends, books, deletes, changes threads or saves facts. Takes about a minute; tell Fred you are thinking it over, then give the headline and top items.',
    params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'reflections:run' },
    returns: '{ ok, day, headline, items, file }' },
  { name: 'reflections.dismiss', domain: 'memory',
    description: 'Fred says a reflection item was wrong ("that was wrong", "no, that\'s not true") or should go ("drop that one", "forget that point"). wrong=true keeps it as a lesson so later reflections don\'t repeat it; otherwise it is just dropped. Pass the item id from reflections.latest or the brief; empty = the one you mentioned last.',
    params: [
      { name: 'item', type: 'string', required: false, desc: 'the item id (e.g. "261209-2"), a few words from it, or empty for the one just mentioned' },
      { name: 'wrong', type: 'boolean', required: false, desc: 'true when Fred says it was wrong (not just unwanted)' },
      { name: 'why', type: 'string', required: false, desc: "Fred's correction in a few words, if he gave one" },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'reflections:dismiss' },
    returns: '{ ok, id, status, text }',
    note: 'Housekeeping write (Hannibal\'s own reflection store), not gated.' },
  // PRODUCTS (electron/services/products.js): what Fred sells, on his main screen.
  { name: 'products.list', domain: 'business',
    description: 'The products Fred sells or is building, as on his main screen: where each one stands, the next step, what it is stuck on, who runs it, whether it earns, and his short "do first" list. Use for "what do I do first?", "what is stuck?", "how is VoiceSynq doing?". Holds NO amounts: do not mention money unless Fred asks about it.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'products:list' },
    returns: '{ ok, products:[{ name, state, status, next, stuck, owner, week, earning, updated }], not_on_screen[], do_first:[{ n, text, done }] }' },
  { name: 'products.money', domain: 'business',
    description: 'What the products bring in per month. ONLY when Fred himself asks about money, income or revenue ("how is the money?", "what does Housing make?"): it also puts the amounts on his screen until he asks something else. Never call it on your own.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'products:money' },
    returns: '{ ok, per_month_eur, products:[{ name, per_month_eur, updated }] }',
    note: 'These are the numbers Fred last gave, not live ones from a bank or Stripe: say "about".' },
  { name: 'products.update', domain: 'business',
    description: 'Change what the main screen says about one product, the moment Fred tells you something about it ("VoiceSynq has its first seller", "BedSynq is run by Jean-Marc", "Housing makes 4500 now", "put ZeroChat on the screen"). Only what Fred said, never a guess. Pass only the fields that change; an empty text clears one.',
    params: [
      { name: 'name', type: 'string', required: true, desc: 'the product, e.g. "VoiceSynq"' },
      { name: 'state', type: 'string', required: false, desc: 'two or three words for the label, e.g. "Not selling yet"' },
      { name: 'status', type: 'string', required: false, desc: 'where it stands, one short line' },
      { name: 'next', type: 'string', required: false, desc: 'the next step, one short line' },
      { name: 'stuck', type: 'string', required: false, desc: 'what holds it up; empty = nothing' },
      { name: 'owner', type: 'string', required: false, desc: 'who runs it' },
      { name: 'week', type: 'string', required: false, desc: 'what happened this week, one short line' },
      { name: 'monthly', type: 'number', required: false, desc: 'euros per month it brings in now, only when Fred says an amount; 0 = not earning' },
      { name: 'free_until', type: 'string', required: false, desc: 'YYYY-MM-DD, when it is free until a date' },
      { name: 'on_screen', type: 'boolean', required: false, desc: 'show it on the main screen or not' },
      { name: 'add', type: 'boolean', required: false, desc: 'true only when Fred says it is a new product' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'products:update' },
    returns: '{ ok, product, on_screen }',
    note: 'Housekeeping write (the text on his own screen), not gated. Don\'t repeat an amount out loud unless Fred asked.' },
  { name: 'products.first', domain: 'business',
    description: 'Fred\'s short "do first" list on the main screen: tick one off ("the first one is done"), untick it, or replace the list with what he says (at most 5).',
    params: [
      { name: 'done', type: 'number', required: false, desc: 'the number that is done' },
      { name: 'undone', type: 'number', required: false, desc: 'the number to open again' },
      { name: 'items', type: 'string', required: false, desc: 'a whole new list, the lines separated by " | "; only with Fred\'s own words or his OK' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'products:first' },
    returns: '{ ok, do_first }',
    note: 'Housekeeping write, not gated.' },
  // LESSONS (electron/services/lessons.js): Hannibal learns from his own
  // mistakes. Notes in the day, the evening write-down asks Fred, only his yes
  // keeps one; the 03:00 reflection dedupes and marks the recurring ones.
  { name: 'lessons.note', domain: 'memory',
    description: 'Jot a raw note for tonight\'s lessons, quietly, the moment Fred corrects you ("no, I said…", "you did see it"), something you did went wrong, or something clearly worked. One short line. Not a lesson yet: nothing is kept until Fred says yes in the evening.',
    params: [
      { name: 'text', type: 'string', required: true, desc: 'what happened, as a rule for next time, e.g. "When Fred says I saw something, I don\'t deny it"' },
      { name: 'kind', type: 'enum', required: false, enum: ['correction', 'went_wrong', 'worked'] },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'lessons:note' },
    returns: '{ ok, noted }',
    note: 'Housekeeping write (a note for the evening), not gated; keeps nothing.' },
  { name: 'lessons.list', domain: 'memory',
    description: 'The lessons Hannibal learned (kept with Fred\'s OK, which ones keep happening), the lines waiting for Fred\'s OK, and today\'s notes. Use for "what have you learned?", "show me your lessons".',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'lessons:list' },
    returns: '{ ok, lessons:[{ id, text, status, recurring }], waiting_for_ok:[{ n, id, line }], notes_today }' },
  { name: 'lessons.keep', domain: 'memory',
    description: 'ONLY after Fred said yes: keep the lesson lines you asked him about ("keep them" → items "all"; "keep 1 and 3" → "1,3"), or a lesson he dictates himself ("remember this lesson: …" → text). Applies proposed changes he agreed to. Never call it without his yes to those lines.',
    params: [
      { name: 'items', type: 'string', required: false, desc: '"all", numbers as you read them out ("1,3") or ids ("P2"); empty = all' },
      { name: 'text', type: 'string', required: false, desc: 'a lesson Fred said himself, kept as he said it' },
      { name: 'kind', type: 'enum', required: false, enum: ['correction', 'went_wrong', 'worked'] },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'lessons:keep' },
    returns: '{ ok, kept, again, changed, verified }',
    note: 'Not gated: Fred\'s answer to the lessons question is the yes.' },
  { name: 'lessons.skip', domain: 'memory',
    description: 'Fred said no to lesson lines you asked about ("no", "not that one", "skip 2"): they are thrown away, not kept.',
    params: [{ name: 'items', type: 'string', required: false, desc: '"all", numbers ("2") or ids; empty = all' }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'lessons:skip' },
    returns: '{ ok, skipped }' },
  { name: 'lessons.propose', domain: 'memory',
    description: 'Propose a change to one of your lessons (or a new rule). You never change a lesson yourself: this only puts it in front of Fred, and he decides.',
    params: [
      { name: 'lesson', type: 'string', required: false, desc: 'the lesson id (e.g. "L3"); empty = a new rule' },
      { name: 'text', type: 'string', required: true, desc: 'the new wording, one short line' },
      { name: 'why', type: 'string', required: false },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'lessons:propose' },
    returns: '{ ok, proposed }',
    note: 'Only adds a line waiting for Fred\'s OK.' },
  { name: 'lessons.forget', domain: 'memory',
    description: 'Fred wants a lesson gone ("forget that lesson", "drop L3"): remove it, by id or words.',
    params: [{ name: 'query', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'lessons:forget' },
    returns: '{ ok, removed }' },
  { name: 'memory.thread', domain: 'memory',
    description: "Update a thread's status the moment Fred says so: done (fixed, tested, sent, happened), dropped (forget it, not needed), snoozed (later, with until), waiting_on (someone else's move), in_progress or open. Fred's word wins, no proof needed. Creates the thread if nothing matches.",
    params: [
      { name: 'thread', type: 'string', required: true, desc: 'the thread id from THREADS (e.g. "t-3f9a0c1d2e"): always pass the id when the thread is listed; only for one not listed, a few words about it' },
      { name: 'status', type: 'enum', required: true, enum: ['open', 'in_progress', 'waiting_on', 'done', 'dropped', 'snoozed'] },
      { name: 'note', type: 'string', required: false, desc: 'one short line: what happened, e.g. "Fred: fixed and tested this morning"' },
      { name: 'waiting_on', type: 'string', required: false, desc: 'who, for waiting_on' },
      { name: 'until', type: 'string', required: false, desc: 'YYYY-MM-DD, for snoozed' },
    ], side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN,
    via: { channel: 'threads:update' },
    returns: '{ ok, created, title, status }',
    note: 'Housekeeping write (Hannibal\'s own memory), not gated.' },
  { name: 'memory.conversations', domain: 'memory',
    description: 'Search past conversations with Fred (desk, phone and Telegram) by person, project or topic, by meaning (other words and languages work too); returns when it was and a summary. For what is open or done now, use memory.threads.',
    params: [
      { name: 'query', type: 'string', required: true, desc: 'names, projects or topic words, e.g. "Jay Mutuele launch"' },
      { name: 'limit', type: 'number', required: false, desc: 'default 5' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'journal:search' },
    returns: '{ ok, count, conversations:[{ when, where, title, summary, people, projects, open }] }' },
  // What the brain costs (electron/services/token-meter.js): tokens and dollars per model per day.
  { name: 'usage.tokens', domain: 'memory',
    description: "How many tokens Hannibal's brain used and what it cost, per model (Opus, Sonnet, Haiku, local Ollama), today and the days before: tokens in, out and read from cache, and dollars. Use it when Fred asks what you cost, how many tokens you used, or which models answered. Desk and server together. Say the totals in a sentence or two (no lists).",
    params: [
      { name: 'days', type: 'number', required: false, desc: '1 = today (default), 7 = the last week' },
      { name: 'local', type: 'boolean', required: false, desc: 'internal: only this side (desk or server)' },
    ], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'usage:tokens' },
    returns: '{ ok, days:[{ date, models:{ id:{ calls, turns, input, output, cacheRead, cacheWrite, cost } }, totalUsd }], summary }' },
  { name: 'memory.facts', domain: 'memory',
    description: 'List the saved facts, optionally one category.',
    params: [{ name: 'category', type: 'enum', required: false, enum: ['person', 'project', 'preference', 'decision', 'place', 'routine', 'other'] }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'facts:list' },
    returns: '{ ok, count, facts:[{ id, category, text }] }' },

  // ═══════════════════════ VOICE / TTS ═══════════════════════
  { name: 'voice.tts', domain: 'voice',
    description: 'Synthesize speech (nova-tts.py) and return MP3 bytes to the renderer.',
    params: [{ name: 'text', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'voice:tts' } },
  { name: 'voice.config', domain: 'voice',
    description: 'Return runtime config (whisper/ollama URLs + model ids).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'voice:config' },
    note: 'Metadata accessor; how the renderer learns the fast/heavy/vision model ids.' },

  // ═══════════════════════ SKILLS (user-taught) ═══════════════════════
  { name: 'skills.list', domain: 'skills', description: 'Load the taught-skill library (data/skills.json).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'skills:load' } },
  { name: 'skills.save', domain: 'skills', description: 'Replace the taught-skill library.',
    params: [{ name: 'skills', type: 'array', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'skills:save' } },
  { name: 'skills.execute', domain: 'skills',
    description: 'Run a taught skill (its shell command with ${ENV} substituted).',
    params: [{ name: 'skill', type: 'object', required: true, desc: 'skill object with a .command field' }],
    side_effect: SIDE_EFFECT.WRITE, confirm: true, planner_safe: false,
    executor: EXECUTOR.MAIN, via: { channel: 'skills:execute' },
    note: 'Runs arbitrary shell (30s timeout, env-substituted) → write. planner_safe:false — usable by direct command, never composable into a plan.' },

  // ═══════════════════════ CONFIG / LEARNING STORES ═══════════════════════
  { name: 'aliases.load', domain: 'config', description: 'Load Whisper-misrecognition aliases.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'aliases:load' } },
  { name: 'aliases.save', domain: 'config', description: 'Replace aliases (data/aliases.json).',
    params: [{ name: 'data', type: 'object', required: true, desc: '{ names, commands }' }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'aliases:save' } },
  { name: 'preferences.load', domain: 'config', description: 'Load learned response/style/model preferences.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'preferences:load' } },
  { name: 'preferences.save', domain: 'config', description: 'Replace preferences (data/preferences.json).',
    params: [{ name: 'data', type: 'object', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'preferences:save' } },
  { name: 'personality.load', domain: 'config', description: 'Load Hannibal personality + relationship + mood.', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'personality:load' } },
  { name: 'personality.save', domain: 'config', description: 'Replace personality (data/personality.json).',
    params: [{ name: 'data', type: 'object', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'personality:save' } },
  { name: 'behavior.list', domain: 'config', description: 'Load the behavior log (command history).', params: [],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'behavior:list' } },
  { name: 'behavior.log', domain: 'config', description: 'Append a command to the behavior log (data/behavior-log.json).',
    params: [{ name: 'command', type: 'string', required: true }],
    side_effect: SIDE_EFFECT.WRITE, confirm: false, executor: EXECUTOR.MAIN, via: { channel: 'behavior:log' } },

  // ═══════════════════════ WORLD AWARENESS ═══════════════════════
  { name: 'world.read', domain: 'world',
    description: "What's happening with a world topic: opens the WorldMonitor view AND returns one spoken, filtered read. Topics: crypto, markets, news, a region (middle-east/europe/asia-pacific/africa/latin-america/us), energy, government, conflict, flights, weather.",
    params: [{ name: 'topic', type: 'string', required: true, desc: 'spoken topic or topic key; the Stage-2 router resolves it and declines unknowns' }],
    side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'world:read' },
    returns: '{ ok, topic, label, narration, worldRead:{ topic, headline, signals[], detail[], asOf, sourceView }, viewOpened, asOf, degraded, declined? }',
    note: 'Dual-dispatch (eyes+ears): opens the topic view (desktop app by default) + reads live numbers over Tailscale from the self-hosted WorldMonitor on GEX131 (+ Open-Meteo for weather). '
      + 'Read-only — never invents a figure; says plainly if a feed is unreachable or the topic is untracked. '
      + 'Lives in electron/services/world/ (source → world-read normalizer → router → world-narrator). Nothing downstream knows the source is WorldMonitor.' },
  { name: 'world.crypto', domain: 'world',
    description: "What's happening with crypto: opens the WorldMonitor crypto/finance view AND returns one spoken, filtered read (prices + mood + stablecoin peg health).",
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN,
    via: { channel: 'world:crypto' },
    returns: '{ ok, topic, narration, worldRead:{ topic, headline, signals[], detail[], asOf, sourceView }, viewOpened, asOf, degraded }',
    note: 'Dual-dispatch (eyes+ears): opens the finance view like any URL + reads live numbers over Tailscale from the self-hosted WorldMonitor on GEX131. '
      + 'Read-only — never invents a figure; says plainly if a feed is unreachable. Crypto topic is hard-coded in Stage 1; the topic router is Stage 2. '
      + 'Lives in electron/services/world/ (source → world-read normalizer → world-narrator). Nothing downstream knows the source is WorldMonitor.' },

  // ═══════════════════════ CLAUDE CODE SESSIONS ═══════════════════════
  { name: 'cc.getSessions', domain: 'agents',
    description: 'Snapshot of live Claude Code sessions tracked by the cc-ingest listener.',
    params: [], side_effect: SIDE_EFFECT.READ, executor: EXECUTOR.MAIN, via: { channel: 'cc:getSessions' },
    note: 'Populated by inbound n8n→cc-ingest events; this is a read of that in-memory state.' },
];

// ─────────────────────────── accessors ───────────────────────────
function getTool(name) { return TOOLS.find((t) => t.name === name) || null; }
function byDomain(domain) { return TOOLS.filter((t) => t.domain === domain); }
function bySideEffect(se) { return TOOLS.filter((t) => t.side_effect === se); }
function readTools() { return bySideEffect(SIDE_EFFECT.READ); }
function writeTools() { return bySideEffect(SIDE_EFFECT.WRITE); }
function isWrite(name) { const t = getTool(name); return !!t && t.side_effect === SIDE_EFFECT.WRITE; }
function toolNames() { return TOOLS.map((t) => t.name); }
// Tools the Planner is allowed to compose (planner_safe !== false).
// claude_only tools (computer.*) are never offered to the planner either.
function plannerTools() { return TOOLS.filter((t) => t.planner_safe !== false && !t.claude_only); }
// Whether Stage 4's gate must prompt before this tool runs.
function confirmRequired(name) { const t = getTool(name); return !!t && t.confirm === true; }

// Pretty-print the whole catalog (used by `node catalog.js` and Stage-1 verification).
function printCatalog() {
  const pad = (s, n) => String(s).padEnd(n);
  const groups = [...new Set(TOOLS.map((t) => t.domain))];
  const writes = writeTools();
  const confirmYes = writes.filter((t) => t.confirm === true).length;
  const confirmNo = writes.filter((t) => t.confirm === false).length;
  const unsafe = TOOLS.filter((t) => t.planner_safe === false);
  let out = `TOOL CATALOG — ${TOOLS.length} tools `
    + `(${readTools().length} read, ${writes.length} write)\n`
    + `  writes needing confirmation: ${confirmYes}  ·  housekeeping (no confirm): ${confirmNo}\n`
    + `  planner-safe: ${plannerTools().length}  ·  planner-EXCLUDED: ${unsafe.map((t) => t.name).join(', ') || 'none'}\n`
    + `  legend: [WRITE+C] = confirm before run · [WRITE  ] = housekeeping · [read ] = safe · ⚠ = not planner-composable\n`;
  for (const g of groups) {
    out += `\n── ${g.toUpperCase()} ──\n`;
    for (const t of byDomain(g)) {
      const flag = t.side_effect === SIDE_EFFECT.WRITE
        ? (t.confirm === true ? 'WRITE+C' : 'WRITE  ')
        : 'read   ';
      const mark = t.planner_safe === false ? ' ⚠' : '  ';
      const ps = t.params.map((p) => p.required ? p.name : `${p.name}?`).join(', ');
      out += ` [${flag}]${mark} ${pad(t.name, 26)} ${pad(t.executor, 18)} (${ps})\n`;
      out += `            ${t.description}\n`;
    }
  }
  return out;
}

// Honest record of what does NOT exist as a callable action (so nobody re-discovers it).
const NOTES = {
  supabase: 'No Supabase query action exists. "supabase" is only a Chrome bookmark (browser.bookmark). '
    + 'Nothing authenticates to or reads from a Supabase project.',
  n8n: 'n8n is inbound-only. electron/services/cc-ingest.js receives Claude Code session events pushed '
    + 'FROM n8n; Hannibal never calls out to an n8n workflow. cc.getSessions reads that received state.',
  executors_in_catalog: 'Tools run in electron-main (most), electron-renderer (memory.* + translate.text), '
    + 'or over ssh (gex131.metrics). There are zero n8n-executed tools.',
};

module.exports = {
  TOOLS, SIDE_EFFECT, EXECUTOR, NOTES,
  getTool, byDomain, bySideEffect, readTools, writeTools, isWrite, toolNames,
  plannerTools, confirmRequired, printCatalog,
};

// `node electron/services/agent/catalog.js` prints the catalog (no app needed).
if (require.main === module) { process.stdout.write(printCatalog()); }
