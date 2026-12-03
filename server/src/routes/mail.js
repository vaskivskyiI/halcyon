import { tasksLinkedTo } from '../calendar/task-links.js';
import { db, get, all, run, json, now, update, tx } from '../db/index.js';
import { requireUser } from '../auth.js';
import { ids, httpError } from './util.js';
import { serializeMessage, readRaw, parseRaw, messageRow, senderOf, inviteText, icsOf, tnefOf, attachmentAt, attachedEmail } from '../mail/store.js';
import { addrList, attachmentName, isEmailAttachment } from '../mail/parse.js';
import { isTnef, readTnef } from '../mail/tnef.js';
import { sanitizeEmailHtml, htmlToText } from '../mail/sanitize.js';
import * as actions from '../mail/actions.js';
import { queueSend, cancelSend, buildMime, saveDraft, saveDraftToServer, deleteDraft, draftFromMessage } from '../mail/send.js';
import { queueOp, syncManager } from '../mail/sync.js';
import { serializeInsight, scheduleBriefRefresh, refreshSettled } from '../ai/tasks.js';
import { hybridSearch, parseQuery, buildWhere, embedQuery, messageHits, goodHits, hasOperators } from '../search.js';
import { invitationFor } from '../calendar/invites.js';
import { getSettings } from '../settings.js';
import { userAccounts } from '../accounts.js';
import { runRule } from '../rules.js';
import { contactByEmail } from '../contacts/service.js';
import { notify, bus } from '../util/events.js';
import { scope, reqSpace, inIds } from '../spaces.js';
import { sharedOf, mergedOf } from '../shared.js';
import { recordFeedback, correctInsight, similarRecent } from '../ai/learning.js';
import { enqueue } from '../ai/queue.js';
import { checkLinks } from '../mail/links.js';
import { FOCUSED, setFocusOverride, placementOf } from '../mail/focused.js';
import { countSenderAction } from '../ai/sender-history.js';
import { unsubscribePlan, unsubscribeTargets, subscriptionKey } from '../mail/lists.js';
import { saveUpload, readUpload } from '../mail/uploads.js';
import * as X from '../mail/extras.js';
import { listCategories, saveCategory, categoryById, setTag, viewSql } from '../ai/custom.js';
import { CATEGORIES } from '../ai/prompts.js';
import { Readable } from 'node:stream';
import { zipStream } from '../util/zip.js';
import { openReplySql, openActionSql, suggestedActionSql, openChecker, supersededSql, waitingSql, NOISE as OPEN_NOISE, ownAddresses, repeatsOf } from '../ai/open-items.js';

const LIST_COLS = `m.id, m.account_id, m.folder_id, m.uid, m.message_id, m.thread_id, m.subject, m.from_name, m.from_addr, m.to_json, m.cc_json, m.bcc_json, m.reply_to_json,
  m.date, m.snippet, m.has_attachments, m.is_read, m.is_flagged, m.is_answered, m.is_forwarded, m.is_draft, m.local_copy, m.sender_json, m.snoozed_until, m.labels_json, m.ai_status, m.calendar_ics,
  i.summary AS ai_summary, i.category AS ai_category, i.priority AS ai_priority, i.needs_reply AS ai_needs_reply, i.is_phishing AS ai_phishing, i.draft_reply IS NOT NULL AS ai_has_draft,
  i.topic AS ai_topic, i.expires_at AS ai_expires_at, i.needs_reply_user AS ai_needs_reply_user, i.action_user AS ai_action_user, i.needs_action AS ai_needs_action, i.action_summary AS ai_action_summary, i.dismissed_at AS ai_dismissed,
  EXISTS (SELECT 1 FROM drafts dr JOIN messages dm ON dm.id = dr.in_reply_to WHERE dr.user_id = m.user_id AND dm.thread_id = m.thread_id) AS has_user_draft,
  (SELECT special_use FROM folders WHERE id = m.folder_id) AS folder_special,
  CASE WHEN i.needs_reply = 1 AND i.needs_reply_user IS NULL THEN ${supersededSql('reply')} ELSE 0 END AS ai_superseded_reply,
  CASE WHEN i.needs_action = 1 THEN ${supersededSql('action')} ELSE 0 END AS ai_superseded_action,
  (SELECT group_concat(category_id) FROM message_tags WHERE message_id = m.id AND source IN ('ai', 'user')) AS my_tags,
  EXISTS (SELECT 1 FROM pinned_threads pt WHERE pt.user_id = m.user_id AND pt.thread_key = COALESCE(m.thread_id, 'm:' || m.id)) AS is_pinned,
  EXISTS (SELECT 1 FROM thread_notes tn WHERE tn.user_id = m.user_id AND tn.thread_key = COALESCE(m.thread_id, 'm:' || m.id) AND tn.note != '') AS has_note`;

// Message list orders (t = table prefix: 'm.' or '' inside the threaded CTE).
const SORTS = {
  date: (t) => `${t}date`,
  from: (t) => `lower(COALESCE(NULLIF(${t}from_name, ''), ${t}from_addr))`,
  subject: (t) => `lower(ltrim(${t}subject, ' '))`,
  size: (t) => `${t}size`,
  unread: (t) => `${t}is_read`,
  flagged: (t) => `${t}is_flagged`,
};

// open: openChecker(userId) — "reply needed" / "action" only while still open (same rules as the views).
function listItem(r, open) {
  return serializeMessage(r, {
    ai: r.ai_summary != null || r.ai_category != null ? { summary: r.ai_summary, category: r.ai_category, priority: r.ai_priority, needsReply: open ? open(r).reply : !!r.ai_needs_reply, isPhishing: !!r.ai_phishing, hasDraft: !!r.ai_has_draft,
      topic: r.ai_topic || null, expired: !!(r.ai_expires_at && r.ai_expires_at < Date.now()),
      needsAction: open ? open(r).action : !!r.ai_needs_action && !r.ai_dismissed, actionSummary: r.ai_action_summary || null } : null,
    hasDraft: !!r.has_user_draft, myCategories: r.my_tags ? String(r.my_tags).split(',').map(Number) : [], pinned: !!r.is_pinned, hasNote: !!r.has_note,
    threadCount: r.thread_count || 1, threadUnread: r.thread_unread || 0, folder: { id: r.folder_id, specialUse: r.folder_special },
  });
}

// Search in conversation view: each conversation once, at its best match (rows come in rank order), counted over the
// whole conversation; skip: conversations already shown (the keyword results, when these are the matches by meaning).
function oneByThread(uid, rows, sc, skip = new Set()) {
  const seen = new Set(skip);
  const out = rows.filter((r) => !r.thread_id || (!seen.has(r.thread_id) && seen.add(r.thread_id)));
  const threads = [...new Set(out.map((r) => r.thread_id).filter(Boolean))];
  if (!threads.length) return out;
  const stats = new Map(all(`SELECT thread_id AS t, COUNT(*) AS n, SUM(1 - is_read) AS u FROM messages m WHERE user_id = ? AND ${inIds('m.account_id', sc?.accountIds)}
    AND thread_id IN (${threads.map(() => '?').join(',')}) GROUP BY thread_id`, uid, ...threads).map((x) => [x.t, x]));
  return out.map((r) => ({ ...r, thread_count: stats.get(r.thread_id)?.n || 1, thread_unread: stats.get(r.thread_id)?.u || 0 }));
}

// The same email can be stored more than once: in a mailbox and in an archive imported from it (PST, mbox), or in two
// folders (Gmail's All Mail and Inbox). Search shows it once: the mailbox's copy over an archive's (also when the
// mailbox's is on another page), else the best-ranked one. A copy only in Trash or Junk does not hide the archive's.
function oneCopy(uid, rows, sc) {
  const archives = new Set(all("SELECT id FROM accounts WHERE user_id = ? AND kind = 'archive'", uid).map((a) => a.id));
  const ids = [...new Set(rows.filter((r) => r.message_id && archives.has(r.account_id)).map((r) => r.message_id))];
  const live = new Set(ids.length ? all(`SELECT DISTINCT m.message_id FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.user_id = ?
    AND COALESCE(a.kind, 'mail') != 'archive' AND ${inIds('m.account_id', sc?.accountIds)} AND m.message_id IN (${ids.map(() => '?').join(',')})
    AND m.folder_id NOT IN (SELECT id FROM folders WHERE special_use IN ('\\Trash', '\\Junk'))`, uid, ...ids).map((x) => x.message_id) : []);
  const seen = new Set();
  return rows.filter((r) => {
    if (!r.message_id) return true;
    if (seen.has(r.message_id) || (archives.has(r.account_id) && live.has(r.message_id))) return false;
    seen.add(r.message_id);
    return true;
  });
}

function scopeFor(userId, q, sc) {
  const where = ['m.user_id = ?', inIds('m.account_id', sc?.accountIds)], params = [userId];
  const view = q.view || 'unified';
  const virtual = view === 'folder' && q.folderId ? get('SELECT account_id, special_use FROM folders WHERE id = ?', Number(q.folderId)) : null;
  // A server's "Flagged" folder (special-use \Flagged, e.g. Dovecot's virtual one) is not synced (sync.js): opening it
  // shows that account's flagged mail as Halcyon knows it, so a message flagged here is there at once.
  if (virtual?.special_use === '\\Flagged') {
    where.push("m.account_id = ? AND m.is_flagged = 1 AND m.folder_id NOT IN (SELECT id FROM folders WHERE special_use IN ('\\Trash','\\Junk'))"); params.push(virtual.account_id);
  } else if (view === 'folder' && q.folderId) { where.push('m.folder_id = ?'); params.push(Number(q.folderId)); }
  else if (view === 'unified') where.push("m.folder_id IN (SELECT f.id FROM folders f WHERE f.special_use = '\\Inbox')");
  else if (view === 'flagged') where.push("m.is_flagged = 1 AND m.folder_id NOT IN (SELECT id FROM folders WHERE special_use IN ('\\Trash','\\Junk'))");
  else if (view === 'snoozed') where.push('m.snoozed_until IS NOT NULL');
  else if (view === 'waiting') where.push(waitingSql(userId));
  // Open items: one definition for lists, counts, search and the brief (ai/open-items.js).
  else if (view === 'needsreply') where.push(`${openReplySql(userId)} AND m.folder_id IN (SELECT id FROM folders WHERE special_use = '\\Inbox')`);
  else if (view === 'needsaction') where.push(`${openActionSql(userId)} AND m.folder_id IN (SELECT id FROM folders WHERE special_use = '\\Inbox')`);
  else if (view === 'suggested') where.push(`${suggestedActionSql(userId)} AND m.folder_id IN (SELECT id FROM folders WHERE special_use = '\\Inbox')`);
  else if (view === 'important') where.push(`i.priority >= 70 AND i.dismissed_at IS NULL AND COALESCE(i.category, '') NOT IN ${OPEN_NOISE} AND m.date >= ${Date.now() - 30 * 864e5} AND m.folder_id IN (SELECT id FROM folders WHERE special_use = '\\Inbox')`);
  else if (view === 'topic' && q.topic) { where.push('lower(i.topic) = lower(?)'); params.push(String(q.topic)); }
  else if (view === 'category' && q.category) { where.push("i.category = ? AND m.folder_id NOT IN (SELECT id FROM folders WHERE special_use IN ('\\Trash','\\Junk'))"); params.push(String(q.category)); }
  else if (view === 'mycat' && q.customId) { const c = categoryById(userId, Number(q.customId)); where.push(c ? viewSql(userId, c) : '0'); }
  else if (view === 'label' && q.labelId) { where.push('EXISTS (SELECT 1 FROM json_each(m.labels_json) j WHERE j.value = ?)'); params.push(Number(q.labelId)); }
  else if (['sent', 'drafts', 'archive', 'trash', 'junk'].includes(view)) {
    const special = { sent: '\\Sent', drafts: '\\Drafts', archive: '\\Archive', trash: '\\Trash', junk: '\\Junk' }[view];
    where.push('m.folder_id IN (SELECT id FROM folders WHERE special_use = ?)'); params.push(special);
  }
  if (q.accountId) { where.push('m.account_id = ?'); params.push(Number(q.accountId)); }
  if (view !== 'snoozed') where.push('m.snoozed_until IS NULL');
  switch (q.filter) {
    case 'unread': where.push('m.is_read = 0'); break;
    case 'flagged': where.push('m.is_flagged = 1'); break;
    case 'attachments': where.push('m.has_attachments = 1'); break;
    case 'focused': where.push(FOCUSED()); break;
    case 'other': where.push(`NOT COALESCE(${FOCUSED()}, 0)`); break;
    default: break;
  }
  // "Unread" also combines with a tab (Focused + unread), not only as a filter of its own.
  if (q.unread === '1' && q.filter !== 'unread') where.push('m.is_read = 0');
  if (q.category && view !== 'category') { where.push('i.category = ?'); params.push(q.category); }
  // Pinned conversations only (shown above the list), or the list without them (they are not shown twice).
  const pinned = "EXISTS (SELECT 1 FROM pinned_threads pt WHERE pt.user_id = m.user_id AND pt.thread_key = COALESCE(m.thread_id, 'm:' || m.id))";
  if (q.pinned === '1') where.push(pinned); else if (q.pinned === '0') where.push(`NOT ${pinned}`);
  return { where, params };
}

