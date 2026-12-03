// winmail.dat (application/ms-tnef): Outlook and Exchange wrap a message's rich text and files in it, and other mail
// programs show only an unreadable "winmail.dat". Read here: the files in it, and its body (HTML, or the compressed
// RTF Outlook keeps — HTML when the RTF wraps HTML, as Outlook's mostly does, else its text).
// Format: [MS-OXTNEF]; compressed RTF: [MS-OXRTFCP]; HTML wrapped in RTF: [MS-OXRTFEX].

const SIGNATURE = 0x223e9f78;
const ATT = { body: 0x0001800c, attachRendData: 0x00069002, attachTitle: 0x00018010, attachData: 0x0006800f, attachment: 0x00069005, msgProps: 0x00069003, codepage: 0x00069007, messageClass: 0x00078008 };
const PR = { body: 0x1000, bodyHtml: 0x1013, rtfCompressed: 0x1009, attachDataBin: 0x3701, attachFilename: 0x3704, attachLongFilename: 0x3707, attachMimeTag: 0x370e, attachContentId: 0x3712 };

export const isTnef = (a) => /^application\/(vnd\.)?ms-tnef/i.test(a?.contentType || '') || /^winmail\.dat$/i.test(a?.filename || '');

const CP_NAMES = { 65001: 'utf-8', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 10000: 'macintosh', 20127: 'us-ascii', 28591: 'iso-8859-1', 28592: 'iso-8859-2' };
const decoder = (cp) => { try { return new TextDecoder(CP_NAMES[cp] || `windows-${cp || 1252}`); } catch { return new TextDecoder('windows-1252'); } };
// RTF font character sets → code pages: the bytes of text in a font are in its code page, not the document's.
const CHARSET_CP = { 77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250 };
const cstr = (buf, cp) => decoder(cp).decode(buf).replace(/\0+$/, '');

/**
 * MAPI properties (attMsgProps, attAttachment) as a Map id → value: strings decoded, binary as a Buffer, times as epoch
 * ms, integers as numbers. Named properties are keyed "<first 8 hex digits of their set>:<id in hex or name>"
 * (e.g. "00062002:820d", the start of an appointment).
 */
function mapiProps(buf, cp) {
  const out = new Map();
  let p = 0;
  const u16 = () => { const v = buf.readUInt16LE(p); p += 2; return v; };
  const u32 = () => { const v = buf.readUInt32LE(p); p += 4; return v; };
  const pad = (n) => { p += (4 - (n % 4)) % 4; };
  const FIXED = { 0x0002: 4, 0x0003: 4, 0x0004: 4, 0x0005: 8, 0x0006: 8, 0x0007: 8, 0x000a: 4, 0x000b: 4, 0x0014: 8, 0x0040: 8, 0x0048: 16, 0x0001: 4 };
  try {
    const count = u32();
    for (let i = 0; i < count && p < buf.length; i++) {
      const type = u16();
      let id = u16();
      if (id >= 0x8000) {
        const set = buf.readUInt32LE(p).toString(16).padStart(8, '0');
        p += 16;
        const kind = u32();
        if (kind === 0) id = `${set}:${u32().toString(16)}`;
        else { const n = u32(); id = `${set}:${buf.subarray(p, p + n).toString('utf16le').replace(/\0+$/, '')}`; p += n; pad(n); }
      }
      const base = type & 0x0fff;
      const multi = (type & 0x1000) !== 0;
      let value;
      if (FIXED[base] != null) {
        const n = multi ? u32() : 1;
        if (base === 0x0003 || base === 0x000b) value = buf.readUInt32LE(p);
        // FILETIME: 100 ns steps since 1601.
        else if (base === 0x0040) value = Math.round((buf.readUInt32LE(p + 4) * 4294967296 + buf.readUInt32LE(p)) / 1e4 - 11644473600000);
        p += FIXED[base] * n;
      } else if ([0x001e, 0x001f, 0x0102, 0x000d].includes(base)) {
        const n = u32(); // number of values (1 unless multi-valued)
        for (let k = 0; k < n; k++) {
          const len = u32();
          const data = buf.subarray(p, p + len);
          p += len; pad(len);
          if (k) continue;
          if (base === 0x001e) value = cstr(data, cp);
          else if (base === 0x001f) value = data.toString('utf16le').replace(/\0+$/, '');
          else if (base === 0x0102) value = data; // (an object, 0x000d — e.g. an attached Outlook item — is not read)
        }
      } else break; // a type not known: the rest cannot be read
      if (!out.has(id)) out.set(id, value);
    }
  } catch { /* cut short: what was read */ }
  return out;
}

