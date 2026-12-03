import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  X, Minus, Maximize2, Minimize2, Send, Paperclip, Bold, Italic, Underline, Strikethrough, List, ListOrdered, Link2, Quote, RemoveFormatting,
  Sparkles, ChevronDown, Clock, FileText, Trash2, Wand2, Undo2, Languages, Image as ImageIcon, PenLine, ShieldCheck, AlertTriangle, Check,
  AlignLeft, AlignCenter, AlignRight, IndentIncrease, IndentDecrease, Baseline, Highlighter, Redo2, SeparatorHorizontal, Type, ExternalLink,
} from 'lucide-react';
import { api, stream } from '../api.js';
import { store } from '../store.js';
import { toast, toastError, textToHtml, escapeHtml, addrFull, fileToBase64, fmtSize, fmtFull, htmlToText, toLocalInput } from '../util.js';
import { useMenu, Spinner, Modal } from '../components/common.jsx';
import { useDismiss } from '../dismiss.js';
import { afterSend } from './mailActions.js';
import { openFile, claimOpen } from '../opening.js';
import { uploadFiles, attachmentDrop } from './attachDrop.js';
import { composeInWindow, openComposeWindow, broadcast, onBroadcast, isPopup } from '../windows.js';

// Formatting choices of the editor (inline styles, which mail programs show the same way).
const COLORS = ['#000000', '#444444', '#666666', '#999999', '#cccccc', '#ffffff', '#b91c1c', '#ea580c', '#d97706', '#ca8a04',
  '#16a34a', '#0d9488', '#0284c7', '#2563eb', '#4f46e5', '#7c3aed', '#c026d3', '#db2777', '#78350f', '#1e3a8a'];
const FONTS = [['Arial, Helvetica, sans-serif', 'Sans serif'], ['Georgia, "Times New Roman", serif', 'Serif'], ['"Courier New", Courier, monospace', 'Fixed width'],
  ['Verdana, Geneva, sans-serif', 'Verdana'], ['Tahoma, Geneva, sans-serif', 'Tahoma'], ['"Trebuchet MS", sans-serif', 'Trebuchet'], ['Garamond, Georgia, serif', 'Garamond'], ['"Comic Sans MS", cursive', 'Comic Sans']];
const SIZES = [['2', 'Small'], ['3', 'Normal'], ['4', 'Large'], ['5', 'Larger'], ['6', 'Huge']];
const BLOCKS = [['p', 'Normal text'], ['h1', 'Heading 1'], ['h2', 'Heading 2'], ['h3', 'Heading 3'], ['pre', 'Code'], ['blockquote', 'Quote']];
const CSS_CMDS = ['foreColor', 'hiliteColor', 'fontName', 'fontSize'];

/** A colour for the text or its background: a palette, "none" and any other colour. */
function ColorButton({ title, icon: Icon, none, onPick }) {
  const [open, setOpen] = useState(null); // where it shows: on the page (the composer cuts off what reaches past its edge)
  const ref = useRef(), pop = useRef();
  useDismiss([ref, pop], () => setOpen(null), !!open);
  const toggle = (e) => {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    setOpen(open ? null : { top: r.bottom + 4, left: Math.max(8, Math.min(r.left, innerWidth - 252)) });
  };
  const pick = (c) => { setOpen(null); onPick(c); };
  return <span ref={ref} className="color-pick">
    <button className="icon-btn" title={title} aria-label={title} aria-expanded={!!open} onMouseDown={toggle}><Icon size={15} /></button>
    {open && createPortal(<div ref={pop} className="color-pop" style={open} onMouseDown={(e) => { if (e.target.type !== 'color') e.preventDefault(); }}>
      <div className="swatches">{COLORS.map((c) => <button key={c} style={{ background: c }} title={c} aria-label={c} onClick={() => pick(c)} />)}</div>
      <div className="row" style={{ gap: 6, marginTop: 6 }}>
        <button className="btn sm ghost grow" onClick={() => pick(null)}>{none}</button>
        <label className="btn sm ghost" title="Another colour">Other… <input type="color" onChange={(e) => pick(e.target.value)} style={{ width: 0, height: 0, opacity: 0, position: 'absolute' }} /></label>
      </div>
    </div>, document.body)}
  </span>;
}

let seq = 0;
/** A message to write: in a window of its own (windows.js, a choice per device), else docked at the bottom of the
 *  window. docked: here in any case (a blocked popup also lands here). */
