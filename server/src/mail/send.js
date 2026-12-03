// Composition (MIME build), outbox with undo-send & scheduled send, Sent-folder append, iMIP replies.
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { get, all, run, json, now } from '../db/index.js';
import { smtpTransport } from './connection.js';
import { queueOp } from './sync.js';
import { findSpecialFolder, setFlags, ensureFolder } from './actions.js';
import { afterIngest } from './pipeline.js';
import { readRaw, messageRow, recountFolder, deleteMessages, ingestMessage } from './store.js';
import { collectAddresses } from '../contacts/service.js';
import { linkifyHtml, mailText } from './sanitize.js';
import { notify } from '../util/events.js';
import { logger } from '../util/log.js';
import { crlf } from '../util/crlf.js';
import { parseRaw, attachmentAt } from './store.js';
import { attachmentName } from './parse.js';
import { readUpload, saveUpload } from './uploads.js';
import { textToHtml } from '../util/text.js';

const log = logger('send');
const fmtAddr = (a) => (a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address);
const normAddrs = (list) => (list || []).map((a) => (typeof a === 'string' ? { name: '', address: a.trim() } : a)).filter((a) => a.address);

/**
 * payload: { accountId, from?, to[], cc[], bcc[], subject, html, text, attachments:[{uploadId} | {filename, contentType, contentBase64} | {fromMessageId, index}],
 *            inReplyToId?, forwardOfId?, icalEvent?, requestReadReceipt?, priority? }
 */
export async function buildMime(account, p) {
  // From: the account's address or one of its aliases — nothing else, whatever the client sends.
  const allowed = [account.email, ...json(account.aliases_json, []).map((x) => x?.address || x)].filter(Boolean).map((x) => String(x).toLowerCase());
  const fromAddr = allowed.includes(String(p.from?.address || '').toLowerCase()) ? p.from.address : account.email;
  const fromName = p.from?.name ?? account.display_name ?? '';
  const headers = {};
  let inReplyTo, references;
  if (p.inReplyToId) {
    const orig = messageRow(p.inReplyToId);
    if (orig) {
      inReplyTo = `<${orig.message_id}>`;
      references = [...json(orig.references_json, []), orig.message_id].map((r) => `<${r}>`).join(' ');
    }
  }
  const attachments = [];
  for (const a of p.attachments || []) {
    if (a.fromMessageId != null) {
      const m = messageRow(a.fromMessageId);
      const raw = m && readRaw(m);
      if (!raw) continue;
      const att = (await attachmentAt(raw, a.index))?.att; // also a file of an attached email ("2.0")
      if (att) attachments.push({ filename: await attachmentName(att, Number(String(a.index).split('.').pop())), content: att.content, contentType: att.contentType, cid: att.cid });
    } else if (a.uploadId) {
      const u = readUpload(account.user_id, a.uploadId);
      if (!u) throw new Error(`The attachment “${a.filename || 'file'}” is no longer available — attach it again`);
      attachments.push({ filename: a.filename || u.meta.filename, content: u.content, contentType: a.contentType || u.meta.contentType });
    } else if (a.contentBase64) {
      attachments.push({ filename: a.filename, content: Buffer.from(a.contentBase64, 'base64'), contentType: a.contentType });
    }
  }
  if (p.requestReadReceipt) headers['Disposition-Notification-To'] = fromAddr;
  // Automatic replies say so, so other systems do not answer them in turn (RFC 3834).
  if (p.autoReply) { headers['Auto-Submitted'] = 'auto-replied'; headers['X-Auto-Response-Suppress'] = 'All'; }
  const mail = new MailComposer({
    from: fmtAddr({ name: fromName, address: fromAddr }),
    to: normAddrs(p.to).map(fmtAddr), cc: normAddrs(p.cc).map(fmtAddr), bcc: normAddrs(p.bcc).map(fmtAddr),
    // format 'text': a plain-text message (no HTML part); otherwise HTML with addresses as links and a text part.
    subject: p.subject || '', html: p.format === 'text' || !p.html ? undefined : linkifyHtml(p.html), text: p.text || (p.html ? mailText(p.html) : ''),
    inReplyTo, references, attachments, headers, priority: p.priority || 'normal',
    icalEvent: p.icalEvent ? { method: p.icalEvent.method, content: p.icalEvent.content } : undefined,
    messageId: p.messageId || `<${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}@${fromAddr.split('@')[1] || 'halcyon.local'}>`,
  });
  return new Promise((resolve, reject) => mail.compile().build((err, msg) => (err ? reject(err) : resolve(crlf(msg)))));
}

