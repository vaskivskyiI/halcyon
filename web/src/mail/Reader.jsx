import { useEffect, useRef, useState, useCallback } from 'react';
import {
  Reply, ReplyAll, Forward, CloudOff, Archive, Trash2, AlertOctagon, Star, Clock, MoreHorizontal, Sparkles, Paperclip, Download, Image as ImageIcon,
  CalendarPlus, CalendarClock, CheckSquare, ListChecks, Languages, Printer, FileCode, BellOff, ArrowLeft, Tag, Folder, MailOpen, Mail as MailIcon, AlertTriangle, Check, HelpCircle, X as XIcon, MapPin, Video, RefreshCw,
  ThumbsUp, ThumbsDown, Hourglass, CornerUpLeft, PenLine, ClipboardCheck, Send, Pencil, ChevronDown, Zap, Maximize2, ShieldCheck, UserPlus, Pin, StickyNote, ChevronRight, Copy, Search,
  ArrowUpToLine, ArrowDownToLine,
} from 'lucide-react';
import { focusMenuItems, moveFocus } from './focus.js';
import { api, stream, onEvent } from '../api.js';
import { store } from '../store.js';
import { BackButton, jump } from '../back.js';
import { extraMenuItems, runQuickStep } from './extras.js';
import { fmtFull, fmtSize, addrLabel, addrFull, toast, toastError, navigate, textToHtml, escapeHtml, CATEGORY_COLORS } from '../util.js';
import { Avatar, useMenu, Spinner, Markdown, Modal } from '../components/common.jsx';
import { useDismiss } from '../dismiss.js';
import { openComposer, replyPayload, Composer } from './Composer.jsx';
import { openFile } from '../opening.js';
import { ATT_TYPE, attachmentDrop } from './attachDrop.js';
import { mailAction, snoozeOptions, confirmDelete, afterSend } from './mailActions.js';
import { EventEditor, showCalendarDate } from '../calendar/CalendarView.jsx';
import { EventPicker } from '../calendar/EventPicker.jsx';
import { TaskPicker } from '../tasks/TaskPicker.jsx';
import PersonProfile from '../components/PersonProfile.jsx';
import InkwellNotes from '../components/InkwellNotes.jsx';
import { loadFolders, setSpace } from '../data.js';
import { QUOTE_HEAD, splitPlainQuote } from '../../../server/src/util/quotes.js';
import { topicView, categoryView } from './MailView.jsx';
import { useHits, markText, markDom, unmarkDom, hasHit } from './highlight.js';
import { printConversations } from './print.js';
import { useLinkChecks, verdictOf, showTip, hideTip, guardOpen, markLinks, watchFrame, LinkTip } from './linkcheck.jsx';

// Recently opened conversations (per page load), shown instantly when reopened.
const threadCache = new Map();

// The server sends the unread messages among the last 20 of a conversation with their bodies (routes/mail.js).
const OPEN_UNREAD = 20;

// Bodies of folded messages, fetched when unfolded or ahead of time in the background (key: id + images).
const bodyCache = new Map();
const cacheBody = (k, f) => { bodyCache.delete(k); bodyCache.set(k, f); if (bodyCache.size > 300) bodyCache.delete(bodyCache.keys().next().value); };

