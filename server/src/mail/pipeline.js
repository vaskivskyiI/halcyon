// Hooks executed after new messages are stored: contact collection, rules, AI queueing, notifications.
import { get, all, run, tx, readAll, json, now } from '../db/index.js';
import { getSettings } from '../settings.js';
import { applyRules } from '../rules.js';
import { enqueue, queueMemory } from '../ai/queue.js';
import { resolve } from '../ai/router.js';
import { invalidateAll } from '../ai/memory.js';
import { collectAddresses } from '../contacts/service.js';
import { processIncomingIcs } from '../calendar/invites.js';
import { senderPreference } from '../ai/learning.js';
import { rarelyRead } from '../ai/habits.js';
import { spamMessages } from './actions.js';
import { notify } from '../util/events.js';
import { logger } from '../util/log.js';
import { noteCorrespondence } from '../ai/profiles.js';
import { markReplied } from '../ai/open-items.js';
import { autoReply, applyMuted } from './extras.js';
import { notifyUser } from '../notifications.js';
import { focusedOf } from './focused.js';
import { rawHeaderValue } from './parse.js';
import fs from 'node:fs/promises';

const log = logger('pipeline');
const NEVER_ANALYZE = ['\\Trash', '\\Junk', '\\Drafts'];
// Recent mail first: priority decays with age (0–100).
const analyzePriority = (date) => Math.max(10, Math.round(90 - ((Date.now() - date) / 864e5) * 2));
const pause = () => new Promise((r) => setImmediate(r));
// Many jobs at once go in transactions of a few hundred with requests answered in between: one commit per job made the
// backfill of a large mailbox hold the whole server for half a minute.
async function inBatches(items, fn, size = 500) {
  for (let i = 0; i < items.length; i += size) {
    tx(() => { for (const x of items.slice(i, i + size)) fn(x); });
    await pause();
  }
}