export function openComposer(init = {}, { docked = false } = {}) {
  if (!docked && composeInWindow() && openComposeWindow(init)) return null;
  const id = ++seq;
  store.set((s) => ({ composers: [...s.composers.map((c) => ({ ...c, minimized: true })), { id, init, minimized: false }] }));
  return id;
}
const closeComposer = (id) => store.set((s) => ({ composers: s.composers.filter((c) => c.id !== id) }));
const patchComposer = (id, patch) => store.set((s) => ({ composers: s.composers.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));

const mineSet = (accounts) => new Set(accounts.flatMap((a) => [a.email.toLowerCase(), ...(a.aliases || []).map((x) => (x.address || x).toLowerCase())]));

// Every address the user can send from: each account's own address and its aliases.
const identities = (accounts) => accounts.flatMap((a) => [{ accountId: a.id, address: a.email, name: a.displayName || '' },
  ...(a.aliases || []).map((x) => ({ accountId: a.id, address: x.address || x, name: x.name || a.displayName || '' }))]);

/** The identity a message was sent to (one of the user's addresses or aliases among its recipients) — replies go out
 *  from it — else the account it is stored in. */
export function receivingIdentity(msg, accounts) {
  const ids = identities(accounts);
  const rcpt = [...(msg.to || []), ...(msg.cc || []), ...(msg.bcc || [])].map((a) => String(a.address || '').toLowerCase());
  const hit = rcpt.map((r) => ids.find((i) => i.address.toLowerCase() === r)).find(Boolean);
  if (hit && (hit.accountId === msg.accountId || !ids.some((i) => i.accountId === msg.accountId && rcpt.includes(i.address.toLowerCase())))) return hit;
  const own = accounts.find((a) => a.id === msg.accountId);
  return own ? { accountId: own.id, address: own.email, name: own.displayName || '' } : hit || null;
}

export function replyPayload(mode, msg, accounts, extra = {}) {
  const mine = mineSet(accounts);
  const fromMe = mine.has(msg.from.address?.toLowerCase());
  const base = msg.replyTo?.length ? msg.replyTo : [msg.from];
  let to = [], cc = [];
  if (mode === 'reply') to = fromMe ? msg.to : base;
  if (mode === 'replyAll') {
    to = fromMe ? msg.to : [...base, ...msg.to.filter((a) => !mine.has(a.address))];
    cc = msg.cc.filter((a) => !mine.has(a.address));
  }
  const dedupe = (l) => [...new Map(l.map((a) => [a.address.toLowerCase(), a])).values()];
  const prefix = mode === 'forward' ? 'Fwd: ' : 'Re: ';
  const subject = new RegExp(`^${prefix.trim()}`, 'i').test(msg.subject || '') ? msg.subject : `${prefix}${msg.subject || ''}`;
  const body = msg.html || textToHtml(msg.text || '');
  // data-quote marks where the user's own text ends: AI rewrite / drafting never touch what follows.
  const quote = mode === 'forward'
    ? `<div data-quote="1"><br>---------- Forwarded message ----------<br>From: ${escapeHtml(addrFull(msg.from))}<br>Date: ${fmtFull(msg.date)}<br>Subject: ${escapeHtml(msg.subject)}<br>To: ${escapeHtml(msg.to.map(addrFull).join(', '))}<br><br>${body}</div>`
    : `<div data-quote="1"><br><div>On ${fmtFull(msg.date)}, ${escapeHtml(addrFull(msg.from))} wrote:</div><blockquote>${body}</blockquote></div>`;
  const me = receivingIdentity(msg, accounts);
  return {
    // (A reply to archived mail goes out from a mail account: an archive cannot send.)
    accountId: me?.accountId ?? (accounts.find((a) => a.id === msg.accountId)?.kind === 'archive' ? undefined : msg.accountId), from: me ? { address: me.address, name: me.name } : undefined,
    to: mode === 'forward' ? [] : dedupe(to), cc: dedupe(cc), subject,
    quoteHtml: quote, inReplyToId: mode === 'forward' ? null : msg.id, forwardOfId: mode === 'forward' ? msg.id : null, replyToMessage: mode !== 'forward' ? msg.id : null,
    attachments: mode === 'forward' ? (msg.attachments || []).map((a) => ({ fromMessageId: msg.id, index: a.index, filename: a.filename, size: a.size })) : [],
    ...extra,
  };
}

/** An attachment of a message being written: added here (kept in the draft) or taken from an earlier email. */
function openAttachment(a) {
  if (a.fromMessageId != null) { openFile(api.url(`/api/messages/${a.fromMessageId}/attachments/${a.index}?inline=1`), a.filename); return; }
  if (a.uploadId) { openFile(api.url(`/api/uploads/${a.uploadId}?inline=1`), a.filename); return; }
  if (!a.contentBase64 || !claimOpen(`local:${a.filename}:${a.contentBase64.length}`, a.filename)) return;
  const bytes = Uint8Array.from(atob(a.contentBase64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: a.contentType || 'application/octet-stream' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: a.filename || 'attachment' });
  if (/^(image\/|application\/pdf|text\/)/.test(a.contentType || '')) { link.removeAttribute('download'); link.target = '_blank'; }
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60e3);
}

export default function ComposerDock() {
  const composers = store.use((s) => s.composers);
  return <div className="composer-dock">{composers.map((c) => <Composer key={c.id} id={c.id} init={c.init} minimized={c.minimized} />)}</div>;
}

const parseAddr = (s) => {
  const str = String(s).trim();
  if (/^[^\s<>"]+@[^\s<>"]+$/.test(str)) return { name: '', address: str.toLowerCase() };
  const m = str.match(/^"?([^"<]*?)"?\s*<([^\s<>]+@[^\s<>]+)>$/);
  return m ? { name: m[1].trim(), address: m[2].toLowerCase() } : null;
};
const validEmail = (a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a);
const EMAIL_IN = /[^\s<>"',;:()[\]]+@[^\s<>"',;:()[\]]+\.[^\s<>"',;:()[\]]+/g;
/** Addresses in pasted or typed text: "Name <a@b>, c@d; …" as written, and any other address found in it (lists
 *  copied from other programs, "Name (a@b)", one per line). Parts with no address in them are returned as rest. */