export default async function mailRoutes(app) {
  app.addHook('preHandler', requireUser);

  // ---- folders
  const aiViewsCache = new Map();
  const dropViews = (e) => { if (['mail:changed', 'mail:new', 'folder:synced', 'folders:changed', 'mail:unsnoozed'].includes(e.type)) for (const k of aiViewsCache.keys()) if (k.startsWith(`${e.userId}|`)) aiViewsCache.delete(k); };
  bus.on('user-event', dropViews);
  app.addHook('onClose', async () => bus.off('user-event', dropViews));
  function folderList(uid, sc) {
    const accounts = userAccounts(uid).filter((a) => a.mail !== 0 && (!sc || sc.accountIds.includes(a.id)));
    const acc = inIds('m.account_id', sc?.accountIds);
    const out = accounts.map((a) => ({
      accountId: a.id, kind: a.kind || 'mail', email: a.email, name: a.name || a.email, color: a.color, syncState: a.sync_state, syncError: a.sync_error,
      folders: all('SELECT id, path, name, delimiter, special_use AS specialUse, parent_path AS parentPath, total, unread, sync_enabled AS syncEnabled FROM folders WHERE account_id = ? ORDER BY path', a.id),
    }));
    // Each count uses the same filter as its list and counts conversations (as the list shows them):
    // unread ones for mailboxes, all open ones for the AI views and the snoozed list.
    const threaded = getSettings(uid).ui.conversationView;
    const countView = (view, unreadOnly) => {
      const { where, params } = scopeFor(uid, { view }, sc);
      if (unreadOnly) where.push('m.is_read = 0');
      return get(`SELECT COUNT(${threaded ? 'DISTINCT m.thread_id' : '*'}) AS n FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id WHERE ${where.join(' AND ')}`, ...params).n;
    };
    // Unread conversations in some folders, through idx_messages_folder_unread (index only, no row reads).
    const unreadIn = (ids) => (ids.length ? get(`SELECT COUNT(${threaded ? 'DISTINCT thread_id' : '*'}) AS n FROM messages
      WHERE folder_id IN (${ids.map(() => '?').join(',')}) AND is_read = 0 AND snoozed_until IS NULL`, ...ids).n : 0);
    const counts = {
      unified: unreadIn(out.flatMap((a) => a.folders.filter((f) => f.specialUse === '\\Inbox').map((f) => f.id))), needsreply: countView('needsreply'), needsaction: countView('needsaction'), suggested: countView('suggested'), snoozed: countView('snoozed'), waiting: countView('waiting'),
      scheduled: get(`SELECT COUNT(*) AS n FROM outbox WHERE user_id = ? AND ${inIds('account_id', sc?.accountIds)} AND status IN ('queued','failed')`, uid).n,
      // Messages that could not be sent (or are retrying after an error): the Outbox count turns red.
      outboxFailed: get(`SELECT COUNT(*) AS n FROM outbox WHERE user_id = ? AND ${inIds('account_id', sc?.accountIds)} AND (status = 'failed' OR (status = 'queued' AND error IS NOT NULL))`, uid).n,
    };
    // Per folder through idx_messages_folder_unread (index only).
    const folderIds = out.flatMap((a) => a.folders.map((f) => f.id));
    const unreadByFolder = new Map(folderIds.length ? all(`SELECT folder_id AS id, COUNT(${threaded ? 'DISTINCT thread_id' : '*'}) AS n FROM messages
      WHERE folder_id IN (${folderIds.map(() => '?').join(',')}) AND is_read = 0 AND snoozed_until IS NULL GROUP BY folder_id`, ...folderIds).map((r) => [r.id, r.n]) : []);
    // Of those, the ones shown stronger than the rest: with Focused Inbox on, the focused ones (the same number as
    // the Focused tab); otherwise the important ones (as in the Important view).
    const importantSql = getSettings(uid).mail.focusedInbox ? FOCUSED()
      : `i.priority >= 70 AND i.dismissed_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > ${Date.now()}) AND COALESCE(i.category, '') NOT IN ${OPEN_NOISE}`;
    const importantByFolder = new Map(folderIds.length ? all(`SELECT m.folder_id AS id, COUNT(${threaded ? 'DISTINCT m.thread_id' : '*'}) AS n FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id
      WHERE m.folder_id IN (${folderIds.map(() => '?').join(',')}) AND m.is_read = 0 AND m.snoozed_until IS NULL AND ${importantSql} GROUP BY m.folder_id`, ...folderIds).map((r) => [r.id, r.n]) : []);
    for (const a of out) for (const f of a.folders) { f.unread = unreadByFolder.get(f.id) || 0; f.important = Math.min(f.unread, importantByFolder.get(f.id) || 0); }
    counts.emphasis = getSettings(uid).mail.focusedInbox ? 'focused' : 'important';
    counts.unifiedImportant = out.flatMap((a) => a.folders.filter((f) => f.specialUse === '\\Inbox')).reduce((n, f) => n + f.important, 0);
    // Dynamic AI views (topics, AI categories, own categories) are the costly part of this list, which is asked for
    // often: kept for 30 s, and dropped at once when mail changes (read, moved, new) — not for every AI result.
    const cacheKey = `${uid}|${sc?.space || ''}`;
    // New analyses, tasks and events change them too: the newest row ids are a cheap version stamp.
    const version = get('SELECT (SELECT MAX(rowid) FROM ai_insights) AS a, (SELECT MAX(id) FROM tasks) AS t, (SELECT MAX(id) FROM events) AS e, (SELECT MAX(rowid) FROM message_tags) AS g');
    const stamp = `${version.a}:${version.t}:${version.e}:${version.g}`;
    const hit = aiViewsCache.get(cacheKey);
    if (hit && hit.stamp === stamp && Date.now() - hit.at < 30e3) return { accounts: out, counts, ...hit.views };
    // Dynamic AI views: active topics and the categories present (excluding the generic ones), with unread counts.
    const recent = `FROM ai_insights i JOIN messages m ON m.id = i.message_id JOIN folders f ON f.id = m.folder_id
      WHERE m.user_id = ? AND ${acc} AND COALESCE(f.special_use, '') NOT IN ('\\Trash', '\\Junk') AND m.date > ?`;
    // Topics: those with something coming up soon (an open task's due date, an event, an open action) first, by how
    // soon; then the most recently active ones.
    const t0 = Date.now();
    const topics = all(`SELECT i.topic AS name, COUNT(*) AS count, COUNT(DISTINCT CASE WHEN m.is_read = 0 THEN m.thread_id END) AS unread, MAX(m.date) AS last,
        (SELECT MIN(t.due) FROM tasks t JOIN messages tm ON tm.id = t.source_message_id JOIN ai_insights ti ON ti.message_id = tm.id
          WHERE t.user_id = m.user_id AND t.done = 0 AND t.due > ${t0 - 864e5} AND lower(ti.topic) = lower(i.topic)) AS task_due,
        (SELECT MIN(e.start) FROM events e JOIN messages em ON em.id = e.source_message_id JOIN ai_insights ei ON ei.message_id = em.id
          WHERE em.user_id = m.user_id AND e.deleted = 0 AND e.start > ${t0} AND lower(ei.topic) = lower(i.topic)) AS event_at,
        SUM(CASE WHEN ${openActionSql(uid)} THEN 1 ELSE 0 END) AS actions
      ${recent} AND i.topic IS NOT NULL GROUP BY lower(i.topic) HAVING count >= 2 ORDER BY last DESC LIMIT 40`, uid, Date.now() - 60 * 864e5)
      .map((x) => ({ ...x, next: Math.min(x.task_due || Infinity, x.event_at || Infinity) }))
      .map((x) => ({ ...x, next: Number.isFinite(x.next) ? x.next : null }))
      .sort((a, b) => {
        const soon = (x) => (x.next && x.next < t0 + 14 * 864e5 ? x.next : null);
        if (soon(a) || soon(b)) return (soon(a) ?? Infinity) - (soon(b) ?? Infinity);
        return (b.actions > 0) - (a.actions > 0) || b.last - a.last;
      })
      .slice(0, 12).map(({ task_due: _t, event_at: _e, ...x }) => x);
    const categories = all(`SELECT i.category AS name, COUNT(*) AS count, COUNT(DISTINCT CASE WHEN m.is_read = 0 THEN m.thread_id END) AS unread ${recent} AND f.special_use = '\\Inbox'
      AND i.category NOT IN ('work', 'personal', 'other') GROUP BY i.category ORDER BY count DESC`, uid, Date.now() - 30 * 864e5);
    const views = { topics, categories, custom: listCategories(uid) };
    aiViewsCache.set(cacheKey, { at: Date.now(), stamp, views });
    return { accounts: out, counts, ...views };
  }
  // Shared spaces shown with the person's own mail (their setting ui.showShared): their accounts and folders are added,
  // marked with the space; the counts of the smart views include them.
  const mergedSpaces = (req) => (req.person ? [] : mergedOf(req.user.id));
  app.get('/api/folders', async (req) => {
    const own = folderList(req.user.id, scope(req.user.id, reqSpace(req)));
    for (const sp of mergedSpaces(req)) {
      const other = folderList(sp.id, null);
      own.accounts.push(...other.accounts.map((a) => ({ ...a, owner: sp.id, ownerName: sp.name })));
      for (const k of ['unified', 'unifiedImportant', 'needsreply', 'needsaction', 'suggested', 'snoozed', 'scheduled', 'outboxFailed']) own.counts[k] = (own.counts[k] || 0) + (other.counts[k] || 0);
    }
    return own;
  });

  app.post('/api/folders', async (req, reply) => {
    const { accountId, name, parentPath } = req.body || {};
    const a = get('SELECT * FROM accounts WHERE id = ? AND user_id = ?', accountId, req.user.id);
    if (!a || !name) return httpError(reply, 400, 'Account and name required');
    const parent = parentPath && get('SELECT delimiter FROM folders WHERE account_id = ? AND path = ?', a.id, parentPath);
    const path = parentPath ? `${parentPath}${parent?.delimiter || '/'}${name}` : name;
    queueOp(a.id, 'createFolder', { path });
    return { ok: true, path };
  });

  app.patch('/api/folders/:id', async (req, reply) => {
    const f = get('SELECT f.* FROM folders f JOIN accounts a ON a.id = f.account_id WHERE f.id = ? AND a.user_id = ?', req.params.id, req.user.id);
    if (!f) return httpError(reply, 404, 'Not found');
    const { name, syncEnabled } = req.body || {};
    if (syncEnabled !== undefined) { run('UPDATE folders SET sync_enabled = ? WHERE id = ?', syncEnabled ? 1 : 0, f.id); syncManager.trigger(f.account_id, f.path); }
    if (name && name !== f.name) {
      const to = f.parent_path ? `${f.parent_path}${f.delimiter || '/'}${name}` : name;
      queueOp(f.account_id, 'renameFolder', { from: f.path, to });
    }
    return { ok: true };
  });

  app.delete('/api/folders/:id', async (req, reply) => {
    const f = get('SELECT f.* FROM folders f JOIN accounts a ON a.id = f.account_id WHERE f.id = ? AND a.user_id = ?', req.params.id, req.user.id);
    if (!f) return httpError(reply, 404, 'Not found');
    if (f.special_use) return httpError(reply, 400, 'System folders cannot be deleted');
    queueOp(f.account_id, 'deleteFolder', { path: f.path });
    return { ok: true };
  });

  app.post('/api/folders/:id/empty', async (req, reply) => {
    const f = get('SELECT f.* FROM folders f JOIN accounts a ON a.id = f.account_id WHERE f.id = ? AND a.user_id = ?', req.params.id, req.user.id);
    if (!f) return httpError(reply, 404, 'Not found');
    const held = actions.deletePermanently(req.user.id, all('SELECT id FROM messages WHERE folder_id = ?', f.id).map((r) => r.id));
    return { ok: true, undoDelete: held };
  });

  app.post('/api/folders/:id/read-all', async (req) => {
    const list = all('SELECT id FROM messages WHERE folder_id = ? AND user_id = ? AND is_read = 0', req.params.id, req.user.id).map((r) => r.id);
    actions.setFlags(req.user.id, list, { read: true });
    return { ok: true, count: list.length };
  });

  app.post('/api/sync', async (req) => {
    for (const a of userAccounts(req.user.id)) if (a.kind !== 'archive' && a.sync_enabled) syncManager.trigger(a.id);
    return { ok: true };
  });

  // What is running right now: mail sync per account, AI work, archive jobs. For the activity panel.
  app.get('/api/activity', async (req) => {
    const uids = [req.user.id, ...mergedSpaces(req).map((s) => s.id)];
    const accounts = uids.flatMap((u) => userAccounts(u)).filter((a) => a.kind !== 'archive' && a.sync_enabled);
    const list = uids.join(',');
    const name = { analyze: 'Analysing email', embed: 'Indexing for search', memory: 'Indexing for search', thread: 'Summarising a conversation', brief: 'Writing the daily brief', draft: 'Drafting a reply', settled: 'Updating a summary', profile: 'Updating a contact profile' };
    const running = all(`SELECT type, ref_id, updated_at FROM ai_jobs WHERE user_id IN (${list}) AND status = 'running' ORDER BY updated_at`);
    return {
      mail: accounts.map((a) => {
        const s = syncManager.status(a.id);
        return { id: a.id, email: a.email, state: a.sync_state, error: a.sync_error, connected: !!s?.connected, doing: s?.doing || null, lastFullAt: s?.lastFullAt || null, lastFullMs: s?.lastFullMs ?? null, lastFolders: s?.lastFolders ?? null };
      }),
      ai: {
        running: running.map((j) => ({ type: j.type, label: name[j.type] || j.type, since: j.updated_at, subject: j.type === 'analyze' ? get('SELECT subject FROM messages WHERE id = ?', Number(j.ref_id))?.subject || '' : '' })),
        queued: all(`SELECT type, COUNT(*) AS n FROM ai_jobs WHERE user_id IN (${list}) AND status = 'queued' GROUP BY type ORDER BY n DESC`).map((q) => ({ type: q.type, label: name[q.type] || q.type, n: q.n })),
        waiting: get(`SELECT COUNT(*) AS n FROM ai_jobs WHERE user_id IN (${list}) AND status = 'waiting'`).n,
      },
      archives: all(`SELECT j.type, j.file_name AS file, j.done, j.total, j.status, a.name FROM archive_jobs j JOIN accounts a ON a.id = j.account_id WHERE j.user_id IN (${list}) AND j.status IN ('queued', 'running')`),
    };
  });

  // ---- message lists
  // Unread conversations per tab of a list (Focused / Other / All), with the list's own filters.
  function tabCounts(uid, query, sc) {
    const threaded = getSettings(uid).ui.conversationView;
    // One pass over the unread mail of the view for all three tabs ("Other" = analysed and not focused).
    const { where, params } = scopeFor(uid, { ...query, filter: undefined }, sc);
    where.push('m.is_read = 0');
    const unit = threaded ? 'm.thread_id' : 'm.id';
    const r = get(`SELECT COUNT(DISTINCT ${unit}) AS a, COUNT(DISTINCT CASE WHEN ${FOCUSED()} THEN ${unit} END) AS f, COUNT(DISTINCT CASE WHEN NOT COALESCE(${FOCUSED()}, 0) THEN ${unit} END) AS o
      FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id WHERE ${where.join(' AND ')}`, ...params);
    return { focused: r.f, other: r.o, all: r.a };
  }
  app.get('/api/messages/tab-counts', async (req) => {
    const r = tabCounts(req.user.id, req.query, scope(req.user.id, reqSpace(req)));
    if (MERGE_VIEWS.has(req.query.view || 'unified')) for (const sp of mergedSpaces(req)) { const o = tabCounts(sp.id, req.query, null); r.focused += o.focused; r.other += o.other; r.all += o.all; }
    return r;
  });

  /** Search in one folder (inFolder) or one mailbox (inAccount) instead of everywhere: the scope narrowed to it;
   *  undefined when not asked, null-scope semantics kept otherwise. An id not of this user finds nothing. */
  function searchWithin(uid, q, sc) {
    // Only ids count: anything else (an older page sent inAccount=ll for "Everywhere") is a search everywhere.
    q = { inFolder: /^\d+$/.test(q.inFolder || '') ? q.inFolder : undefined, inAccount: /^\d+$/.test(q.inAccount || '') ? q.inAccount : undefined };
    const folder = q.inFolder ? get('SELECT f.id, f.account_id FROM folders f JOIN accounts a ON a.id = f.account_id WHERE f.id = ? AND a.user_id = ?', Number(q.inFolder), uid) : null;
    const accountId = folder?.account_id ?? (q.inAccount ? get('SELECT id FROM accounts WHERE id = ? AND user_id = ?', Number(q.inAccount), uid)?.id : undefined);
    if (!q.inFolder && !q.inAccount) return undefined;
    const ok = accountId != null && (!sc?.accountIds || sc.accountIds.includes(accountId));
    return { ...(sc || {}), accountIds: ok ? [accountId] : [], owners: new Set([`a:${accountId}`]), folderId: folder?.id || null };
  }
  async function listMessages(uid, q, sc) {
    const limit = Math.min(Number(q.limit) || 50, 200);
    if (q.q) {
      sc = searchWithin(uid, q, sc) ?? sc;
      // Pages of 100 matches (offset counts matches, not rows shown: a conversation shows once). Sorted by date on
      // the server over all matches: sorting only the 100 best by date left out newer mail that ranked lower.
      const PAGE = 100;
      const offset = Math.max(0, Number(q.offset) || 0);
      const order = q.order === 'date' || q.order === 'date-asc' ? q.order : 'relevance';
      const found = await hybridSearch(uid, q.q, { limit: PAGE, offset, semantic: q.semantic !== '0', sc, order });
      if (!found.length) return { items: [], hasMore: false };
      const more = found.length >= PAGE ? { hasMore: true, nextOffset: offset + PAGE } : { hasMore: false };
      const relaxed = !!found.relaxed;
      const rows = all(`SELECT ${LIST_COLS} FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id WHERE m.id IN (${found.map(() => '?').join(',')})`, ...found);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const open = openChecker(uid);
      let hits = oneCopy(uid, found.map((id) => byId.get(id)).filter(Boolean), sc);
      if (q.threads !== '0' && getSettings(uid).ui.conversationView) hits = oneByThread(uid, hits, sc);
      return { items: hits.map((r) => listItem(r, open)), ...more, ...(relaxed && { relaxed }) };
    }
    const { where, params } = scopeFor(uid, q, sc);
    const threaded = q.threads !== '0' && getSettings(uid).ui.conversationView;
    // Newest first pages by date (stable while mail arrives); other orders page by offset.
    const key = SORTS[q.sort] ? q.sort : 'date';
    const dir = q.dir === 'asc' ? 'ASC' : q.dir === 'desc' ? 'DESC' : (['date', 'size', 'flagged'].includes(key) ? 'DESC' : 'ASC');
    const byDate = key === 'date' && dir === 'DESC';
    const cursor = byDate ? Number(q.before) || 8.64e15 : 8.64e15;
    const offset = byDate ? 0 : Math.max(0, Number(q.offset) || 0);
    const order = (t) => `${SORTS[key](t)} ${dir}${key === 'date' ? '' : `, ${t}date DESC`}`;
    let rows;
    if (threaded && byDate) {
      // Newest conversations first: walk (id, thread, date) in date order — answered from an index, no row reads —
      // keeping each conversation's newest matching message, then load full rows for just those.
      const cond = where.join(' AND ');
      const reps = [];
      const seen = new Set();
      for (const r of db.prepare(`SELECT m.id, m.thread_id AS t, m.date FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id WHERE ${cond} ORDER BY m.date DESC`).iterate(...params)) {
        if (seen.has(r.t)) continue;
        seen.add(r.t);
        if (r.date >= cursor) continue;
        reps.push(r);
        if (reps.length > limit) break;
      }
      if (!reps.length) return { items: [], hasMore: false };
      const ph = (a) => a.map(() => '?').join(',');
      const threads = [...new Set(reps.map((r) => r.t))];
      const stats = new Map(all(`SELECT m.thread_id AS t, COUNT(*) AS n, SUM(1 - m.is_read) AS u FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id
        WHERE ${cond} AND m.thread_id IN (${ph(threads)}) GROUP BY m.thread_id`, ...params, ...threads).map((s) => [s.t, s]));
      const byId = new Map(all(`SELECT ${LIST_COLS}, m.size AS size FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id WHERE m.id IN (${ph(reps)})`, ...reps.map((r) => r.id)).map((r) => [r.id, r]));
      rows = reps.map((r) => byId.get(r.id)).filter(Boolean).map((r) => ({ ...r, thread_count: stats.get(r.thread_id)?.n || 1, thread_unread: stats.get(r.thread_id)?.u || 0 }));
    } else if (threaded) {
      rows = all(`WITH scoped AS (
          SELECT ${LIST_COLS}, m.size AS size, ROW_NUMBER() OVER (PARTITION BY m.thread_id ORDER BY m.date DESC) AS rn,
            COUNT(*) OVER (PARTITION BY m.thread_id) AS thread_count, SUM(1 - m.is_read) OVER (PARTITION BY m.thread_id) AS thread_unread
          FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id WHERE ${where.join(' AND ')})
        SELECT * FROM scoped WHERE rn = 1 AND date < ? ORDER BY ${order('')} LIMIT ? OFFSET ?`, ...params, cursor, limit + 1, offset);
    } else {
      rows = all(`SELECT ${LIST_COLS}, m.size AS size FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id WHERE ${where.join(' AND ')} AND m.date < ?
        ORDER BY ${order('m.')} LIMIT ? OFFSET ?`, ...params, cursor, limit + 1, offset);
    }
    const open = openChecker(uid);
    return { items: rows.slice(0, limit).map((r) => listItem(r, open)), hasMore: rows.length > limit };
  }
  // Views that can include the shared spaces' mail (not folders — a folder belongs to one of them).
  const MERGE_VIEWS = new Set(['unified', 'needsreply', 'needsaction', 'suggested', 'important', 'flagged', 'snoozed', 'category', 'topic', 'waiting']);
  app.get('/api/messages', async (req) => {
    const q = req.query;
    const own = await listMessages(req.user.id, q, scope(req.user.id, reqSpace(req)));
    const spaces = mergedSpaces(req);
    const byDate = (!q.sort || q.sort === 'date') && q.dir !== 'asc';
    // A search in one folder or mailbox stays in it (the shared spaces' mail is elsewhere).
    if (!spaces.length || (q.q && searchWithin(req.user.id, q, null)) || (!q.q && (!byDate || !MERGE_VIEWS.has(q.view || 'unified')))) return own;
    const limit = Math.min(Number(q.limit) || 50, 200);
    let lists = [own, ...await Promise.all(spaces.map(async (sp) => {
      const r = await listMessages(sp.id, q, null);
      for (const it of r.items) Object.assign(it, { owner: sp.id, ownerName: sp.name });
      return r;
    }))];
    // Loose matches (not all the words) only when no list has exact ones.
    const relaxed = !!q.q && lists.some((l) => l.relaxed) && lists.every((l) => l.relaxed || !l.items.length);
    if (q.q && !relaxed) lists = lists.filter((l) => !l.relaxed);
    // Search keeps each list's ranking (own results first); lists are merged newest first.
    const items = q.q ? lists.flatMap((l) => l.items) : lists.flatMap((l) => l.items).sort((a, b) => b.date - a.date);
    // A search pages by matches: the same offset applies to every list.
    const nextOffset = q.q ? Math.max(0, ...lists.map((l) => l.nextOffset || 0)) || undefined : undefined;
    return { items: q.q ? items : items.slice(0, limit), hasMore: lists.some((l) => l.hasMore) || (!q.q && items.length > limit), ...(nextOffset && { nextOffset }), ...(relaxed && { relaxed: true }) };
  });

  // Mail of a shared space read from one's own mail (request acting per header): its inline images load without that
  // header, so their links carry the space (?as=, checked like the header).
  function asLinks(req, msg) {
    if (req.person && msg.html) msg.html = msg.html.replace(/(\/api\/messages\/\d+\/cid\/[^"'\s?]+)/g, `$1?as=${req.user.id}`);
    return msg;
  }

  // Cleaning a large HTML email takes long and blocks every other request meanwhile; a conversation is asked again on
  // every live change while it is open, so the cleaned bodies of the recently opened messages are kept.
  const cleaned = new Map();
  function cleanHtml(m, trusted) {
    const key = `${m.id}:${trusted ? 1 : 0}:${m.body_html.length}`;
    let out = cleaned.get(key);
    if (out) { cleaned.delete(key); cleaned.set(key, out); return out; }
    out = sanitizeEmailHtml(m.body_html, { messageId: m.id, allowRemote: trusted });
    cleaned.set(key, out);
    if (cleaned.size > 300) cleaned.delete(cleaned.keys().next().value);
    return out;
  }
  const OPEN_UNREAD = 20;
  // Attached emails open in the reader; stored before they were named by subject, they show as "Attached email".
  const withEmailFlag = (a) => (!isEmailAttachment(a) ? a
    : { ...a, email: true, filename: /^attachment-\d+$/.test(a.filename) ? 'Attached email.eml' : a.filename });
  // lite: without its body (a folded message of a conversation; the reader asks for it when it is unfolded).
  function fullMessage(userId, m, allowRemote, lite = false) {
    const settings = getSettings(userId);
    const sender = contactByEmail(userId, m.from_addr);
    const trusted = allowRemote || settings.mail.loadRemoteImages || !!sender;
    const { html, blockedRemote } = m.body_html && !lite ? cleanHtml(m, trusted) : { html: null, blockedRemote: 0 };
    const ins = get('SELECT * FROM ai_insights WHERE message_id = ?', m.id);
    const folder = get('SELECT id, name, special_use FROM folders WHERE id = ?', m.folder_id);
    return serializeMessage(m, {
      html, text: m.body_text || (!m.body_html && m.calendar_ics ? inviteText(m.calendar_ics) : m.body_text), blockedRemote, attachments: json(m.attachments_json, []).filter((a) => !a.inline).map(withEmailFlag),
      listUnsubscribe: m.list_unsubscribe, unsubscribe: unsubscribePlan(m), placement: settings.mail.focusedInbox && folder?.special_use === '\\Inbox' ? placementOf(m.id) : null, insight: serializeInsight(ins), folder: folder && { id: folder.id, name: folder.name, specialUse: folder.special_use },
      senderContactId: sender?.id || null, ...(lite ? { text: null, partial: true } : {}),
      myCategories: all("SELECT category_id AS id FROM message_tags WHERE message_id = ? AND source IN ('ai', 'user')", m.id).map((x) => x.id),
    });
  }

  // Tasks, events and draft replies that belong to these messages (shown at the top of the reader).
  function relatedTo(userId, msgIds) {
    if (!msgIds.length) return { tasks: [], events: [], drafts: [] };
    const inList = msgIds.map(Number).join(',');
    return {
      // Made from these messages, or that they were added to ("Add to a task"); each task once.
      tasks: [...all(`SELECT id, title, due, done, source_message_id AS messageId FROM tasks WHERE user_id = ? AND source_message_id IN (${inList}) ORDER BY done, due`, userId),
        ...tasksLinkedTo(userId, msgIds).map((t) => ({ ...t, linked: true }))].filter((t, i, l) => l.findIndex((x) => x.id === t.id) === i),
      // Made from these messages, or that they were added to ("Add to event"); each event once.
      events: all(`SELECT e.id, e.uid, e.title, e.start, e.end, e.all_day AS allDay, e.location, e.source_message_id AS messageId, e.source_message_id IN (${inList}) AS made
        FROM events e JOIN calendars c ON c.id = e.calendar_id
        WHERE c.user_id = ? AND e.deleted = 0 AND (e.source_message_id IN (${inList}) OR (e.recurrence_id IS NULL
          AND e.uid IN (SELECT event_uid FROM event_links WHERE user_id = ? AND kind = 'mail' AND ref_id IN (${inList})))) ORDER BY e.start`, userId, userId)
        .filter((e, i, l) => l.findIndex((x) => x.uid === e.uid) === i).map(({ uid, made, ...e }) => ({ ...e, allDay: !!e.allDay, linked: !made })),
      // Replies to these messages, and drafts whose copy in the Drafts folder is part of the conversation; in full, so
      // the conversation shows them as editors.
      drafts: all(`SELECT * FROM drafts WHERE user_id = ? AND (in_reply_to IN (${inList})
          OR server_msgid IN (SELECT '<' || message_id || '>' FROM messages WHERE id IN (${inList}))) ORDER BY updated_at`, userId)
        .map((d) => { const p = json(d.payload_json, {}); return { ...draftOut(d), inReplyToId: d.in_reply_to, serverMsgid: d.server_msgid, snippet: htmlToText(String(p.html || '').split('data-quote')[0]).slice(0, 160) }; }),
    };
  }

  app.get('/api/messages/:id', async (req, reply) => {
    const m = get('SELECT * FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!m) {
      // A message of one of the person's shared spaces opened by link (reload, "Recent with", search): say whose it is,
      // the app asks again as that space (membership is checked again then).
      const owner = !req.person && get('SELECT user_id FROM messages WHERE id = ?', req.params.id)?.user_id;
      const space = owner && sharedOf(req.user.id).find((s) => s.id === owner);
      return reply.code(404).send({ error: 'Not found', ...(space ? { owner: space.id } : {}) });
    }
    await senderOf(m);
    await icsOf(m);
    await tnefOf(m);
    return asLinks(req, { ...fullMessage(req.user.id, m, req.query.images === '1'), related: relatedTo(req.user.id, [m.id]) });
  });

  // Where the links of an email go, and whether they look like phishing (rules at once, the AI once per email).
  app.get('/api/messages/:id/links', async (req, reply) => {
    const m = get('SELECT id, from_addr, from_name, subject, body_text, body_html FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!m) return reply.code(404).send({ error: 'Not found' });
    return checkLinks(req.user.id, m);
  });

  // "Needs reply" set or cleared by the user, for one or many messages; it survives re-analysis.
  app.post('/api/messages/needs-reply', async (req) => {
    const value = req.body?.value ? 1 : 0;
    let own = ids(req.body?.ids).filter((id) => get('SELECT 1 AS x FROM messages WHERE id = ? AND user_id = ?', id, req.user.id));
    // The user's own verdict on the messages they chose — also taught to the AI for those senders (two "needs no
    // reply" in a row from a sender → not suggested again for them). Not for the rest of a conversation.
    for (const id of own) recordFeedback(req.user.id, get('SELECT * FROM messages WHERE id = ?', id), value ? 'reply' : 'noreply');
    // "No reply needed" also clears the other copies of the email and the older emails it repeats (they were only
    // hidden by it and would take its place). In conversation view a row stands for its conversation: every message in
    // it is cleared (marking stays on the message itself).
    if (!value && own.length) {
      own = [...new Set([...own, ...all(`SELECT DISTINCT i.message_id AS id FROM ai_insights i JOIN messages m ON m.id = i.message_id JOIN messages x ON x.id IN (${own.join(',')})
        WHERE m.user_id = ? AND (i.needs_reply = 1 OR i.needs_reply_user = 1) AND ((COALESCE(x.message_id, '') != '' AND m.message_id = x.message_id)
          OR (COALESCE(x.subject_key, '') != '' AND m.subject_key = x.subject_key AND lower(m.from_addr) = lower(x.from_addr) AND m.date <= x.date)
          ${req.body?.threads ? 'OR m.thread_id = x.thread_id' : ''})`, req.user.id).map((r) => r.id)])];
    }
    for (const id of own) {
      if (get('SELECT 1 AS x FROM ai_insights WHERE message_id = ?', id)) run(`UPDATE ai_insights SET needs_reply = ?, needs_reply_user = ?, dismissed_at = CASE WHEN ? = 1 THEN NULL ELSE dismissed_at END,
        resolution = CASE WHEN ? = 1 AND resolution = 'replied' THEN NULL ELSE resolution END WHERE message_id = ?`, value, value, value, value, id);
      else run("INSERT INTO ai_insights (message_id, priority, needs_reply, needs_reply_user, category, model, created_at) VALUES (?, 50, ?, ?, 'other', 'user', ?)", id, value, value, Date.now());
      const m = get('SELECT thread_id FROM messages WHERE id = ?', id);
      notify(req.user.id, 'ai:insight', { messageId: id, threadId: m.thread_id, insight: serializeInsight(get('SELECT * FROM ai_insights WHERE message_id = ?', id)) });
    }
    if (own.length) {
      notify(req.user.id, 'mail:changed', { ids: own });
      scheduleBriefRefresh(req.user.id);
      refreshSettled(req.user.id, own, all(`SELECT DISTINCT thread_id AS t FROM messages WHERE id IN (${own.join(',')})`).map((r) => r.t));
    }
    return { ok: true, count: own.length };
  });

  app.get('/api/threads/:threadId', async (req) => {
    const rows = all('SELECT * FROM messages WHERE user_id = ? AND thread_id = ? ORDER BY date', req.user.id, req.params.threadId);
    // De-duplicate copies of the same message (e.g. in Sent and Inbox).
    // A copy that is still unread makes the message unread here, so opening the conversation marks every copy read
    // (Gmail keeps one in All Mail and one in the Inbox; Archive and Inbox can both hold one).
    const kept = new Map();
    // A sent message can share its Message-ID with the draft it was sent from (Gmail, Outlook): show the sent one.
    for (const m of rows) {
      const k = kept.get(m.message_id);
      if (!k) kept.set(m.message_id, { ...m });
      else {
        if (k.is_draft && !m.is_draft) kept.set(m.message_id, { ...m, is_read: k.is_read && m.is_read ? 1 : 0 });
        else if (!m.is_read) k.is_read = 0;
      }
    }
    const msgs = [...kept.values()];
    const summary = get('SELECT summary, message_count FROM thread_summaries WHERE user_id = ? AND thread_id = ?', req.user.id, req.params.threadId);
    // A long conversation is sent with the bodies of only what the reader shows open (?full=ids: the message opened and
    // those unfolded; also the last two, drafts, and the unread among the last OPEN_UNREAD) — cleaning and sending
    // hundreds of bodies took minutes. Without ?full every body is sent.
    const want = req.query.full != null && new Set(String(req.query.full).split(',').map(Number));
    const whole = (m, i) => !want || want.has(m.id) || m.is_draft || i >= msgs.length - 2 || (!m.is_read && i >= msgs.length - OPEN_UNREAD);
    for (const [i, m] of msgs.entries()) if (whole(m, i)) { await senderOf(m); await icsOf(m); await tnefOf(m); }
    return { messages: msgs.map((m, i) => asLinks(req, fullMessage(req.user.id, m, req.query.images === '1', !whole(m, i)))), summary: summary?.summary || null, related: relatedTo(req.user.id, rows.map((m) => m.id)) };
  });

  // Other recent conversations with the person of this email (its sender; for the user's own email, its first
  // recipient), newest first: a reminder of what else is going on with them. Not this conversation; not Trash/Junk/Drafts.
  app.get('/api/messages/:id/recent-with', async (req, reply) => {
    const m = get('SELECT id, thread_id, from_name, from_addr, to_json FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!m) return httpError(reply, 404, 'Not found');
    const mine = ownAddresses(req.user.id);
    const person = [{ name: m.from_name, address: m.from_addr }, ...json(m.to_json, [])].find((a) => a?.address && !mine.has(String(a.address).toLowerCase()));
    if (!person) return { person: null, threads: [] };
    const email = String(person.address).toLowerCase();
    const sc = scope(req.user.id, reqSpace(req));
    const limit = Math.min(Number(req.query.limit) || 6, 20);
    const like = `%"${email.replace(/[%_"]/g, '')}"%`;
    const rows = all(`SELECT m.id, m.thread_id, m.subject, m.date, m.snippet, m.is_read, m.from_addr, f.special_use FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE m.user_id = ? AND ${inIds('m.account_id', sc?.accountIds)} AND m.date > ? AND COALESCE(f.special_use, '') NOT IN ('\\Trash', '\\Junk', '\\Drafts')
        AND (lower(m.from_addr) = ? OR lower(m.to_json) LIKE ? OR lower(m.cc_json) LIKE ?)
      ORDER BY m.date DESC LIMIT 300`, req.user.id, now() - 365 * 864e5, email, like, like);
    const out = new Map();
    for (const r of rows) {
      const key = r.thread_id || `m${r.id}`;
      if (key === (m.thread_id || `m${m.id}`)) continue;
      const t = out.get(key);
      if (t) { t.count++; if (!r.is_read) t.unread++; continue; }
      if (out.size >= limit) continue;
      out.set(key, { id: r.id, threadId: r.thread_id, subject: r.subject, date: r.date, snippet: r.snippet, count: 1, unread: r.is_read ? 0 : 1, fromThem: (r.from_addr || '').toLowerCase() === email });
    }
    const list = [...out.values()];
    for (const t of list) {
      t.summary = (t.threadId && get('SELECT summary FROM thread_summaries WHERE user_id = ? AND thread_id = ?', req.user.id, t.threadId)?.summary)
        || get('SELECT summary FROM ai_insights WHERE message_id = ?', t.id)?.summary || null;
    }
    return { person: { name: person.name || '', address: person.address }, threads: list };
  });

  app.get('/api/messages/:id/raw', async (req, reply) => {
    const m = get('SELECT * FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    const raw = m && readRaw(m);
    if (!raw) return httpError(reply, 404, 'Not found');
    reply.header('content-type', 'message/rfc822');
    reply.header('content-disposition', `attachment; filename="${(m.subject || 'message').replace(/[^\w\- ]+/g, '').slice(0, 60) || 'message'}.eml"`);
    return raw;
  });

  // in: the index of an attached email (see attachmentAt) whose own parts are meant, else the message's.
  async function attachmentOf(userId, id, pick, inEmail) {
    const m = get('SELECT * FROM messages WHERE id = ? AND user_id = ?', id, userId);
    const raw = m && readRaw(m);
    if (!raw) return null;
    const parsed = inEmail ? await attachedEmail(raw, inEmail) : await parseRaw(raw);
    return parsed && pick(parsed.attachments || []);
  }

  app.get('/api/messages/:id/attachments/:index', async (req, reply) => {
    const m = get('SELECT * FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    const raw = m && readRaw(m);
    const att = raw && (await attachmentAt(raw, req.params.index))?.att;
    if (!att) return httpError(reply, 404, 'Not found');
    // Bounce reports (why a message was not delivered) and header-only copies are text: shown, not downloaded as .tmp.
    const report = req.query.inline === '1' && /^(message\/(delivery-status|disposition-notification|global-delivery-status)|text\/rfc822-headers)/i.test(att.contentType || '');
    reply.header('content-type', report ? 'text/plain; charset=utf-8' : att.contentType || 'application/octet-stream');
    const disp = report || (req.query.inline === '1' && /^(image\/|application\/pdf|text\/plain)/.test(att.contentType)) ? 'inline' : 'attachment';
    const name = await attachmentName(att, Number(req.params.index.split('.').pop()));
    reply.header('content-disposition', `${disp}; filename*=UTF-8''${encodeURIComponent(name)}`);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    return att.content;
  });

  // Several files of an email at once (Save all / Save selected in a browser): one ZIP. i: indexes, "2.0" = file 0 of
  // the email attached as file 2. The desktop app saves them into a folder instead (desktop/main.js).
  app.get('/api/messages/:id/attachments.zip', async (req, reply) => {
    const m = get('SELECT * FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    const raw = m && readRaw(m);
    if (!raw) return httpError(reply, 404, 'Not found');
    const want = [...new Set(String(req.query.i || '').split(',').map((x) => x.trim()).filter((x) => /^\d+(\.\d+)*$/.test(x)))].slice(0, 500);
    const files = [], used = new Set();
    for (const index of want) {
      const att = (await attachmentAt(raw, index).catch(() => null))?.att;
      if (!att?.content) continue;
      let name = String(await attachmentName(att, Number(index.split('.').pop()))).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'attachment';
      // Two files of the same name: "report (2).pdf".
      for (let n = 2; used.has(name.toLowerCase()); n++) name = name.replace(/( \(\d+\))?(\.[^.]*)?$/, (all, _n, ext = '') => ` (${n})${ext}`);
      used.add(name.toLowerCase());
      files.push({ name, data: Buffer.from(att.content), date: m.date });
    }
    if (!files.length) return httpError(reply, 404, 'Not found');
    const title = String(m.subject || 'attachments').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'attachments';
    reply.header('content-type', 'application/zip').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${title}.zip`)}`);
    return reply.send(Readable.from(zipStream(files)));
  });

  app.get('/api/messages/:id/cid/:cid', async (req, reply) => {
    const cid = decodeURIComponent(req.params.cid).replace(/^<|>$/g, '');
    const same = (a) => (a.cid || '').replace(/^<|>$/g, '') === cid;
    // Pictures of a body that came from winmail.dat are in it.
    const att = await attachmentOf(req.user.id, req.params.id, (list) => list.find(same)
      || list.filter(isTnef).flatMap((t) => readTnef(t.content)?.attachments || []).find(same), req.query.in);
    if (!att || !/^image\//.test(att.contentType)) return httpError(reply, 404, 'Not found');
    reply.header('content-type', att.contentType);
    reply.header('cache-control', 'private, max-age=86400');
    reply.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox"); // e.g. scripted SVG opened directly
    return att.content;
  });

  // An email attached to this one (forwarded as attachment, .eml), to read it here: cleaned like any message, its
  // pictures and files served from inside it (?in= / "2.0"), remote images blocked unless allowed.
  app.get('/api/messages/:id/attachments/:index/email', async (req, reply) => {
    const m = get('SELECT * FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    const raw = m && readRaw(m);
    const p = raw && await attachedEmail(raw, req.params.index).catch(() => null);
    if (!p) return httpError(reply, 404, 'This attachment is not an email that can be read');
    const index = req.params.index;
    const from = addrList(p.from)[0] || { name: '', address: '' };
    const trusted = req.query.images === '1' || getSettings(req.user.id).mail.loadRemoteImages || !!contactByEmail(req.user.id, from.address);
    let html = null, blockedRemote = 0;
    if (p.html) {
      ({ html, blockedRemote } = sanitizeEmailHtml(p.html, { messageId: m.id, allowRemote: trusted }));
      html = html.replace(/(\/api\/messages\/\d+\/cid\/[^"'\s?]+)/g, `$1?in=${index}${req.person ? `&as=${req.user.id}` : ''}`);
    }
    const attachments = await Promise.all((p.attachments || []).map(async (a, i) => ({
      index: `${index}.${i}`, filename: await attachmentName(a, i), contentType: a.contentType, size: a.size, inline: a.contentDisposition === 'inline' && !!a.cid, email: isEmailAttachment(a) || undefined })));
    return {
      id: m.id, index, accountId: m.account_id, subject: p.subject || '', from, to: addrList(p.to), cc: addrList(p.cc), replyTo: addrList(p.replyTo),
      date: p.date ? p.date.getTime() : null, html, text: p.text || (p.html ? htmlToText(p.html) : ''), blockedRemote, attachments: attachments.filter((a) => !a.inline),
    };
  });

  app.post('/api/messages/actions', async (req, reply) => {
    const { action, folderId, until, labelId } = req.body || {};
    const list = ids(req.body?.ids);
    // Conversation view: act on the whole thread, except copies in Sent/Drafts.
    let target = list;
    if (req.body?.threads && list.length) {
      const threads = all(`SELECT DISTINCT thread_id FROM messages WHERE user_id = ? AND id IN (${list.map(() => '?').join(',')})`, req.user.id, ...list).map((r) => r.thread_id);
      target = all(`SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.user_id = ? AND m.thread_id IN (${threads.map(() => '?').join(',')})
        AND COALESCE(f.special_use, '') NOT IN ('\\Sent', '\\Drafts')`, req.user.id, ...threads).map((r) => r.id);
      target = [...new Set([...target, ...list])];
    }
    const u = req.user.id;
    // Read / unread: the same email in other folders or accounts (a copy in Archive, Gmail labels, mail forwarded from
    // another account) follows. The conversation shows these copies as one message, unread while any copy is: one left
    // unread kept the conversation unread right after it was read.
    if ((action === 'read' || action === 'unread') && target.length) {
      const copies = all(`SELECT c.id FROM messages c JOIN messages m ON m.user_id = c.user_id AND m.message_id = c.message_id
        WHERE m.user_id = ? AND m.id IN (${target.map(() => '?').join(',')}) AND c.id != m.id AND c.is_read = ?`, u, ...target, action === 'read' ? 0 : 1).map((r) => r.id);
      target = [...new Set([...target, ...copies])];
    }
    // Everything that moves mail can be undone: remember where it was.
    // (Not a move into or out of an archive: those copy — undo would leave the mail twice.)
    const archiveMove = action === 'move' && get("SELECT 1 AS x FROM folders f JOIN accounts a ON a.id = f.account_id WHERE f.id = ? AND a.kind = 'archive'", Number(req.body?.folderId));
    const undo = ['archive', 'trash', 'spam', 'notspam', 'move'].includes(action) && !archiveMove ? actions.folderSnapshot(u, target) : null;
    let undoDelete = null;
    // What the user does with a sender's mail is remembered for the AI (ai/sender-history.js), also after it is gone.
    if (['trash', 'delete', 'archive', 'spam'].includes(action) && target.length) {
      countSenderAction(u, all(`SELECT m.from_addr, m.is_read, f.special_use FROM messages m JOIN folders f ON f.id = m.folder_id
        WHERE m.user_id = ? AND m.id IN (${target.map(() => '?').join(',')}) AND COALESCE(f.special_use, '') NOT IN ('\\Sent', '\\Drafts')
          AND (? != 'trash' OR COALESCE(f.special_use, '') NOT IN ('\\Trash', '\\Junk'))`, u, ...target, action), action);
    }
    switch (action) {
      case 'read': actions.setFlags(u, target, { read: true }); break;
      case 'unread': actions.setFlags(u, target, { read: false }); break;
      case 'flag': actions.setFlags(u, list, { flagged: true }); break;
      case 'unflag': actions.setFlags(u, target, { flagged: false }); break;
      case 'archive': await actions.archiveMessages(u, target); break;
      case 'trash': await actions.trashMessages(u, target); break;
      case 'delete': undoDelete = actions.deletePermanently(u, target); break;
      case 'undelete': return { ok: true, count: actions.undeleteMessages(u, req.body?.held) };
      case 'spam': case 'notspam':
        // The user's verdict is remembered per sender (see ai/learning.js); the latest one wins.
        for (const id of list) recordFeedback(u, get('SELECT * FROM messages WHERE id = ? AND user_id = ?', id, u), action);
        await (action === 'spam' ? actions.spamMessages(u, target) : actions.notSpam(u, target));
        break;
      case 'move': await actions.moveMessages(u, target, Number(folderId)); break;
      case 'snooze': actions.snoozeMessages(u, target, Number(until)); break;
      case 'unsnooze': actions.snoozeMessages(u, target, null); break;
      case 'restore': await actions.restoreMessages(u, req.body.items); break;
      case 'label': actions.setLabels(u, target, { add: [labelId] }); break;
      case 'unlabel': actions.setLabels(u, target, { remove: [labelId] }); break;
      default: return httpError(reply, 400, 'Unknown action');
    }
    return { ok: true, count: target.length, undo, undoDelete };
  });

  // "Done" in the brief: the message leaves the brief, Important and Needs reply (it stays in its folder).
  app.post('/api/messages/:id/dismiss', async (req, reply) => {
    const m = get('SELECT id, thread_id, message_id FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!m) return httpError(reply, 404, 'Not found');
    // resolution: 'done' (the user did it) or 'skipped' (decided not to act); both leave Action needed and the brief.
    const undo = req.body?.dismissed === false;
    // 'wrong': the AI was wrong — not an action for the user (learned for this sender, see ai/learning.js).
    const resolution = ['skipped', 'wrong'].includes(req.body?.resolution) ? req.body.resolution : 'done';
    if (!undo && resolution === 'wrong') recordFeedback(req.user.id, get('SELECT * FROM messages WHERE id = ?', m.id), 'noaction');
    // Every copy of the email (Inbox and Archive, Gmail's All Mail…) is settled with it, or one copy stays open; with
    // `thread`, also what else is open in the conversation (settled at the same moment, so undo brings back exactly that).
    const copies = m.message_id ? all('SELECT id FROM messages WHERE user_id = ? AND message_id = ?', req.user.id, m.message_id).map((r) => r.id) : [];
    let targets = [...new Set([m.id, ...copies])];
    const inThread = req.body?.thread && m.thread_id;
    // Older emails repeating the same request go with it (see repeatsOf).
    if (undo) {
      const at = get('SELECT dismissed_at FROM ai_insights WHERE message_id = ?', m.id)?.dismissed_at;
      if (at) targets = [...new Set([...targets, ...repeatsOf(req.user.id, m.id, at)])];
      if (inThread && at) targets = [...new Set([...targets, ...all(`SELECT i.message_id AS id FROM ai_insights i JOIN messages x ON x.id = i.message_id
        WHERE x.user_id = ? AND x.thread_id = ? AND i.dismissed_at = ? AND i.resolved_by IS NULL`, req.user.id, m.thread_id, at).map((r) => r.id)])];
    } else {
      targets = [...new Set([...targets, ...repeatsOf(req.user.id, m.id)])];
      if (inThread) targets = [...new Set([...targets, ...all(`SELECT i.message_id AS id FROM ai_insights i JOIN messages x ON x.id = i.message_id
        WHERE x.user_id = ? AND x.thread_id = ? AND i.dismissed_at IS NULL AND (i.needs_action = 1 OR i.needs_reply = 1 OR i.needs_reply_user = 1)`, req.user.id, m.thread_id).map((r) => r.id)])];
    }
    const t = Date.now();
    // Undo reopens the whole email: its items too.
    tx(() => { for (const id of targets) run(`UPDATE ai_insights SET dismissed_at = ?, resolution = ?${undo ? ', action_state_json = NULL' : ''} WHERE message_id = ?`, undo ? null : t, undo ? null : resolution, id); });
    for (const id of targets) {
      const ins = get('SELECT * FROM ai_insights WHERE message_id = ?', id);
      if (ins) notify(req.user.id, 'ai:insight', { messageId: id, threadId: m.thread_id, insight: serializeInsight(ins) });
    }
    notify(req.user.id, 'mail:changed', { ids: targets });
    scheduleBriefRefresh(req.user.id);
    refreshSettled(req.user.id, targets, [m.thread_id]);
    return { ok: true, count: targets.length };
  });

  // One action item of an email settled ('done' | 'skipped') or reopened (resolution null). The email leaves Action
  // needed and the brief once all its items are settled, and comes back when one is reopened. Every copy goes along.
  app.post('/api/messages/:id/action-item', async (req, reply) => {
    const m = get('SELECT id, thread_id, message_id FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    const key = String(req.body?.text || '').trim().toLowerCase();
    if (!m || !key) return httpError(reply, m ? 400 : 404, m ? 'Which item?' : 'Not found');
    const resolution = ['done', 'skipped'].includes(req.body?.resolution) ? req.body.resolution : null;
    const at = get('SELECT dismissed_at FROM ai_insights WHERE message_id = ?', m.id)?.dismissed_at;
    const ids = [...new Set([m.id, ...(m.message_id ? all('SELECT id FROM messages WHERE user_id = ? AND message_id = ?', req.user.id, m.message_id).map((r) => r.id) : []),
      ...repeatsOf(req.user.id, m.id), ...(at ? repeatsOf(req.user.id, m.id, at) : [])])];
    const t = Date.now();
    tx(() => {
      for (const id of ids) {
        const ins = get('SELECT * FROM ai_insights WHERE message_id = ?', id);
        if (!ins) continue;
        const state = json(ins.action_state_json, {});
        // No separate items: the action summary is the one item (as the reader shows it).
        const listed = json(ins.action_items_json, []).map((x) => String(x.text || '').trim().toLowerCase()).filter(Boolean);
        const items = listed.length ? listed : [String(ins.action_summary || '').trim().toLowerCase()].filter(Boolean);
        // Settled by its items (or reopened): only touch dismissal the items decide, not one the user or a reply made.
        const byItems = !ins.dismissed_at || (['done', 'skipped'].includes(ins.resolution) && !ins.resolved_by);
        // The whole email was settled at once: its items count as settled the same way (reopening one keeps the others).
        if (byItems && ins.dismissed_at) for (const k of items) state[k] ||= { resolution: ins.resolution || 'done', at: ins.dismissed_at };
        if (resolution) state[key] = { resolution, at: t }; else delete state[key];
        const settled = items.length > 0 && items.every((k) => state[k]);
        const dismissed = !byItems ? ins.dismissed_at : settled ? (ins.dismissed_at || t) : null;
        const res = !byItems ? ins.resolution : settled ? (items.every((k) => state[k].resolution === 'skipped') ? 'skipped' : 'done') : null;
        run('UPDATE ai_insights SET action_state_json = ?, dismissed_at = ?, resolution = ? WHERE message_id = ?', JSON.stringify(state), dismissed, res, id);
      }
    });
    for (const id of ids) notify(req.user.id, 'ai:insight', { messageId: id, threadId: m.thread_id, insight: serializeInsight(get('SELECT * FROM ai_insights WHERE message_id = ?', id)) });
    notify(req.user.id, 'mail:changed', { ids });
    scheduleBriefRefresh(req.user.id);
    refreshSettled(req.user.id, ids, [m.thread_id]);
    return { insight: serializeInsight(get('SELECT * FROM ai_insights WHERE message_id = ?', m.id)) };
  });

  // The user's answer to a suggested action: into Action needed (accept) or ignored, for every copy; it survives
  // re-analysis. null asks again.
  app.post('/api/messages/:id/action-suggestion', async (req, reply) => {
    const m = get('SELECT id, thread_id, message_id FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!m) return httpError(reply, 404, 'Not found');
    const value = req.body?.accept == null ? null : req.body.accept ? 1 : 0;
    const targets = [...new Set([m.id, ...(m.message_id ? all('SELECT id FROM messages WHERE user_id = ? AND message_id = ?', req.user.id, m.message_id).map((r) => r.id) : [])])];
    for (const id of targets) {
      run('UPDATE ai_insights SET action_user = ? WHERE message_id = ? AND needs_action = 1', value, id);
      const ins = get('SELECT * FROM ai_insights WHERE message_id = ?', id);
      if (ins) notify(req.user.id, 'ai:insight', { messageId: id, threadId: m.thread_id, insight: serializeInsight(ins) });
    }
    notify(req.user.id, 'mail:changed', { ids: targets });
    scheduleBriefRefresh(req.user.id);
    return { insight: serializeInsight(get('SELECT * FROM ai_insights WHERE message_id = ?', m.id)) };
  });

  // Corrections that teach the AI: kind = important | unimportant | category (value = category name).
  app.post('/api/messages/:id/feedback', async (req, reply) => {
    const m = get('SELECT * FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!m) return httpError(reply, 404, 'Not found');
    const { kind, value, reason } = req.body || {};
    if (!['important', 'unimportant', 'category'].includes(kind) || (kind === 'category' && !CATEGORIES.includes(value))) return httpError(reply, 400, 'Invalid feedback');
    recordFeedback(req.user.id, m, kind, kind === 'category' ? value : null, reason);
    correctInsight(m.id, kind, value);
    // With a reason the AI applies it to similar mail: the recent mail it may fit is analysed again now.
    let rechecked = 0;
    if (String(reason || '').trim()) {
      const ids = similarRecent(req.user.id, { message_id: m.id, subject: m.subject, reason, domain: String(m.from_addr || '').toLowerCase().split('@')[1] || '' });
      for (const id of ids) enqueue(req.user.id, 'analyze', id, 40, { force: true });
      rechecked = ids.length;
    }
    const insight = serializeInsight(get('SELECT * FROM ai_insights WHERE message_id = ?', m.id));
    notify(req.user.id, 'ai:insight', { messageId: m.id, threadId: m.thread_id, insight });
    return { insight, sender: m.from_addr, rechecked };
  });

  // Topic by hand (an email dragged onto a topic): the conversation joins it; '' takes it out of its topic. Only mail the
  // AI has looked at has a topic to set (an insight row).
  app.post('/api/messages/topic', async (req, reply) => {
    const list = ids(req.body?.ids);
    const topic = String(req.body?.topic ?? '').trim().slice(0, 80) || null;
    if (!list.length) return httpError(reply, 400, 'ids needed');
    const u = req.user.id;
    const ph = (a) => a.map(() => '?').join(',');
    const target = req.body?.threads
      ? all(`SELECT id FROM messages WHERE user_id = ? AND thread_id IN (SELECT thread_id FROM messages WHERE user_id = ? AND id IN (${ph(list)}))`, u, u, ...list).map((r) => r.id)
      : all(`SELECT id FROM messages WHERE user_id = ? AND id IN (${ph(list)})`, u, ...list).map((r) => r.id);
    const changed = target.length ? run(`UPDATE ai_insights SET topic = ? WHERE message_id IN (${ph(target)})`, topic, ...target).changes : 0;
    notify(u, 'mail:changed', { ids: target });
    return { ok: true, changed };
  });

  // Focused / Other by hand, without calling the mail important: the conversation moves (focus_overrides); always = also
  // every future email from the sender. Two moves of the same sender's mail the same way are learned (mail/focused.js).
  app.post('/api/messages/focus', async (req, reply) => {
    const list = ids(req.body?.ids);
    if (!list.length) return httpError(reply, 400, 'ids needed');
    const r = setFocusOverride(req.user.id, list, req.body?.focused !== false, { always: !!req.body?.always });
    notify(req.user.id, 'mail:changed', { ids: list });
    return r;
  });

  // Unsubscribes as unsubscribePlan (mail/lists.js) says — the same text the button showed: a one-click request, an
  // email to the list's leave address, or (returned to the client) the sender's page to open.
  app.post('/api/messages/:id/unsubscribe', async (req, reply) => {
    const m = get('SELECT * FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    const li = m && get('SELECT * FROM list_info WHERE message_id = ?', m.id);
    const plan = m && unsubscribePlan(m, li);
    if (!plan) return httpError(reply, 400, m?.list_unsubscribe ? 'This email gives no address Halcyon can unsubscribe with' : 'This email has no unsubscribe information');
    // Remembered per list or sender (Mail → Subscriptions), so a list that keeps sending afterwards stands out.
    const done = (method) => run('INSERT OR REPLACE INTO unsubscribed (user_id, address, method, at) VALUES (?, ?, ?, ?)', req.user.id, subscriptionKey(m, li), method, now());
    if (plan.method === 'one-click') {
      const { web } = unsubscribeTargets(m.list_unsubscribe);
      try {
        const r = await fetch(web, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click', signal: AbortSignal.timeout(15000) });
        if (r.ok) { done('one-click'); return { ok: true, method: 'one-click', text: plan.text }; }
        return httpError(reply, 502, `${plan.target} refused the unsubscribe request (${r.status})`);
      } catch (e) { return httpError(reply, 502, `${plan.target} could not be reached: ${e.message}`); }
    }
    if (plan.method === 'mailto') {
      queueSend(req.user.id, { accountId: m.account_id, to: [plan.target], subject: plan.subject, text: plan.body });
      done('mailto');
      return { ok: true, method: 'mailto', text: plan.text };
    }
    done('browser');
    return { ok: false, method: 'browser', url: plan.url, text: plan.text };
  });

  app.get('/api/messages/:id/invitation', async (req) => invitationFor(req.user.id, Number(req.params.id)));
  // The calendar data as a file (open it in another calendar app when it cannot be read here).
  app.get('/api/messages/:id/invitation.ics', async (req, reply) => {
    const m = get('SELECT calendar_ics FROM messages WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!m?.calendar_ics) return httpError(reply, 404, 'No calendar data in this message');
    reply.header('content-type', 'text/calendar; charset=utf-8').header('content-disposition', 'attachment; filename="invitation.ics"');
    return m.calendar_ics;
  });

  // ---- sending
  app.post('/api/send', async (req, reply) => {
    const { sendAt, ...payload } = req.body || {};
    try {
      const delay = getSettings(req.user.id).mail.undoSendSeconds * 1000;
      return queueSend(req.user.id, payload, sendAt ? { sendAt: Number(sendAt) } : { delayMs: delay });
    } catch (e) { return httpError(reply, 400, e.message); }
  });

  app.get('/api/outbox', async (req) => all("SELECT id, account_id, payload_json, send_at, status, error, created_at, sent_at FROM outbox WHERE user_id = ? AND status != 'sent' ORDER BY send_at", req.user.id)
    .map((r) => { const p = json(r.payload_json, {}); return { id: r.id, accountId: r.account_id, sendAt: r.send_at, status: r.status, error: r.error, subject: p.subject, to: p.to, payload: p }; }));

  app.post('/api/outbox/:id/cancel', async (req, reply) => {
    const payload = cancelSend(req.user.id, Number(req.params.id));
    if (!payload) return httpError(reply, 409, 'Already sent');
    return { ok: true, payload };
  });

  app.post('/api/outbox/:id/retry', async (req) => {
    run("UPDATE outbox SET status = 'queued', attempts = 0, error = NULL, send_at = ? WHERE id = ? AND user_id = ? AND status != 'sent'", now(), req.params.id, req.user.id);
    notify(req.user.id, 'outbox:changed', {});
    return { ok: true };
  });

  // A message that could not be sent: keep it as a draft instead (nothing is sent).
  app.post('/api/outbox/:id/to-draft', async (req, reply) => {
    const row = get("SELECT * FROM outbox WHERE id = ? AND user_id = ? AND status IN ('queued', 'failed')", req.params.id, req.user.id);
    if (!row) return httpError(reply, 409, 'This message is being sent or was already sent');
    const p = json(row.payload_json, {});
    const d = saveDraft(req.user.id, { ...p, id: undefined, draftId: undefined, accountId: p.accountId || row.account_id });
    run('DELETE FROM outbox WHERE id = ?', row.id);
    notify(req.user.id, 'outbox:changed', {});
    return { ok: true, draftId: d.id };
  });

  // Sent mail stored only here (saving it on the server failed): store it on the server again.
  app.post('/api/messages/save-to-server', async (req) => {
    const b = req.body || {};
    const rows = all(`SELECT m.*, f.path AS folder_path FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.user_id = ? AND m.local_copy = 1 AND m.uid IS NULL
      ${b.all ? '' : `AND m.id IN (${ids(b.ids).join(',') || 0})`}`, req.user.id);
    let queued = 0;
    for (const m of rows) {
      const raw = readRaw(m);
      if (!raw) continue;
      run("DELETE FROM pending_ops WHERE account_id = ? AND op = 'append' AND json_extract(payload_json, '$.localId') = ?", m.account_id, m.id);
      queueOp(m.account_id, 'append', { folder: m.folder_path, raw: raw.toString('base64'), flags: ['\\Seen'], localId: m.id, kind: 'sent' });
      queued++;
    }
    return { queued };
  });

  // ---- drafts (stored locally, optionally saved to the IMAP Drafts folder)
  app.get('/api/messages/:id/draft', async (req, reply) => (await draftFromMessage(req.user.id, Number(req.params.id))) || httpError(reply, 404, 'Not a draft'));
  const draftOut = (d) => ({ ...json(d.payload_json, {}), id: d.id, accountId: d.account_id, updatedAt: d.updated_at, onServer: !!d.server_msgid });
  app.get('/api/drafts', async (req) => {
    const replyTo = ids(req.query.inReplyTo);
    return (replyTo.length ? all(`SELECT * FROM drafts WHERE user_id = ? AND in_reply_to IN (${replyTo.join(',')}) ORDER BY updated_at DESC`, req.user.id)
      : all('SELECT * FROM drafts WHERE user_id = ? ORDER BY updated_at DESC', req.user.id)).map(draftOut);
  });
  app.post('/api/drafts', async (req) => saveDraft(req.user.id, req.body || {}));
  app.delete('/api/drafts/:id', async (req) => { deleteDraft(req.user.id, Number(req.params.id)); return { ok: true }; });
  app.post('/api/drafts/:id/save-to-server', async (req, reply) => {
    try { return await saveDraftToServer(req.user.id, Number(req.params.id)); } catch (e) { return httpError(reply, 400, e.message); }
  });

  // ---- Outlook-style conveniences (mail/extras.js)
  app.post('/api/threads/:threadId/mute', async (req) => { X.setMuted(req.user.id, req.params.threadId, req.body?.muted !== false); return { ok: true }; });
  app.get('/api/threads/:threadId/muted', async (req) => ({ muted: X.isMuted(req.user.id, req.params.threadId) }));
  app.post('/api/senders/block', async (req, reply) => {
    try {
      const r = X.blockSender(req.user.id, req.body?.address);
      // Their mail already in the Inbox goes to Junk too (when asked).
      const ids = req.body?.existing ? X.fromSender(req.user.id, req.body.address) : [];
      if (ids.length) await actions.spamMessages(req.user.id, ids);
      return { ...r, moved: ids.length };
    } catch (e) { return httpError(reply, 400, e.message); }
  });
  app.delete('/api/senders/block', async (req) => ({ removed: X.unblockSender(req.user.id, req.query.address) }));
  app.get('/api/messages/from-sender', async (req) => ({ ids: X.fromSender(req.user.id, req.query.address, { keepLatest: req.query.keepLatest === '1' }) }));
  app.post('/api/messages/:id/follow-up', async (req, reply) => { try { return X.followUp(req.user.id, Number(req.params.id), req.body?.due ? Number(req.body.due) : null); } catch (e) { return httpError(reply, 400, e.message); } });
  app.get('/api/quick-steps', async (req) => X.listQuickSteps(req.user.id));
  app.post('/api/quick-steps', async (req, reply) => { try { return X.saveQuickStep(req.user.id, req.body || {}); } catch (e) { return httpError(reply, 400, e.message); } });
  app.patch('/api/quick-steps/:id', async (req, reply) => { try { return X.saveQuickStep(req.user.id, req.body || {}, Number(req.params.id)); } catch (e) { return httpError(reply, 400, e.message); } });
  app.delete('/api/quick-steps/:id', async (req) => { run('DELETE FROM quick_steps WHERE id = ? AND user_id = ?', req.params.id, req.user.id); return { ok: true }; });
  // A folder as an .mbox file (backup, or to open the mail in another program).
  app.get('/api/folders/:id/export.mbox', async (req, reply) => {
    const f = get('SELECT f.* FROM folders f JOIN accounts a ON a.id = f.account_id WHERE f.id = ? AND a.user_id = ?', req.params.id, req.user.id);
    if (!f) return httpError(reply, 404, 'Not found');
    const { Readable } = await import('node:stream');
    reply.header('content-type', 'application/mbox').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${f.name}.mbox`)}`);
    return reply.send(Readable.from(X.mboxOf(f.id)));
  });

  // ---- attachments of messages being written (mail/uploads.js)
  app.post('/api/uploads', async (req, reply) => {
    const b = req.body || {};
    try { return saveUpload(req.user.id, { filename: b.filename, contentType: b.contentType, content: Buffer.from(String(b.contentBase64 || ''), 'base64') }); } catch (e) { return httpError(reply, 400, e.message); }
  });
  app.get('/api/uploads/:id', async (req, reply) => {
    const u = readUpload(req.user.id, req.params.id);
    if (!u) return httpError(reply, 404, 'Not found');
    const inline = req.query.inline === '1' && /^(image\/|application\/pdf|text\/plain)/.test(u.meta.contentType);
    reply.header('content-type', u.meta.contentType).header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(u.meta.filename)}`);
    if (inline) reply.header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    return reply.send(u.content);
  });

  // ---- the user's own categories (ai/custom.js)
  app.get('/api/custom-categories', async (req) => listCategories(req.user.id));
  // Changing categories refreshes the sidebar's counts (cached in folderList).
  const catsChanged = (uid, out) => { notify(uid, 'folders:changed', {}); return out; };
  app.post('/api/custom-categories', async (req, reply) => { try { return catsChanged(req.user.id, saveCategory(req.user.id, req.body || {})); } catch (e) { return httpError(reply, 400, e.message); } });
  app.patch('/api/custom-categories/:id', async (req, reply) => { try { return catsChanged(req.user.id, saveCategory(req.user.id, req.body || {}, Number(req.params.id))); } catch (e) { return httpError(reply, 400, e.message); } });
  app.delete('/api/custom-categories/:id', async (req) => { run('DELETE FROM custom_categories WHERE id = ? AND user_id = ?', req.params.id, req.user.id); return catsChanged(req.user.id, { ok: true }); });
  // Add mail to a category by hand (value true) or take it out (false): the AI does not change that again.
  app.post('/api/custom-categories/:id/tag', async (req, reply) => {
    try { return catsChanged(req.user.id, { changed: setTag(req.user.id, Number(req.params.id), ids(req.body?.ids), req.body?.value !== false) }); } catch (e) { return httpError(reply, 400, e.message); }
  });
  app.post('/api/custom-categories/:id/rescan', async (req, reply) => {
    if (!categoryById(req.user.id, Number(req.params.id))) return httpError(reply, 404, 'Not found');
    enqueue(req.user.id, 'customcat', String(req.params.id), 55, { force: true });
    return { ok: true };
  });

  // ---- labels
  app.get('/api/labels', async (req) => all('SELECT id, name, color FROM labels WHERE user_id = ? ORDER BY name', req.user.id));
  app.post('/api/labels', async (req) => {
    const r = run('INSERT INTO labels (user_id, name, color) VALUES (?, ?, ?)', req.user.id, req.body.name, req.body.color || '#6b7280');
    return { id: r.lastInsertRowid };
  });
  app.patch('/api/labels/:id', async (req) => { run('UPDATE labels SET name = COALESCE(?, name), color = COALESCE(?, color) WHERE id = ? AND user_id = ?', req.body.name ?? null, req.body.color ?? null, req.params.id, req.user.id); return { ok: true }; });
  app.delete('/api/labels/:id', async (req) => { run('DELETE FROM labels WHERE id = ? AND user_id = ?', req.params.id, req.user.id); return { ok: true }; });

  // ---- rules
  const ruleOut = (r) => ({ id: r.id, name: r.name, enabled: !!r.enabled, matchAll: !!r.match_all, accountId: r.account_id, conditions: json(r.conditions_json, []), actions: json(r.actions_json, []), stop: !!r.stop, sortOrder: r.sort_order });
  const ruleCols = (b) => ({ name: b.name, enabled: b.enabled === undefined ? undefined : (b.enabled ? 1 : 0), match_all: b.matchAll === undefined ? undefined : (b.matchAll ? 1 : 0), account_id: b.accountId === undefined ? undefined : (b.accountId || null), conditions_json: b.conditions && JSON.stringify(b.conditions), actions_json: b.actions && JSON.stringify(b.actions), stop: b.stop === undefined ? undefined : (b.stop ? 1 : 0), sort_order: b.sortOrder });
  const RULE_COLS = ['name', 'enabled', 'match_all', 'account_id', 'conditions_json', 'actions_json', 'stop', 'sort_order'];
  app.get('/api/rules', async (req) => all('SELECT * FROM rules WHERE user_id = ? ORDER BY sort_order, id', req.user.id).map(ruleOut));
  app.post('/api/rules', async (req) => {
    const r = run('INSERT INTO rules (user_id, created_at) VALUES (?, ?)', req.user.id, now());
    update('rules', r.lastInsertRowid, ruleCols(req.body || {}), RULE_COLS);
    return ruleOut(get('SELECT * FROM rules WHERE id = ?', r.lastInsertRowid));
  });
  app.patch('/api/rules/:id', async (req, reply) => {
    if (!get('SELECT id FROM rules WHERE id = ? AND user_id = ?', req.params.id, req.user.id)) return httpError(reply, 404, 'Not found');
    update('rules', Number(req.params.id), ruleCols(req.body || {}), RULE_COLS);
    return ruleOut(get('SELECT * FROM rules WHERE id = ?', req.params.id));
  });
  app.delete('/api/rules/:id', async (req) => { run('DELETE FROM rules WHERE id = ? AND user_id = ?', req.params.id, req.user.id); return { ok: true }; });
  app.post('/api/rules/:id/run', async (req, reply) => {
    const rule = get('SELECT * FROM rules WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!rule) return httpError(reply, 404, 'Not found');
    const inbox = all("SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.user_id = ? AND f.special_use = '\\Inbox' ORDER BY m.date DESC LIMIT 2000", req.user.id);
    const matched = await runRule(req.user.id, rule, inbox);
    notify(req.user.id, 'mail:changed', {});
    return { ok: true, matched };
  });

  // ---- templates
  app.get('/api/templates', async (req) => all('SELECT id, name, subject, body_html AS bodyHtml FROM templates WHERE user_id = ? ORDER BY name', req.user.id));
  app.post('/api/templates', async (req) => ({ id: run('INSERT INTO templates (user_id, name, subject, body_html) VALUES (?, ?, ?, ?)', req.user.id, req.body.name, req.body.subject || '', req.body.bodyHtml || '').lastInsertRowid }));
  app.patch('/api/templates/:id', async (req) => { run('UPDATE templates SET name = COALESCE(?, name), subject = COALESCE(?, subject), body_html = COALESCE(?, body_html) WHERE id = ? AND user_id = ?', req.body.name ?? null, req.body.subject ?? null, req.body.bodyHtml ?? null, req.params.id, req.user.id); return { ok: true }; });
  app.delete('/api/templates/:id', async (req) => { run('DELETE FROM templates WHERE id = ? AND user_id = ?', req.params.id, req.user.id); return { ok: true }; });

  app.get('/api/search/parse', async (req) => parseQuery(req.query.q));

  // Second phase of search: messages found by meaning (embeddings) that keyword search did not return. The client
  // shows keyword results instantly and adds these when the AI answers; a busy AI server only delays this part.
  app.get('/api/search/semantic', async (req) => {
    const base = scope(req.user.id, reqSpace(req));
    const within = searchWithin(req.user.id, req.query, base);
    const sc = within ?? base;
    const f = parseQuery(req.query.q);
    const words = [...f.terms.filter((t) => t !== 'OR'), ...f.bodyTerms];
    if (!words.length) return { items: [] };
    const search = async (uid, sc) => {
      const query = await embedQuery(uid, words.join(' '));
      if (!query) return { items: [], unavailable: true };
      const exclude = new Set(ids(req.query.exclude));
      // With operators (from:, received:…) most matches by meaning are filtered out below: ask for more of them.
      const hits = goodHits(await messageHits(uid, query, hasOperators(f) ? 200 : 40, sc)).filter((h) => !exclude.has(h.id));
      if (!hits.length) return { items: [] };
      const { where, params } = buildWhere(uid, { ...f, terms: [], bodyTerms: [] }, sc);
      const rows = all(`SELECT ${LIST_COLS} FROM messages m LEFT JOIN ai_insights i ON i.message_id = m.id WHERE ${where.join(' AND ')} AND m.id IN (${hits.map(() => '?').join(',')})`, ...params, ...hits.map((h) => h.id));
      const byId = new Map(rows.map((r) => [r.id, r]));
      const open = openChecker(uid);
      let found = hits.map((h) => byId.get(h.id)).filter(Boolean);
      if (req.query.threads !== '0' && getSettings(uid).ui.conversationView) {
        const shown = exclude.size ? all(`SELECT DISTINCT thread_id AS t FROM messages WHERE user_id = ? AND id IN (${[...exclude].map(() => '?').join(',')})`, uid, ...exclude).map((r) => r.t) : [];
        found = oneByThread(uid, found, sc, new Set(shown));
      }
      return { items: found.slice(0, 20).map((r) => listItem(r, open)) };
    };
    const own = await search(req.user.id, sc);
    const rest = await Promise.all((sc ? [] : mergedSpaces(req)).map(async (sp) => ({ sp, r: await search(sp.id, null).catch(() => ({ items: [] })) })));
    return { ...own, items: [...own.items, ...rest.flatMap(({ sp, r }) => r.items.map((m) => ({ ...m, owner: sp.id, ownerName: sp.name })))] };
  });
}

export { buildWhere };