export function queueSend(userId, payload, { delayMs = 0, sendAt = null } = {}) {
  const account = get('SELECT * FROM accounts WHERE id = ? AND user_id = ?', payload.accountId, userId);
  if (!account) throw new Error('Account not found');
  if (account.kind === 'archive') throw new Error('An archive cannot send mail — choose a mail account');
  if (account.mail === 0) throw new Error(`${account.email} is used for calendar / contacts only — choose a mail account`);
  if (!normAddrs(payload.to).length && !normAddrs(payload.cc).length && !normAddrs(payload.bcc).length) throw new Error('Add at least one recipient');
  // A second click on Send (or a retried request) must not send the message twice: the same compose session (sendKey),
  // or the very same message within a minute, returns the message already queued.
  const body = JSON.stringify(payload);
  const dup = payload.sendKey
    ? get("SELECT id, send_at FROM outbox WHERE user_id = ? AND json_extract(payload_json, '$.sendKey') = ? AND created_at > ?", userId, String(payload.sendKey), now() - 86400e3)
    : get('SELECT id, send_at FROM outbox WHERE user_id = ? AND account_id = ? AND payload_json = ? AND created_at > ?', userId, account.id, body, now() - 60e3);
  if (dup) return { id: dup.id, sendAt: dup.send_at, duplicate: true };
  const when = sendAt || now() + delayMs;
  const r = run('INSERT INTO outbox (user_id, account_id, payload_json, send_at, created_at) VALUES (?, ?, ?, ?, ?)',
    userId, account.id, body, when, now());
  if (payload.draftId) deleteDraft(userId, payload.draftId);
  notify(userId, 'outbox:changed', {});
  // Deliver as soon as the undo window closes rather than on the next scheduler tick.
  if (when - now() < 3600e3) setTimeout(() => processOutbox().catch((e) => log.warn(`outbox: ${e.message}`)), Math.max(0, when - now()) + 25).unref();
  return { id: r.lastInsertRowid, sendAt: when };
}

// ---- drafts: kept in Halcyon (autosave) and, when the user saves, as one copy in the account's IMAP Drafts folder.

