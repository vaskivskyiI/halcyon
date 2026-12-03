// The files of an email: opened in the app when they can be shown here (pictures, text, attached emails), else in the
// program for that kind of file; several selected (tick, or Ctrl+click) and saved at once; dragged out to a folder.
import { useEffect, useRef, useState } from 'react';
import { Paperclip, Download, Mail as MailIcon, ChevronLeft, ChevronRight, ExternalLink, FolderDown } from 'lucide-react';
import { api } from '../api.js';
import { fmtSize, toast, toastError } from '../util.js';
import { Modal, Spinner } from '../components/common.jsx';
import { openFile } from '../opening.js';
import { ATT_TYPE } from './attachDrop.js';

const attUrl = (messageId, a, inline = false) => api.url(`/api/messages/${messageId}/attachments/${a.index}${inline ? '?inline=1' : ''}`);
// Shown in the app: pictures (an <img> runs no script, also not an SVG's) and plain text. PDFs and the rest open in
// their own program, as before (the server sends them sandboxed, where a browser's PDF viewer does not run).
const IMAGE = /^image\/(png|jpe?g|gif|webp|bmp|avif|svg\+xml)$/i;
const TEXT = /^text\/plain/i;
export const previewable = (a) => IMAGE.test(a.contentType || '') || TEXT.test(a.contentType || '');

/**
 * Attachments dragged out of the window into Explorer / Finder / the desktop are saved there. The browser downloads
 * them itself (DownloadURL); the desktop apps get the file ready while the mouse is down and start a real file drag.
 * Dropped inside the app — on a message being written, a draft or a person — they are attached (attachDrop.js):
 * in the browser by reference (ATT_TYPE), from the desktop apps as the file.
 */
export function dragOut(m, a) {
  const url = new URL(attUrl(m.id, a), location.href).href;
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

/** Saves files of an email: one asks where (Save as); several go into one folder (desktop app) or one ZIP (browser). */
export async function saveAttachments(messageId, list) {
  if (!list.length) return;
  if (list.length === 1) { openFile(attUrl(messageId, list[0]), list[0].filename); return; }
  const desk = window.halcyonDesktop;
  if (desk?.saveFiles) {
    try {
      const r = await desk.saveFiles(list.map((a) => ({ url: new URL(attUrl(messageId, a), location.href).href, name: a.filename })));
      if (!r) return; // no folder chosen
      if (r.saved) toast(`${r.saved} file${r.saved === 1 ? '' : 's'} saved in ${r.dir}`, { action: { label: 'Show', onClick: () => desk.showFolder?.(r.dir) } });
      if (r.failed) toast(`${r.failed} file${r.failed === 1 ? '' : 's'} could not be saved`, { kind: 'error' });
    } catch (e) { toastError(e); }
    return;
  }
  openFile(api.url(`/api/messages/${messageId}/attachments.zip?i=${list.map((a) => encodeURIComponent(a.index)).join(',')}`), 'the files (ZIP)');
}

/** list: the email's attachments ({ index, filename, contentType, size, email }); onOpenEmail(a): an attached email. */
export function AttachmentList({ messageId, list, onOpenEmail }) {
  const [sel, setSel] = useState(() => new Set());
  const [preview, setPreview] = useState(null); // index of the file shown
  const allBox = useRef();
  const many = list.length > 1;
  const chosen = list.filter((a) => sel.has(a.index));
  const total = list.reduce((n, a) => n + (a.size || 0), 0);
  useEffect(() => { if (allBox.current) allBox.current.indeterminate = chosen.length > 0 && chosen.length < list.length; });
  const toggle = (i) => setSel((s) => { const x = new Set(s); if (x.has(i)) x.delete(i); else x.add(i); return x; });
  const open = (a) => {
    if (a.email && onOpenEmail) onOpenEmail(a);
    else if (previewable(a)) setPreview(a.index);
    else openFile(attUrl(messageId, a, true), a.filename);
  };
  const file = { id: messageId };
  return (
    <div className="att-block">
      {many && <div className="att-bar small">
        <label className="row" style={{ gap: 6 }}><input ref={allBox} type="checkbox" checked={chosen.length === list.length} aria-label="Select all files"
          onChange={() => setSel(chosen.length === list.length ? new Set() : new Set(list.map((a) => a.index)))} />
          {chosen.length ? `${chosen.length} of ${list.length} selected` : `${list.length} files · ${fmtSize(total)}`}</label>
        <span className="grow" />
        {chosen.length > 0 && <button className="btn sm ghost" onClick={() => setSel(new Set())}>Clear</button>}
        <button className="btn sm" title={window.halcyonDesktop?.saveFiles ? 'Save into a folder of your choice' : 'Download as one ZIP file'}
          onClick={() => saveAttachments(messageId, chosen.length ? chosen : list)}><FolderDown size={14} /> {chosen.length ? `Save selected (${chosen.length})` : 'Save all'}</button>
      </div>}
      <div className="attachments">{list.map((a) => (
        <div key={a.index} className={`attachment ${sel.has(a.index) ? 'checked' : ''}`} role="button" tabIndex={0} {...dragOut(file, a)}
          title={`${a.filename} · ${fmtSize(a.size || 0)}\n${a.email ? 'Open the attached email' : previewable(a) ? 'Preview' : 'Open'} — Ctrl+click selects; drag to a folder to save it there`}
          onClick={(e) => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); toggle(a.index); } else open(a); }}
          onKeyDown={(e) => { if (e.key === 'Enter') open(a); else if (e.key === ' ') { e.preventDefault(); toggle(a.index); } }}>
          {many && <input type="checkbox" checked={sel.has(a.index)} aria-label={`Select ${a.filename}`} onClick={(e) => e.stopPropagation()} onChange={() => toggle(a.index)} />}
          {a.email ? <MailIcon size={15} /> : <Paperclip size={15} />}<span className="truncate grow">{a.filename}</span><span className="faint small">{fmtSize(a.size || 0)}</span>
          <button className="icon-btn" style={{ width: 24, height: 24 }} title="Save" aria-label={`Save ${a.filename}`} onClick={(e) => { e.stopPropagation(); saveAttachments(messageId, [a]); }}><Download size={14} /></button>
        </div>))}</div>
      {preview != null && <AttachmentPreview messageId={messageId} list={list.filter(previewable)} index={preview} onIndex={setPreview} onClose={() => setPreview(null)} />}
    </div>
  );
}

