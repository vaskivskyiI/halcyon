// Periodic housekeeping: outbox delivery, snooze wake-ups, event reminders, daily brief precomputation, DAV sync.
import { db, all, get, run, json, now } from './db/index.js';
import { processOutbox, syncDraftsToServer } from './mail/send.js';
import { regroupConversations, repairSearchIndex } from './mail/store.js';
import { wakeSnoozed, finishDeletes } from './mail/actions.js';
import { listRange } from './calendar/repo.js';
import { eventReminder, taskReminder, dueReminders } from './notify-actions.js';
import { syncCalDav } from './calendar/caldav.js';
import { dropStarters } from './bootstrap.js';
import { syncCardDav } from './contacts/carddav.js';
import { enqueue } from './ai/queue.js';
import { backfillAnalysis, purgeMemory, backfillUnsubscribe } from './mail/pipeline.js';
import { backfillListInfo } from './mail/lists.js';
import { mergeAllTopics } from './ai/topics.js';
import { weeklyCleanupNotice } from './mail/cleanup.js';
import { listSpaces } from './spaces.js';
import { expireInsights, reanalyzeOpen, reanalyzeItems, reanalyzeRecent } from './ai/tasks.js';
import { seedCorrespondents, scheduleProfiles } from './ai/profiles.js';
import { getSettings } from './settings.js';
import { notify } from './util/events.js';
import { logger } from './util/log.js';
import { markRepliedHistory } from './ai/open-items.js';
import { syncLinked } from './calendar/linked.js';
import { cleanUploads } from './mail/uploads.js';
import { notifyUser, sweepNotifications } from './notifications.js';
import { learnFocusSendersSoon } from './focus.js';
import { autoRetry } from './mail/retry.js';
import { scanAll } from './contacts/review.js';
import { track } from './util/activity.js';

const log = logger('scheduler');
const davBusy = new Map();
/** The last calendar / contacts sync of each account: { at, calendars, books, error, retry, retryAt } (problems panel). */
export const davStatus = new Map();
/**
 * A sync that failed for a passing reason (the server or its proxy restarting: 502-504, no connection) is tried again
 * soon, with growing pauses, before the 10-minute cycle takes over; the first quick retries are not reported.
 */
export const DAV_RETRY = [5, 15, 30, 60, 120, 300].map((s) => s * 1000);
export const DAV_QUIET = 3;
const davRetries = new Map();
const passing = (error) => /\b50[234]\b|bad gateway|service unavailable|gateway time-?out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|could not be reached|cannot find (homeUrl|principalUrl|calendarHome|addressBookHome)/i.test(error);

/**
 * A server that says "too many requests" (Google's quota: 429 RESOURCE_EXHAUSTED) is left alone for a growing pause —
 * asking every 10 minutes keeps the quota used up. Per account and service; what is already here stays. Google is also
 * asked at most every 30 minutes unless something waits to be saved. A sync the user asks for always runs.
 */
export const DAV_HOLD = [15, 30, 60, 120, 240, 360].map((m) => m * 60e3);
export const DAV_GOOGLE_GAP = 30 * 60e3;
export const davHold = new Map();
export const davLast = new Map();
export const rateLimited = (e) => /\b429\b|too many requests|resource.{0,3}exhausted|rate.?limit/i.test(String(e?.message || e));
const isGoogle = (url) => /\/\/([^/]*\.)?google(apis|usercontent)?\.com/i.test(String(url));

/**
 * Calendars and contacts of an account from its CalDAV / CardDAV server. Returns { calendars, books, error }: how many
 * were found (none found is reported too — a wrong address often answers with an empty list, not an error).
 */