export async function afterIngest(account, folder, ids, { initial = false } = {}) {
  const settings = getSettings(account.user_id);
  const isInbox = folder.special_use === '\\Inbox';
  const isSent = folder.special_use === '\\Sent';
  const messages = ids.map((id) => get('SELECT id, date, from_addr, from_name, to_json, cc_json, subject, is_read, snippet, calendar_ics FROM messages WHERE id = ?', id)).filter(Boolean);

  // Who the user corresponds with: counted for contact profiles (built in the background, ai/profiles.js).
  for (const m of messages) noteCorrespondence(account.user_id, isSent ? [...json(m.to_json, []), ...json(m.cc_json, [])].map((a) => a.address) : isInbox ? [m.from_addr] : [], m.date);
  // Mail from the user (sent here, from the phone, webmail or another account): what it answers no longer waits.
  for (const m of messages) { try { markReplied(account.user_id, m.id); } catch (e) { log.warn(`replied ${m.id}: ${e.message}`); } }

  if (settings.mail.autoCollectContacts && isSent) {
    for (const m of messages) collectAddresses(account.user_id, [...json(m.to_json, []), ...json(m.cc_json, [])], m.date, true, account.id);
  } else if (isInbox) {
    for (const m of messages) collectAddresses(account.user_id, [{ address: m.from_addr, name: m.from_name }], m.date, false, account.id);
  }

  // Invitation replies / cancellations update the calendar whether or not AI is enabled.
  if (isInbox) {
    for (const m of messages) {
      if (m.calendar_ics) try { processIncomingIcs(account.user_id, m.id); } catch (e) { log.warn(`ics ${m.id}: ${e.message}`); }
    }
    applyRules(account.user_id, ids, 'ingest');
    // Senders the user marked as spam (their own decision, not an AI one) go straight to Junk.
    const spam = messages.filter((m) => senderPreference(account.user_id, m.from_addr).spam).map((m) => m.id);
    if (spam.length) spamMessages(account.user_id, spam).catch((e) => log.warn(`spam filing: ${e.message}`));
    // Conversations the user muted ("ignore"): new messages go to the archive, read. Not on the first sync.
    if (!initial) applyMuted(account.user_id, ids).catch((e) => log.warn(`muted: ${e.message}`));
    // Out of office: one automatic reply per sender (mail/extras.js decides who gets none).
    if (!initial) { try { autoReply(get('SELECT * FROM accounts WHERE id = ?', account.id), messages.filter((m) => !spam.includes(m.id))); } catch (e) { log.warn(`auto-reply: ${e.message}`); } }
  }

  const cutoff = Date.now() - settings.ai.analyzeDays * 864e5;
  // Sent mail is analysed too: it holds the user's own commitments and the other half of every conversation.
  const analyzeHere = isInbox || isSent || (settings.ai.analyzeFolders === 'all' && !NEVER_ANALYZE.includes(folder.special_use));
  for (const m of messages) {
    // Already analysed (analysis restored for mail that came back, or a copy in another folder): no new AI run.
    if (get('SELECT 1 AS x FROM ai_insights WHERE message_id = ?', m.id)) { /* keep it */ }
    else if (settings.ai.enabled && settings.ai.autoAnalyze && analyzeHere && m.date >= cutoff) enqueue(account.user_id, 'analyze', m.id, analyzePriority(m.date));
    else run("UPDATE messages SET ai_status = 'none' WHERE id = ? AND ai_status = 'pending'", m.id);
    // New mail is indexed for search by meaning before the backlog (priority 5), not after all pending analysis.
    if (folder.special_use !== '\\Trash' && folder.special_use !== '\\Junk') queueMemory(account.user_id, 'message', m.id, Math.max(5, analyzePriority(m.date)));
  }

  if (!initial && isInbox) {
    const unread = messages.filter((m) => !m.is_read);
    if (unread.length) {
      notify(account.user_id, 'mail:new', {
        accountId: account.id, folderId: folder.id, count: unread.length,
        messages: unread.slice(0, 5).map((m) => ({ id: m.id, from: m.from_name || m.from_addr, subject: m.subject, snippet: m.snippet?.slice(0, 120) })),
      });
      // On the user's devices (and the shared space's members'), as their notification settings allow.
      // Senders the user habitually leaves unread do not buzz (ai/habits.js).
      const loud = unread.filter((m) => !rarelyRead(account.user_id, m.from_addr));
      // "Mail in Focused" hears now of what is in Focused already; the rest once the AI has sorted it (ai/tasks.js).
      const focused = new Set(focusedOf(loud.map((m) => m.id)));
      const inFocus = loud.filter((m) => focused.has(m.id));
      const tell = (list, tag, modes) => { if (list.length) notifyUser(account.user_id, 'mail', { ...mailNotice(list, account.id, tag), modes }); };
      if (inFocus.length === loud.length) tell(loud, `mail-batch-${folder.id}`, ['all', 'focused']);
      else { tell(loud, `mail-batch-${folder.id}`, ['all']); tell(inFocus, `mail-focus-${folder.id}`, ['focused']); }
    }
  }
}

/** The notification of new mail: one email with its subject and start, or a count with the senders. */
export function mailNotice(list, accountId, batchTag) {
  const one = list.length === 1 ? list[0] : null;
  return one
    ? { title: one.from_name || one.from_addr, body: `${one.subject || '(no subject)'}${one.snippet ? `\n${one.snippet.slice(0, 120)}` : ''}`, url: `#/mail/unified/${one.id}`, tag: `mail-${one.id}`, accountId, about: { mail: [one.id] } }
    : { title: `${list.length} new emails`, body: list.slice(0, 4).map((m) => `${m.from_name || m.from_addr}: ${m.subject || ''}`).join('\n'), url: '#/mail/unified', tag: batchTag, accountId, about: { mail: list.map((m) => m.id) } };
}