const RTF_PREBUF = '{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx';

/** PR_RTF_COMPRESSED → the RTF (a latin1 string: RTF is 7-bit, with \'hh escapes for the rest). */
export function decompressRtf(buf) {
  if (!buf || buf.length < 16) return '';
  const rawSize = buf.readUInt32LE(4), magic = buf.readUInt32LE(8);
  if (magic === 0x414c454d) return buf.subarray(16, 16 + rawSize).toString('latin1'); // 'MELA': stored uncompressed
  if (magic !== 0x75465a4c) return ''; // not 'LZFu'
  const dict = Buffer.alloc(4096);
  dict.write(RTF_PREBUF, 'latin1');
  let w = RTF_PREBUF.length;
  const out = [];
  let p = 16;
  while (p < buf.length) {
    const flags = buf[p++];
    for (let bit = 0; bit < 8 && p < buf.length; bit++) {
      if (flags & (1 << bit)) {
        const ref = buf.readUInt16BE(p); p += 2;
        const off = ref >> 4, len = (ref & 15) + 2;
        if (off === w) return Buffer.from(out).toString('latin1');
        for (let k = 0; k < len; k++) { const c = dict[(off + k) % 4096]; out.push(c); dict[w] = c; w = (w + 1) % 4096; }
      } else { const c = buf[p++]; out.push(c); dict[w] = c; w = (w + 1) % 4096; }
      if (out.length > rawSize + 16) return Buffer.from(out).toString('latin1');
    }
  }
  return Buffer.from(out).toString('latin1');
}

// Groups whose text is not part of the message.
const SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'headerl', 'headerr', 'footerl', 'footerr', 'listtable',
  'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl', 'themedata', 'colorschememapping', 'datastore', 'latentstyles', 'fldinst', 'filetbl', 'revtbl', 'pgdsctbl', 'mmathPr']);

/**
 * RTF → { html } when it wraps HTML (\fromhtml1: Outlook's way to carry an HTML body), else { text }.
 */