export default function Reader({ id, view, replyNow = false }) {
  const [thread, setThread] = useState(null);
  const hits = useHits();
  // Ctrl+P in the mail view (MailView) prints the open conversation.
  const printRef = useRef();
  // Draft editors keep one identity while they are open (see editorKey below); drafts open in a compose window.
  const editorKeys = useRef(new Map());
  const editorOrder = useRef(new Map());
  const serverShown = useRef(new Set());
  const docked = store.use((s) => s.composers.map((c) => c.draftId || c.init?.draftId).filter(Boolean).join(','));
  useEffect(() => {
    const h = () => printRef.current?.();
    window.addEventListener('halcyon:print', h);
    return () => window.removeEventListener('halcyon:print', h);
  }, []);
  // Pin and note state of the open conversation (hooks stay above the early returns below).
  const [pinned, setPinned] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const openKey = thread?.current ? (thread.current.threadId || `m:${thread.current.id}`) : '';
  useEffect(() => {
    setNoteOpen(false);
    if (!openKey) return;
    api.get(`/api/messages/${thread.current.id}/pin`).then((r) => setPinned(r.pinned)).catch(() => {});
  }, [openKey]);
  const [loading, setLoading] = useState(false);
  const [allowImages, setAllowImages] = useState(false);
  const [expanded, setExpanded] = useState(new Set());
  const [eventDraft, setEventDraft] = useState(null);
  const [pickEvent, setPickEvent] = useState(null);
  const [pickTask, setPickTask] = useState(null);
  const [aiWorking, setAiWorking] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [openMenu, menuNode] = useMenu();
  const settings = store.use((s) => s.settings);
  const folders = store.use((s) => s.folders);
  const scroller = useRef();
  // Opening a conversation: start at its first unread message (as it was when opened), else at its draft, else at the top.
  const placedFor = useRef(null);
  // The AI card scrolled out of view: a folded copy floats at the top of the conversation.
  const aiRef = useRef(null);
  const [aiAway, setAiAway] = useState(false);
  const firstUnread = useRef(null);
  const labels = store.use((s) => s.labels);
  const quickSteps = store.use((s) => s.quickSteps);
  const conv = settings.ui.conversationView;

  // quiet: a live update of what is open, nothing the reader did. What is unfolded stays, a new message opens, a failed
  // request changes nothing.
  // Only the newest load may show its answer: one asked for a message clicked before (or a live refresh started
  // earlier) can come back later and must not replace what is open now.
  const openId = useRef(id);
  openId.current = id;
  const loadSeq = useRef(0);
  const expandedNow = useRef(expanded);
  expandedNow.current = expanded;
  const load = useCallback(async (images = allowImages, quiet = false) => {
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current || openId.current !== id;
    if (!id) { setThread(null); return; }
    if (!quiet) setLoading(true);
    try {
      const m = await api.get(`/api/messages/${id}${images ? '?images=1' : ''}`);
      if (stale()) return;
      let data = { messages: [m], summary: null };
      const tid = m.threadId && encodeURIComponent(m.threadId);
      const [th, mu] = await Promise.all([
        conv && tid ? api.get(`/api/threads/${tid}?full=${[id, ...(quiet ? expandedNow.current : [])].join(',')}${images ? '&images=1' : ''}`) : null,
        tid ? api.get(`/api/threads/${tid}/muted`).catch(() => ({})) : {},
      ]);
      if (th?.messages.length) data = th;
      const muted = !!mu?.muted;
      if (stale()) return;
      const t = { ...data, related: data.related || m.related || { tasks: [], events: [], drafts: [] }, current: m, muted };
      setThread(quiet ? (cur) => ({ ...t, translations: cur?.translations }) : t);
      store.set({ focusAccountId: m.accountId }); // new mail defaults to the account of the message being read
      const last = data.messages[data.messages.length - 1];
      // Unread messages open unfolded — in a very long conversation only those among the last ones (OPEN_UNREAD).
      const unreadIds = data.messages.slice(-OPEN_UNREAD).filter((x) => !x.isRead).map((x) => x.id);
      const ex = new Set([m.id, last.id, ...unreadIds]);
      setExpanded(quiet ? (cur) => new Set([...cur, ...unreadIds]) : ex);
      if (!images) { threadCache.delete(id); threadCache.set(id, { thread: t, expanded: ex }); if (threadCache.size > 40) threadCache.delete(threadCache.keys().next().value); }
    } catch (e) {
      if (stale() || (quiet && e.status !== 404)) return;
      setThread(null);
      threadCache.delete(id);
      // Gone (moved or deleted, here or by another mail app): say so and refresh the list instead of an error.
      if (e.status === 404) window.dispatchEvent(new Event('halcyon:poll')); else toastError(e);
    } finally { if (seq === loadSeq.current) setLoading(false); }
  }, [id, conv, allowImages]);

  useEffect(() => {
    if (!thread || thread.current?.id !== Number(id) || placedFor.current === id) return;
    placedFor.current = id;
    const unread = thread.messages.slice(-OPEN_UNREAD).find((m) => !m.isRead && !m.isDraft);
    firstUnread.current = unread?.id || null;
    // All read but a reply is being written (a draft in Drafts, a Halcyon draft, an unfinished quick reply): go there.
    // Drafts open asynchronously, so look for a few frames.
    const rel = thread.related?.drafts || [];
    const hasDraft = !unread && (rel.length > 0 || thread.messages.some(isDraftMsg));
    const quick = rel.some((d) => d.quick);
    let tries = 0;
    // What appears or grows above it afterwards (notes, the AI card, images in the messages above) must not push the
    // first unread message away: it is held at the top for a few seconds, until the user scrolls themselves.
    const hold = (el) => {
      const s = scroller.current;
      let stop = false;
      const quit = () => { stop = true; };
      const inputs = ['wheel', 'touchstart', 'keydown', 'mousedown'];
      inputs.forEach((t) => s.addEventListener(t, quit, { passive: true, once: true }));
      const top = () => el.getBoundingClientRect().top - s.getBoundingClientRect().top;
      const want = top();
      const until = Date.now() + 4000;
      const tick = () => {
        if (stop || placedFor.current !== id || !el.isConnected || Date.now() > until) { inputs.forEach((t) => s.removeEventListener(t, quit)); return; }
        if (Math.abs(top() - want) > 2) el.scrollIntoView({ block: 'start' });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    const place = () => {
      const s = scroller.current;
      if (!s || placedFor.current !== id) return;
      if (unread) {
        const el = s.querySelector(`[data-msg="${unread.id}"]`);
        if (el && thread.messages.length > 1) { el.scrollIntoView({ block: 'start' }); hold(el); } else s.scrollTop = 0;
        return;
      }
      if (!hasDraft) { s.scrollTop = 0; return; }
      const el = s.querySelector('.composer.inline') || (quick && tries > 5 ? s.querySelector('.quick-reply') : null);
      if (el) el.scrollIntoView({ block: 'start' });
      else if (++tries < 30) requestAnimationFrame(place);
    };
    requestAnimationFrame(place);
  }, [thread, id]);

  // A folded message of a long conversation comes without its body: asked for when it is unfolded.
  const fetchingBody = useRef(new Set());
  const fullOf = async (m) => {
    const k = `${m.id}:${allowImages ? 1 : 0}`;
    let f = bodyCache.get(k);
    if (!f) { f = await api.get(`/api/messages/${m.id}${allowImages ? '?images=1' : ''}`); cacheBody(k, f); }
    return { ...f, isRead: m.isRead };
  };
  useEffect(() => {
    for (const m of thread?.messages || []) {
      if (!m.partial || !expanded.has(m.id) || fetchingBody.current.has(m.id)) continue;
      fetchingBody.current.add(m.id);
      fullOf(m).then((f) => setThread((t) => t && { ...t, messages: t.messages.map((x) => (x.id === m.id ? f : x)) }))
        .catch(() => {}).finally(() => fetchingBody.current.delete(m.id));
    }
  }, [expanded, thread]);

  // Once the conversation is shown, the bodies of its folded messages are fetched one by one in the background, newest
  // first, so unfolding one does not wait. Stops when another message is opened or the reader closes.
  const partialKey = thread?.current?.id === Number(id) ? thread.messages.filter((m) => m.partial).map((m) => m.id).join(',') : '';
  useEffect(() => {
    if (!partialKey) return undefined;
    let stop = false;
    const todo = partialKey.split(',').map(Number).reverse();
    const images = allowImages ? 1 : 0;
    const next = async () => {
      while (!stop && todo.length) {
        const mid = todo.shift();
        const k = `${mid}:${images}`;
        if (bodyCache.has(k)) continue;
        try { cacheBody(k, await api.get(`/api/messages/${mid}${images ? '?images=1' : ''}`)); } catch { return; }
        await new Promise((r) => setTimeout(r, 100)); // leaves the server room for what the user does meanwhile
      }
    };
    const t = setTimeout(next, 1000);
    return () => { stop = true; clearTimeout(t); };
  }, [partialKey, id, allowImages]);

  // Opened = read (after the configured delay, if it is still the message shown): every unread message shown here.
  // Runs again whenever what is unread changes (a cached copy is shown first, then the fresh one), and always includes
  // the message that was opened (the conversation may show another copy of it, e.g. the one in Archive).
  const unreadKey = thread?.current?.id === Number(id)
    ? [...new Set([...(thread.messages || []).filter((x) => !x.isRead).map((x) => x.id), ...(thread.current.isRead ? [] : [thread.current.id])])].join(',') : '';
  // Each message once per opening: when the server keeps it unread (it refused the change, or reported an older state)
  // marking it again would make the list flicker between read and unread without end.
  const markedRead = useRef({ id: null, ids: new Set() });
  if (markedRead.current.id !== id) markedRead.current = { id, ids: new Set() };
  useEffect(() => {
    const done = markedRead.current.ids;
    const unread = unreadKey ? unreadKey.split(',').map(Number).filter((x) => !done.has(x)) : [];
    const delay = settings.mail.markReadAfterMs;
    if (!unread.length || delay < 0 || store.get().readOnly) return undefined; // read-only session: nothing changes
    const t = setTimeout(() => {
      if (location.hash.replace(/[?].*$/, '').split('/').pop() !== String(id)) return; // still the message shown
      unread.forEach((x) => done.add(x));
      api.post('/api/messages/actions', { ids: unread, action: 'read' }).then(() => loadFolders()).catch(() => {});
      setThread((th) => th && { ...th, current: { ...th.current, isRead: true }, messages: th.messages.map((x) => (unread.includes(x.id) ? { ...x, isRead: true } : x)) });
      window.dispatchEvent(new CustomEvent('halcyon:read', { detail: { ids: unread, threadId: thread?.current?.threadId } }));
    }, delay);
    return () => clearTimeout(t);
  }, [unreadKey]);

  useEffect(() => {
    setAllowImages(false); setShowAll(false);
    // A conversation opened before shows at once; the fresh copy replaces it when it arrives.
    // Another one not seen before: a spinner, not the previous conversation, until it arrives.
    const c = conv && threadCache.get(id);
    if (c) { setThread(c.thread); setExpanded(c.expanded); } else setThread(null);
    load(false);
  }, [id, conv]);

  useEffect(() => onEvent((e) => {
    if (!thread) return;
    if (e.type === 'ai:insight' && thread.messages.some((m) => m.id === e.payload.messageId)) {
      setThread((t) => ({ ...t, messages: t.messages.map((m) => (m.id === e.payload.messageId ? { ...m, insight: e.payload.insight } : m)), current: t.current.id === e.payload.messageId ? { ...t.current, insight: e.payload.insight } : t.current }));
    }
    if (e.type === 'ai:thread' && e.payload.threadId === thread.current.threadId) setThread((t) => ({ ...t, summary: e.payload.summary }));
    if (e.type === 'ai:draft' && thread.messages.some((m) => m.id === e.payload.messageId)) load();
    // A reply was just delivered: show it in the conversation.
    if (e.type === 'mail:sent') load();
  }), [thread]);
  // Whatever changes around the open message shows at once: a task or event made from it, flags, labels, new replies.
  const liveTimer = useRef();
  useEffect(() => {
    const later = () => { clearTimeout(liveTimer.current); liveTimer.current = setTimeout(() => load(allowImages, true), 250); };
    const off = onEvent((e) => { if (['tasks:changed', 'calendar:changed', 'mail:changed', 'mail:new'].includes(e.type) || (e.type === 'folder:synced' && e.payload?.newCount)) later(); });
    // Also without the live connection (a proxy that drops it).
    const mutated = (e) => { if (/^\/api\/(tasks|events)/.test(e.detail?.url || '')) later(); };
    window.addEventListener('halcyon:mutated', mutated);
    window.addEventListener('halcyon:poll', later);
    return () => { off(); clearTimeout(liveTimer.current); window.removeEventListener('halcyon:mutated', mutated); window.removeEventListener('halcyon:poll', later); };
  }, [load]);
  useEffect(() => { const h = () => load(); window.addEventListener('halcyon:sent', h); return () => window.removeEventListener('halcyon:sent', h); }, [thread]);
  // The open conversation is refreshed when fresh data comes (after the saved copy was shown, back online, …).
  useEffect(() => { const h = () => id && load(); window.addEventListener('halcyon:reload-open', h); return () => window.removeEventListener('halcyon:reload-open', h); }, [id, load]);

  // Keyboard reply shortcuts dispatched from the list.
  useEffect(() => {
    const h = (e) => thread && reply(e.detail.mode);
    window.addEventListener('halcyon:reply', h);
    return () => window.removeEventListener('halcyon:reply', h);
  });

  // #/mail/<view>/<id>/reply (Reply on a notification where it cannot be typed in): the reply opens once the email is here.
  useEffect(() => {
    const m = replyNow && thread?.messages?.find((x) => x.id === Number(id));
    if (!m) return;
    location.replace(`#/mail/${view}/${id}`);
    reply('reply', m);
  }, [replyNow, thread]);
  if (!id) return <section className="reader"><div className="empty" style={{ margin: 'auto' }}><MailIcon size={44} strokeWidth={1.2} /><div>Select a message to read</div><div className="small">Shortcuts: j/k navigate · r reply · a reply all · f forward · e archive · # delete · s flag · / search · c compose</div></div></section>;
  if (!thread) return <section className="reader"><div className="empty" style={{ margin: 'auto' }}>{loading ? <Spinner size={22} /> : <div style={{ textAlign: 'center' }}><div>This message is no longer here.</div><div className="small muted">It was moved or deleted (possibly in another mail app). The list has been refreshed.</div></div>}</div></section>;

  // Discarded draft versions (in Trash etc.) are left out of the conversation, unless that is what was opened.
  const msgs = thread.messages.filter((m) => !isLeftoverDraft(m) || m.id === Number(id));
  // Bodies not loaded yet (folded messages of a long conversation) are fetched first.
  printRef.current = async () => printConversations([await Promise.all(msgs.map((m) => (m.partial ? fullOf(m).catch(() => m) : m)))]);
  // Drafts are shown as editors: Halcyon drafts of this conversation, and drafts in the Drafts folder (also from other
  // mail apps) — one editor per draft (a Halcyon draft's copy in the Drafts folder is not shown twice).
  const latest = [...msgs].reverse().find((m) => !isDraftMsg(m) && m.folder?.specialUse !== '\\Sent') || msgs[msgs.length - 1];
  // A draft's copy in the Drafts folder is never shown besides it — also not the quick reply's, nor one open in a
  // compose window (that one is edited there, not twice).
  const related = thread.related?.drafts || [];
  const adopted = new Set(related.map((d) => d.serverMsgid).filter(Boolean));
  const inDock = new Set(docked.split(',').filter(Boolean).map(Number));
  const drafts = related.filter((d) => !(d.quick && d.inReplyToId === latest.id) && !inDock.has(d.id)); // the quick one is in the quick reply box
  // Each editor keeps its key while it is edited: a draft from the Drafts folder becomes a Halcyon draft on its first
  // save, and its copy there is replaced later — remounting it then would take the focus (and the caret) away mid-typing.
  const editorKey = (d) => {
    if (!editorKeys.current.has(d.id)) {
      const copy = d.serverMsgid && msgs.find((m) => isDraftMsg(m) && `<${m.messageId}>` === d.serverMsgid && serverShown.current.has(m.id));
      editorKeys.current.set(d.id, copy ? `m${copy.id}` : `d${d.id}`);
    }
    return editorKeys.current.get(d.id);
  };
  const editors = [
    ...drafts.map((d) => ({ key: editorKey(d), d })),
    ...msgs.filter((m) => isDraftMsg(m) && !adopted.has(`<${m.messageId}>`)).map((m) => ({ key: `m${m.id}`, m })),
  ];
  // In the order they first appeared: a moved node would lose the focus too.
  const order = editorOrder.current;
  for (const e of editors) if (!order.has(e.key)) order.set(e.key, order.size);
  editors.sort((a, b) => order.get(a.key) - order.get(b.key));
  serverShown.current = new Set(editors.filter((e) => e.m).map((e) => e.m.id));
  const target = thread.current;
  const inkMsg = isDraftMsg(target) ? latest : target; // the email a new Inkwell note is about
  const ins = latest.insight || target.insight;
  const ids = conv ? msgs.filter((m) => !isDraftMsg(m) && m.folder?.specialUse !== '\\Sent').map((m) => m.id) : [target.id];
  const act = (requested, extra) => {
    const action = confirmDelete(requested, target.folder?.specialUse, 1);
    if (!action) return;
    mailAction(action, ids.length ? ids : [target.id], extra, { onDone: (undone) => { if (undone) load(); else if (['archive', 'trash', 'spam', 'move', 'snooze', 'delete'].includes(action)) navigate(`#/mail/${view}`); else load(); } });
  };
  // Reply / Reply all: continue an existing draft for that message instead of starting a second one.
  async function reply(mode, msg = latest, extra = {}) {
    if (msg.partial) msg = await fullOf(msg).catch(() => msg);
    const inline = mode !== 'forward' && !extra.aiIntent && drafts.find((d) => d.inReplyToId === msg.id);
    const el = inline && document.querySelector(`[data-draft="${inline.id}"]`);
    if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.querySelector('.editor')?.focus(); return; }
    if (mode !== 'forward' && !extra.aiIntent && thread?.related?.drafts?.some((d) => d.inReplyToId === msg.id)) {
      const d = (await api.get(`/api/drafts?inReplyTo=${msg.id}`).catch(() => []))[0];
      if (d) return openComposer({ ...d, draftId: d.id });
    }
    openComposer(replyPayload(mode, msg, store.get().accounts, extra));
  }
  const openDraft = async (draftId) => {
    const d = (await api.get('/api/drafts').catch(() => [])).find((x) => x.id === draftId);
    if (d) openComposer({ ...d, draftId: d.id });
  };
  const deleteDraft = async (draftId) => {
    if (!confirm('Delete this draft?')) return;
    await api.del(`/api/drafts/${draftId}`).catch(toastError);
    load();
  };
  // Actions requested in this conversation (by others; not expired), oldest first. A reminder repeating an earlier
  // request shows once (the server settles both together).
  const sameAsk = (a, b) => a.from.address?.toLowerCase() === b.from.address?.toLowerCase()
    && ((a.insight.actionSummary && a.insight.actionSummary.toLowerCase() === b.insight.actionSummary?.toLowerCase())
      || ((a.insight.actionItems || []).length > 0 && (a.insight.actionItems || []).map((x) => x.text.toLowerCase()).sort().join('\n') === (b.insight.actionItems || []).map((x) => x.text.toLowerCase()).sort().join('\n')));
  const asked = msgs.filter((m) => m.insight?.needsAction && !m.insight.expired && !isDraftMsg(m) && m.folder?.specialUse !== '\\Sent');
  const actions = asked.filter((m, i) => !asked.slice(i + 1).some((n) => sameAsk(m, n))).map((m) => ({ m, ins: m.insight }));
  const settleItem = async (mid, text, resolution) => {
    try {
      const r = await api.post(`/api/messages/${mid}/action-item`, { text, resolution });
      setThread((t) => ({ ...t, messages: t.messages.map((m) => (m.id === mid ? { ...m, insight: r.insight } : m)), current: t.current.id === mid ? { ...t.current, insight: r.insight } : t.current }));
      window.dispatchEvent(new Event('halcyon:poll'));
      if (r.insight?.dismissed && resolution) toast('All its actions are settled — removed from Action needed');
    } catch (e) { toastError(e); }
  };
  const suggested = msgs.filter((m) => m.insight?.actionSuggested && !m.insight.expired && !isDraftMsg(m) && m.folder?.specialUse !== '\\Sent');
  const answerSuggestion = async (mid, accept) => {
    try {
      const r = await api.post(`/api/messages/${mid}/action-suggestion`, { accept });
      setThread((t) => ({ ...t, messages: t.messages.map((m) => (m.id === mid ? { ...m, insight: r.insight } : m)), current: t.current.id === mid ? { ...t.current, insight: r.insight } : t.current }));
      window.dispatchEvent(new Event('halcyon:poll'));
      toast(accept ? 'Added to Action needed' : 'Ignored', { action: { label: 'Undo', onClick: () => answerSuggestion(mid, null) } });
    } catch (e) { toastError(e); }
  };
  const toggleTask = async (t) => { await api.patch(`/api/tasks/${t.id}`, { done: !t.done }).catch(toastError); load(); };
  const setNeedsReply = async (value) => {
    try { await api.post('/api/messages/needs-reply', { ids: [latest.id], value, threads: true }); window.dispatchEvent(new Event('halcyon:poll')); toast(value ? 'Marked as needs reply' : 'Removed “needs reply”'); load(); } catch (e) { toastError(e); }
  };

  const aiReply = async (intent) => {
    // Opens a reply composer that streams the AI draft into the body.
    openComposer(replyPayload('reply', latest, store.get().accounts, { aiIntent: intent ?? '' }));
  };

  // Corrections teach the AI and fix this message right away: without a reason for the sender, with one as a rule
  // the AI applies to similar mail (from anyone).
  const feedback = async (kind, value, reason) => {
    try {
      const r = await api.post(`/api/messages/${latest.id}/feedback`, { kind, value, reason });
      setThread((t) => ({ ...t, messages: t.messages.map((m) => (m.id === latest.id ? { ...m, insight: r.insight } : m)), current: t.current.id === latest.id ? { ...t.current, insight: r.insight } : t.current }));
      if (reason) toast(`Noted — the AI will use your reason for similar mail${r.rechecked ? ` (checking ${r.rechecked} recent email${r.rechecked > 1 ? 's' : ''} again)` : ''}`);
      else toast(`Noted — future mail from ${r.sender} will be treated the same way. Add a reason to make it a rule for similar mail instead.`);
    } catch (e) { toastError(e); }
  };
  const forwardTo = async (messageId) => {
    try {
      const full = await api.get(`/api/messages/${messageId}`);
      openComposer({ ...replyPayload('forward', full, store.get().accounts), to: [latest.from] });
    } catch (e) { toastError(e); }
  };

  // An event made from an email goes to the calendar of the email's space (its account's), not the general default.
  const calendarFor = () => api.get(`/api/messages/${latest.id}/targets`).then((t) => t.calendarId).catch(() => null);
  const addEvent = async (ev) => {
    if (ev) {
      const start = Date.parse(ev.start);
      const calendarId = await calendarFor();
      setEventDraft({ title: ev.title, start, end: Date.parse(ev.end) || start + 3600e3, allDay: !!ev.all_day, location: ev.location || '', description: `From email: ${target.subject}`, sourceMessageId: latest.id, ...(calendarId ? { calendarId } : {}) });
      return;
    }
    setAiWorking(true);
    try {
      const [draft, calendarId] = await Promise.all([api.post('/api/ai/extract-event', { messageId: latest.id }), calendarFor()]);
      setEventDraft({ ...draft, ...(calendarId && !draft.calendarId ? { calendarId } : {}) });
    } catch (e) { toastError(e); } finally { setAiWorking(false); }
  };
  // Pinned to the top of the inbox, and the private note: per conversation (thread id, or the message alone).
  const threadKey = latest?.threadId || (latest ? `m:${latest.id}` : '');
  const noteMsg = latest?.id;
  const togglePin = async () => {
    try { await api.post(`/api/messages/${latest.id}/pin`, { pinned: !pinned }); setPinned(!pinned); toast(pinned ? 'Unpinned' : 'Pinned to the top of the inbox'); window.dispatchEvent(new Event('halcyon:poll')); } catch (e) { toastError(e); }
  };
  const saveSender = async () => {
    try {
      const r = await api.post(`/api/messages/${latest.id}/save-sender`, {});
      toast(r.existed ? `${r.contact.displayName} is already in your contacts` : `${r.contact.displayName} saved to “${r.book}”`, { action: { label: 'Open', onClick: () => navigate(`#/contacts/${r.contact.id}`) } });
    } catch (e) { toastError(e); }
  };

  const createTasks = async (items) => {
    store.set({ taskDialog: latest.id });
  };

  const translate = async (m) => {
    let out = '';
    setThread((t) => ({ ...t, translations: { ...(t.translations || {}), [m.id]: '…' } }));
    try {
      await stream('/api/ai/translate', { messageId: m.id }, { onToken: (tk) => { out += tk; setThread((t) => ({ ...t, translations: { ...t.translations, [m.id]: out } })); } });
    } catch (e) { toastError(e); }
  };

  const unsubscribe = async () => {
    const plan = target.unsubscribe;
    if (!plan || !confirm(`${plan.list ? `Leave the mailing list “${plan.list}”` : `Unsubscribe from ${target.from.name || target.from.address}`}?\n\n${plan.text}`)) return;
    try {
      const r = await api.post(`/api/messages/${target.id}/unsubscribe`);
      if (r.method === 'browser') window.open(r.url, '_blank', 'noopener');
      else toast(r.method === 'mailto' ? `Unsubscribe email sent to ${plan.target}` : `Unsubscribed (request accepted by ${plan.target})`);
    } catch (e) { toastError(e); }
  };

  const moreMenu = (e) => openMenu(e, [
    { label: 'Create event with AI', icon: CalendarPlus, onClick: () => addEvent() },
    { label: 'Add to an event…', icon: CalendarClock, onClick: () => setPickEvent({ kind: 'mail', id: latest.id, subject: latest.subject, people: [latest.from?.address, ...(latest.to || []).map((a) => a.address), ...(latest.cc || []).map((a) => a.address)].filter(Boolean) }) },
    { label: 'Create task', icon: CheckSquare, onClick: () => createTasks() },
    { label: 'Add to a task…', icon: ListChecks, onClick: () => setPickTask({ id: latest.id, subject: latest.subject }) },
    { label: 'Save sender to contacts', icon: UserPlus, onClick: saveSender },
    { label: 'Translate', icon: Languages, onClick: () => translate(latest) },
    target.unsubscribe && { label: target.unsubscribe.list ? 'Leave mailing list' : 'Unsubscribe', icon: BellOff, onClick: unsubscribe },
    'sep',
    { label: target.isRead ? 'Mark as unread' : 'Mark as read', icon: target.isRead ? MailIcon : MailOpen, onClick: () => act(target.isRead ? 'unread' : 'read') },
    { label: latest.insight?.needsReply ? 'Remove “needs reply”' : 'Mark as needs reply', icon: CornerUpLeft, onClick: () => setNeedsReply(!latest.insight?.needsReply) },
    settings.ai.enabled && { label: 'Mark as important', icon: ThumbsUp, hint: 'AI learns', onClick: () => feedback('important') },
    settings.ai.enabled && { label: 'Mark as not important', icon: ThumbsDown, hint: 'AI learns', onClick: () => feedback('unimportant') },
    ...(settings.mail.focusedInbox && target.folder?.specialUse === '\\Inbox' ? focusMenuItems([target.id], { tab: target.placement ? (target.placement.focused ? 'focused' : 'other') : null, sender: target.from?.name || target.from?.address, icons: { to: ArrowUpToLine, away: ArrowDownToLine }, onDone: () => load() }) : []),
    { label: 'Print', icon: Printer, hint: 'Ctrl+P', onClick: () => printRef.current() },
    { label: 'Download .eml', icon: FileCode, onClick: () => window.open(api.url(`/api/messages/${target.id}/raw`)) },
    target.folder?.specialUse === '\\Junk' ? { label: 'Not spam', icon: AlertOctagon, onClick: () => act('notspam') } : { label: 'Report spam', icon: AlertOctagon, onClick: () => act('spam') },
    { label: 'Delete permanently', icon: Trash2, danger: true, onClick: () => confirm('Delete permanently?') && act('delete') },
    'sep', { section: 'Labels' },
    ...labels.map((l) => ({ label: `${target.labels?.includes(l.id) ? '✓ ' : ''}${l.name}`, icon: Tag, onClick: () => act(target.labels?.includes(l.id) ? 'unlabel' : 'label', { labelId: l.id }) })),
    ...extraMenuItems({ msg: latest, ids: [target.id], muted: thread.muted, onDone: () => load() }),
  ]);

  const files = threadFiles(msgs);
  const inkwell = { kind: 'email', refs: [inkMsg.id, ...msgs.filter((m) => !isDraftMsg(m)).map((m) => m.id)],
    item: { ref: inkMsg.id, title: inkMsg.subject, from: addrFull(inkMsg.from), date: inkMsg.date, space: (() => { const a = store.get().accounts?.find((x) => x.id === inkMsg.accountId); return a?.space || a?.ownerName; })() } };
  const showMessage = (mid) => {
    setShowAll(true);
    setExpanded((s) => new Set(s).add(mid));
    requestAnimationFrame(() => scroller.current?.querySelector(`[data-msg="${mid}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  };

  const moveMenu = (e) => openMenu(e, folders.accounts.flatMap((a) => [{ section: a.email }, ...a.folders.map((f) => ({ label: f.name, icon: Folder, onClick: () => act('move', { folderId: f.id }) }))]));
  const snoozeMenu = (e) => openMenu(e, [...snoozeOptions().map(([label, until]) => ({ label, hint: new Date(until).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }), onClick: () => act('snooze', { until }) })),
    target.snoozedUntil && { label: 'Unsnooze', onClick: () => act('unsnooze') }]);

  return (
    <section className="reader">
      <LinkTip />
      <div className="reader-toolbar">
        <button className="icon-btn mobile-only" onClick={() => navigate(`#/mail/${view}`)}><ArrowLeft size={18} /></button>
        <BackButton />
        <button className="btn ghost" onClick={() => reply('reply')}><Reply size={16} /> Reply</button>
        <button className="btn ghost" onClick={() => reply('replyAll')}><ReplyAll size={16} /> All</button>
        <button className="btn ghost" onClick={() => reply('forward')}><Forward size={16} /> Forward</button>
        <span className="grow" />
        <button className="icon-btn" title="Archive (e)" onClick={() => act('archive')}><Archive size={17} /></button>
        <button className="icon-btn" title="Delete (#)" onClick={() => act('trash')}><Trash2 size={17} /></button>
        <button className="icon-btn" title="Move" onClick={moveMenu}><Folder size={17} /></button>
        <button className="icon-btn" title="Snooze" onClick={snoozeMenu}><Clock size={17} /></button>
        <button className="icon-btn" title="Flag (s)" onClick={() => act(target.isFlagged ? 'unflag' : 'flag')}><Star size={17} fill={target.isFlagged ? '#f59e0b' : 'none'} color={target.isFlagged ? '#f59e0b' : 'currentColor'} /></button>
        {(quickSteps || []).slice(0, 3).map((q) => <button key={q.id} className="btn ghost sm" title={`Quick step: ${q.name}`} onClick={() => runQuickStep(q, ids.length ? ids : [target.id], () => navigate(`#/mail/${view}`))}><Zap size={14} /> {q.name}</button>)}
        <button className="icon-btn" title="More" onClick={moreMenu}><MoreHorizontal size={17} /></button>
      </div>
      <div className="reader-scroll" ref={scroller}>
        <h1>{markText(target.subject || '(no subject)', hits)}</h1>
        <div className="row" style={{ gap: 6, marginTop: -6, marginBottom: 12, flexWrap: 'wrap' }}>
          {target.folder && <span className="chip"><Folder size={11} /> {target.folder.name}</span>}
          <button className={`chip clickable ${pinned ? 'on' : ''}`} title={pinned ? 'Unpin' : 'Pin to the top of the inbox'} onClick={togglePin}><Pin size={11} /> {pinned ? 'Pinned' : 'Pin'}</button>
          <button className={`chip clickable ${noteOpen ? 'on' : ''}`} title="A private note on this conversation — only you see it" onClick={() => setNoteOpen(true)}><StickyNote size={11} /> Note</button>
          {files.length > 0 && (msgs.length > 1 || files.length > 1) && <button className={`chip clickable ${filesOpen ? 'on' : ''}`} title="All files in this conversation" onClick={() => setFilesOpen(!filesOpen)}><Paperclip size={11} /> Files · {files.length}</button>}
          {!isDraftMsg(latest) && <InkwellNotes {...inkwell} part="add" />}
          {target.unsubscribe && <button className="chip clickable" title={target.unsubscribe.text} onClick={unsubscribe}><BellOff size={11} /> {target.unsubscribe.list ? 'Leave list' : 'Unsubscribe'}{target.unsubscribe.method === 'web' ? ' ↗' : ''}</button>}
          {ins?.category && <span className="chip" style={{ color: CATEGORY_COLORS[ins.category] }}>{ins.category}</span>}
          {target.labels?.map((lid) => { const l = labels.find((x) => x.id === lid); return l && <span key={lid} className="chip" style={{ background: l.color, color: '#fff' }}>{l.name}</span>; })}
          {(target.myCategories || []).map((cid) => { const c = (folders.custom || []).find((x) => x.id === cid); return c && <a key={`c${cid}`} className="chip" style={{ color: c.color || 'var(--accent)' }} href={`#/mail/my~${c.id}`}><Tag size={11} /> {c.name}</a>; })}
          {(folders.custom || []).length > 0 && <button className="chip" style={{ border: 0, cursor: 'pointer' }} title="Add to one of your categories, or take it out"
            onClick={(e) => openMenu(e, [{ section: 'My categories' }, ...folders.custom.map((c) => {
              const inIt = (target.myCategories || []).includes(c.id);
              return { label: `${inIt ? '✓ ' : ''}${c.name}`, hint: inIt ? 'take out' : 'add', onClick: async () => {
                try { await api.post(`/api/custom-categories/${c.id}/tag`, { ids: [target.id], value: !inIt }); toast(inIt ? `Taken out of “${c.name}”` : `Added to “${c.name}”`); load(); loadFolders(); } catch (err) { toastError(err); }
              } };
            })])}><Tag size={11} /> ▾</button>}
        </div>

        {filesOpen && <ThreadFiles files={files} onShow={showMessage} />}
        <ThreadNote threadKey={threadKey} messageId={noteMsg} open={noteOpen} onOpen={setNoteOpen} />

        {/* The user's own email that asked something and has no answer yet: nudge, or stop waiting. */}
        {target.insight?.expectsReply && !target.insight.dismissed && !msgs.some((x) => x.date > target.date && x.folder?.specialUse !== '\\Sent') && (
          <div className="notice action-needed" style={{ margin: '0 0 12px' }}><Hourglass size={15} />
            <span className="grow"><b>Waiting for a reply</b> since {new Date(target.date).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ({Math.max(0, Math.floor((Date.now() - target.date) / 864e5))} days)</span>
            <button className="btn sm ai" title="A short, polite follow-up drafted by the AI — you check it before sending" onClick={() => openComposer(replyPayload('replyAll', target, store.get().accounts, { aiIntent: 'A short, polite follow-up to my previous email — they have not answered yet: ask whether they had a chance to look at it and briefly repeat the main question.' }))}><Sparkles size={13} /> Nudge</button>
            <button className="btn sm ghost" title="Not waiting any more — it leaves “Waiting for reply”" onClick={async () => { try { await api.post(`/api/messages/${target.id}/dismiss`, { resolution: 'done' }); toast('No longer waiting'); load(); } catch (e) { toastError(e); } }}>Stop waiting</button>
          </div>)}
        {msgs.some((m) => m.notOnServer) && (
          <div className="banner warn">
            <CloudOff size={15} /><span className="grow">Sent, but the copy is not saved on the mail server yet — other mail apps will not show it in Sent.</span>
            <button className="btn sm" onClick={() => api.post('/api/messages/save-to-server', { ids: msgs.filter((m) => m.notOnServer).map((m) => m.id) }).then((r) => toast(r.queued ? 'Saving on the server…' : 'Nothing to save')).catch(toastError)}>Save on server</button>
          </div>
        )}
        {/* Tasks and events of this mail: inside the AI card next to the suggestions; here only without it (or before it has analysed the mail). */}
        {!(settings.ai.enabled && !isDraftMsg(latest) && ins) && <RelatedBar related={{ ...thread.related, drafts: [] }} onTask={toggleTask} onDraft={openDraft} onDeleteDraft={deleteDraft} />}

        {target.placement && <div className="small faint row placement" style={{ gap: 6, margin: '0 0 8px', flexWrap: 'wrap' }} title="Why this email is where it is in the Focused inbox">
          {target.placement.focused ? <ArrowUpToLine size={13} /> : <ArrowDownToLine size={13} />}<span>In <b>{target.placement.focused ? 'Focused' : 'Other'}</b> — {target.placement.reason}</span>
          <button className="link-btn small" onClick={() => moveFocus([target.id], !target.placement.focused, { onDone: () => load() })}>Move to {target.placement.focused ? 'Other' : 'Focused'}</button></div>}
        {ins?.isPhishing && <div className="notice danger" style={{ margin: '0 0 12px', display: 'block' }}><div className="row" style={{ gap: 6 }}><AlertTriangle size={16} /><b className="grow">This message looks like phishing.</b>{target.folder?.specialUse !== '\\Junk' && <button className="btn sm" onClick={() => act('spam')}><AlertOctagon size={13} /> Report spam</button>}</div><div className="small" style={{ marginTop: 4 }}>Don't click its links, pay or sign in from it unless you're sure it's genuine — open the company's site yourself instead.</div>{ins.trust?.reasons?.length > 0 && <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18 }}>{ins.trust.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>}</div>}
        {!ins?.isPhishing && ins?.trust?.level === 'medium' && <div className="notice" style={{ margin: '0 0 12px', display: 'block' }}><div className="row" style={{ gap: 6 }}><AlertTriangle size={15} /><b>{ins.trust.unusual ? 'Unusual request — confirm it another way before you pay or change anything' : 'Check the sender before acting on this email'}</b></div><ul className="small" style={{ margin: '4px 0 0', paddingLeft: 18 }}>{ins.trust.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul></div>}

        {settings.ai.enabled && !isDraftMsg(latest) && <AiFloat scroller={scroller} cardRef={aiRef} away={aiAway} setAway={setAiAway} render={(floating) => <AiCard floating={floating} ins={ins} summary={thread.summary} count={msgs.length} latest={latest} aiWorking={aiWorking}
          onReply={aiReply} onEvent={addEvent} onTasks={createTasks} onFeedback={feedback} onNeedsReply={setNeedsReply} related={thread.related} onTask={toggleTask}
          actions={actions} onItem={settleItem} suggested={suggested} onSuggestion={answerSuggestion}
          onDone={async (mid, resolution = 'done', undo = false) => {
            try {
              // That email only (and its copies): the conversation's other actions are settled on their own.
              await api.post(`/api/messages/${mid}/dismiss`, undo ? { dismissed: false } : { resolution });
              window.dispatchEvent(new Event('halcyon:poll'));
              toast(undo ? 'Back in Action needed' : resolution === 'skipped' ? 'Noted: not doing it' : resolution === 'wrong' ? 'Noted: not an action — the AI will learn from this' : 'Marked as done');
              load();
            } catch (e) { toastError(e); }
          }} onForward={forwardTo} requester={latest.from} onAnalyze={async () => {
            setAiWorking(true);
            try { const i = await api.get(`/api/messages/${latest.id}/insight?wait=1`); setThread((t) => ({ ...t, messages: t.messages.map((m) => (m.id === latest.id ? { ...m, insight: i } : m)) })); if (msgs.length >= 2 && !thread.summary) { const s = await api.post('/api/ai/thread-summary', { threadId: latest.threadId }); setThread((t) => ({ ...t, summary: s.summary })); } } catch (e) { toastError(e); } finally { setAiWorking(false); }
          }} />} />}

        {!isDraftMsg(latest) && <InkwellNotes {...inkwell} part="list" />}

        {msgs.map((m, i) => {
          if (isDraftMsg(m)) return null; // shown as an editor below
          // Long conversations: collapsed messages between the first and the last two fold into one row.
          const foldable = !showAll && msgs.length > 4 && i > 0 && i < msgs.length - 2 && !expanded.has(m.id);
          if (foldable) {
            const prev = i > 1 && !expanded.has(msgs[i - 1].id);
            if (prev) return null;
            let n = 0; while (i + n < msgs.length - 2 && !expanded.has(msgs[i + n].id)) n++;
            return <button key={`fold${m.id}`} className="thread-fold" onClick={() => setShowAll(true)}>{n} earlier message{n > 1 ? 's' : ''}</button>;
          }
          return <MessageCard key={m.id} m={m} view={view} expanded={expanded.has(m.id) || msgs.length === 1} toggle={() => setExpanded((s) => { const x = new Set(s); x.has(m.id) ? x.delete(m.id) : x.add(m.id); return x; })}
            onReply={(mode) => reply(mode, m)} onShowImages={() => { setAllowImages(true); load(true); }} translation={thread.translations?.[m.id]} onInviteChanged={load}
            onExtractEvent={async () => { try { setEventDraft(await api.post('/api/ai/extract-event', { messageId: m.id })); } catch (e) { toastError(e); } }} />;
        })}

        {editors.map((e) => <DraftEditor key={e.key} edId={`inline-${e.key}`} d={e.d} m={e.m} onDone={() => load()} />)}

        {!isDraftMsg(latest) && <QuickReply latest={latest} onSent={() => load()} hasDraft={!!ins?.draftReply} />}
      </div>
      {menuNode}
      {pickTask && <TaskPicker what={pickTask} onClose={() => setPickTask(null)} onDone={() => load(allowImages, true)} />}
      {pickEvent && <EventPicker what={pickEvent} onClose={() => setPickEvent(null)} onDone={() => load(allowImages, true)} />}
      {eventDraft && <EventEditor initial={eventDraft} onClose={() => setEventDraft(null)} onSaved={() => { setEventDraft(null); toast('Event added to calendar', { action: { label: 'Open', onClick: () => navigate('#/calendar') } }); }} />}
    </section>
  );
}

/** The files of a conversation, newest first; one sent again (same name and size) is listed once, at its newest. */
function threadFiles(msgs) {
  const seen = new Map();
  for (const m of [...msgs].reverse()) {
    if (isDraftMsg(m)) continue;
    for (const a of m.attachments || []) {
      if (a.inline) continue;
      const key = `${a.filename}|${a.size}`;
      if (seen.has(key)) seen.get(key).times++;
      else seen.set(key, { m, a, times: 1 });
    }
  }
  return [...seen.values()];
}

function ThreadFiles({ files, onShow }) {
  const [q, setQ] = useState('');
  const [email, setEmail] = useState(null);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const list = files.filter(({ m, a }) => { const s = `${a.filename} ${m.from.name || ''} ${m.from.address}`.toLowerCase(); return words.every((w) => s.includes(w)); });
  return (
    <div className="card thread-files">
      {files.length > 5 && <input className="input" autoFocus placeholder="Find a file by name or sender" value={q} onChange={(e) => setQ(e.target.value)} />}
      {list.map(({ m, a, times }) => (
        <div key={`${m.id}:${a.index}`} className="thread-file">
          <Paperclip size={14} />
          <a className="grow truncate" href={api.url(`/api/messages/${m.id}/attachments/${a.index}?inline=1`)} target="_blank" rel="noreferrer" title={`Open ${a.filename}`} data-in-app={a.email ? 1 : undefined} onClick={openEmailAtt(m, a, setEmail)} {...dragOut(m, a)}>{a.filename}</a>
          <button className="link-btn small truncate meta" title="Show the email with this file" onClick={() => onShow(m.id)}>{m.from.name || m.from.address} · {new Date(m.date).toLocaleDateString()}{times > 1 ? ` · sent ${times} times` : ''}</button>
          <span className="faint small size">{fmtSize(a.size || 0)}</span>
          <button className="icon-btn" style={{ width: 24, height: 24 }} title="Download" onClick={() => openFile(api.url(`/api/messages/${m.id}/attachments/${a.index}`), a.filename)}><Download size={14} /></button>
        </div>))}
      {!list.length && <div className="small faint">No file matches.</div>}
      {email && <AttachedEmail {...email} onClose={() => setEmail(null)} />}
    </div>
  );
}

const AI_STATUS_TEXT = {
  pending: 'Analysis queued in the background…',
  waiting: 'Waiting for an AI provider — add one in Settings → AI.',
  failed: 'Background analysis failed — see Settings → AI → Status.',
  none: 'Not analyzed automatically (only recent mail in analysed folders is).',
};

const CATEGORIES = ['personal', 'work', 'finance', 'shopping', 'travel', 'newsletter', 'promotion', 'social', 'notification', 'security', 'calendar', 'support', 'other'];

const SETTLED = { done: 'Done', skipped: 'Not doing it', wrong: 'Not an action', replied: 'Answered' };
const shortDate = (t) => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });

const actionRows = (actions) => actions.flatMap(({ m, ins }) => {
  const items = (ins.actionItems || []).filter((x) => String(x.text || '').trim());
  const whole = ins.dismissed ? { resolution: ins.resolution, at: ins.resolvedAt, by: ins.resolvedBy } : null;
  if (!items.length) return [{ m, ins, text: ins.actionSummary || 'see the email', state: whole, single: true }];
  return items.map((x) => ({ m, ins, text: x.text, due: x.due, state: ins.actionState?.[x.text.trim().toLowerCase()] || whole }));
});

/**
 * Every action requested in the conversation (one email can ask for several things, several emails can ask), each
 * settled on its own: done, or not doing it. An email leaves Action needed and the brief when all its items are settled.
 */
function ActionList({ actions, needsReply, onDone, onItem }) {
  const [show, setShow] = useState(false); // settled ones are folded
  if (!actions?.length) return null;
  const rows = actionRows(actions);
  const open = rows.filter((r) => !r.state).length;
  const many = actions.length > 1;
  if (!open && !show) return <button className="fold-row" title="Show the settled actions" onClick={() => setShow(true)}><Check size={13} /> {rows.length > 1 ? `${rows.length} actions settled` : 'Action settled'} <ChevronRight size={13} /></button>;
  return (
    <div className={`notice action-needed action-list ${open ? '' : 'done'}`} style={{ margin: '8px 0 0' }}>
      <div className="row" style={{ gap: 6 }}><ClipboardCheck size={15} />
        <b className="grow">{open ? `Action needed${needsReply ? '' : ' (no reply needed)'}` : 'Actions settled'}{open && rows.length > 1 ? ` · ${open} of ${rows.length} open` : ''}</b>
        {!open && <button className="icon-btn" style={{ width: 22, height: 22 }} title="Fold" onClick={() => setShow(false)}><ChevronDown size={14} /></button>}</div>
      {actions.map(({ m, ins }) => {
        const mine = rows.filter((r) => r.m.id === m.id);
        const left = mine.filter((r) => !r.state);
        return (
          <div key={m.id} className="action-group">
            {many && <div className="small faint">{m.from.name || m.from.address} · {shortDate(m.date)}</div>}
            {mine.map((r, i) => (
              <div key={i} className={`action-item ${r.state ? 'settled' : ''}`}>
                <span className="grow"><span className="text">{r.text}</span>{r.due && <span className="faint"> · by {/\d:\d/.test(r.due) ? when(Date.parse(r.due.replace(' ', 'T'))) : shortDate(Date.parse(r.due))}</span>}
                  {r.state && <span className="faint"> — {SETTLED[r.state.resolution] || 'Done'}{r.state.by ? <> by <a href={`#/mail/unified/${r.state.by}`}>your email</a></> : ''}{r.state.at ? ` ${shortDate(r.state.at)}` : ''}</span>}</span>
                {r.state
                  ? <button className="btn sm ghost" title="Put it back in Action needed" onClick={() => (r.single ? onDone(m.id, null, true) : onItem(m.id, r.text, null))}>{r.state.by ? 'Still open' : 'Undo'}</button>
                  : <>
                    <button className="btn sm" title="You did it" onClick={() => (r.single ? onDone(m.id, 'done') : onItem(m.id, r.text, 'done'))}>✓ Done</button>
                    <button className="btn sm ghost" title="You decided not to do it — it stays recorded as not done" onClick={() => (r.single ? onDone(m.id, 'skipped') : onItem(m.id, r.text, 'skipped'))}>Not doing it</button>
                  </>}
              </div>))}
            {left.length > 0 && <div className="row" style={{ gap: 10 }}>
              {left.length > 1 && <button className="link-btn small" title="Every item of this email is done" onClick={() => onDone(m.id, 'done')}>All done</button>}
              <button className="link-btn small" title="The AI was wrong: this email asks nothing of you (it learns this for the sender)" onClick={() => onDone(m.id, 'wrong')}>Not an action</button>
            </div>}
          </div>);
      })}
    </div>
  );
}

/**
 * The AI card in its place, and — once it is scrolled out of view — a folded copy floating at the top of the
 * conversation (a sticky strip of no height, so nothing below moves). The copy opens over the messages when clicked.
 */
function AiFloat({ scroller, cardRef, away, setAway, render }) {
  useEffect(() => {
    const s = scroller.current, el = cardRef.current;
    if (!s || !el) return undefined;
    const io = new IntersectionObserver(([e]) => setAway(!e.isIntersecting && e.boundingClientRect.top < e.rootBounds.top), { root: s });
    io.observe(el);
    return () => { io.disconnect(); setAway(false); };
  }, []);
  return <>
    <div ref={cardRef}>{render(false)}</div>
    {away && <div className="ai-float"><div className="ai-float-inner">{render(true)}</div></div>}
  </>;
}

function AiCard({ floating = false, ins, summary, count, latest, onReply, onEvent, onTasks, onAnalyze, aiWorking, onFeedback, onForward, requester, onNeedsReply, onDone, onItem, actions, related, onTask, suggested, onSuggestion }) {
  const [openMenu, menuNode] = useMenu();
  const [suggesting, setSuggesting] = useState(false);
  // Folded stays folded from email to email, on this device; the line that remains still says what is open.
  const [folded, setFolded] = useState(() => { try { return localStorage.getItem('halcyon:aiCardFolded') === '1'; } catch { return false; } });
  const fold = () => { const next = !folded; setFolded(next); try { localStorage.setItem('halcyon:aiCardFolded', next ? '1' : '0'); } catch { /* only a convenience */ } };
  // The floating copy starts folded and opens only for now (the card's own folding is not changed by it).
  const [peek, setPeek] = useState(false);
  const isFolded = floating ? !peek : folded;
  const toggle = floating ? () => setPeek(!peek) : fold;
  // Opened, the floating copy lies over the messages: a tap beside it folds it again.
  const cardEl = useRef();
  useDismiss(cardEl, () => setPeek(false), floating && peek, { ignore: '.menu, .modal-back, .toasts' });
  // The AI's guess at the reason, put into the box for the user to edit (nothing is saved until they do).
  const suggest = async () => {
    setSuggesting(true);
    try { const r = await api.post(`/api/messages/${latest.id}/suggest-reason`, { kind: why.kind, value: why.value }); setWhy((w) => w && { ...w, text: r.reason }); } catch (e) { toastError(e); } finally { setSuggesting(false); }
  };
  // After a correction: an optional reason ("only the fake conferences — they …") makes it a rule for similar mail.
  const [why, setWhy] = useState(null);
  const correct = (kind, value) => { onFeedback(kind, value); setWhy({ kind, value, text: '' }); };
  useEffect(() => setWhy(null), [latest.id]);
  if (!ins && !summary) {
    if (floating) return null;
    return <div className="card ai-card"><div className="row"><div className="title" style={{ margin: 0 }}><Sparkles size={15} /> AI assistant</div><span className="grow small faint">{AI_STATUS_TEXT[latest.aiStatus] || 'Not analyzed yet.'}</span>
      <button className="btn sm ai" onClick={onAnalyze} disabled={aiWorking}>{aiWorking ? <Spinner size={13} /> : <Sparkles size={13} />} Analyze now</button></div></div>;
  }
  const rows = actionRows(actions || []);
  const openActions = rows.filter((r) => !r.state).length;
  const settled = rows.length > 0 && !openActions;
  const firstLine = String(summary || ins?.summary || '').split('\n').map((l) => l.replace(/^[-*\s]+/, '').replace(/\*\*/g, '').trim()).find(Boolean);
  return (
    <div ref={cardEl} className={`card ai-card ${isFolded ? 'folded' : ''} ${floating ? 'floating' : ''}`}>
      <div className="title" style={{ flexWrap: 'wrap' }}><button className="fold-title" title={isFolded ? 'Show the summary' : 'Fold the summary'} onClick={toggle}>{isFolded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}<Sparkles size={15} /> {count > 1 && summary ? `Conversation summary · ${count} messages` : 'Summary'}</button>
        <span className="row" style={{ marginLeft: 'auto', gap: 4, flexWrap: 'wrap' }}>
          {isFolded && openActions > 0 && <span className="chip ai"><ClipboardCheck size={11} /> {openActions} open</span>}
          {isFolded && suggested?.length > 0 && <span className="chip"><ClipboardCheck size={11} /> possible action</span>}
          {ins?.expired && <span className="chip" title="Time-sensitive content (e.g. a login code) that is no longer valid"><Hourglass size={11} /> expired</span>}
          {ins?.topic && <a className="chip topic" href={`#/mail/${topicView(ins.topic)}`} title={`Show all mail about “${ins.topic}”`}>#{ins.topic}</a>}
          {ins?.needsReply && <button className="chip ai" style={{ border: 0, cursor: 'pointer' }} title="Remove “needs reply”" onClick={() => onNeedsReply(false)}><CornerUpLeft size={11} /> Needs reply ✕</button>}
          {ins && <button className="icon-btn" style={{ width: 26, height: 26 }} title="Category, priority, and teaching the AI"
            onClick={(e) => openMenu(e, [
              ins.priority != null && { section: `Priority ${ins.priority}${ins.priorityReason ? ` · ${ins.priorityReason}` : ''}` },
              { label: 'Important', icon: ThumbsUp, hint: 'AI learns', onClick: () => correct('important') },
              { label: 'Not important', icon: ThumbsDown, hint: 'AI learns', onClick: () => correct('unimportant') },
              !ins.needsReply && { label: 'Mark as needs reply', icon: CornerUpLeft, onClick: () => onNeedsReply(true) },
              ins.category && 'sep',
              ins.category && { label: `Show all ${ins.category} mail`, onClick: () => jump(`#/mail/${categoryView(ins.category)}`) },
              { section: 'Category (AI learns)' },
              ...CATEGORIES.map((c) => ({ label: c === ins.category ? `${c} ✓` : c, onClick: () => correct('category', c) })),
            ])}><MoreHorizontal size={15} /></button>}
        </span>
      </div>
      {menuNode}
      {isFolded ? firstLine && <div className="truncate small muted" title={firstLine}>{firstLine}</div> : <>
      {why && <div className="why-box">
        <span className="small"><b>{{ important: 'Important', unimportant: 'Not important', category: `Category “${why.value}”` }[why.kind]}</b> — why? <span className="faint">Optional. With a reason the AI applies it to similar mail from anyone, instead of to everything from this sender — e.g. “only fake conferences: generic greeting, unknown organiser, fee to publish”. “Suggest” lets the AI guess it.</span></span>
        <textarea className="input" rows={why.text.length > 60 ? 3 : 2} style={{ resize: 'vertical', minHeight: 30, paddingTop: 5 }} autoFocus maxLength={500} value={why.text} placeholder="Your reason…" onChange={(e) => setWhy({ ...why, text: e.target.value })}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && why.text.trim()) { e.preventDefault(); onFeedback(why.kind, why.value, why.text.trim()); setWhy(null); } if (e.key === 'Escape') setWhy(null); }} />
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button className="btn sm ai" disabled={suggesting} title="Let the AI guess why — you can edit it before saving" onClick={suggest}>{suggesting ? <Spinner size={13} /> : <Sparkles size={13} />} Suggest</button>
          <button className="btn sm primary" disabled={!why.text.trim()} onClick={() => { onFeedback(why.kind, why.value, why.text.trim()); setWhy(null); }}>Save reason</button>
          <button className="btn sm ghost" onClick={() => setWhy(null)}>Skip</button>
        </div>
      </div>}
      {summary ? <Markdown text={summary} /> : <div>{ins?.summary}</div>}
      {ins?.resolution === 'replied' && !ins.needsAction && <div className="notice action-needed done" style={{ margin: '8px 0 0' }}>
        <CornerUpLeft size={15} /><span className="grow"><b>Answered</b>{ins.resolvedBy ? <> by <a href={`#/mail/unified/${ins.resolvedBy}`}>your email</a></> : ''}{ins.resolvedAt ? ` of ${new Date(ins.resolvedAt).toLocaleDateString([], { day: 'numeric', month: 'short' })}` : ''}</span>
        <button className="btn sm ghost" title="Your email did not answer it: put it back in Needs reply" onClick={() => onNeedsReply(true)}>Still needs a reply</button>
      </div>}
      <ActionList actions={actions} needsReply={ins?.needsReply} onDone={onDone} onItem={onItem} />
      {suggested?.map((m) => (
        <div key={m.id} className="notice suggested-action" style={{ margin: '8px 0 0' }}>
          <ClipboardCheck size={15} /><span className="grow"><b>Possible action:</b> {m.insight.actionSummary || m.insight.actionItems?.[0]?.text || 'see the email'}</span>
          <button className="btn sm" title="Not important enough to be added by itself: you decide" onClick={() => onSuggestion(m.id, true)}>Add to Action needed</button>
          <button className="btn sm ghost" onClick={() => onSuggestion(m.id, false)}>Ignore</button>
        </div>))}
      {ins?.requests?.map((rq, i) => (
        <div key={i} className="notice" style={{ display: 'block', margin: '8px 0 0' }}>
          <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}><Forward size={13} /> {requester?.name || requester?.address} asks for an earlier email{rq.description && rq.description !== 'requested email' ? `: ${rq.description}` : ''}</div>
          {rq.candidates.length ? rq.candidates.map((c) => (
            <div key={c.id} className="row small" style={{ padding: '3px 0' }}>
              <a href={`#/mail/unified/${c.id}`} className="grow truncate">{c.hasAttachments && <Paperclip size={11} />} {c.subject || '(no subject)'} <span className="faint">· {c.from} · {new Date(c.date).toLocaleDateString()}</span></a>
              <button className="btn sm" onClick={() => onForward(c.id)}><Forward size={12} /> Forward to {requester?.name?.split(' ')[0] || requester?.address}</button>
            </div>)) : <div className="small faint">No matching email found — try search.</div>}
        </div>))}
      <FollowUp ins={ins} related={related} onTask={onTask} onTasks={onTasks} onEvent={onEvent} latest={latest} listed={rows.length > 0} settled={settled} />
      {ins?.needsReply && !ins.dismissed && (
        <div className="replies">
          {ins.draftReply && <button className="btn sm ai" onClick={() => onReply(null)}><Sparkles size={13} /> Use prepared draft</button>}
          {ins.suggestedReplies?.map((r, i) => <button key={i} className="btn sm" onClick={() => onReply(r)}>{r}</button>)}
          <button className="btn sm ghost" onClick={() => onReply('')}><Reply size={13} /> Write reply with AI</button>
        </div>
      )}
      </>}
    </div>
  );
}