/**
 * Catch-up: queue analysis for eligible messages that have neither an insight nor a job (mail that arrived
 * while AI was off, before a provider existed, or after the analysis window/folders were widened).
 * Messages whose job failed are left alone so a broken model is not retried forever.
 */
export async function backfillAnalysis(userId) {
  const s = getSettings(userId);
  if (!s.ai.enabled) return 0;
  let n = 0;
  if (s.ai.autoAnalyze) {
    const folderCond = s.ai.analyzeFolders === 'all' ? "COALESCE(f.special_use, '') NOT IN ('\\Trash', '\\Junk', '\\Drafts')" : "f.special_use IN ('\\Inbox', '\\Sent')";
    const rows = await readAll(`SELECT m.id, m.date FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE m.user_id = ? AND m.date >= ? AND ${folderCond}
        AND NOT EXISTS (SELECT 1 FROM ai_insights i WHERE i.message_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM ai_jobs j WHERE j.user_id = m.user_id AND j.type = 'analyze' AND j.ref_id = CAST(m.id AS TEXT) AND j.status != 'done')
      ORDER BY m.date DESC LIMIT 5000`, userId, Date.now() - s.ai.analyzeDays * 864e5);
    // The list is read in a worker: the user may have switched analysis off meanwhile.
    const cur = getSettings(userId).ai;
    if (cur.enabled && cur.autoAnalyze) {
      await inBatches(rows, (m) => enqueue(userId, 'analyze', m.id, analyzePriority(m.date), { force: true }));
      n += rows.length;
    }
  }
  if (s.ai.embeddings) n += await backfillMemory(userId);
  return n;
}

/**
 * Memory catch-up: items with no memory for the current embedding model (new, changed since indexing, or indexed
 * with a previous model) and no pending job. Changing the embedding model therefore re-indexes everything.
 */
async function backfillMemory(userId) {
  let model;
  try { const r = resolve(userId, 'embeddings'); model = `${r.row.type}:${r.model}`; } catch { return 0; }
  // Pending, failed, or done in the last 6 hours (done without anything to index — e.g. a summary of a conversation
  // whose mail is gone — would otherwise be queued again every 15 minutes).
  const recent = now() - 6 * 3600e3;
  const active = (type, ref) => `NOT EXISTS (SELECT 1 FROM ai_jobs j WHERE j.user_id = ? AND j.type = '${type}' AND j.ref_id = ${ref} AND (j.status IN ('queued', 'running', 'waiting', 'failed') OR (j.status = 'done' AND j.updated_at > ${recent})))`;
  const fresh = (kind, ref, changed = 'NULL') => `NOT EXISTS (SELECT 1 FROM memory x WHERE x.user_id = ? AND x.kind = '${kind}' AND x.ref_id = CAST(${ref} AS TEXT) AND x.model = ? AND (${changed} IS NULL OR x.created_at >= ${changed}))`;
  const lists = [
    ['message', () => readAll(`SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.user_id = ? AND COALESCE(f.special_use, '') NOT IN ('\\Trash', '\\Junk')
      AND ${fresh('message', 'm.id')} AND ${active('embed', 'CAST(m.id AS TEXT)')} ORDER BY m.date DESC LIMIT 20000`, userId, userId, model, userId)],
    ['thread', () => readAll(`SELECT t.thread_id AS id FROM thread_summaries t WHERE t.user_id = ? AND ${fresh('thread', 't.thread_id', 't.updated_at')}
      AND ${active('memory', "'thread:' || t.thread_id")} LIMIT 5000`, userId, userId, model, userId)],
    ['event', () => readAll(`SELECT e.id FROM events e JOIN calendars c ON c.id = e.calendar_id WHERE c.user_id = ? AND e.deleted = 0 AND ${fresh('event', 'e.id', 'e.updated_at')}
      AND ${active('memory', "'event:' || e.id")} ORDER BY e.start DESC LIMIT 5000`, userId, userId, model, userId)],
    ['contact', () => readAll(`SELECT c.id FROM contacts c WHERE c.user_id = ? AND c.deleted = 0 AND (c.auto_collected = 0 OR c.favorite = 1) AND ${fresh('contact', 'c.id', 'c.updated_at')}
      AND ${active('memory', "'contact:' || c.id")} LIMIT 5000`, userId, userId, model, userId)],
    ['fact', () => readAll(`SELECT f.id FROM facts f WHERE f.user_id = ? AND ${fresh('fact', 'f.id')} AND ${active('memory', "'fact:' || f.id")} LIMIT 5000`, userId, userId, model, userId)],
  ];
  let n = 0;
  for (const [kind, q] of lists) { const rows = await q(); await inBatches(rows, (r) => queueMemory(userId, kind, r.id)); n += rows.length; }
  return n;
}

