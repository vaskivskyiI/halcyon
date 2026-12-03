import { store } from './store.js';
import { isPopup, showInMain } from './windows.js';

// Ctrl+Z undoes what was done last, step by step: every toast with an Undo button adds its undo here (also after the
// toast is gone), and actions without a toast (read, flag…) add theirs with pushUndo. Each one runs at most once.
const undoStack = [];
export function pushUndo(label, fn) {
  let done = false;
  const once = () => { if (done) return undefined; done = true; const i = undoStack.indexOf(entry); if (i >= 0) undoStack.splice(i, 1); return fn(); };
  const entry = { label, run: once };
  undoStack.push(entry);
  if (undoStack.length > 50) undoStack.shift();
  return once;
}
export async function undoLast() {
  const u = undoStack[undoStack.length - 1];
  if (!u) { toast('Nothing to undo'); return; }
  try { await u.run(); } catch (e) { toastError(e); }
}

export function toast(message, opts = {}) {
  if (opts.action?.label === 'Undo') opts = { ...opts, action: { ...opts.action, onClick: pushUndo(message, opts.action.onClick) } };
  const id = Math.random().toString(36).slice(2);
  store.set((s) => ({ toasts: [...s.toasts, { id, message, ...opts }] }));
  if (!opts.sticky) setTimeout(() => dismissToast(id), opts.duration || (opts.action ? 8000 : 4000));
  return id;
}
export const dismissToast = (id) => store.set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
export const toastError = (e) => toast(e?.message || String(e), { kind: 'error' });

const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export function fmtListDate(ms) {
  const d = new Date(ms), now = new Date();
  if (sameDay(d, now)) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (sameDay(d, y)) return 'Yesterday';
  if (now - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: 'short' });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return d.toLocaleDateString();
}
export const fmtFull = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);

export function initials(name = '') {
  const p = name.replace(/[<>"@].*$/, '').trim().split(/\s+/).filter(Boolean);
  return ((p[0]?.[0] || '?') + (p[1]?.[0] || '')).toUpperCase();
}
export function colorFor(s = '') {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 48%)`;
}

export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const textToHtml = (t) => String(t || '').split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
export const htmlToText = (h) => { const d = document.createElement('div'); d.innerHTML = h; return d.innerText; };

export const addrLabel = (a) => (a?.name ? a.name : a?.address || '');
export const addrFull = (a) => (a?.name ? `${a.name} <${a.address}>` : a?.address || '');

// In a separate window (windows.js) another place of the app opens in the main window; the window stays as it is.
export function navigate(hash) {
  if (isPopup() && !/^#\/?window\//.test(hash)) { showInMain(hash); return; }
  if (location.hash !== hash) location.hash = hash;
}

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

export function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
export function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
export function startOfWeek(d, weekStart = 1) { const x = startOfDay(d); const diff = (x.getDay() - weekStart + 7) % 7; return addDays(x, -diff); }
export const toLocalInput = (ms) => { const d = new Date(ms); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
export const toDateInput = (ms) => toLocalInput(ms).slice(0, 10);

const shownHere = new Map(); // tag → the Notification this page showed
// The desktop app (Electron) shows its own rich notifications (desktop/notify.js): toasts with an icon per kind and
// buttons; a click comes back here with the id (its onClick knows the place and the shared space).
const deskClicks = new Map(); // id → onClick
let deskSeq = 0, deskListening = false;
function deskNotify(desk, title, body, onClick, { silent, tag, data }) {
  if (!deskListening) {
    deskListening = true;
    desk.onNotification((m) => {
      if (m?.type === 'action') { window.dispatchEvent(new CustomEvent('halcyon:notification-action', { detail: { ref: m.ref, action: m.action, tag: m.tag, as: m.as } })); return; }
      const f = deskClicks.get(m?.id);
      deskClicks.delete(m?.id);
      if (f) f(); else if (typeof m?.route === 'string' && m.route.startsWith('#/')) location.hash = m.route;
    });
  }
  const id = ++deskSeq;
  deskClicks.set(id, onClick);
  if (deskClicks.size > 200) deskClicks.delete(deskClicks.keys().next().value);
  desk.notify({ id, title: String(title || ''), body: String(body || ''), tag: tag || '', silent: !!silent, route: typeof data?.url === 'string' ? data.url : '',
    ref: typeof data?.ref === 'string' ? data.ref : '', actions: Array.isArray(data?.actions) ? data.actions : [], as: data?.as == null ? '' : String(data.as), important: !!data?.important });
}

/** data: { url, ref, actions, as } — the desktop apps draw the actions as buttons on their toasts (desktop/notify.js,
 *  windows/Halcyon/Bridge.js). */
export function notifyDesktop(title, body, onClick, { silent = false, tag, data } = {}) {
  const desk = window.halcyonDesktop;
  if (desk?.notify && desk.onNotification) { deskNotify(desk, title, body, onClick, { silent, tag, data }); return; }
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const n = new Notification(title, { body, icon: './icon-192.png', silent, tag, data });
  if (tag) shownHere.set(tag, n);
  n.onclick = () => { window.halcyonDesktop?.show?.(); window.focus(); onClick?.(); n.close(); };
}
/** Notifications that no longer apply (the mail was read, the task done …; server notifications.js): the page's own
 *  and the service worker's are closed. */
export async function closeShown(tags) {
  for (const t of tags) { shownHere.get(t)?.close(); shownHere.delete(t); window.halcyonDesktop?.closeNotification?.(t); }
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const n of (await reg?.getNotifications()) || []) if (tags.includes(n.tag)) n.close();
  } catch { /* no service worker here */ }
}

export const CATEGORY_COLORS = {
  personal: '#ec4899', work: '#2563eb', finance: '#16a34a', shopping: '#f59e0b', travel: '#06b6d4', newsletter: '#8b5cf6', promotion: '#a855f7',
  social: '#0ea5e9', notification: '#64748b', security: '#dc2626', calendar: '#14b8a6', support: '#f97316', other: '#6b7280',
};