/** A picture or text file shown in the app; ← / → go through the others of the email. */
function AttachmentPreview({ messageId, list, index, onIndex, onClose }) {
  const i = Math.max(0, list.findIndex((a) => a.index === index));
  const a = list[i];
  const [text, setText] = useState(null);
  const isText = TEXT.test(a?.contentType || '');
  useEffect(() => {
    setText(null);
    if (!a || !isText) return undefined;
    let live = true;
    fetch(attUrl(messageId, a, true), { credentials: 'include' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((t) => live && setText(t.length > 500000 ? `${t.slice(0, 500000)}\n…` : t), (e) => live && setText(`Could not open the file: ${e.message}`));
    return () => { live = false; };
  }, [index]);
  const go = (d) => list.length > 1 && onIndex(list[(i + d + list.length) % list.length].index);
  useEffect(() => {
    const k = (e) => { if (e.key === 'ArrowLeft') go(-1); else if (e.key === 'ArrowRight') go(1); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });
  if (!a) return null;
  return (
    <Modal wide title={a.filename} onClose={onClose} footer={<>
      {list.length > 1 && <><button className="icon-btn" title="Previous (←)" onClick={() => go(-1)}><ChevronLeft size={16} /></button>
        <span className="small muted">{i + 1} / {list.length}</span>
        <button className="icon-btn" title="Next (→)" onClick={() => go(1)}><ChevronRight size={16} /></button></>}
      <span className="grow" />
      <span className="small faint">{fmtSize(a.size || 0)}</span>
      <button className="btn" title="Open in the program for this kind of file" onClick={() => openFile(attUrl(messageId, a, true), a.filename)}><ExternalLink size={14} /> Open</button>
      <button className="btn primary" onClick={() => saveAttachments(messageId, [a])}><Download size={14} /> Save</button>
    </>}>
      {isText
        ? (text == null ? <Spinner /> : <pre className="att-preview-text">{text}</pre>)
        : <div className="att-preview"><img key={a.index} src={attUrl(messageId, a, true)} alt={a.filename} /></div>}
    </Modal>
  );
}