/**
 * Removes memory whose source no longer exists (sync deletes rows directly). Returns the number of rows removed.
 * Goes through the table in id ranges so a large memory is not one long statement that holds the server.
 */
export async function purgeMemory() {
  const gone = [
    "kind = 'message' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = CAST(memory.ref_id AS INTEGER))",
    "kind = 'event' AND NOT EXISTS (SELECT 1 FROM events e WHERE e.id = CAST(memory.ref_id AS INTEGER) AND e.deleted = 0)",
    "kind = 'contact' AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = CAST(memory.ref_id AS INTEGER) AND c.deleted = 0)",
    "kind = 'fact' AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.id = CAST(memory.ref_id AS INTEGER))",
    "kind = 'thread' AND NOT EXISTS (SELECT 1 FROM thread_summaries t WHERE t.user_id = memory.user_id AND t.thread_id = memory.ref_id)",
  ].map((c) => `(${c})`).join(' OR ');
  const max = get('SELECT MAX(id) AS m FROM memory')?.m || 0;
  let n = 0;
  for (let from = 0; from < max; from += 4000) {
    n += run(`DELETE FROM memory WHERE id > ? AND id <= ? AND (${gone})`, from, from + 4000).changes;
    await pause();
  }
  if (n) invalidateAll();
  return n;
}

/**
 * List-Unsubscribe was never stored before (mailparser hides it under 'list'): fill it in once from the originals.
 * Only each file's header block is read, a few hundred messages at a time; progress survives a restart.
 */
export async function backfillUnsubscribe() {
  const key = 'unsub:v1';
  let from = Number(get('SELECT value FROM app_state WHERE key = ?', key)?.value ?? 0);
  if (from < 0) return 0;
  let n = 0;
  for (;;) {
    const rows = all('SELECT id, raw_path FROM messages WHERE id > ? AND list_unsubscribe IS NULL AND raw_path IS NOT NULL ORDER BY id LIMIT 300', from);
    if (!rows.length) break;
    const found = [];
    for (const r of rows) {
      let fh;
      try {
        fh = await fs.open(r.raw_path, 'r');
        const { buffer, bytesRead } = await fh.read(Buffer.alloc(65536), 0, 65536, 0);
        const v = rawHeaderValue(buffer.subarray(0, bytesRead), 'List-Unsubscribe');
        if (v) found.push([v, r.id]);
      } catch { /* original gone: nothing to fill in */ } finally { await fh?.close(); }
    }
    from = rows.at(-1).id;
    tx(() => { for (const [v, id] of found) run('UPDATE messages SET list_unsubscribe = ? WHERE id = ? AND list_unsubscribe IS NULL', v, id); });
    run('INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)', key, String(from));
    n += found.length;
    await pause();
  }
  run('INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)', key, '-1');
  return n;
}

export function inboxFolderIds(userId) {
  return all("SELECT f.id FROM folders f JOIN accounts a ON a.id = f.account_id WHERE a.user_id = ? AND f.special_use = '\\Inbox'", userId).map((r) => r.id);
}