/** Tasks made from the mail: the open ones; those done fold into one line. */
function TaskRows({ tasks, onTask, icon }) {
  const [show, setShow] = useState(false);
  const done = tasks.filter((t) => t.done);
  const row = (t) => (
    <div key={`t${t.id}`} className={`related-item ${t.done ? 'done' : ''}`}>
      <input type="checkbox" checked={t.done} onChange={() => onTask(t)} title={t.done ? 'Mark as not done' : 'Mark as done'} />
      {icon}<span className="grow truncate"><b>{t.linked ? 'Added to task' : 'Task'}{t.done ? ' (done)' : ''}:</b> {t.title}{t.due ? <span className="faint"> · due {when(t.due)}</span> : ''}</span>
      <a href={`#/tasks/${t.id}`} className="small">Open</a>
    </div>);
  return <>
    {tasks.filter((t) => !t.done).map(row)}
    {done.length > 0 && <button className="fold-row" title={show ? 'Fold' : 'Show the tasks that are done'} onClick={() => setShow(!show)}><Check size={13} /> {done.length === 1 ? 'Task done' : `${done.length} tasks done`} {show ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button>}
    {show && done.map(row)}
  </>;
}

const when = (t, allDay) => new Date(t).toLocaleString([], allDay ? { weekday: 'short', day: 'numeric', month: 'short' } : { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * Follow-up in one place: what was already made from this mail (tasks, events) first, then the AI's suggestions —
 * so a task that exists is seen right next to "Add to tasks", and suggested events already in the calendar show so.
 */
function FollowUp({ ins, related, onTask, onTasks, onEvent, latest, listed, settled }) {
  const tasks = related?.tasks || [], events = related?.events || [];
  // Settled: nothing left to turn into a task. Listed in Action needed: not shown a second time.
  const items = settled ? [] : ins?.actionItems || [];
  const added = (e) => events.some((x) => Math.abs(x.start - Date.parse(e.start)) < 60e3 || (x.title || '').toLowerCase() === String(e.title || '').toLowerCase());
  const suggested = (ins?.events || []).filter((e) => !added(e));
  const scheduling = latest && (suggested.length > 0 || MEETING_TALK.test(`${latest.subject || ''} ${ins?.summary || ''} ${ins?.actionSummary || ''}`));
  if (!tasks.length && !events.length && !items.length && !suggested.length && !scheduling) return null;
  return (
    <div className="follow-up">
      {scheduling && <Scheduling key={latest.id} latest={latest} suggested={suggested} />}
      <TaskRows tasks={tasks} onTask={onTask} icon={<CheckSquare size={14} />} />
      {events.map((e) => (
        <div key={`e${e.id}`} className="related-item">
          <CalendarPlus size={14} /><span className="grow truncate"><b>{e.linked ? 'Added to event:' : 'In calendar:'}</b> {e.title} <span className="faint">· {when(e.start, e.allDay)}{e.location ? ` · ${e.location}` : ''}</span></span>
          <a href={`#/calendar/event/${e.id}/${e.start}`} className="small">Open</a>
        </div>))}
      {items.length > 0 && (
        <div style={{ marginTop: tasks.length || events.length ? 6 : 0 }}>
          {!listed && <><div className="small muted" style={{ fontWeight: 600 }}>{tasks.length ? 'Action items (a task already exists)' : 'Action items'}</div>
          <ul>{items.map((a, i) => <li key={i}>{a.text}{a.due && <span className="faint"> · due {a.due}</span>}</li>)}</ul></>}
          {tasks.length ? <button className="link-btn small" onClick={() => onTasks(items)}>Add another task</button>
            : <button className="btn sm" onClick={() => onTasks(items)}><CheckSquare size={13} /> Add to tasks</button>}
        </div>
      )}
      {suggested.length > 0 && (
        <div className="row" style={{ marginTop: 6, flexWrap: 'wrap' }}>
          {suggested.map((e, i) => <button key={i} className="btn sm suggest-event" onClick={() => onEvent(e)} title={`${e.title}${e.read ? ` — read from the email as ${e.read.date}${e.read.time ? ` ${e.read.time}` : ''} (${e.read.tz})` : ''}`}><CalendarPlus size={13} /><span className="truncate">{e.title}</span><span className="when">· {new Date(e.start).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span></button>)}
        </div>
      )}
    </div>
  );
}

// A meeting being arranged (English / Slovenian): the reader offers the user's availability.
const MEETING_TALK = /\b(meet(ing)?s?|call|appointment|schedul\w*|availab\w*|sestan\w*|termin\w*|klic\w*|dobiva|dobimo|zoom|teams)\b/i;
const slotText = (s) => `${new Date(s.start).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}–${new Date(s.end).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

/**
 * Arranging a meeting: the times the email proposes, checked against the user's calendar (free / what they clash
 * with), and the user's next free slots in working hours — offered in a reply with one click.
 */
function Scheduling({ latest, suggested }) {
  const [checked, setChecked] = useState(null);
  const [duration, setDuration] = useState(30);
  const [slots, setSlots] = useState(null);
  const [pick, setPick] = useState(() => new Set());
  useEffect(() => {
    if (!suggested.length) return;
    api.post('/api/calendar/check', { ranges: suggested.map((e) => ({ start: Date.parse(e.start), end: e.end ? Date.parse(e.end) : undefined })) }).then(setChecked).catch(() => {});
  }, []);
  const findFree = (d = duration) => api.get(`/api/calendar/free-slots?duration=${d}&from=${Date.now() + 3600e3}`).then((r) => { setSlots(r.slice(0, 8)); setPick(new Set(r.slice(0, 3).map((s) => s.start))); }).catch(toastError);
  const offer = () => {
    const chosen = (slots || []).filter((s) => pick.has(s.start));
    if (!chosen.length) return;
    const list = chosen.map((s) => `- ${slotText(s)}`).join('\n');
    const base = replyPayload('reply', latest, store.get().accounts);
    openComposer(store.get().settings?.ai?.enabled
      ? { ...base, aiIntent: `Propose these times for the meeting (written in the language of the conversation, as a short list), and ask which one suits them:\n${list}` }
      : { ...base, prefixHtml: textToHtml(`Would one of these times suit you?\n${list}`) });
  };
  return (
    <div className="scheduling">
      <div className="small muted" style={{ fontWeight: 600 }}><CalendarClock size={13} /> Your availability</div>
      {checked?.map((c, i) => (
        <div key={i} className="small">{slotText(c)} · {c.free ? <span style={{ color: 'var(--success)' }}>you are free</span>
          : <span style={{ color: 'var(--danger)' }}>clashes with {c.conflicts.map((x) => `“${x.title}”`).join(', ')}</span>}</div>))}
      {!slots ? <button className="link-btn small" onClick={() => findFree()}>{suggested.length ? 'Propose other times…' : 'Find times when you are free…'}</button> : <>
        <div className="row small" style={{ gap: 6, flexWrap: 'wrap' }}>
          <select className="input" style={{ width: 'auto', height: 26 }} value={duration} onChange={(e) => { const d = Number(e.target.value); setDuration(d); findFree(d); }}>
            {[15, 30, 45, 60, 90, 120].map((d) => <option key={d} value={d}>{d < 60 ? `${d} min` : `${d / 60} h`}</option>)}</select>
          {slots.map((s) => <button key={s.start} className={`chip clickable ${pick.has(s.start) ? 'on' : ''}`} onClick={() => setPick((p) => { const n = new Set(p); if (n.has(s.start)) n.delete(s.start); else n.add(s.start); return n; })}>{pick.has(s.start) ? '✓ ' : ''}{slotText(s)}</button>)}
          {!slots.length && <span className="faint">No free time in your working hours in the next week.</span>}
        </div>
        {slots.length > 0 && <button className="btn sm" style={{ justifySelf: 'start' }} disabled={!pick.size} onClick={offer}><Reply size={13} /> Reply with {pick.size} time{pick.size === 1 ? '' : 's'}</button>}
      </>}
    </div>
  );
}

/** Tasks, events and draft replies created from this message / conversation. */
function RelatedBar({ related, onTask, onDraft, onDeleteDraft }) {
  if (!related || (!related.tasks.length && !related.events.length && !related.drafts.length)) return null;
  return (
    <div className="related-bar">
      {related.drafts.map((d) => (
        <div key={`d${d.id}`} className="related-item draft">
          <PenLine size={14} /><span className="grow truncate"><b>Your draft reply</b> · {when(d.updatedAt)}{d.onServer ? ' · in Drafts folder' : ''}{d.snippet ? ` — ${d.snippet}` : ''}</span>
          <button className="btn sm primary" onClick={() => onDraft(d.id)}>Continue</button>
          <button className="icon-btn" title="Delete draft" onClick={() => onDeleteDraft(d.id)}><Trash2 size={14} /></button>
        </div>))}
      <TaskRows tasks={related.tasks} onTask={onTask} />
      {related.events.map((e) => (
        <div key={`e${e.id}`} className="related-item">
          <CalendarPlus size={14} /><span className="grow truncate"><b>{e.linked ? 'Added to event:' : 'Event:'}</b> {e.title} <span className="faint">· {when(e.start, e.allDay)}{e.location ? ` · ${e.location}` : ''}</span></span>
          <a href={`#/calendar/event/${e.id}/${e.start}`} className="small">Open</a>
        </div>))}
    </div>
  );
}