export function syncDav(account, { asked = false } = {}) {
  if (davBusy.has(account.id)) return davBusy.get(account.id);
  const end = track('dav', 'Calendars & contacts sync', { accountId: account.id, userId: account.user_id, asked });
  const run = (async () => {
    // asked: the user is waiting for it (saved the account, pressed retry) — a problem is shown at once.
    const out = { at: Date.now(), calendars: null, books: null, error: null, asked };
    const fail = (text) => { out.error = [out.error, text].filter(Boolean).join(' · '); };
    const step = async (kind, label, url, waiting, fn) => {
      const key = `${account.id}:${kind}`, hold = davHold.get(key);
      if (!asked && hold?.until > Date.now()) { fail(hold.error); out.limited = true; out.retryAt = Math.max(out.retryAt || 0, hold.until); return undefined; }
      if (!asked && !waiting && isGoogle(url) && Date.now() - (davLast.get(key) || 0) < DAV_GOOGLE_GAP) return undefined;
      try {
        const r = await fn();
        davHold.delete(key); davLast.set(key, Date.now());
        return r;
      } catch (e) {
        if (!rateLimited(e)) { fail(`${label}: ${davReason(e)}`); return undefined; }
        const n = hold?.n || 0, until = Date.now() + DAV_HOLD[Math.min(n, DAV_HOLD.length - 1)];
        const error = `${label}: the server allows only so many requests and asks to wait. What is here stays`;
        davHold.set(key, { until, n: n + 1, error });
        fail(error); out.limited = true; out.retryAt = Math.max(out.retryAt || 0, until);
        return undefined;
      }
    };
    try {
      if (account.caldav_url) {
        const r = await step('cal', 'Calendars (CalDAV)', account.caldav_url, !!get('SELECT 1 AS x FROM events e JOIN calendars c ON c.id = e.calendar_id WHERE c.account_id = ? AND e.dirty = 1 LIMIT 1', account.id), () => syncCalDav(account).then((x) => x || {}));
        if (r) { out.calendars = r.calendars ?? 0; out.taskLists = r.taskLists ?? 0; }
      }
      if (account.carddav_url) {
        const r = await step('card', 'Contacts (CardDAV)', account.carddav_url, !!get('SELECT 1 AS x FROM contacts c JOIN address_books b ON b.id = c.address_book_id WHERE b.account_id = ? AND c.dirty = 1 LIMIT 1', account.id), () => syncCardDav(account).then((x) => x || {}));
        if (r) out.books = r.books ?? 0;
      }
      if (!out.error && out.calendars === 0) out.error = 'Calendars (CalDAV): the server lists no calendars at this address — check the URL (e.g. https://cloud.example.com/remote.php/dav) and the DAV username';
      if (!out.error && out.books === 0) out.error = 'Contacts (CardDAV): the server lists no address books at this address — check the URL and the DAV username';
      if (out.error) log.warn(`DAV sync ${account.email}: ${out.error}`);
      if (out.error && !out.limited && (asked || !(passing(out.error) && (davRetries.get(account.id) || 0) < DAV_QUIET))) notify(account.user_id, 'dav:error', { accountId: account.id, error: out.error });
      if (out.calendars || out.books) dropStarters(account.user_id);
      notify(account.user_id, 'calendar:changed', {});
      notify(account.user_id, 'contacts:changed', {});
      if (out.taskLists) notify(account.user_id, 'tasks:changed', {});
    } finally {
      const n = davRetries.get(account.id) || 0;
      if (out.error && passing(out.error) && n < DAV_RETRY.length) {
        Object.assign(out, { retry: n + 1, retryAt: Date.now() + DAV_RETRY[n] });
        davRetries.set(account.id, n + 1);
        setTimeout(() => { const a = get('SELECT * FROM accounts WHERE id = ?', account.id); if (a) syncDav(a, { asked }); }, DAV_RETRY[n]).unref();
      } else if (!out.error) davRetries.delete(account.id);
      davStatus.set(account.id, out);
      davBusy.delete(account.id);
      end();
    }
    return out;
  })();
  davBusy.set(account.id, run);
  return run;
}

// What the user can act on: wrong password, wrong address, server not reachable.
function davReason(e) {
  const m = String(e?.message || e);
  if (/401|unauthori[sz]ed|invalid credentials/i.test(m)) return 'the server refused the username or password (set the DAV username / password if they differ from the mail login)';
  if (/404|not found/i.test(m)) return `nothing found at this address (${m})`;
  const cause = `${e.cause?.code || ''} ${e.cause?.message || ''}`;
  if (/self.signed|unable to verify|CERT_|leaf signature/i.test(`${m} ${cause}`)) return `the server's certificate is not trusted (${e.cause?.code || e.cause?.message || m}) — add its certificate authority in the account, or choose not to check it`;
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|certificate/i.test(m)) return `the server could not be reached (${e.cause?.code || m})`;
  return m;
}

