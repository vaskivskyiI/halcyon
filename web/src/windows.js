// Separate windows, as in Outlook or Apple Mail: an email, a message being written or an attached email opens in a
// window of its own (#/window/<kind>/…). The desktop apps make these real windows (desktop/main.js, the Windows app's
// PopupForm); a browser opens a popup. Each window is a page of its own: what it needs is handed over through
// localStorage (same origin), and it talks to the main window through a BroadcastChannel.

const WIN = /^#\/?window\//;
/** This page is a separate window (not the main app). */
export const isPopup = () => WIN.test(location.hash);

const SIZES = { message: [980, 860], compose: [860, 780], attached: [900, 820] };
const base = () => `${location.origin}${location.pathname}`;

/** Opens #/window/<kind>/… in a window of its own. */
export function openWindow(hash, kind = 'message') {
  const [w, h] = SIZES[kind] || SIZES.message;
  const left = Math.max(0, (window.screenX || 0) + 60 + Math.round(Math.random() * 40));
  const top = Math.max(0, (window.screenY || 0) + 40 + Math.round(Math.random() * 40));
  // A name of its own each time: a second email opens a second window, as in Outlook.
  return window.open(`${base()}${hash}`, `halcyon-${kind}-${Date.now().toString(36)}`, `popup,width=${w},height=${h},left=${left},top=${top}`);
}

export const openMessageWindow = (id) => openWindow(`#/window/message/${id}`, 'message');
export const openAttachedWindow = (messageId, index) => openWindow(`#/window/attached/${messageId}/${encodeURIComponent(index)}`, 'attached');

// What a compose window starts with (recipients, quoted text, attachments…), picked up once by the new window.
const KEY = 'halcyon.win.';
export function openComposeWindow(init = {}) {
  const key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  try {
    // Left-overs of windows that never opened (blocked popup) are dropped after a day.
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(KEY) && Date.now() - parseInt(k.slice(KEY.length, KEY.length + 8), 36) > 864e5) localStorage.removeItem(k);
    }
    localStorage.setItem(KEY + key, JSON.stringify(init));
  } catch { return null; }
  return openWindow(`#/window/compose/${key}`, 'compose');
}
export function takeComposeInit(key) {
  try {
    const v = localStorage.getItem(KEY + key);
    // Kept for a reload of the window (F5); removed when the window closes.
    if (v) window.addEventListener('pagehide', () => { try { localStorage.removeItem(KEY + key); } catch {} });
    return v ? JSON.parse(v) : null;
  } catch { return null; }
}

// New messages, replies and forwards in a window of their own: a choice per device (Settings → Mail); on by default in
// the desktop apps, where windows are real windows, off in the browser (popups).
const PREF = 'halcyon.composeWindow';
export function composeInWindow() {
  if (isPopup() && /^#\/?window\/compose/.test(location.hash)) return false;
  if (matchMedia?.('(max-width: 760px)').matches) return false; // phone-sized: no windows
  try { const v = localStorage.getItem(PREF); if (v != null) return v === '1'; } catch {}
  return !!window.halcyonDesktop;
}
export function setComposeInWindow(on) { try { localStorage.setItem(PREF, on ? '1' : '0'); } catch {} }

// Between the windows of the app (same browser profile / desktop app).
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('halcyon-windows') : null;
export function broadcast(msg) { try { channel?.postMessage(msg); } catch {} }
export function onBroadcast(fn) {
  if (!channel) return () => {};
  const h = (e) => fn(e.data || {});
  channel.addEventListener('message', h);
  return () => channel.removeEventListener('message', h);
}

/** From a separate window: show a place of the app (calendar, contact…) in the main window. */
export function showInMain(hash) {
  const desk = window.halcyonDesktop;
  if (desk?.openRoute) { desk.openRoute(hash); return; }
  try {
    if (window.opener && !window.opener.closed && window.opener.location.origin === location.origin) {
      window.opener.location.hash = hash;
      window.opener.focus();
      return;
    }
  } catch { /* another origin */ }
  window.open(`${base()}${hash}`, 'halcyon-main');
}