/** One header line (To / Cc / Bcc): names, full address on hover; long lists folded to "and N more". */
/** Anyone on an email: click for what can be done with them. A drag over the text still selects it. */
function Person({ a, messageId, accountId, className, children }) {
  const [openMenu, menuNode] = useMenu();
  // An attachment dropped on a person: a new email to them with it.
  const [over, setOver] = useState(false);
  const drop = attachmentDrop((attachments) => openComposer({ to: [a], accountId, attachments, dirty: true }), setOver);
  const copy = (text) => navigator.clipboard.writeText(text).then(() => toast('Copied')).catch(toastError);
  const save = async () => {
    try {
      const r = await api.post(`/api/messages/${messageId}/save-sender`, { email: a.address });
      toast(r.existed ? `${r.contact.displayName} is already in your contacts` : `${r.contact.displayName} saved to “${r.book}”`, { action: { label: 'Open', onClick: () => navigate(`#/contacts/${r.contact.id}`) } });
    } catch (e) { toastError(e); }
  };
  const open = (e) => {
    if (!a?.address || String(window.getSelection?.() || '')) return;
    openMenu(e, [{ section: addrFull(a) },
      { label: 'Write an email', icon: Send, onClick: () => openComposer({ to: [a], accountId }) },
      { label: 'Copy email address', icon: Copy, onClick: () => copy(a.address) },
      a.name && { label: 'Copy name and address', icon: Copy, onClick: () => copy(addrFull(a)) },
      { label: 'Save as contact', icon: UserPlus, onClick: save },
      { label: 'Find their mail', icon: Search, onClick: () => window.dispatchEvent(new CustomEvent('halcyon:search', { detail: { q: `from:${a.address}` } })) }]);
  };
  return <><button type="button" className={`person ${className || ''} ${over ? 'drop-over' : ''}`} title={addrFull(a)} data-addr={addrFull(a)} onClick={open} {...(a?.address ? drop : {})} onContextMenu={open}>{children}</button>{menuNode}</>;
}