function checkReminders() {
  const t = now();
  for (const u of all('SELECT id FROM users')) {
    if (!getSettings(u.id).notifications.reminders) continue;
    const upcoming = listRange(u.id, t - 60e3, t + 24 * 3600e3, null, { includeInfo: false });
    for (const e of upcoming) {
      if (e.status === 'cancelled') continue;
      for (const min of e.reminders || []) {
        const fireAt = e.start - min * 60e3;
        if (fireAt <= t && fireAt > t - 10 * 60e3) {
          const key = e.occurrence || e.start;
          if (get('SELECT 1 AS x FROM reminders_sent WHERE event_id = ? AND occurrence = ?', e.id, key * 1000 + min)) continue;
          run('INSERT OR IGNORE INTO reminders_sent (event_id, occurrence) VALUES (?, ?)', e.id, key * 1000 + min);
          notify(u.id, 'reminder', { eventId: e.id, title: e.title, start: e.start, location: e.location, onlineMeeting: e.onlineMeeting });
          notifyUser(u.id, 'reminder', eventReminder(u.id, e, e.start));
        }
      }
    }
    // Task due reminders
    for (const task of all('SELECT * FROM tasks WHERE user_id = ? AND done = 0 AND due BETWEEN ? AND ?', u.id, t - 60e3, t)) {
      notify(u.id, 'reminder', { taskId: task.id, title: task.title, start: task.due });
      notifyUser(u.id, 'reminder', taskReminder(task));
    }
  }
  // Snoozed from their notification.
  for (const r of dueReminders(t)) if (getSettings(r.userId).notifications.reminders) notifyUser(r.userId, 'reminder', r.data);
}

// Writing style learned from sent mail: refreshed weekly.
function scheduleStyle() {
  for (const u of all('SELECT id FROM users')) {
    const s = getSettings(u.id).ai;
    // What the AI knows about the people the user writes with, and about the user (ai/profiles.js).
    if (s.enabled) {
      try { seedCorrespondents(u.id); scheduleProfiles(u.id); } catch (e) { log.error(e); }
      if (s.learnAboutMe !== false && now() - (s.learnedAboutMeAt || 0) > 30 * 864e5
        && !get("SELECT 1 AS x FROM ai_jobs WHERE user_id = ? AND type = 'aboutme' AND (status IN ('queued', 'running') OR updated_at > ?)", u.id, now() - 864e5)) {
        enqueue(u.id, 'aboutme', 'aboutme', 3, { force: true });
      }
    }
    if (!s.enabled || !s.learnStyle || now() - (s.learnedStyleAt || 0) < 7 * 864e5) continue;
    // At most one attempt a day (e.g. while there is too little sent mail to learn from).
    if (get("SELECT 1 AS x FROM ai_jobs WHERE user_id = ? AND type = 'style' AND (status IN ('queued', 'running') OR updated_at > ?)", u.id, now() - 864e5)) continue;
    enqueue(u.id, 'style', 'style', 4, { force: true });
  }
}

function scheduleBriefs() {
  const d = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const day = d.toISOString().slice(0, 10);
  for (const u of all('SELECT id FROM users')) {
    const s = getSettings(u.id);
    if (!s.ai.enabled || !s.ai.dailyBrief) continue;
    // Generate ahead of brief time (30 min earlier) so it is ready when the user opens the app.
    const [h, m] = s.ai.briefTime.split(':').map(Number);
    const target = new Date(d); target.setHours(h, m - 30, 0, 0);
    // One brief for everything and one per space (e.g. a Work-only brief).
    for (const key of [day, ...listSpaces(u.id).map((sp) => `${day}@${sp}`)]) {
      if (d >= target && !get('SELECT 1 AS x FROM briefs WHERE user_id = ? AND day = ?', u.id, key)) enqueue(u.id, 'brief', key, 60);
    }
  }
  return hhmm;
}