export function parseAddrList(text) {
  const list = [], rest = [];
  for (const part of String(text).split(/[,;\n\t](?=(?:[^"]*"[^"]*")*[^"]*$)/).map((x) => x.trim()).filter(Boolean)) {
    const one = parseAddr(part);
    if (one) { list.push(one); continue; }
    const found = part.match(EMAIL_IN);
    if (found?.length === 1) {
      const name = part.replace(found[0], ' ').replace(/[<>()[\]"]/g, ' ').replace(/\s+/g, ' ').trim();
      list.push({ name, address: found[0].toLowerCase() });
    } else if (found) list.push(...found.map((a) => ({ name: '', address: a.toLowerCase() })));
    else rest.push(part);
  }
  return { list, rest: rest.join(', ') };
}

function RecipientInput({ value, onChange, autoFocus }) {
  const [text, setText] = useState('');
  const [sugs, setSugs] = useState([]);
  const [active, setActive] = useState(0);
  const timer = useRef();
  const latest = useRef('');
  latest.current = text;
  // Text that holds no address (a name only) stays in the field to be completed, not dropped.
  const commit = (raw = text) => {
    const { list, rest } = parseAddrList(raw);
    const seen = new Set(value.map((v) => v.address));
    const add = list.filter((p) => !seen.has(p.address) && seen.add(p.address));
    if (add.length) onChange([...value, ...add]);
    setText(list.length ? rest : raw.trim()); setSugs([]);
  };
  // Ctrl+C in the empty field copies all its addresses (to paste into another email).
  const copyAll = () => navigator.clipboard.writeText(value.map(addrFull).join(', '))
    .then(() => toast(value.length > 1 ? `${value.length} addresses copied` : 'Address copied')).catch(toastError);
  const choose = (s) => { onChange([...value, { name: s.name, address: s.address }]); setText(''); setSugs([]); };
  const box = useRef();
  // Suggestions go away on a tap elsewhere; that tap still does what it was for (no swallowing beside a text field).
  useDismiss(box, () => setSugs([]), sugs.length > 0, { swallow: false });
  useEffect(() => {
    clearTimeout(timer.current);
    setSugs([]);
    if (text.length < 2) return;
    const q = text;
    timer.current = setTimeout(() => api.get(`/api/contacts/autocomplete?q=${encodeURIComponent(q)}`).then((r) => {
      if (q !== latest.current) return; // ignore responses for outdated input
      setSugs(r.filter((x) => !value.some((v) => v.address === x.address))); setActive(0);
    }).catch(() => {}), 120);
  }, [text]);
  return (
    <div className="recipients" ref={box} data-addr-scope>
      {value.map((a, i) => (
        <span key={a.address + i} className={`recipient ${validEmail(a.address) ? '' : 'invalid'}`} title={a.address} data-addr={addrFull(a)}>
          {a.name || a.address}<button type="button" onClick={() => onChange(value.filter((_, j) => j !== i))}><X size={12} /></button>
        </span>
      ))}
      <input className="bare" value={text} title={value.length ? 'Ctrl+C in the empty field copies all addresses' : undefined} autoFocus={autoFocus} onChange={(e) => setText(e.target.value)} onBlur={() => setTimeout(() => text && commit(), 150)}
        onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[,;\n\t]/.test(t) || EMAIL_IN.test(t)) { EMAIL_IN.lastIndex = 0; e.preventDefault(); commit(`${text} ${t}`); } }}
        onKeyDown={(e) => {
          if (sugs.length && e.key === 'ArrowDown') { e.preventDefault(); setActive((active + 1) % sugs.length); }
          else if (sugs.length && e.key === 'ArrowUp') { e.preventDefault(); setActive((active - 1 + sugs.length) % sugs.length); }
          else if ((e.key === 'Enter' || e.key === 'Tab') && sugs.length) { e.preventDefault(); choose(sugs[active]); }
          else if (['Enter', ',', ';'].includes(e.key) && text) { e.preventDefault(); commit(); }
          else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
          else if ((e.ctrlKey || e.metaKey) && e.key === 'c' && !text && value.length) { e.preventDefault(); copyAll(); }
        }} />
      {sugs.length > 0 && <div className="suggest">{sugs.map((s, i) => (
        <div key={s.address} className={i === active ? 'active' : ''} onMouseDown={(e) => { e.preventDefault(); choose(s); }}>
          <span>{s.name}</span><span className="small faint">{s.address}</span>
        </div>))}</div>}
    </div>
  );
}

const REWRITES = [['improve', 'Improve writing'], ['fix', 'Fix spelling & grammar'], ['shorten', 'Make shorter'], ['expand', 'Make longer'], ['formal', 'More formal'], ['friendly', 'More friendly'], ['confident', 'More confident'], ['bullet', 'Use bullet points']];
const LANGS = ['English', 'Slovenian', 'German', 'French', 'Spanish', 'Italian', 'Croatian', 'Serbian', 'Ukrainian', 'Polish'];

/** A compose window in the dock, or (inline) a draft shown as an editor inside its conversation; onDone after it is sent or deleted. */
/** What is shown once a message has gone: Undo for a few seconds (also for one sent from a separate window: the
 *  main window shows it, that one has closed). */
export function sentToast(r, sendAt) {
  afterSend(r);
  const secs = store.get().settings?.mail?.undoSendSeconds || 0;
  if (sendAt) toast(`Scheduled for ${new Date(sendAt).toLocaleString()}`);
  else if (secs > 0) {
    toast('Sending…', {
      duration: secs * 1000,
      action: { label: 'Undo', onClick: async () => { try { const c = await api.post(`/api/outbox/${r.id}/cancel`); openComposer({ ...c.payload, to: c.payload.to, html: c.payload.html, draftId: null }); } catch { toast('Too late — message already sent', { kind: 'error' }); } } },
    });
  } else toast('Sent');
}

// windowed: the only thing in a window of its own (#/window/compose, App.jsx): closing it closes the window.
export function Composer({ id, init, minimized, inline = false, windowed = false, onDone }) {
  // Archives and calendar / contacts-only accounts cannot send.
  const accounts = store.use((s) => s.accounts).filter((a) => a.kind !== 'archive' && a.services?.mail !== false);
  const settings = store.use((s) => s.settings);
  const space = store.get().space;
  const inSpace = accounts.filter((a) => !space || !a.space || a.space === space);
  // New mail goes out from the account of the message or folder in focus (store.focusAccountId), else the default.
  const focus = store.get().focusAccountId;
  // The default chosen for the space (Settings → Spaces), else the general default, else the first of the space.
  const spaceDef = settings.defaults?.[space || '']?.accountId;
  const [accountId, setAccountId] = useState(init.accountId || (accounts.some((a) => a.id === focus) ? focus : null)
    || (accounts.some((a) => a.id === spaceDef) ? spaceDef : null)
    || (inSpace.some((a) => a.id === settings.mail.defaultAccountId) ? settings.mail.defaultAccountId : inSpace[0]?.id) || accounts[0]?.id);
  const account = accounts.find((a) => a.id === Number(accountId)) || accounts[0];
  const [fromAddress, setFromAddress] = useState(init.from?.address || '');
  const myIds = identities(accounts);
  const fromId = myIds.find((i) => i.accountId === account?.id && i.address.toLowerCase() === fromAddress.toLowerCase()) || myIds.find((i) => i.accountId === account?.id);
  const [to, setTo] = useState(init.to?.map((a) => (typeof a === 'string' ? parseAddr(a) : a)).filter(Boolean) || []);
  const [cc, setCc] = useState(init.cc?.map((a) => (typeof a === 'string' ? parseAddr(a) : a)).filter(Boolean) || []);
  const [bcc, setBcc] = useState(init.bcc?.map((a) => (typeof a === 'string' ? parseAddr(a) : a)).filter(Boolean) || []);
  const [showCc, setShowCc] = useState(!!(init.cc?.length || init.bcc?.length));
  const [subject, setSubject] = useState(init.subject || '');
  const [attachments, setAttachments] = useState(init.attachments || []);
  const [max, setMax] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  // The email checked against its conversation and the history with the recipients (advice only).
  const [check, setCheck] = useState(null);
  const [aiBusy, setAiBusy] = useState(false);
  // AI changes can be undone step by step (body and subject as they were before each change).
  const aiHist = useRef([]);
  const [aiSteps, setAiSteps] = useState(0);
  const beforeAi = () => { aiHist.current = [...aiHist.current.slice(-19), { html: editor.current.innerHTML, subject }]; setAiSteps(aiHist.current.length); };
  const undoAi = () => {
    const last = aiHist.current.pop();
    setAiSteps(aiHist.current.length);
    if (!last || !editor.current) return;
    editor.current.innerHTML = last.html; setSubject(last.subject); setDirty(true);
  };
  const doneAi = (what) => { toast(what, { duration: 8000, action: { label: 'Undo', onClick: undoAi } }); setTimeout(() => runCheck(), 0); };
  const runCheck = async () => {
    const text = userText();
    if (text.length < 20) return;
    setCheck({ busy: true, issues: [] });
    try {
      const r = await api.post('/api/ai/check-draft', { text, subject, messageId: init.inReplyToId || undefined, to: [...to, ...cc].map((a) => a.address), accountId: account?.id });
      setCheck({ issues: r.issues || [], done: true });
    } catch { setCheck(null); }
  };
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [draftId, setDraftIdState] = useState(init.draftId || null);
  // Also kept in a ref: a save started from an older render (timer, unmount) must update the same draft, not make a new one.
  const draftRef = useRef(init.draftId || null);
  const setDraftId = (v) => { draftRef.current = v; setDraftIdState(v); };
  // A compose window says which draft it holds, so the conversation does not show that draft a second time.
  useEffect(() => { if (!inline && !windowed && draftId) patchComposer(id, { draftId }); }, [draftId]);
  // A separate window tells the others which draft it holds (their conversations do not show it a second time).
  useEffect(() => {
    if (!windowed || !draftId) return undefined;
    const say = () => broadcast({ type: 'draft-open', draftId });
    say();
    const off = onBroadcast((m) => { if (m.type === 'drafts?') say(); });
    const bye = () => broadcast({ type: 'draft-closed', draftId });
    window.addEventListener('pagehide', bye);
    return () => { off(); bye(); window.removeEventListener('pagehide', bye); };
  }, [windowed, draftId]);
  // The quoted message of a draft in its conversation is folded (it is right above); shown on demand.
  const [quoteFolded, setQuoteFolded] = useState(inline);
  const [hasQuote, setHasQuote] = useState(false);
  const [dirty, setDirty] = useState(!!init.dirty);
  const [onServer, setOnServer] = useState(!!init.onServer);
  const [closing, setClosing] = useState(false);
  const [templates, setTemplates] = useState([]);
  const editor = useRef();
  // Plain text (no formatting, sent without an HTML part) or HTML; the default is set in Settings → Mail.
  const [format, setFormat] = useState(init.format || settings.mail.composeFormat || 'html');
  const plain = format === 'text';
  // The selection in the editor, kept while a list or colour picker has the focus.
  const savedRange = useRef(null);
  const abort = useRef();
  const fileInput = useRef();
  // One key per compose window: the server ignores a second send of it (double click, Ctrl+Enter twice).
  const sendKey = useRef(`${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
  const sending = useRef(false);
  const [busySend, setBusySend] = useState(false);
  const [importance, setImportance] = useState(init.priority || 'normal');
  const [openMenu, menuNode] = useMenu();
  const isReply = !!init.inReplyToId;
  const close = () => { finished.current = true; clearTimeout(saveTimer.current); return inline || windowed ? onDone?.() : closeComposer(id); };

  const signature = (acc) => (acc?.signatureHtml ? `<div class="signature"><br>-- <br>${acc.signatureHtml}</div>` : '');

  useEffect(() => {
    const html = init.html != null ? init.html : `${init.prefixHtml || '<p><br></p>'}${signature(account)}${init.quoteHtml || ''}`;
    editor.current.innerHTML = html;
    setHasQuote(!!editor.current.querySelector('[data-quote]'));
    api.get('/api/templates').then(setTemplates).catch(() => {});
    if (init.aiIntent !== undefined) runAiReply(init.aiIntent);
    else if (!inline && (!isReply || to.length)) placeCaret();
  }, []);

  const placeCaret = () => {
    const el = editor.current;
    el.focus();
    const r = document.createRange();
    r.setStart(el.firstChild || el, 0); r.collapse(true);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  };

  // Body = editor content up to the signature or the quoted/forwarded message, so AI only changes the user's text.
  const bodyParts = () => {
    const el = editor.current;
    const top = (n) => { while (n && n.parentNode !== el) n = n.parentNode; return n; };
    const marker = el.querySelector('.signature, [data-quote]');
    // Drafts written before the marker existed: find the "wrote:" / "Forwarded message" line or the first blockquote.
    const legacy = !marker && ([...el.querySelectorAll('div, p')].find((n) => /^\s*(On .{5,200} wrote:|-{5,} Forwarded message -{5,})/.test(n.textContent || '')) || el.querySelector('blockquote'));
    return { el, quoteStart: top(marker || legacy) || null };
  };
  const setBodyText = (text, { html } = {}) => {
    const { el, quoteStart } = bodyParts();
    const nodes = [];
    for (const n of [...el.childNodes]) { if (n === quoteStart) break; nodes.push(n); }
    nodes.forEach((n) => n.remove());
    const wrap = document.createElement('div');
    wrap.innerHTML = html || textToHtml(text);
    const frag = document.createDocumentFragment();
    [...wrap.childNodes].forEach((n) => frag.appendChild(n));
    el.insertBefore(frag, el.firstChild);
    setDirty(true);
  };
  const userText = () => {
    const { el, quoteStart } = bodyParts();
    const d = document.createElement('div');
    for (const n of [...el.childNodes]) { if (n === quoteStart) break; d.appendChild(n.cloneNode(true)); }
    return d.innerText.trim();
  };

  async function runAiReply(intent) {
    setAiBusy(true); beforeAi();
    const ctl = new AbortController(); abort.current = ctl;
    try {
      if (intent === null) {
        const r = await api.post('/api/ai/draft-reply', { messageId: init.inReplyToId });
        setBodyText(r.text);
      } else {
        let out = '';
        await stream('/api/ai/draft-reply', { messageId: init.inReplyToId, intent: intent || null, stream: true }, { signal: ctl.signal, onToken: (t) => { out += t; setBodyText(out); } });
      }
      doneAi('Reply drafted by AI');
    } catch (e) { if (e.name !== 'AbortError') toastError(e); } finally { setAiBusy(false); }
  }

  const runAiCompose = async () => {
    const instruction = aiPrompt.trim();
    if (!instruction) return;
    if (isReply) { setAiPrompt(''); return runAiReply(instruction); }
    setAiBusy(true); beforeAi();
    const ctl = new AbortController(); abort.current = ctl;
    try {
      let out = '';
      const r = await stream('/api/ai/compose', { instruction, to: to.map(addrFull).join(', '), accountId: account?.id }, {
        signal: ctl.signal,
        onToken: (t) => { out += t; const m = out.match(/^\s*Subject:\s*(.+)\n+([\s\S]*)$/i); setBodyText(m ? m[2] : out.replace(/^\s*Subject:.*$/im, '')); },
      });
      if (r.subject && !subject) setSubject(r.subject);
      setBodyText(r.body);
      setAiPrompt('');
      doneAi('Email written by AI');
    } catch (e) { if (e.name !== 'AbortError') toastError(e); } finally { setAiBusy(false); }
  };

  const runRewrite = async (mode, language) => {
    const sel = getSelection();
    const inEditor = sel.rangeCount && editor.current.contains(sel.anchorNode) && !sel.isCollapsed;
    const range = inEditor ? sel.getRangeAt(0).cloneRange() : null;
    const text = inEditor ? sel.toString() : userText();
    if (!text.trim()) return toast('Write something first, or select text to rewrite');
    setAiBusy(true); beforeAi();
    try {
      let out = '';
      let node;
      if (range) { range.deleteContents(); node = document.createElement('span'); range.insertNode(node); }
      const result = await stream('/api/ai/rewrite', { text, mode, language }, { onToken: (t) => { out += t; if (node) node.innerText = out; else setBodyText(out); } });
      if (node) node.innerText = result; else setBodyText(result);
      setDirty(true);
      doneAi(mode === 'translate' ? `Translated to ${language}` : 'Rewritten by AI');
    } catch (e) { toastError(e); } finally { setAiBusy(false); }
  };

  useEffect(() => {
    const h = () => { const s = getSelection(); if (s.rangeCount && editor.current?.contains(s.anchorNode)) savedRange.current = s.getRangeAt(0).cloneRange(); };
    document.addEventListener('selectionchange', h);
    return () => document.removeEventListener('selectionchange', h);
  }, []);
  const exec = (cmd, val) => {
    const el = editor.current, s = getSelection();
    const inside = s.rangeCount && el.contains(s.anchorNode);
    el.focus();
    if (!inside && savedRange.current) { s.removeAllRanges(); s.addRange(savedRange.current); }
    document.execCommand('styleWithCSS', false, CSS_CMDS.includes(cmd));
    document.execCommand(cmd, false, val);
    setDirty(true); scheduleSave();
  };
  // An address typed in the text becomes a link when a space or a new line follows it.
  const autoLink = () => {
    const s = getSelection();
    if (plain || !s.rangeCount || !s.isCollapsed) return;
    const node = s.anchorNode;
    if (!node || node.nodeType !== 3 || node.parentElement?.closest('a')) return;
    const before = node.data.slice(0, s.anchorOffset);
    const m = before.match(/(?:^|[\s(<\u00a0])((?:https?:\/\/|www\.)[^\s<>"\u00a0]+)$/i);
    if (!m) return;
    const url = m[1].replace(/[.,;:!?'")\]]+$/, '');
    if (!/\w\.\w/.test(url)) return;
    const start = before.length - m[1].length;
    const r = document.createRange();
    r.setStart(node, start); r.setEnd(node, start + url.length);
    const a = document.createElement('a');
    a.href = /^www\./i.test(url) ? `http://${url}` : url;
    r.surroundContents(a);
    const caret = document.createRange();
    const rest = a.nextSibling;
    if (rest?.nodeType === 3 && m[1].length > url.length) caret.setStart(rest, m[1].length - url.length); else caret.setStartAfter(a);
    caret.collapse(true); s.removeAllRanges(); s.addRange(caret);
  };
  // To plain text: the user's own text loses its formatting (the quoted message is turned into "> " lines when sent).
  const switchFormat = () => {
    if (!plain) { setBodyText(userText()); setFormat('text'); } else setFormat('html');
    setDirty(true); scheduleSave();
  };

  const payload = () => ({
    accountId: account?.id, from: { address: fromId?.address || account?.email, name: fromId?.name || account?.displayName || '' }, to, cc, bcc, subject,
    html: editor.current ? editor.current.innerHTML : lastHtml.current, inReplyToId: init.inReplyToId || null,
    attachments: attachments.map((a) => (a.fromMessageId != null ? { fromMessageId: a.fromMessageId, index: a.index, filename: a.filename }
      : a.uploadId ? { uploadId: a.uploadId, filename: a.filename, contentType: a.contentType, size: a.size } : { filename: a.filename, contentType: a.contentType, contentBase64: a.contentBase64 })),
    draftId: draftRef.current, sendKey: sendKey.current, priority: importance, format,
  });

  // Saves the draft in Halcyon now; returns its id. Saves run one after another: a second one waits for the first
  // (which may be creating the draft), so a draft is never created twice.
  const edits = useRef(0);
  const saving = useRef(null); // the save on its way, if any: sending waits for it (it may create the draft)
  const lastHtml = useRef('');
  const finished = useRef(false); // sent, deleted or closed: nothing more is saved
  const saveNow = async () => {
    clearTimeout(saveTimer.current); unsavedSince.current = 0;
    const prev = saving.current;
    const req = (async () => {
      if (prev) await prev.catch(() => {});
      const seen = edits.current;
      const p = payload();
      const r = await api.post('/api/drafts', { ...p, serverMessageId: p.draftId ? undefined : init.serverMessageId, id: p.draftId, quoteHtml: undefined });
      if (!r.sent && r.id) setDraftId(r.id);
      if (edits.current === seen) setDirty(false); // typed on while it was saved: that is saved next time
      return r;
    })();
    saving.current = req;
    try {
      const r = await req;
      return r.sent ? null : r.id;
    } finally { if (saving.current === req) saving.current = null; }
  };
  const saveRef = useRef(saveNow);
  saveRef.current = saveNow;

  // Autosave (in Halcyon); the copy in the account's Drafts folder is written when the user saves/closes. Saved once
  // typing pauses, and at least every 20 s while it goes on — not on every key.
  const saveTimer = useRef();
  const unsavedSince = useRef(0);
  const scheduleSave = () => {
    const t = Date.now();
    edits.current += 1;
    if (!unsavedSince.current) unsavedSince.current = t;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { saveRef.current().catch(() => { /* offline: retried on next change */ }); }, Math.max(0, Math.min(3000, unsavedSince.current + 20000 - t)));
  };
  useEffect(() => { if (dirty) scheduleSave(); }, [dirty, to, cc, bcc, subject, attachments]);
  // Unmounted with changes not saved yet (the conversation reloaded, the draft opened elsewhere, the page left): the
  // text is saved now, from what the editor held last — never lost.
  useLayoutEffect(() => () => {
    clearTimeout(saveTimer.current);
    if (editor.current) lastHtml.current = editor.current.innerHTML;
    if (unsavedSince.current && !finished.current) saveRef.current().catch(() => {});
  }, []);

  // The app or tab going to the background (closed, switched away, phone locked): changes are saved at once.
  useEffect(() => {
    const h = () => { if (document.visibilityState === 'hidden' && unsavedSince.current && !finished.current) saveRef.current().catch(() => {}); };
    document.addEventListener('visibilitychange', h);
    return () => document.removeEventListener('visibilitychange', h);
  }, []);
  const closeReq = useRef(); // requestClose of the latest render
  // Closing the browser tab with unsaved changes asks first. A separate window of the desktop app stays open (Electron
  // and WebView2 cancel the close without asking) and asks whether to keep the draft.
  useEffect(() => {
    if (!dirty) return undefined;
    const h = (e) => {
      if (finished.current) return;
      e.preventDefault(); e.returnValue = '';
      if (windowed && window.halcyonDesktop) setTimeout(() => closeReq.current?.(), 0);
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const hasContent = () => to.length || cc.length || bcc.length || subject.trim() || userText().trim() || attachments.length;

  // Close (×): nothing written → just close; otherwise ask whether to keep the draft.
  const requestClose = () => {
    abort.current?.abort();
    if (!editor.current || !hasContent()) { if (draftId) api.del(`/api/drafts/${draftId}`).catch(() => {}); close(); return; }
    setClosing(true);
  };
  closeReq.current = requestClose;
  const saveAndClose = async () => {
    try {
      const did = await saveNow();
      try { const r = await api.post(`/api/drafts/${did}/save-to-server`); toast(`Draft saved (also in ${r.folder})`); } catch (e) { toast(`Draft saved in Halcyon — not in the Drafts folder: ${e.message}`); }
      close();
    } catch (e) { toastError(e); }
  };

  const send = async (sendAt) => {
    if (!to.length && !cc.length && !bcc.length) return toast('Add at least one recipient', { kind: 'error' });
    const bad = [...to, ...cc, ...bcc].find((a) => !validEmail(a.address));
    if (bad) return toast(`Invalid address: ${bad.address}`, { kind: 'error' });
    if (!subject && !confirm('Send without a subject?')) return;
    const text = htmlToText(editor.current.innerHTML);
    if (/\battach(ed|ment)|\bpriložen|\banbei|\bpièce jointe/i.test(text.split(/On .* wrote:/)[0]) && !attachments.length && !confirm('You mentioned an attachment but none is attached. Send anyway?')) return;
    if (sending.current) return;
    sending.current = true; setBusySend(true); clearTimeout(saveTimer.current); unsavedSince.current = 0;
    try {
      // An autosave on its way may be creating the draft: its id goes with the message, so sending removes it.
      const pendingId = saving.current ? (await saving.current.catch(() => null))?.id : null;
      let p = payload();
      if (!p.draftId && pendingId) p = { ...p, draftId: pendingId };
      // A draft from the Drafts folder becomes a Halcyon draft first, so sending also removes it from there.
      if (!p.draftId && init.serverMessageId) p = { ...p, draftId: await saveNow() };
      const r = await api.post('/api/send', sendAt ? { ...p, sendAt } : p);
      // A separate window closes: the main window says it was sent (and offers Undo).
      if (windowed) broadcast({ type: 'sent', r: { id: r.id, sendAt: r.sendAt }, sendAt: sendAt || null });
      close();
      if (!windowed) sentToast(r, sendAt);
    } catch (e) { toastError(e); sending.current = false; setBusySend(false); }
  };

  // Deleting a draft is explicit: from the close dialog or the trash button (which asks).
  const discard = async () => {
    abort.current?.abort(); clearTimeout(saveTimer.current); finished.current = true;
    const did = draftId || (init.serverMessageId ? await saveNow().catch(() => null) : null);
    if (did) await api.del(`/api/drafts/${did}`).catch(() => {});
    close();
  };
  // Docked → a window of its own: saved first, the window continues the same draft.
  const popOut = async () => {
    try {
      const did = await saveNow();
      const { sendKey: _key, ...p } = payload();
      if (!openComposeWindow({ ...p, draftId: did, attachments, onServer, dirty: false })) { toast('The window could not be opened (popups blocked?)', { kind: 'error' }); return; }
      finished.current = true; close();
    } catch (e) { toastError(e); }
  };
  useEffect(() => { if (windowed) document.title = subject || (isReply ? 'Reply' : 'New message'); }, [windowed, subject]);
  const saveToServer = async () => {
    try { const did = await saveNow(); const r = await api.post(`/api/drafts/${did}/save-to-server`); setOnServer(true); toast(`Draft saved in ${r.folder}`); } catch (e) { toastError(e); }
  };

  // Uploaded once; the draft only refers to it (autosave stays small, nothing is left out of a saved draft).
  const addFiles = async (files) => addAttachments(await uploadFiles(files));
  // Also an attachment dragged from an email (sent on from there) — once each.
  const addAttachments = (list) => {
    if (!list.length) return;
    setAttachments((cur) => [...cur, ...list.filter((x) => x.fromMessageId == null || !cur.some((c) => c.fromMessageId === x.fromMessageId && c.index === x.index))]);
    setDirty(true);
  };
  const [dropOver, setDropOver] = useState(false);
  const drop = attachmentDrop((list) => { addAttachments(list); toast(list.length > 1 ? `${list.length} files attached` : `${list[0].filename} attached`); }, setDropOver);

  const insertLink = () => { const url = prompt('Link URL', 'https://'); if (url) exec('createLink', url); };
  const insertImage = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*';
    input.onchange = async () => { const f = input.files[0]; if (f) exec('insertImage', `data:${f.type};base64,${await fileToBase64(f)}`); };
    input.click();
  };

  const onAccountChange = (value) => {
    const [newId, address = ''] = String(value).split('|');
    const next = accounts.find((a) => a.id === Number(newId));
    const sig = editor.current.querySelector('.signature');
    if (sig && next?.id !== account?.id) sig.outerHTML = signature(next) || '';
    setAccountId(Number(newId));
    setFromAddress(address);
  };

  // Minimized, the window shrinks to its title bar; the editor stays mounted (hidden), so what is written stays too.
  return (<>
    {minimized && <div className={`composer min ${dropOver ? 'drop-over' : ''}`} {...drop}><div className="composer-head" onClick={() => patchComposer(id, { minimized: false })}><span className="grow truncate">{subject || 'New message'}</span>{dirty && <span className="small faint">Unsaved…</span>}<button className="icon-btn" title="Close" onClick={(e) => { e.stopPropagation(); patchComposer(id, { minimized: false }); setTimeout(requestClose, 0); }}><X size={16} /></button></div></div>}
    <div className={`composer ${max ? 'max' : ''} ${inline ? 'inline' : ''} ${windowed ? 'windowed' : ''} ${dropOver ? 'drop-over' : ''}`} hidden={minimized} data-draft={draftId || undefined} {...drop}
      onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } if (e.key === 'Escape' && !inline && !windowed) patchComposer(id, { minimized: true }); }}>
      {inline ? (
        <div className="composer-head">
          <PenLine size={14} /><span className="grow truncate">Draft</span>
          {dirty ? <span className="small faint">Unsaved changes…</span> : draftId ? <span className="small faint">{onServer ? 'Saved · Drafts folder' : 'Saved'}</span> : null}
          <button className="btn primary sm" disabled={busySend} onClick={() => send()} title="Send (Ctrl+Enter)">{busySend ? <Spinner size={13} /> : <Send size={13} />} Send</button>
        </div>
      ) : windowed ? (
        <div className="composer-head">
          <span className="grow truncate">{subject || (isReply ? 'Reply' : 'New message')}</span>
          {dirty ? <span className="small faint">Unsaved changes…</span> : draftId ? <span className="small faint">{onServer ? 'Draft saved · Drafts folder' : 'Draft saved'}</span> : null}
          <button className="icon-btn" onClick={requestClose} title="Close"><X size={16} /></button>
        </div>
      ) : (
      <div className="composer-head" onClick={() => patchComposer(id, { minimized: true })}>
        <span className="grow truncate">{subject || (isReply ? 'Reply' : 'New message')}</span>
        {dirty ? <span className="small faint">Unsaved changes…</span> : draftId ? <span className="small faint" title={onServer ? 'Saved in Halcyon and in the Drafts folder of the mail server' : 'Saved in Halcyon; closing with “Save draft” also puts it into the Drafts folder'}>{onServer ? 'Draft saved · Drafts folder' : 'Draft saved'}</span> : null}
        <button className="icon-btn" onClick={(e) => { e.stopPropagation(); patchComposer(id, { minimized: true }); }} title="Minimize"><Minus size={16} /></button>
        <button className="icon-btn" onClick={(e) => { e.stopPropagation(); setMax(!max); }} title="Maximize">{max ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
        {!isPopup() && <button className="icon-btn desk-only" onClick={(e) => { e.stopPropagation(); popOut(); }} title="Open in a separate window"><ExternalLink size={15} /></button>}
        <button className="icon-btn" onClick={(e) => { e.stopPropagation(); requestClose(); }} title="Close"><X size={16} /></button>
      </div>
      )}
      <div className="composer-fields">
        {myIds.length > 1 && <div><label>From</label><select className="bare" value={`${fromId?.accountId}|${fromId?.address}`} onChange={(e) => onAccountChange(e.target.value)}>
          {myIds.map((i) => <option key={`${i.accountId}|${i.address}`} value={`${i.accountId}|${i.address}`}>{i.name ? `${i.name} <${i.address}>` : i.address}</option>)}</select></div>}
        <div><label>To</label><RecipientInput value={to} onChange={(v) => { setTo(v); setDirty(true); }} autoFocus={!inline && !to.length} />{!showCc && <button className="btn ghost sm" onClick={() => setShowCc(true)}>Cc/Bcc</button>}</div>
        {showCc && <div><label>Cc</label><RecipientInput value={cc} onChange={(v) => { setCc(v); setDirty(true); }} /></div>}
        {showCc && <div><label>Bcc</label><RecipientInput value={bcc} onChange={(v) => { setBcc(v); setDirty(true); }} /></div>}
        <div><label>Subject</label><input className="bare" value={subject} onChange={(e) => { setSubject(e.target.value); setDirty(true); }} /></div>
      </div>
      <div className="editor-toolbar">
        <button className={`btn sm ghost format-toggle ${plain ? 'on' : ''}`} title={plain ? 'Plain text: no formatting, sent as text only. Click to write with formatting (HTML).' : 'With formatting (HTML). Click to send as plain text.'}
          onMouseDown={(e) => e.preventDefault()} onClick={switchFormat}><Type size={14} /> {plain ? 'Plain text' : 'HTML'}</button>
        {!plain && <>
          <span className="tb-sep" />
          <select className="tb-select" title="Paragraph style" aria-label="Paragraph style" value="" onChange={(e) => exec('formatBlock', e.target.value)}>
            <option value="" disabled>Style</option>{BLOCKS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          <select className="tb-select" title="Font" aria-label="Font" value="" onChange={(e) => exec('fontName', e.target.value)}>
            <option value="" disabled>Font</option>{FONTS.map(([v, l]) => <option key={l} value={v} style={{ fontFamily: v }}>{l}</option>)}</select>
          <select className="tb-select narrow" title="Text size" aria-label="Text size" value="" onChange={(e) => exec('fontSize', e.target.value)}>
            <option value="" disabled>Size</option>{SIZES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          <span className="tb-sep" />
          <button className="icon-btn" title="Bold (Ctrl+B)" onMouseDown={(e) => { e.preventDefault(); exec('bold'); }}><Bold size={15} /></button>
          <button className="icon-btn" title="Italic (Ctrl+I)" onMouseDown={(e) => { e.preventDefault(); exec('italic'); }}><Italic size={15} /></button>
          <button className="icon-btn" title="Underline (Ctrl+U)" onMouseDown={(e) => { e.preventDefault(); exec('underline'); }}><Underline size={15} /></button>
          <button className="icon-btn" title="Strikethrough" onMouseDown={(e) => { e.preventDefault(); exec('strikeThrough'); }}><Strikethrough size={15} /></button>
          <ColorButton title="Text colour" icon={Baseline} none="Automatic" onPick={(c) => exec('foreColor', c || 'inherit')} />
          <ColorButton title="Highlight" icon={Highlighter} none="No highlight" onPick={(c) => exec('hiliteColor', c || 'transparent')} />
          <span className="tb-sep" />
          <button className="icon-btn" title="Bulleted list" onMouseDown={(e) => { e.preventDefault(); exec('insertUnorderedList'); }}><List size={15} /></button>
          <button className="icon-btn" title="Numbered list" onMouseDown={(e) => { e.preventDefault(); exec('insertOrderedList'); }}><ListOrdered size={15} /></button>
          <button className="icon-btn" title="Decrease indent" onMouseDown={(e) => { e.preventDefault(); exec('outdent'); }}><IndentDecrease size={15} /></button>
          <button className="icon-btn" title="Increase indent" onMouseDown={(e) => { e.preventDefault(); exec('indent'); }}><IndentIncrease size={15} /></button>
          <button className="icon-btn" title="Align left" onMouseDown={(e) => { e.preventDefault(); exec('justifyLeft'); }}><AlignLeft size={15} /></button>
          <button className="icon-btn" title="Centre" onMouseDown={(e) => { e.preventDefault(); exec('justifyCenter'); }}><AlignCenter size={15} /></button>
          <button className="icon-btn" title="Align right" onMouseDown={(e) => { e.preventDefault(); exec('justifyRight'); }}><AlignRight size={15} /></button>
          <span className="tb-sep" />
          <button className="icon-btn" title="Quote" onMouseDown={(e) => { e.preventDefault(); exec('formatBlock', 'blockquote'); }}><Quote size={15} /></button>
          <button className="icon-btn" title="Link" onMouseDown={(e) => { e.preventDefault(); insertLink(); }}><Link2 size={15} /></button>
          <button className="icon-btn" title="Inline image" onMouseDown={(e) => { e.preventDefault(); insertImage(); }}><ImageIcon size={15} /></button>
          <button className="icon-btn" title="Horizontal line" onMouseDown={(e) => { e.preventDefault(); exec('insertHorizontalRule'); }}><SeparatorHorizontal size={15} /></button>
          <button className="icon-btn" title="Clear formatting" onMouseDown={(e) => { e.preventDefault(); exec('removeFormat'); }}><RemoveFormatting size={15} /></button>
        </>}
        <span className="tb-sep" />
        <button className="icon-btn" title="Undo (Ctrl+Z)" onMouseDown={(e) => { e.preventDefault(); exec('undo'); }}><Undo2 size={15} /></button>
        <button className="icon-btn" title="Redo (Ctrl+Y)" onMouseDown={(e) => { e.preventDefault(); exec('redo'); }}><Redo2 size={15} /></button>
        <span className="grow" />
        {templates.length > 0 && <button className="btn ghost sm" onClick={(e) => openMenu(e, templates.map((t) => ({ label: t.name, icon: FileText, onClick: () => { if (t.subject && !subject) setSubject(t.subject); setBodyText(null, { html: t.bodyHtml }); } })))}><FileText size={14} /> Templates</button>}
        {settings.ai.enabled && <button className="btn ai sm" disabled={aiBusy} onClick={(e) => openMenu(e, [
          { section: 'Rewrite (selection or whole text)' },
          ...REWRITES.map(([mode, label]) => ({ label, icon: Wand2, onClick: () => runRewrite(mode) })),
          { section: 'Translate to' },
          ...LANGS.map((l) => ({ label: l, icon: Languages, onClick: () => runRewrite('translate', l) })),
        ])}><Wand2 size={14} /> Rewrite <ChevronDown size={12} /></button>}
        {settings.ai.enabled && aiSteps > 0 && !aiBusy && <button className="btn sm" title="Undo the last AI change" onClick={undoAi}><Undo2 size={13} /> Undo AI</button>}
      </div>
      <div ref={editor} className={`editor ${plain ? 'plain-text' : ''} ${hasQuote && quoteFolded ? 'quote-folded' : ''}`} contentEditable suppressContentEditableWarning onInput={() => { setDirty(true); scheduleSave(); }}
        onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') autoLink(); }}
        onPaste={(e) => {
          if (e.clipboardData.files.length) { e.preventDefault(); addFiles([...e.clipboardData.files]); return; }
          // Plain text takes only the text of what is pasted.
          if (plain) { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text/plain')); }
        }} />
      {hasQuote && <button className="quote-toggle" title={quoteFolded ? 'Show the quoted message' : 'Hide the quoted message'} onMouseDown={(e) => e.preventDefault()}
        onClick={() => setQuoteFolded(!quoteFolded)}>{quoteFolded ? '•••' : 'Hide quoted text'}</button>}
      {attachments.length > 0 && <div className="att-list">{attachments.map((a, i) => (
        <span key={i} className="chip"><Paperclip size={12} />
          <a href="#" className="att-dl" title="Open / download" onClick={(e) => { e.preventDefault(); openAttachment(a); }}>{a.filename}</a> {a.size || a.contentBase64 ? `· ${fmtSize(a.size || Math.round((a.contentBase64.length * 3) / 4))}` : ''}
          <button className="icon-btn" style={{ width: 18, height: 18 }} title="Remove" onClick={() => { setAttachments(attachments.filter((_, j) => j !== i)); setDirty(true); }}><X size={12} /></button></span>
      ))}</div>}
      {settings.ai.enabled && (
        <div className="ai-bar">
          <Sparkles size={16} color="var(--ai)" />
          <input className="input" style={{ height: 30 }} placeholder={isReply ? 'Tell AI how to reply (e.g. "accept, propose Thursday 2pm")…' : 'Describe the email you want AI to write…'} value={aiPrompt}
            onChange={(e) => setAiPrompt(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); runAiCompose(); } }} disabled={aiBusy} />
          {aiBusy ? <button className="btn sm" onClick={() => abort.current?.abort()}><Spinner size={13} /> Stop</button>
            : <button className="btn sm ai" onClick={runAiCompose} disabled={!aiPrompt.trim() && !isReply}>{isReply && !aiPrompt.trim() ? 'Draft reply' : 'Write'}</button>}
          {isReply && !aiPrompt && !aiBusy && <button className="btn sm ghost" onClick={() => runAiReply('')}>Auto-draft</button>}
          {aiSteps > 0 && !aiBusy && <button className="btn sm" title="Undo the last AI change (step by step)" onClick={undoAi}><Undo2 size={13} /> Undo AI{aiSteps > 1 ? ` (${aiSteps})` : ''}</button>}
          {!aiBusy && !check?.busy && <button className="btn sm ghost" title="Check the email against the conversation and your history with the recipients" onClick={runCheck}><ShieldCheck size={13} /> Check</button>}
        </div>
      )}
      {check && (check.busy ? <div className="small faint row draft-check-line"><Spinner size={12} /> Checking against your history with them…</div>
        : check.issues.length > 0 ? <div className="notice draft-check">
          <div className="row" style={{ gap: 6 }}><AlertTriangle size={14} /><b className="grow small">Worth a look before sending</b><button className="icon-btn" aria-label="Dismiss" onClick={() => setCheck(null)}><X size={13} /></button></div>
          {check.issues.map((i, n) => <div key={n} className="small"><b>{i.problem}</b>{i.suggestion && <span className="muted"> — {i.suggestion}</span>}</div>)}
        </div> : <div className="small faint draft-check-line"><Check size={12} /> Checked against your history with them — nothing found. <button className="link-btn small" onClick={() => setCheck(null)}>Hide</button></div>)}
      <div className="composer-foot">
        <div className="row" style={{ gap: 0 }}>
          <button className="btn primary" style={{ borderRadius: '8px 0 0 8px' }} disabled={busySend} onClick={() => send()}>{busySend ? <Spinner size={14} /> : <Send size={15} />} Send</button>
          <button className="btn primary" style={{ borderRadius: '0 8px 8px 0', padding: '0 6px', borderLeft: '1px solid rgb(255 255 255 / 30%)' }} title="Schedule send" onClick={(e) => openMenu(e, [
            { section: 'Schedule send' },
            ...scheduleOptions().map(([l, t]) => ({ label: l, hint: new Date(t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }), icon: Clock, onClick: () => send(t) })),
            { label: 'Pick date & time…', icon: Clock, onClick: () => setScheduleOpen(true) },
          ])}><ChevronDown size={15} /></button>
        </div>
        <button className="icon-btn" title="Attach files" onClick={() => fileInput.current.click()}><Paperclip size={17} /></button>
        <button className={`icon-btn ${importance !== 'normal' ? 'active' : ''}`} title={`Importance: ${importance} (click to change)`} style={{ fontWeight: 700, color: importance === 'high' ? 'var(--danger)' : importance === 'low' ? 'var(--text-3)' : undefined }}
          onClick={() => { setImportance({ normal: 'high', high: 'low', low: 'normal' }[importance]); setDirty(true); }}>{importance === 'low' ? '↓' : '!'}</button>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { addFiles([...e.target.files]); e.target.value = ''; }} />
        <span className="grow" />
        <button className="btn sm ghost" title="Save the draft (also in the Drafts folder of your mail server)" onClick={saveToServer}>Save draft</button>
        <button className="icon-btn" title="Delete draft" onClick={() => { if (!hasContent() || confirm('Delete this draft?')) discard(); }}><Trash2 size={17} /></button>
      </div>
      {menuNode}
      {closing && <Modal title="Keep this draft?" onClose={() => setClosing(false)} footer={<>
        <button className="btn danger" onClick={discard}>Delete draft</button><span className="grow" />
        <button className="btn" onClick={() => setClosing(false)}>Cancel</button>
        <button className="btn primary" autoFocus onClick={saveAndClose}>Save draft</button></>}>
        <div>Save it to continue later? It is kept in Halcyon and in the Drafts folder of your mail account.</div>
      </Modal>}
      {scheduleOpen && <ScheduleModal onClose={() => setScheduleOpen(false)} onPick={(t) => { setScheduleOpen(false); send(t); }} />}
    </div>
  </>);
}

function scheduleOptions() {
  const d = new Date();
  const at = (days, h) => { const x = new Date(d); x.setDate(x.getDate() + days); x.setHours(h, 0, 0, 0); return x.getTime(); };
  const mon = (1 - d.getDay() + 7) % 7 || 7;
  return [['Tomorrow morning', at(1, 8)], ['Tomorrow afternoon', at(1, 13)], ['Monday morning', at(mon, 8)]];
}

function ScheduleModal({ onClose, onPick }) {
  const [v, setV] = useState(toLocalInput(Date.now() + 3600e3));
  return <Modal title="Schedule send" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={() => onPick(new Date(v).getTime())}>Schedule</button></>}>
    <input className="input" type="datetime-local" value={v} onChange={(e) => setV(e.target.value)} />
  </Modal>;
}