function AddrLine({ label, list, empty, m }) {
  const [all, setAll] = useState(false);
  if (!list?.length && !empty) return null;
  const shown = all ? list : (list || []).slice(0, 6);
  return (
    <div className="small muted addr-line">
      <span className="addr-label">{label}</span>
      {!list?.length ? <span>{empty}</span> : <span>
        {shown.map((a, i) => <span key={i}><Person a={a} messageId={m.id} accountId={m.accountId}>{addrLabel(a)}</Person>{i < shown.length - 1 ? ', ' : ''}</span>)}
        {list.length > shown.length && <> <button className="link-btn" onClick={() => setAll(true)}>and {list.length - shown.length} more</button></>}
        <button className="icon-btn addr-copy" title={`Copy all ${label} addresses (to paste into another email)`} aria-label={`Copy ${label} addresses`}
          onClick={() => navigator.clipboard.writeText(list.map(addrFull).join(', ')).then(() => toast(list.length > 1 ? `${list.length} addresses copied` : 'Address copied')).catch(toastError)}><Copy size={12} /></button>
      </span>}
    </div>
  );
}

// Editable drafts are the ones in a Drafts folder. A message flagged \Draft elsewhere is a discarded version that
// another mail app moved (usually to Trash) — not shown in the conversation (see Reader) and never editable.
const isDraftMsg = (m) => /Drafts$/.test(m.folder?.specialUse || '');
const isLeftoverDraft = (m) => m.isDraft && !isDraftMsg(m);