// Each periodic job is tracked by name (admin activity view: what runs now, how often and how long it takes).
const job = (name, fn) => () => {
  const end = track('scheduled', name);
  let r;
  try { r = fn(); } catch (e) { end(); log.error(e); return; }
  if (r && typeof r.then === 'function') r.catch((e) => log.error(e)).finally(end); else end();
};

export function startScheduler() {
  setInterval(job('Outbox', processOutbox), 2000).unref();
  setInterval(job('Drafts to server', syncDraftsToServer), 30e3).unref();
  setInterval(job('Notifications taken back', sweepNotifications), 10e3).unref();
  setInterval(job('Snoozes, reminders, briefs', () => { wakeSnoozed(); finishDeletes(); checkReminders(); scheduleBriefs(); }), 30e3).unref();
  const davAll = job('Start calendar & contacts syncs', () => { for (const a of all('SELECT * FROM accounts WHERE caldav_url IS NOT NULL OR carddav_url IS NOT NULL')) syncDav(a); });
  setTimeout(davAll, 5e3).unref();
  // Catch up on mail that was never queued for AI (e.g. arrived while AI was off); cheap when nothing is missing.
  const backfillAll = job('AI backfill check', async () => { for (const u of all('SELECT id FROM users')) { try { await backfillAnalysis(u.id); } catch (e) { log.error(e); } } });
  setTimeout(backfillAll, 15e3).unref();
  setTimeout(job('Regroup conversations', regroupConversations), 20e3).unref();
  setTimeout(job('Check the search index', repairSearchIndex), 25e3).unref();
  setTimeout(job('Mark replied history', markRepliedHistory), 40e3).unref();
  setTimeout(job('Unsubscribe headers of stored mail', async () => { await backfillUnsubscribe(); await backfillListInfo(); }), 45e3).unref();
  setTimeout(job('Re-analyse open items', () => { reanalyzeOpen(); reanalyzeItems(); reanalyzeRecent(); }), 50e3).unref();
  // Near-duplicate topics (ai/topics.js) merged soon after start and then daily.
  setTimeout(job('Merge similar topics', mergeAllTopics), 55e3).unref();
  setInterval(job('Merge similar topics', mergeAllTopics), 864e5).unref();
  // Tidy-up suggestions told once a week (checked every few hours).
  setInterval(job('Tidy-up suggestions', weeklyCleanupNotice), 4 * 3600e3).unref();
  setInterval(job('Database optimise', () => db.pragma('optimize')), 6 * 3600e3).unref();
  setInterval(backfillAll, 15 * 60e3).unref();
  setInterval(job('Purge memory', async () => { await purgeMemory(); run('DELETE FROM insight_archive WHERE created_at < ?', now() - 7 * 864e5); }), 3600e3).unref();
  setInterval(job('Expire insights', expireInsights), 2 * 60e3).unref();
  setInterval(job('Clean uploads', cleanUploads), 864e5).unref();
  setInterval(job('Focused senders', () => { for (const u of all('SELECT id FROM users')) learnFocusSendersSoon(u.id); }), 3600e3).unref();
  // Linked event copies follow their originals (subscriptions and server calendars change them in the background).
  setInterval(job('Linked event copies', syncLinked), 60e3).unref();
  const style = job('Style, profiles, about me', scheduleStyle);
  setTimeout(style, 60e3).unref();
  setInterval(style, 6 * 3600e3).unref();
  setInterval(davAll, 10 * 60e3).unref();
  // Contact tidying suggestions, once a day per user (contacts/review.js).
  setInterval(job('Contact tidying', scanAll), 3600e3).unref();
  // Failed server changes, unreachable sends, unsaved sent copies, SMTP warnings: tried again by themselves (mail/retry.js).
  setInterval(job('Automatic retries', autoRetry), 20e3).unref();
  // Clean up old reminder markers.
  setInterval(job('Old reminder markers', () => run('DELETE FROM reminders_sent WHERE occurrence < ?', (now() - 7 * 864e5) * 1000)), 3600e3).unref();
}