export function rtfToBody(rtf) {
  const html = /\\fromhtml1/.test(rtf.slice(0, 4096));
  let cp = Number(rtf.match(/\\ansicpg(\d+)/)?.[1]) || 1252;
  const fontCp = new Map();
  for (const f of rtf.matchAll(/\{\\f(\d+)[^{};]*?\\fcharset(\d+)/g)) if (CHARSET_CP[f[2]]) fontCp.set(Number(f[1]), CHARSET_CP[f[2]]);
  let out = '', bytes = [];
  const flush = () => { if (bytes.length) { out += decoder(fontCp.get(st.font) || cp).decode(Buffer.from(bytes)); bytes = []; } };
  const emit = (s) => { flush(); out += s; };
  // Group state: skip (not shown), htmltag (inside {\*\htmltag…} in wrapped HTML), htmlrtf (RTF-only text of wrapped
  // HTML), font (its code page decodes \'hh bytes).
  let st = { skip: false, htmlrtf: false, tag: false, uc: 1, font: Number(rtf.match(/\\deff(\d+)/)?.[1]) || 0 };
  const stack = [];
  let pendingStar = false, groupStart = false, ucSkip = 0;
  const shown = () => !st.skip && (html ? (st.tag || !st.htmlrtf) : true);
  const text = (s) => { if (ucSkip) { ucSkip--; return; } if (shown()) emit(s); };
  for (let i = 0; i < rtf.length;) {
    const c = rtf[i];
    if (c === '{') { flush(); stack.push(st); st = { ...st }; groupStart = true; pendingStar = false; i++; continue; }
    if (c === '}') { flush(); st = stack.pop() || st; groupStart = false; i++; continue; }
    if (c === '\r' || c === '\n') { i++; continue; }
    if (c !== '\\') { const start = i; while (i < rtf.length && !'\\{}\r\n'.includes(rtf[i])) i++; for (const ch of rtf.slice(start, i)) text(ch); groupStart = false; continue; }
    // A control word or symbol.
    const n = rtf[i + 1];
    if (n === "'") {
      const b = parseInt(rtf.substr(i + 2, 2), 16); i += 4;
      if (ucSkip) { ucSkip--; continue; }
      if (shown() && !Number.isNaN(b)) bytes.push(b);
      continue;
    }
    if (n === '*') { pendingStar = true; i += 2; continue; }
    if (n === '\\' || n === '{' || n === '}') { text(n); i += 2; continue; }
    if (n === '~') { text('\u00a0'); i += 2; continue; }
    if (n === '-' || n === '_') { i += 2; continue; }
    if (n === '\r' || n === '\n') { if (shown() && !html) emit('\n'); i += 2; continue; }
    const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i + 1, i + 40));
    if (!m) { i += 2; continue; }
    i += 1 + m[0].length;
    const word = m[1], param = m[2] != null ? Number(m[2]) : null;
    const first = groupStart; groupStart = false;
    if (first && word === 'htmltag' && html) { st.tag = true; st.skip = false; pendingStar = false; continue; }
    if (first && (pendingStar || SKIP.has(word))) { st.skip = true; pendingStar = false; continue; }
    pendingStar = false;
    switch (word) {
      case 'htmlrtf': st.htmlrtf = param !== 0; break;
      case 'ansicpg': flush(); cp = param || cp; break;
      case 'f': if (!st.skip) { flush(); st.font = param ?? 0; } break;
      case 'uc': st.uc = param ?? 1; break;
      case 'u': if (shown()) emit(String.fromCodePoint(param < 0 ? param + 65536 : param)); ucSkip = st.uc; break;
      case 'par': case 'line': if (shown()) emit(html && !st.tag ? '\r\n' : '\n'); break;
      case 'tab': case 'cell': if (shown()) emit('\t'); break;
      case 'row': if (shown() && !html) emit('\n'); break;
      case 'emdash': text('—'); break;
      case 'endash': text('–'); break;
      case 'lquote': text('‘'); break;
      case 'rquote': text('’'); break;
      case 'ldblquote': text('“'); break;
      case 'rdblquote': text('”'); break;
      case 'bullet': text('•'); break;
      default: break;
    }
  }
  flush();
  return html ? { html: out } : { text: out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() };
}

// Outlook mostly leaves the type of a file out: by its extension, so PDFs and pictures open in the browser.
const TYPES = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', txt: 'text/plain',
  csv: 'text/csv', htm: 'text/html', html: 'text/html', ics: 'text/calendar', vcf: 'text/vcard', eml: 'message/rfc822', zip: 'application/zip', xml: 'application/xml',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', msg: 'application/vnd.ms-outlook' };
const typeOf = (name) => TYPES[String(name || '').split('.').pop().toLowerCase()] || 'application/octet-stream';