/** Other recent conversations with this person: a reminder of what else is going on with them. */
/** A chip next to the sender: how much else there is with this person; opened, what the AI knows of them and the conversations. */
function useRecentWith(messageId) {
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setData(null); setOpen(false);
    if (messageId) api.get(`/api/messages/${messageId}/recent-with?limit=6`).then(setData).catch(() => setData(null));
  }, [messageId]);
  return { data, open, setOpen };
}

function RecentChip({ data, open, setOpen }) {
  if (!data?.person?.address) return null;
  const n = data.threads?.length || 0;
  return <button className={`chip clickable recent-chip ${open ? 'on' : ''}`} title={n ? `Other conversations with ${data.person.name || data.person.address}` : `About ${data.person.name || data.person.address}`} onClick={() => setOpen(!open)}><MailIcon size={11} /> {n ? `${n} other` : 'About'}</button>;
}

function RecentWith({ data, view }) {
  return (
    <div className="recent-with" onClick={(e) => e.stopPropagation()}>
      {data.person.address && <PersonProfile email={data.person.address} name={data.person.name} compact />}
      {(data.threads || []).map((t) => (
        <a key={t.id} className={`recent-row ${t.unread ? 'unread' : ''}`} href={`#/mail/${view}/${t.id}`} onClick={(e) => { e.preventDefault(); jump(`#/mail/${view}/${t.id}`); }}>
          <span className="row" style={{ gap: 6 }}><span className="grow truncate">{t.subject || '(no subject)'}</span>
            {t.count > 1 && <span className="chip">{t.count}</span>}<span className="small faint" style={{ flex: 'none' }}>{fmtFull(t.date)}</span></span>
          <span className="small muted truncate">{t.summary || t.snippet}</span>
        </a>))}
    </div>
  );
}

/** A draft as an editor in its conversation: a Halcyon draft (d), or one from the Drafts folder (m, possibly written in
 *  another mail app). What it opened with stays: later copies of the same draft do not reset it. */
function DraftEditor({ edId, d, m, onDone }) {
  const [init, setInit] = useState(d ? { ...d, draftId: d.id } : null);
  useEffect(() => { if (!init && m) api.get(`/api/messages/${m.id}/draft`).then(setInit).catch(() => setInit(false)); }, []);
  if (init === null) return <div className="card small faint" style={{ marginBottom: 12 }}><Spinner size={13} /> Opening draft…</div>;
  if (!init) return <div className="card small faint" style={{ marginBottom: 12 }}>This draft could not be opened here — it is in the Drafts folder.</div>;
  return <Composer id={edId} inline init={init} onDone={onDone} />;
}

/**
 * Attachments dragged out of the window into Explorer / Finder / the desktop are saved there. The browser downloads
 * them itself (DownloadURL); the desktop apps get the file ready while the mouse is down and start a real file drag.
 * Dropped inside the app — on a message being written, a draft or a person — they are attached (attachDrop.js):
 * in the browser by reference (ATT_TYPE), from the desktop apps as the file.
 */