export function saveDraft(userId, b) {
  const payload = JSON.stringify({ ...b, quoteHtml: undefined, serverMessageId: undefined });
  const replyTo = Number(b.inReplyToId) || null;
  // A draft from the Drafts folder (written in another mail app) edited here: it becomes this Halcyon draft, and its
  // server copy is replaced when this one is saved there (or removed when it is sent).
  const adopt = !b.id && b.serverMessageId && get(`SELECT m.id, m.account_id, m.message_id FROM messages m JOIN folders f ON f.id = m.folder_id
    WHERE m.id = ? AND m.user_id = ? AND f.special_use = '\\Drafts'`, b.serverMessageId, userId);
  if (adopt) {
    const msgid = `<${adopt.message_id}>`;
    const had = get('SELECT id FROM drafts WHERE user_id = ? AND server_msgid = ?', userId, msgid);
    if (had) b = { ...b, id: had.id };
    else {
      const t = now();
      const r = run('INSERT INTO drafts (user_id, account_id, payload_json, in_reply_to, updated_at, server_msgid, server_saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        userId, b.accountId || adopt.account_id, payload, replyTo, t, msgid, t - 1);
      return { id: Number(r.lastInsertRowid) };
    }
  }
  if (b.id && get('SELECT id FROM drafts WHERE id = ? AND user_id = ?', b.id, userId)) {
    run('UPDATE drafts SET account_id = ?, payload_json = ?, in_reply_to = ?, updated_at = ? WHERE id = ?', b.accountId || null, payload, replyTo, now(), b.id);
    return { id: Number(b.id) };
  }
  // Sent meanwhile: an autosave that was on its way when Send was pressed must not bring the draft back.
  if (b.id && get("SELECT 1 AS x FROM outbox WHERE user_id = ? AND json_extract(payload_json, '$.draftId') = ?", userId, Number(b.id))) return { id: null, sent: true };
  const r = run('INSERT INTO drafts (user_id, account_id, payload_json, in_reply_to, updated_at) VALUES (?, ?, ?, ?, ?)', userId, b.accountId || null, payload, replyTo, now());
  return { id: Number(r.lastInsertRowid) };
}

/**
 * A draft in the Drafts folder as composer content (body with its inline images, attachments), to edit it here.
 * Only there: mail apps move discarded versions of drafts (still flagged \Draft) to Trash, and those are not drafts.
 */
export async function draftFromMessage(userId, msgId) {
  const m = get(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.id = ? AND m.user_id = ? AND f.special_use = '\\Drafts'`, msgId, userId);
  if (!m) return null;
  const had = get('SELECT * FROM drafts WHERE user_id = ? AND server_msgid = ?', userId, `<${m.message_id}>`);
  if (had) return { ...json(had.payload_json, {}), draftId: had.id, accountId: had.account_id, onServer: true };
  const raw = readRaw(m);
  const parsed = raw ? await parseRaw(raw) : null;
  let html = parsed?.html || (parsed?.text || m.body_text ? textToHtml(parsed?.text || m.body_text) : m.body_html || '');
  const attachments = [];
  for (const a of parsed?.attachments || []) {
    const cid = a.cid && html.includes(`cid:${a.cid}`);
    if (cid) html = html.split(`cid:${a.cid}`).join(`data:${a.contentType};base64,${a.content.toString('base64')}`);
    else attachments.push(saveUpload(userId, { filename: a.filename || 'attachment', contentType: a.contentType, content: a.content }));
  }
  const parent = m.in_reply_to && get('SELECT id FROM messages WHERE user_id = ? AND message_id = ? ORDER BY date LIMIT 1', userId, m.in_reply_to);
  return { accountId: m.account_id, from: { name: m.from_name, address: m.from_addr }, to: json(m.to_json, []), cc: json(m.cc_json, []), bcc: json(m.bcc_json, []),
    subject: m.subject || '', html, attachments, inReplyToId: parent?.id || null, serverMessageId: m.id, onServer: true };
}

// Removes the server copy of a draft. Only the message with this draft's own Message-ID (generated by Halcyon) in the
// Drafts folder is affected, so no other mail can be touched.
function dropServerCopy(userId, d) {
  const account = d?.server_msgid && get('SELECT * FROM accounts WHERE id = ? AND user_id = ?', d.account_id, userId);
  const folder = account && mailFolder(account.id, '\\Drafts');
  if (!folder) return;
  queueOp(account.id, 'deleteByMessageId', { folder: folder.path, messageId: d.server_msgid });
  const local = all('SELECT id FROM messages WHERE folder_id = ? AND message_id = ?', folder.id, d.server_msgid.replace(/^<|>$/g, '')).map((r) => r.id);
  if (local.length) { deleteMessages(local); recountFolder(folder.id); }
}

/** Stores the draft in the IMAP Drafts folder, replacing its previous copy there. */
export async function saveDraftToServer(userId, id) {
  const d = get('SELECT * FROM drafts WHERE id = ? AND user_id = ?', id, userId);
  const p = d && json(d.payload_json, {});
  const account = p && get('SELECT * FROM accounts WHERE id = ? AND user_id = ?', p.accountId || d.account_id, userId);
  if (!account) throw new Error('The draft needs a sending account');
  const folder = mailFolder(account.id, '\\Drafts') || ensureFolder(account.id, '\\Drafts', 'Drafts');
  const raw = await buildMime(account, p);
  const msgid = (raw.toString('utf8', 0, 8192).match(/^Message-ID:\s*(<[^>\r\n]+>)/mi) || [])[1] || null;
  // New copy first, then the previous one is removed: if storing fails, the server keeps the older version.
  queueOp(account.id, 'append', { folder: folder.path, raw: raw.toString('base64'), flags: ['\\Draft', '\\Seen'], kind: 'draft' });
  dropServerCopy(userId, { ...d, account_id: account.id });
  run('UPDATE drafts SET server_msgid = ?, account_id = ?, server_saved_at = ? WHERE id = ?', msgid, account.id, d.updated_at, d.id);
  return { ok: true, folder: folder.name };
}

/** Drafts are kept on the server too (other mail clients see them): each changed draft is stored there once it has
 *  not been edited for half a minute. Called by the scheduler. */
export async function syncDraftsToServer() {
  const due = all(`SELECT id, user_id FROM drafts WHERE account_id IS NOT NULL AND updated_at > COALESCE(server_saved_at, 0) AND updated_at < ?`, now() - 30e3);
  for (const d of due) {
    try { await saveDraftToServer(d.user_id, d.id); } catch (e) {
      log.warn(`draft ${d.id} to server: ${e.message}`);
      run('UPDATE drafts SET server_saved_at = updated_at WHERE id = ?', d.id); // not retried until edited again
    }
  }
}

export function deleteDraft(userId, id) {
  const d = get('SELECT * FROM drafts WHERE id = ? AND user_id = ?', id, userId);
  if (!d) return;
  dropServerCopy(userId, d);
  run('DELETE FROM drafts WHERE id = ?', d.id);
}

export function cancelSend(userId, id) {
  const row = get("SELECT * FROM outbox WHERE id = ? AND user_id = ? AND status IN ('queued', 'failed')", id, userId);
  if (!row) return null;
  run('DELETE FROM outbox WHERE id = ?', id);
  notify(userId, 'outbox:changed', {});
  return json(row.payload_json);
}

/**
 * Sends one outbox message over SMTP. Only the sending itself can fail here: what follows a successful send
 * (afterDelivery) must never make it look unsent — that would send it again.
 */
export async function deliver(row) {
  const account = get('SELECT * FROM accounts WHERE id = ?', row.account_id);
  if (!account) throw new Error('The sending account was removed');
  const p = json(row.payload_json);
  // One Message-ID per message, kept across retries: if a retry follows an unclear failure (the server took it but
  // the connection broke), the recipient's mail system recognises the same email.
  if (!p.messageId) {
    p.messageId = `<${row.id}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}@${String(account.email).split('@')[1] || 'halcyon.local'}>`;
    run('UPDATE outbox SET payload_json = ? WHERE id = ?', JSON.stringify(p), row.id);
  }
  const raw = await buildMime(account, p);
  const transport = await smtpTransport(account);
  const envelope = {
    from: account.email,
    to: [...normAddrs(p.to), ...normAddrs(p.cc), ...normAddrs(p.bcc)].map((a) => a.address),
  };
  let info;
  try {
    info = await transport.sendMail({ envelope, raw });
  } finally { transport.close(); }
  return { account, p, raw, rejected: (info?.rejected || []).map(String) };
}

/** After a successful send: flags on the original, the Sent copy (here and on the server), contacts. */
export async function afterDelivery(row, { account, p, raw }) {
  // The original shows as replied / forwarded at once; storing the sent copy below can take a moment.
  if (p.inReplyToId) setFlags(row.user_id, [p.inReplyToId], { answered: true });
  if (p.forwardOfId) setFlags(row.user_id, [p.forwardOfId], { forwarded: true });
  notify(row.user_id, 'mail:sent', { outboxId: row.id, inReplyToId: p.inReplyToId || null });
  // Gmail and Microsoft store sent copies automatically.
  const autoSaves = /gmail\.com|googlemail\.com|office365\.com|outlook\.com/i.test(account.smtp_host || '');
  const sent = sentFolder(account.id) || (autoSaves ? null : ensureFolder(account.id, '\\Sent', 'Sent'));
  // Show the sent message right away (in Sent and in its conversation). It is a local copy until the server's copy is
  // synced and matched by Message-ID; until then it is never cleaned up, and the user can see it is not on the server.
  let localId = null;
  if (sent) {
    try {
      const r = await ingestMessage({ account, folder: sent, uid: null, flags: ['\\Seen'], raw });
      localId = r.id;
      run('UPDATE messages SET local_copy = 1 WHERE id = ? AND uid IS NULL', r.id);
      if (r.isNew) { recountFolder(sent.id); await afterIngest(account, sent, [r.id]); notify(row.user_id, 'mail:changed', { ids: [r.id] }); }
    } catch (e) { log.warn(`local sent copy: ${e.message}`); }
  }
  if (sent && !autoSaves) queueOp(account.id, 'append', { folder: sent.path, raw: raw.toString('base64'), flags: ['\\Seen'], localId, kind: 'sent' });
  collectAddresses(row.user_id, [...normAddrs(p.to), ...normAddrs(p.cc)], now(), true, row.account_id);
}

// Sent folder: special-use flag, else the usual names (servers without SPECIAL-USE, localised names).
// Matched against the folder's own name (last path part), so "INBOX.Sent" and "Sent" both match "Sent".
const FOLDER_NAMES = {
  '\\Sent': ['Sent', 'Sent Items', 'Sent Messages', 'Sent Mail', 'Poslano', 'Poslani elementi', 'Poslana pošta', 'Poslani', 'Gesendet',
    'Gesendete Elemente', 'Gesendete Objekte', 'Elementos enviados', 'Enviados', 'Éléments envoyés', 'Envoyés', 'Posta inviata',
    'Inviati', 'Verzonden items', 'Verzonden', 'Skickat', 'Wysłane', 'Odeslaná pošta', 'Elküldött elemek'],
  '\\Drafts': ['Drafts', 'Draft', 'Osnutki', 'Entwürfe', 'Borradores', 'Brouillons', 'Bozze', 'Concepten', 'Utkast', 'Kopie robocze', 'Koncepty', 'Piszkozatok'],
};
/** The account's Sent / Drafts folder: special-use flag, else a usual (localised) name; null when there is none. */
export function mailFolder(accountId, special) {
  return findSpecialFolder(accountId, special) || (FOLDER_NAMES[special] || []).map((n) => findSpecialFolder(accountId, null, n)).find(Boolean) || null;
}
const sentFolder = (accountId) => mailFolder(accountId, '\\Sent');

/** Last SMTP result per account (shown in Settings → Accounts). */
export const smtpStatus = new Map();

let busy = false, busySince = 0, again = false;
export async function processOutbox() {
  // One run at a time; a run stuck for 20 minutes (a hung connection) does not block the outbox for ever. A message
  // queued meanwhile is sent by another run right after this one, not on the next scheduler tick.
  if (busy && now() - busySince < 20 * 60e3) { again = true; return; }
  busy = true; busySince = now();
  try {
    // Interrupted while sending (server restarted): not resent automatically (it may have gone out) — the user decides.
    // (Only one run at a time, so a row still marked 'sending' here was left by a previous server process.)
    run("UPDATE outbox SET status = 'failed', error = ? WHERE status = 'sending'",
      'Sending was interrupted (server restart); it is not known whether the message went out. Check Sent, then send again or save as draft.');
    const due = all("SELECT * FROM outbox WHERE status = 'queued' AND send_at <= ? AND attempts < 5 ORDER BY send_at LIMIT 20", now());
    for (const row of due) {
      run("UPDATE outbox SET status = 'sending' WHERE id = ?", row.id);
      let sent;
      try {
        sent = await deliver(row);
      } catch (e) {
        log.warn(`send failed (${row.id}): ${e.message}`);
        smtpStatus.set(row.account_id, { ok: false, at: now(), error: e.message });
        // Refused for good (5xx: bad address, rejected content, not allowed to send as this address): no point retrying.
        const permanent = e.responseCode >= 500 && e.responseCode < 600;
        const attempts = permanent ? 5 : row.attempts + 1;
        run("UPDATE outbox SET status = ?, attempts = ?, error = ?, send_at = ? WHERE id = ?",
          attempts >= 5 ? 'failed' : 'queued', attempts, e.message, now() + [10, 30, 60, 120, 120][Math.min(attempts, 5) - 1] * 1000, row.id);
        notify(row.user_id, 'mail:sendError', { outboxId: row.id, error: e.message });
        notify(row.user_id, 'outbox:changed', {});
        continue;
      }
      // Sent: recorded at once, before anything else can go wrong.
      smtpStatus.set(row.account_id, { ok: true, at: now() });
      const partial = sent.rejected.length ? `Sent, but not accepted for: ${sent.rejected.join(', ')}` : null;
      run("UPDATE outbox SET status = 'sent', sent_at = ?, error = ? WHERE id = ?", now(), partial, row.id);
      if (partial) notify(row.user_id, 'mail:sendError', { outboxId: row.id, error: partial });
      try { await afterDelivery(row, sent); } catch (e) { log.warn(`after sending ${row.id}: ${e.message}`); }
      notify(row.user_id, 'outbox:changed', {});
    }
    // Keep sent outbox entries for a day for the UI, then clear.
    run("DELETE FROM outbox WHERE status = 'sent' AND sent_at < ?", now() - 864e5);
  } finally {
    busy = false;
    if (again) { again = false; setImmediate(() => processOutbox().catch((e) => log.warn(`outbox: ${e.message}`))); }
  }
}