// A meeting sent by Exchange as winmail.dat has no calendar data of its own, only its properties: made into an
// invitation so it can be answered. Its UID is the meeting's global id in hex, as Outlook writes it in iCalendar, so a
// reply matches the meeting at the organiser's.
const icsText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsTime = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
function meetingIcs(messageClass, msg) {
  const kind = `${messageClass} ${msg.get('00062008:85d8') || ''}`;
  if (!/IPM\.(Appointment|Schedule\.Meeting)/i.test(kind)) return null;
  const start = msg.get('00062002:820d') || msg.get(0x0060), end = msg.get('00062002:820e') || msg.get(0x0061);
  if (typeof start !== 'number' || typeof end !== 'number') return null;
  const gid = msg.get('6ed8da90:3') || msg.get('6ed8da90:23');
  const method = /Meeting\.Canceled/i.test(kind) ? 'CANCEL' : /Meeting\.Request|IPM\.Appointment/i.test(kind) ? 'REQUEST' : 'PUBLISH';
  const lines = ['BEGIN:VCALENDAR', 'PRODID:-//Halcyon//winmail.dat//EN', 'VERSION:2.0', `METHOD:${method}`, 'BEGIN:VEVENT',
    `UID:${Buffer.isBuffer(gid) ? gid.toString('hex').toUpperCase() : `${start}-${end}@winmail.dat`}`, `DTSTAMP:${icsTime(Date.now())}`,
    msg.get('00062002:8215') ? `DTSTART;VALUE=DATE:${icsTime(start).slice(0, 8)}` : `DTSTART:${icsTime(start)}`,
    msg.get('00062002:8215') ? `DTEND;VALUE=DATE:${icsTime(end).slice(0, 8)}` : `DTEND:${icsTime(end)}`,
    `SUMMARY:${icsText(msg.get(0x0037) || msg.get(0x0070))}`];
  if (msg.get('00062002:8208')) lines.push(`LOCATION:${icsText(msg.get('00062002:8208'))}`);
  if (typeof msg.get(0x1000) === 'string' && msg.get(0x1000).trim()) lines.push(`DESCRIPTION:${icsText(msg.get(0x1000).trim())}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * The contents of a winmail.dat: { messageClass, attachments: [{ filename, contentType, content, cid }], html, text },
 * or null when it is not one.
 */
export function readTnef(buf) {
  if (!buf || buf.length < 6 || buf.readUInt32LE(0) !== SIGNATURE) return null;
  let p = 6, cp = 1252, cur = null, body = null, msg = null, messageClass = '';
  const attachments = [];
  while (p + 9 <= buf.length) {
    const id = buf.readUInt32LE(p + 1), len = buf.readUInt32LE(p + 5);
    const data = buf.subarray(p + 9, Math.min(buf.length, p + 9 + len));
    p += 9 + len + 2;
    if (id === ATT.codepage && data.length >= 4) cp = data.readUInt32LE(0) || cp;
    else if (id === ATT.messageClass) messageClass = cstr(data, cp);
    else if (id === ATT.body) body = cstr(data, cp);
    else if (id === ATT.msgProps) msg = mapiProps(data, cp);
    else if (id === ATT.attachRendData) attachments.push(cur = { filename: '', contentType: '', content: null, cid: null });
    else if (cur && id === ATT.attachTitle) cur.filename ||= cstr(data, cp);
    else if (cur && id === ATT.attachData) cur.content = Buffer.from(data);
    else if (cur && id === ATT.attachment) {
      const props = mapiProps(data, cp);
      const long = props.get(PR.attachLongFilename);
      if (long) cur.filename = long;
      else if (props.get(PR.attachFilename) && !cur.filename) cur.filename = props.get(PR.attachFilename);
      if (props.get(PR.attachMimeTag)) cur.contentType = props.get(PR.attachMimeTag);
      if (props.get(PR.attachContentId)) cur.cid = props.get(PR.attachContentId);
      if (!cur.content && Buffer.isBuffer(props.get(PR.attachDataBin))) cur.content = Buffer.from(props.get(PR.attachDataBin));
    }
  }
  const out = { messageClass, attachments: attachments.filter((a) => a.content).map((a, i) => ({ ...a, filename: a.filename || `attachment-${i + 1}`, contentType: a.contentType || typeOf(a.filename) })) };
  out.ics = msg && meetingIcs(messageClass, msg);
  const htmlProp = msg?.get(PR.bodyHtml);
  if (htmlProp) out.html = Buffer.isBuffer(htmlProp) ? cstr(htmlProp, cp) : htmlProp;
  else if (Buffer.isBuffer(msg?.get(PR.rtfCompressed))) {
    try { Object.assign(out, rtfToBody(decompressRtf(msg.get(PR.rtfCompressed)))); } catch { /* unreadable rich text */ }
  }
  if (!out.html && !out.text) out.text = (typeof msg?.get(PR.body) === 'string' ? msg.get(PR.body) : body) || '';
  return out;
}