function dragOut(m, a) {
  const url = new URL(api.url(`/api/messages/${m.id}/attachments/${a.index}`), location.href).href;
  const name = String(a.filename || 'attachment').replace(/[\\/:*?"<>|]+/g, '_');
  const desk = window.halcyonDesktop;
  return {
    draggable: true,
    'data-name': a.filename,
    onPointerDown: () => desk?.prepareDrag?.(url, name),
    onDragStart: (e) => {
      if (desk?.dragFile) { e.preventDefault(); desk.dragFile(url, name); return; }
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('DownloadURL', `${a.contentType || 'application/octet-stream'}:${name}:${url}`);
      e.dataTransfer.setData('text/uri-list', url);
      e.dataTransfer.setData(ATT_TYPE, JSON.stringify({ messageId: m.id, index: a.index, filename: a.filename, size: a.size }));
    },
  };
}

function MessageCard({ m, view, expanded, toggle, onReply, onShowImages, translation, onInviteChanged, onExtractEvent }) {
  const realAtts = (m.attachments || []).filter((a) => !a.inline);
  const recent = useRecentWith(m.id);
  const links = useLinkChecks(m, expanded);
  const [email, setEmail] = useState(null); // an attached email being read
  return (
    <div className={`card msg-card ${expanded ? '' : 'collapsed'}`} data-msg={m.id}>
      <div className="msg-card-head" data-addr-scope onClick={toggle}>
        <Avatar name={m.from.name} email={m.from.address} />
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="row msg-who">{m.onBehalfOf
            ? <span className="who truncate" title={`${addrFull(m.onBehalfOf)} sent this on behalf of ${addrFull(m.from)}`}>{m.onBehalfOf.name || m.onBehalfOf.address} <span className="behalf">on behalf of</span> {m.from.name || m.from.address}</span>
            : <span className="who truncate" onClick={(e) => e.stopPropagation()}><Person a={m.from} messageId={m.id} accountId={m.accountId}>{m.from.name || m.from.address}</Person></span>}
            {expanded && m.from.name && <span className="small faint truncate">&lt;{m.from.address}&gt;</span>}<span onClick={(e) => e.stopPropagation()}><RecentChip {...recent} /></span><span className="grow" /><span className="small muted" style={{ flex: 'none' }}>{fmtFull(m.date)}</span></div>
          {expanded ? <div className="addr-lines" onClick={(e) => e.stopPropagation()}>
            {m.onBehalfOf && <div className="small addr-line"><span className="addr-label">Sent by</span><span><b>{addrFull(m.onBehalfOf)}</b> on behalf of {addrFull(m.from)} — replies go to {addrFull((m.replyTo?.length ? m.replyTo : [m.from])[0])}</span></div>}
            <AddrLine label="To" list={m.to} empty="undisclosed recipients" m={m} />
            <AddrLine label="Cc" list={m.cc} m={m} />
            <AddrLine label="Bcc" list={m.bcc} m={m} />
          </div>
            : <div className="small muted truncate">{realAtts.length > 0 && <><Paperclip size={11} /> {realAtts.length} · </>}{m.snippet}</div>}
          {/* Attachments right under the header, so they are not missed below a long message. */}
          {expanded && realAtts.length > 0 && <div className="att-chips" onClick={(e) => e.stopPropagation()}>
            {realAtts.map((a) => <a key={a.index} className="att-chip" href={api.url(`/api/messages/${m.id}/attachments/${a.index}?inline=1`)} target="_blank" rel="noreferrer" title={`${a.filename} · ${fmtSize(a.size || 0)} — ${a.email ? 'open the email' : 'drag to a folder to save it there'}`} data-in-app={a.email ? 1 : undefined} onClick={openEmailAtt(m, a, setEmail)} {...dragOut(m, a)}>
              {a.email ? <MailIcon size={11} /> : <Paperclip size={11} />}<span className="truncate">{a.filename}</span></a>)}
          </div>}
        </div>
        {expanded && <div className="row" onClick={(e) => e.stopPropagation()}>
          <button className="icon-btn" title="Reply" onClick={() => onReply('reply')}><Reply size={16} /></button>
          <button className="icon-btn" title="Reply all" onClick={() => onReply('replyAll')}><ReplyAll size={16} /></button>
          <button className="icon-btn" title="Forward" onClick={() => onReply('forward')}><Forward size={16} /></button>
        </div>}
      </div>
      {recent.open && <RecentWith data={recent.data} view={view} />}
      {expanded && <>
        {m.hasInvite && <Invitation messageId={m.id} onChanged={onInviteChanged} onExtract={onExtractEvent} />}
        {m.blockedRemote > 0 && <div className="notice"><ImageIcon size={15} /> Remote images were blocked to protect your privacy.<span className="grow" /><button className="btn sm" onClick={onShowImages}>Show images</button></div>}
        {translation && <div className="notice" style={{ display: 'block' }}><div className="small" style={{ fontWeight: 600, marginBottom: 4 }}><Languages size={13} /> Translation</div><div style={{ whiteSpace: 'pre-wrap' }}>{translation}</div></div>}
        <div className="msg-body">{m.partial ? <Spinner size={16} /> : m.html ? <HtmlFrame html={m.html} links={links} /> : <PlainBody text={m.text} links={links} />}</div>
        {m.attachments?.length > 0 && <div className="attachments">{m.attachments.map((a) => (
          <a key={a.index} className="attachment" href={api.url(`/api/messages/${m.id}/attachments/${a.index}?inline=1`)} target="_blank" rel="noreferrer" title={a.email ? 'Open the attached email' : 'Open — or drag to a folder (Explorer, desktop) to save it there'} data-in-app={a.email ? 1 : undefined} onClick={openEmailAtt(m, a, setEmail)} {...dragOut(m, a)}>
            {a.email ? <MailIcon size={15} /> : <Paperclip size={15} />}<span className="truncate grow">{a.filename}</span><span className="faint small">{fmtSize(a.size || 0)}</span>
            <span className="icon-btn" style={{ width: 24, height: 24 }} title="Download" onClick={(e) => { e.preventDefault(); openFile(api.url(`/api/messages/${m.id}/attachments/${a.index}`), a.filename); }}><Download size={14} /></span>
          </a>))}</div>}
      </>}
      {email && <AttachedEmail {...email} onClose={() => setEmail(null)} />}
    </div>
  );
}

// Click on an attachment: an attached email opens in the reader (AttachedEmail), any other file as before.
const openEmailAtt = (m, a, open) => (e) => {
  if (!a.email || e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  open({ messageId: m.id, index: a.index });
};

/**
 * An email attached to an email (forwarded as attachment, .eml): read like any message — its pictures, files and
 * the emails attached to it in turn (Back returns) — and answered or forwarded from here.
 */
function AttachedEmail({ messageId, index, onClose }) {
  const [path, setPath] = useState([index]);
  const cur = path[path.length - 1];
  const [d, setD] = useState(null);
  const [err, setErr] = useState(null);
  const [images, setImages] = useState(false);
  useEffect(() => {
    let live = true;
    setErr(null);
    api.get(`/api/messages/${messageId}/attachments/${cur}/email${images ? '?images=1' : ''}`).then((x) => live && setD(x)).catch((e) => live && setErr(e.message));
    return () => { live = false; };
  }, [cur, images]);
  const open = (i) => { setD(null); setImages(false); setPath([...path, i]); };
  const back = () => { setD(null); setImages(false); setPath(path.slice(0, -1)); };
  // Not a message of this mailbox: a reply or forward starts a new conversation, from the account it arrived in.
  const reply = (mode) => {
    const init = replyPayload(mode, { ...d, id: null }, store.get().accounts);
    if (mode === 'forward') init.attachments = d.attachments.map((a) => ({ fromMessageId: messageId, index: a.index, filename: a.filename, size: a.size }));
    openComposer(init);
    onClose();
  };
  const file = { id: messageId };
  return (
    <Modal wide title={d?.subject || (err ? 'Attached email' : 'Opening the attached email…')} onClose={onClose}
      footer={d && <>
        {path.length > 1 && <button className="btn" onClick={back}><ArrowLeft size={14} /> Back</button>}
        <span className="grow" />
        <button className="btn" title="Save the email as an .eml file" onClick={() => openFile(api.url(`/api/messages/${messageId}/attachments/${cur}`), `${d.subject || 'email'}.eml`)}><Download size={14} /> Download</button>
        <button className="btn" onClick={() => reply('forward')}><Forward size={14} /> Forward</button>
        <button className="btn" onClick={() => reply('replyAll')}><ReplyAll size={14} /> Reply all</button>
        <button className="btn primary" onClick={() => reply('reply')}><Reply size={14} /> Reply</button>
      </>}>
      {err && <div className="notice"><AlertTriangle size={15} /> {err}</div>}
      {!d && !err && <Spinner />}
      {d && <>
        <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
          <Avatar name={d.from.name} email={d.from.address} />
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 6 }}><b className="truncate">{d.from.name || d.from.address || 'Unknown sender'}</b>{d.from.name && <span className="small faint truncate">&lt;{d.from.address}&gt;</span>}<span className="grow" />{d.date && <span className="small muted" style={{ flex: 'none' }}>{fmtFull(d.date)}</span>}</div>
            {d.to.length > 0 && <div className="small muted truncate">To: {d.to.map(addrFull).join(', ')}</div>}
            {d.cc.length > 0 && <div className="small muted truncate">Cc: {d.cc.map(addrFull).join(', ')}</div>}
          </div>
        </div>
        {d.blockedRemote > 0 && !images && <div className="notice"><ImageIcon size={15} /> Remote images were blocked to protect your privacy.<span className="grow" /><button className="btn sm" onClick={() => setImages(true)}>Show images</button></div>}
        <div className="msg-body">{d.html ? <HtmlFrame html={d.html} /> : <PlainBody text={d.text} />}</div>
        {d.attachments.length > 0 && <div className="attachments">{d.attachments.map((a) => (
          <a key={a.index} className="attachment" href={api.url(`/api/messages/${messageId}/attachments/${a.index}?inline=1`)} target="_blank" rel="noreferrer" title={a.email ? 'Open the attached email' : `Open ${a.filename}`}
            data-in-app={a.email ? 1 : undefined} onClick={openEmailAtt(file, a, () => open(a.index))} {...dragOut(file, a)}>
            {a.email ? <MailIcon size={15} /> : <Paperclip size={15} />}<span className="truncate grow">{a.filename}</span><span className="faint small">{fmtSize(a.size || 0)}</span>
            <span className="icon-btn" style={{ width: 24, height: 24 }} title="Download" onClick={(e) => { e.preventDefault(); e.stopPropagation(); openFile(api.url(`/api/messages/${messageId}/attachments/${a.index}`), a.filename); }}><Download size={14} /></span>
          </a>))}</div>}
      </>}
    </Modal>
  );
}

function linkify(text = '', hits = [], links = null) {
  const parts = String(text).split(/(https?:\/\/[^\s<>"]+)/g);
  return parts.map((p, i) => (i % 2 ? <a key={i} href={p} target="_blank" rel="noopener noreferrer" className={verdictOf(links?.checks, p)?.suspicious ? 'hl-suspicious' : undefined}
    onMouseEnter={links ? (e) => showTip(p, e.currentTarget.getBoundingClientRect(), links) : undefined} onMouseLeave={links ? hideTip : undefined}
    onClick={links ? (e) => guardOpen(e, p, links.checks) : undefined}>{p}</a> : <span key={i}>{markText(p, hits)}</span>));
}

/** Email HTML rendered in a sandboxed iframe (no scripts) with auto height. */
// Where quoted history starts in an HTML email (Gmail, Outlook incl. Slovenian headers, Apple/Thunderbird, Halcyon).
const QUOTE_SELECTORS = ['[data-quote]', '.gmail_quote', '.gmail_extra', 'blockquote[type="cite"]', '#divRplyFwdMsg', '#appendonsend', '.moz-cite-prefix', '.yahoo_quoted', 'div[style*="border-top:solid #E1E1E1"]', 'div[style*="border-top: solid #E1E1E1"]', 'div[style*="border-top:solid #B5C4DF"]'];

function findQuoteStart(doc) {
  const body = doc.body;
  let el = null;
  for (const sel of QUOTE_SELECTORS) { el = body.querySelector(sel); if (el) break; }
  // The first element (document order) whose text starts with an attribution or a forwarded/original header.
  if (!el) el = [...body.querySelectorAll('div, p, span, td, font')].find((n) => QUOTE_HEAD.test((n.textContent || '').slice(0, 400)))
    || body.querySelector(':scope > blockquote, :scope > div > blockquote');
  if (!el) return null;
  // Only fold when the user-visible part before the quote has content (not for pure forwards).
  const range = doc.createRange();
  range.setStart(body, 0); range.setEndBefore(el);
  return range.toString().trim().length > 0 ? el : null;
}

/** Hides (or shows) the quote element and everything after it, at every level up to <body>. */
function setQuoteHidden(doc, start, hidden) {
  const nodes = [];
  for (let n = start; n && n !== doc.body; n = n.parentElement) {
    for (let s = n === start ? n : n.nextElementSibling; s; s = s.nextElementSibling) nodes.push(s);
  }
  for (const n of nodes) n.style.display = hidden ? 'none' : '';
}

function HtmlFrame({ html, links }) {
  const ref = useRef();
  const hits = useHits();
  // Links: where they go on hover, suspicious ones marked (watchFrame reads the newest verdicts through the ref).
  const linksNow = useRef(links);
  linksNow.current = links;
  const unwatch = useRef(null);
  useEffect(() => { if (links) markLinks(ref.current?.contentDocument, links.checks); }, [links?.checks]);
  useEffect(() => () => { unwatch.current?.(); hideTip(); }, []);
  const [h, setH] = useState(120);
  const [quote, setQuote] = useState(null); // { el, hidden }
  const doc = `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>
    html,body{margin:0;padding:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.5;color:#1d2433;word-wrap:break-word;overflow-wrap:anywhere}
    body{padding:4px 2px} img{max-width:100%;height:auto} img[data-remote-src]{display:none} table{max-width:100%} pre{white-space:pre-wrap}
    blockquote{margin:0 0 0 6px;padding-left:10px;border-left:3px solid #d0d5dd;color:#5b6474} a{color:#2563eb}
    mark.hit{background:#fde68a;color:inherit;border-radius:2px}
    a.hl-suspicious{color:#b91c1c;background:#fee2e2;outline:1px dashed #dc2626;border-radius:2px} a.hl-suspicious::before{content:"⚠︎ "}
  </style></head><body>${html}</body></html>`;
  const measure = () => {
    const d = ref.current?.contentDocument;
    if (d?.body) setH(Math.max(40, d.documentElement.scrollHeight + 4));
  };
  useEffect(() => {
    const d = ref.current?.contentDocument;
    if (!d) return;
    const ro = new ResizeObserver(measure);
    const t = setTimeout(() => d.body && ro.observe(d.body), 50);
    return () => { clearTimeout(t); ro.disconnect(); };
  }, [html]);
  const onLoad = () => {
    const d = ref.current?.contentDocument;
    const el = d?.body && findQuoteStart(d);
    if (el) { setQuoteHidden(d, el, true); setQuote({ el, hidden: true }); } else setQuote(null);
    showHits(el);
    unwatch.current?.();
    if (links) { unwatch.current = watchFrame(ref.current, () => linksNow.current); markLinks(d, links.checks); }
    measure(); setTimeout(measure, 300);
  };
  // The words searched for: marked; when they are only in the folded quoted text, it is shown.
  const showHits = (el = quote?.el) => {
    const d = ref.current?.contentDocument;
    if (!d?.body) return;
    unmarkDom(d.body);
    const marks = markDom(d.body, hits);
    if (el && marks.length && marks.every((m) => !m.getClientRects().length)) { setQuoteHidden(d, el, false); setQuote({ el, hidden: false }); }
  };
  useEffect(() => { if (ref.current?.contentDocument?.readyState === 'complete') { showHits(); measure(); } }, [hits]);
  const toggle = () => {
    const d = ref.current?.contentDocument;
    if (!d || !quote) return;
    setQuoteHidden(d, quote.el, !quote.hidden);
    setQuote({ ...quote, hidden: !quote.hidden });
    setTimeout(measure, 30);
  };
  return <>
    <iframe ref={ref} title="Message" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} style={{ height: h }} onLoad={onLoad} />
    {quote && <button className="quote-toggle" onClick={toggle} title={quote.hidden ? 'Show the quoted earlier messages' : 'Hide quoted text'}>{quote.hidden ? '··· Show quoted text' : 'Hide quoted text'}</button>}
  </>;
}

/** Plain-text body with the quoted history ("On … wrote:", "> …") folded. */
function PlainBody({ text, links }) {
  const hits = useHits();
  const q = splitPlainQuote(text);
  // Open when the words searched for are only in the quoted text.
  const [open, setOpen] = useState(() => !!q && hits.length > 0 && !hasHit(q.own, hits) && hasHit(q.quoted, hits));
  if (!q) return <pre className="plain">{linkify(text, hits, links)}</pre>;
  return <>
    <pre className="plain">{linkify(q.own, hits, links)}</pre>
    <button className="quote-toggle" onClick={() => setOpen(!open)}>{open ? 'Hide quoted text' : `··· Show quoted text (${q.lines} lines)`}</button>
    {open && <pre className="plain quoted">{linkify(q.quoted, hits, links)}</pre>}
  </>;
}

function Invitation({ messageId, onChanged, onExtract }) {
  const [inv, setInv] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null); // { response, text } while a note to the organiser is being written
  const [calId, setCalId] = useState(null); // calendar chosen on the card (default: the receiving account's)
  const [openMenu, menuNode] = useMenu();
  useEffect(() => { api.get(`/api/messages/${messageId}/invitation`).then((r) => setInv(r || { error: 'The calendar data in this email could not be found' })).catch((e) => setInv({ error: e.message })); }, [messageId]);
  if (!inv) return null;
  // Not readable: say so, and offer to read the time from the text or to open the calendar file elsewhere.
  if (!inv.event) return (
    <div className="invite-card">
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <CalendarPlus size={20} color="var(--warning)" />
        <div className="grow"><div style={{ fontWeight: 650 }}>Calendar invitation</div><div className="small muted">{inv.error}</div></div>
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        {onExtract && <button className="btn sm" onClick={onExtract}><Sparkles size={13} /> Add to calendar (read from the text)</button>}
        <a className="btn sm" href={api.url(`/api/messages/${messageId}/invitation.ics`)}><Download size={13} /> Calendar file (.ics)</a>
      </div>
    </div>
  );
  const e = inv.event;
  const LABEL = { accept: 'Accepted', tentative: 'Tentatively accepted', decline: 'Declined' };
  // sendReply false: only your calendar changes, the organiser is not told.
  const respond = async (response, { sendReply = true, comment } = {}) => {
    setBusy(true);
    try {
      const chosen = calId && calId !== (inv.existingCalendarId || inv.defaultCalendarId) ? calId : undefined;
      const r = await api.post(`/api/messages/${messageId}/invitation/respond`, { response, sendReply, comment: comment || undefined, calendarId: chosen });
      const sent = sendReply && e.organizer?.email ? ` — response sent to ${e.organizer.name || e.organizer.email}` : ' — no response sent';
      const where = r.calendar ? ` · in “${r.calendar.name}”${r.calendar.space ? ` (${r.calendar.space})` : ''} on ${new Date(r.start).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}` : '';
      // "Show" opens the calendar on that day, in a space where that calendar is visible.
      const show = () => {
        const cur = store.get().space;
        if (cur && r.calendar?.space !== cur) setSpace(r.calendar?.space || '');
        showCalendarDate(r.start); navigate('#/calendar');
      };
      toast(`${LABEL[response]}${sent}${response !== 'decline' ? where : ''}`, response !== 'decline' && r.calendar ? { duration: 10000, action: { label: 'Show', onClick: show } } : {});
      setNote(null);
      setInv(await api.get(`/api/messages/${messageId}/invitation`));
      onChanged?.();
    } catch (err) { toastError(err); } finally { setBusy(false); }
  };
  const choose = (ev, response) => openMenu(ev, [
    { label: 'Send the response now', icon: Send, onClick: () => respond(response) },
    { label: 'Add a note, then send…', icon: Pencil, onClick: () => setNote({ response, text: '' }) },
    { label: "Don't send a response", icon: BellOff, hint: 'only your calendar', onClick: () => respond(response, { sendReply: false }) },
  ]);
  const status = inv.existingStatus || inv.myStatus;
  const style = (r) => ({ accept: status === 'accepted' || status === 'confirmed', tentative: status === 'tentative', decline: status === 'declined' || status === 'cancelled' }[r]
    ? { borderColor: `var(--${r === 'accept' ? 'success' : r === 'tentative' ? 'warning' : 'danger'})`, color: `var(--${r === 'accept' ? 'success' : r === 'tentative' ? 'warning' : 'danger'})` } : {});
  return (
    <div className="invite-card">
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <CalendarPlus size={20} color="var(--accent)" />
        <div className="grow">
          <div style={{ fontWeight: 650 }}>{inv.method === 'CANCEL' ? 'Cancelled: ' : ''}{e.title}</div>
          <div className="small muted">{e.allDay ? new Date(e.start).toLocaleDateString() : `${fmtFull(e.start)} – ${new Date(e.end).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}{e.rrule && ' · recurring'}</div>
          {e.location && <div className="small muted"><MapPin size={12} /> {e.location}</div>}
          {e.onlineMeeting && <a className="small" href={e.onlineMeeting} target="_blank" rel="noreferrer"><Video size={12} /> Join online meeting</a>}
          {e.organizer && <div className="small faint">Organizer: {e.organizer.name || e.organizer.email} · {e.attendees.length} attendees</div>}
        </div>
      </div>
      {inv.method === 'REQUEST' && (
        <div className="row" style={{ marginTop: 10, flexWrap: 'wrap' }}>
          <button className="btn sm" disabled={busy} onClick={(ev) => choose(ev, 'accept')} style={style('accept')}><Check size={14} /> Accept <ChevronDown size={12} /></button>
          <button className="btn sm" disabled={busy} onClick={(ev) => choose(ev, 'tentative')} style={style('tentative')}><HelpCircle size={14} /> Maybe <ChevronDown size={12} /></button>
          <button className="btn sm" disabled={busy} onClick={(ev) => choose(ev, 'decline')} style={style('decline')}><XIcon size={14} /> Decline <ChevronDown size={12} /></button>
          {inv.calendars?.length > 1 && (
            <label className="row small muted" style={{ gap: 4 }} title="The calendar the event goes into (default: the calendar of the account that received this invitation)">
              {inv.existingCalendarId ? 'In' : 'Add to'}
              <select className="input" style={{ height: 28, width: 'auto', maxWidth: 220 }} value={calId || inv.existingCalendarId || inv.defaultCalendarId || ''} onChange={(ev) => setCalId(Number(ev.target.value))}>
                {inv.calendars.map((c) => <option key={c.id} value={c.id}>{c.name}{c.space ? ` · ${c.space}` : ''}</option>)}
              </select>
            </label>
          )}
          {status && status !== 'needs-action' && <span className="small faint">Your answer: {{ confirmed: 'accepted', accepted: 'accepted', tentative: 'maybe', declined: 'declined', cancelled: 'declined' }[status] || status}</span>}
        </div>
      )}
      {note && (
        <div style={{ marginTop: 10, display: 'grid', gap: 6 }}>
          <textarea className="input" rows={3} autoFocus placeholder={`Note to ${e.organizer?.name || e.organizer?.email || 'the organiser'} (sent with “${LABEL[note.response]}”)`} value={note.text} onChange={(ev) => setNote({ ...note, text: ev.target.value })} />
          <div className="row"><span className="grow" /><button className="btn sm" onClick={() => setNote(null)}>Cancel</button>
            <button className="btn sm primary" disabled={busy} onClick={() => respond(note.response, { comment: note.text.trim() })}><Send size={13} /> {LABEL[note.response]} and send</button></div>
        </div>
      )}
      {menuNode}
    </div>
  );
}

/** Reply box under the conversation: reply or reply all; what is typed is kept as a draft of this reply. */
function QuickReply({ latest, onSent, hasDraft }) {
  const [text, setText] = useState('');
  const [mode, setMode] = useState('reply');
  const [busy, setBusy] = useState(false);
  const [genBusy, setGenBusy] = useState(false);
  const [draftId, setDraftId] = useState(null);
  // What the AI should write (optional), and what the check of the reply found.
  const [hint, setHint] = useState('');
  const [check, setCheck] = useState(null);
  const accounts = store.use((s) => s.accounts);
  const settings = store.use((s) => s.settings);
  const typed = useRef(false);
  const sending = useRef(false);
  const sendKey = useRef(null);
  const payloadFor = (m) => replyPayload(m, latest, accounts);
  const all = payloadFor('replyAll');
  const canReplyAll = all.to.length + all.cc.length > payloadFor('reply').to.length;

  // Restore an unfinished quick reply (saved as a draft) for this message — not over text typed meanwhile.
  const msgId = useRef(latest.id);
  msgId.current = latest.id;
  useEffect(() => {
    setText(''); setDraftId(null); setMode('reply'); setHint(''); setCheck(null); typed.current = false;
    const asked = latest.id;
    api.get(`/api/drafts?inReplyTo=${latest.id}`).then((l) => {
      const d = l.find((x) => x.quick);
      if (d && msgId.current === asked && !typed.current) { setDraftId(d.id); setText(d.text || ''); setMode(d.mode || 'reply'); }
    }).catch(() => {});
    // Leaving this message (or the reader) with text not saved yet: it is saved now, not dropped.
    return () => { const snap = pending.current; pending.current = null; if (snap) saveQuick(snap); };
  }, [latest.id]);

  // Autosave the typed text as a draft (deleted again when sent or emptied).
  const pending = useRef(null);
  const saveQuick = async (snap) => {
    try {
      if (!snap.text.trim()) { if (snap.draftId) { await api.del(`/api/drafts/${snap.draftId}`); if (msgId.current === snap.msgId) setDraftId(null); } return; }
      const r = await api.post('/api/drafts', { ...snap.p, id: snap.draftId, html: textToHtml(snap.text) + (snap.p.quoteHtml || ''), quick: true, text: snap.text, mode: snap.mode });
      if (msgId.current === snap.msgId) setDraftId(r.id);
    } catch { /* retried on next change */ }
  };
  useEffect(() => {
    if (!typed.current) return undefined;
    pending.current = { text, mode, draftId, p: payloadFor(mode), msgId: latest.id };
    const t = setTimeout(() => { const snap = pending.current; pending.current = null; if (snap) saveQuick(snap); }, 1500);
    return () => clearTimeout(t);
  }, [text, mode]);

  const send = async () => {
    // A double click or Ctrl+Enter pressed twice sends once (also checked by the server via sendKey).
    if (sending.current) return;
    sending.current = true; setBusy(true);
    sendKey.current ||= `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    try {
      const p = payloadFor(mode);
      const r = await api.post('/api/send', { ...p, html: textToHtml(text) + (p.quoteHtml || ''), draftId: draftId || undefined, sendKey: sendKey.current });
      sendKey.current = null; pending.current = null;
      setText(''); setDraftId(null); typed.current = false;
      afterSend(r);
      if (settings.mail.undoSendSeconds > 0) {
        toast('Sending…', { duration: settings.mail.undoSendSeconds * 1000, action: { label: 'Undo', onClick: async () => {
          try { const c = await api.post(`/api/outbox/${r.id}/cancel`); openComposer({ ...c.payload, draftId: null }); } catch { toast('Too late — message already sent', { kind: 'error' }); }
        } } });
      } else toast('Sent');
      onSent?.();
    } catch (e) { toastError(e); } finally { setBusy(false); sending.current = false; }
  };
  // The reply checked against the conversation and the history with the recipients (advice only).
  const runCheck = async (body) => {
    setCheck({ busy: true, issues: [] });
    try { const r = await api.post('/api/ai/check-draft', { messageId: latest.id, text: body }); setCheck({ issues: r.issues || [], done: true }); } catch { setCheck(null); }
  };
  const draft = async () => {
    const intent = hint.trim();
    setGenBusy(true); setText(''); setCheck(null); typed.current = true;
    let out = '';
    try {
      if (hasDraft && !intent) { const r = await api.post('/api/ai/draft-reply', { messageId: latest.id }); out = r.text; setText(out); }
      else await stream('/api/ai/draft-reply', { messageId: latest.id, intent: intent || null, stream: true }, { onToken: (x) => { out += x; setText(out); } });
    } catch (e) { toastError(e); } finally { setGenBusy(false); }
    if (out.trim()) runCheck(out);
  };
  const openFull = () => { pending.current = null; openComposer({ ...payloadFor(mode), ...(text ? { prefixHtml: textToHtml(text) } : {}), draftId: draftId || undefined }); setText(''); setDraftId(null); setCheck(null); typed.current = false; };
  const p = payloadFor(mode);
  const recipients = [...p.to, ...p.cc].map((a) => a.name || a.address);
  return (
    <div className="card quick-reply">
      <div className="row small" style={{ marginBottom: 6, gap: 6 }}>
        <div className="seg">
          <button className={mode === 'reply' ? 'on' : ''} onClick={() => { setMode('reply'); typed.current = true; }}><Reply size={13} /> Reply</button>
          <button className={mode === 'replyAll' ? 'on' : ''} disabled={!canReplyAll} title={canReplyAll ? '' : 'There are no other recipients'} onClick={() => { setMode('replyAll'); typed.current = true; }}><ReplyAll size={13} /> Reply all</button>
        </div>
        <span className="faint truncate" title={recipients.join(', ')}>to {recipients.slice(0, 4).join(', ')}{recipients.length > 4 ? ` +${recipients.length - 4}` : ''}</span>
        <span className="grow" />
        {draftId && <span className="faint">Draft saved</span>}
        <button className="icon-btn" title="Open in the full editor (formatting, attachments, more recipients)" aria-label="Open in the full editor" onClick={openFull}><Maximize2 size={14} /></button>
      </div>
      <textarea className="input" rows={text ? 6 : 2} placeholder={`Quick ${mode === 'replyAll' ? 'reply to all' : 'reply'} to ${latest.from.name || latest.from.address}…`} value={text}
        onChange={(e) => { typed.current = true; setText(e.target.value); if (check?.done) setCheck(null); }}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && text.trim()) send(); }} />
      {check && (check.busy ? <div className="small faint row" style={{ gap: 6, marginTop: 6 }}><Spinner size={12} /> Checking the reply against your history with them…</div>
        : check.issues.length > 0 ? <div className="notice draft-check">
          <div className="row" style={{ gap: 6 }}><AlertTriangle size={14} /><b className="grow small">Worth a look before sending</b><button className="icon-btn" aria-label="Dismiss" onClick={() => setCheck(null)}><XIcon size={13} /></button></div>
          {check.issues.map((i, n) => <div key={n} className="small"><b>{i.problem}</b>{i.suggestion && <span className="muted"> — {i.suggestion}</span>}</div>)}
        </div> : <div className="small faint" style={{ marginTop: 6 }}><Check size={12} /> Checked against your history with them — nothing found.</div>)}
      <div className="row" style={{ marginTop: 8, gap: 6, flexWrap: 'wrap' }}>
        <button className="btn primary" disabled={!text.trim() || busy} onClick={send}>{busy ? <Spinner size={14} /> : <Reply size={15} />} Send</button>
        <input className="input grow ai-hint" style={{ minWidth: 160 }} value={hint} onChange={(e) => setHint(e.target.value)} placeholder="Tell the AI what to reply (optional), e.g. “accept, but propose Thursday”"
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (!genBusy) draft(); } }} />
        <button className="btn ai" disabled={genBusy} onClick={draft} title="Written with your whole history with them in mind">{genBusy ? <Spinner size={14} /> : <Sparkles size={15} />} {text && !hint.trim() ? 'Redo with AI' : hasDraft && !hint.trim() ? 'Insert AI draft' : 'Draft with AI'}</button>
        {text.trim().length > 20 && !genBusy && !check?.busy && <button className="btn ghost" title="Check your reply against the conversation and your history with them" onClick={() => runCheck(text)}><ShieldCheck size={15} /> Check</button>}
      </div>
      <div className="small faint" style={{ marginTop: 4, textAlign: 'right' }}>Ctrl+Enter to send</div>
    </div>
  );
}

/** The user's private note on a conversation (never sent, never shown to anyone else); saved as it is typed. */
function ThreadNote({ threadKey, messageId, open, onOpen }) {
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState('');
  const typed = useRef(false);
  useEffect(() => {
    typed.current = false; setNote(''); setSaved('');
    if (threadKey) api.get(`/api/messages/${messageId}/note`).then((r) => { setNote(r.note); setSaved(r.note); }).catch(() => {});
  }, [threadKey]);
  useEffect(() => {
    if (!typed.current || note === saved) return undefined;
    const t = setTimeout(() => api.put(`/api/messages/${messageId}/note`, { note }).then(() => setSaved(note)).catch(toastError), 700);
    return () => clearTimeout(t);
  }, [note]);
  if (!open && !saved) return null;
  return (
    <div className="thread-note">
      <div className="row small" style={{ gap: 6 }}><StickyNote size={13} /><b className="grow">Your note</b><span className="faint">{note === saved ? (saved ? 'Saved · only you see it' : 'Only you see it') : 'Saving…'}</span>
        {open && <button className="icon-btn" aria-label="Close note" onClick={() => onOpen(false)}><XIcon size={13} /></button>}</div>
      <textarea className="input" rows={Math.min(8, Math.max(2, note.split('\n').length))} autoFocus={open && !saved} placeholder="What to remember about this conversation…" value={note}
        onChange={(e) => { typed.current = true; setNote(e.target.value); }} />
    </div>);
}
