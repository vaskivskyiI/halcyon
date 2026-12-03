// Reading an email into what the store keeps, without the database: store.js has new mail parsed in worker threads
// (parse-worker.js) so a large or tricky message does not hold up requests while it is taken apart.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { simpleParser } from 'mailparser';
import { htmlToText } from './sanitize.js';
import { parseIcs } from '../calendar/ics.js';
import { isTnef, readTnef } from './tnef.js';

/**
 * winmail.dat replaced by the files in it (indexes "2.0", "2.1": file 0 and 1 of attachment 2), and its body for a
 * message that has none of its own. parsedAtts: mailparser's attachments; list: what the store keeps of them.
 * Returns { attachments, tnef } (tnef: { html, text } of the first readable one, or null).
 */
export function withTnef(parsedAtts, list) {
  let tnef = null;
  const attachments = list.flatMap((a) => {
    const src = parsedAtts[a.index];
    if (!isTnef(a) || !src?.content) return [a];
    let t = null;
    try { t = readTnef(src.content); } catch { /* unreadable: kept as the file */ }
    if (!t) return [{ ...a, unreadable: true }];
    tnef ||= t;
    return t.attachments.map((f, j) => ({ index: `${a.index}.${j}`, filename: f.filename, contentType: f.contentType, size: f.content.length,
      cid: f.cid || null, inline: !!f.cid && String(t.html || '').includes(`cid:${cleanId(f.cid)}`) }));
  });
  return { attachments, tnef };
}

/** The invitation made from a winmail.dat meeting, organised by who sent the email (replies go to them). */
export function tnefInvite(tnef, from) {
  if (!tnef?.ics || !from?.address) return tnef?.ics || '';
  const cn = from.name ? `;CN="${from.name.replace(/"/g, '')}"` : '';
  return tnef.ics.replace('END:VEVENT', `ORGANIZER${cn}:mailto:${from.address}\r\nEND:VEVENT`);
}

export const addrList = (a) => (a ? (Array.isArray(a) ? a : [a]).flatMap((x) => x.value || []).map((v) => ({ name: v.name || '', address: (v.address || '').toLowerCase() })).filter((v) => v.address) : []);
export const cleanId = (s) => (s || '').trim().replace(/^<|>$/g, '');

// The Sender header names who actually sent a message when that is not the From address ("Ana on behalf of the
// Director"). Mailing lists and bulk-mail services set it to list / bounce addresses: those are not worth showing.
const SYSTEM_SENDER = /(^|[-_.+])(bounces?|owner|request|noreply|no-reply|donotreply|mailer-daemon|postmaster|listserv|mailman|majordomo)([-_.+@]|$)/i;
export function actingSender(headers, from) {
  const s = addrList(headers.get('sender'))[0];
  if (!s || s.address === String(from.address || '').toLowerCase()) return '';
  const list = headers.get('list') || {}; // mailparser folds the List-* headers into one object
  if (list.id || list.post || SYSTEM_SENDER.test(s.address)) return '';
  return JSON.stringify(s);
}

export const simpleParse = (raw) => simpleParser(raw, { skipImageLinks: true, skipTextToHtml: false, keepCidLinks: true });

/** An email attached to an email (forwarded as attachment): message/rfc822, or a file named .eml. */
export const isEmailAttachment = (a) => /^message\/rfc822/i.test(a?.contentType || '') || /\.eml$/i.test(a?.filename || '');

/**
 * The file name of an attachment; an attached email without one (most are sent so) is named by its subject, as
 * Outlook and Thunderbird do, instead of "attachment-2". Only its header block is read.
 */
export async function attachmentName(a, i) {
  // Outlook names every email it forwards as attachment the same; the subject says which one it is.
  if (a.filename && !/^ForwardedMessage\.eml$/i.test(a.filename)) return a.filename;
  if (/^message\/rfc822/i.test(a.contentType || '') && a.content?.length) {
    const end = a.content.indexOf('\r\n\r\n');
    const head = a.content.subarray(0, end > 0 ? end + 4 : Math.min(a.content.length, 65536));
    const subject = await simpleParser(head).then((p) => p.subject || '').catch(() => '');
    return `${subject.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Attached email'}.eml`;
  }
  return `attachment-${i + 1}`;
}

// Calendar data in a message: a text/calendar or .ics part (any type name senders use), calendar data recognised by its
// content in other text parts, or inside a forwarded message (the original invitation attached as message/rfc822).
const ICS_BLOCK = /BEGIN:VCALENDAR[\s\S]*?END:VCALENDAR/;
export async function findIcs(parsed, depth = 0) {
  const atts = parsed.attachments || [];
  const typed = atts.find((a) => /^(text\/calendar|text\/x-vcalendar|application\/ics|application\/x-ics)/i.test(a.contentType || '') || /\.(ics|vcs)$/i.test(a.filename || ''));
  const block = (s) => { const m = String(s || '').match(ICS_BLOCK); return m && /BEGIN:VEVENT/.test(m[0]) ? m[0] : null; };
  if (typed) return block(typed.content.toString('utf8')) || typed.content.toString('utf8');
  for (const a of atts) {
    if (a.size > 5e6) continue;
    if (/^message\/rfc822/i.test(a.contentType || '') && depth < 2) {
      const inner = await findIcs(await simpleParse(a.content), depth + 1).catch(() => null);
      if (inner) return inner;
    } else if (/^(text\/|application\/octet-stream)/i.test(a.contentType || '')) {
      const b = block(a.content.toString('utf8'));
      if (b) return b;
    }
  }
  // Some clients put the invitation in a text body part.
  return block(parsed.text);
}

/** Text of an invitation that has no body of its own (only calendar data): its description and location. */
export function inviteText(ics) {
  try {
    const e = parseIcs(ics).events[0];
    return e ? [e.description, e.location && `Location: ${e.location}`].filter(Boolean).join('\n\n') : '';
  } catch { return ''; }
}

/**
 * When a message cannot be parsed, it is stored anyway — with the headers that can be read and a note — so nothing
 * that arrived is lost; the original stays available for download.
 */
export function fallbackParse(raw, err) {
  const head = raw.subarray(0, 65536).toString('latin1').split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  const h = (name) => (head.match(new RegExp(`^${name}:[ \t]*(.*)$`, 'mi')) || [])[1]?.trim() || '';
  const addr = (v) => { const m = v.match(/^(.*?)<([^>]+)>/); return m ? { value: [{ name: m[1].replace(/"/g, '').trim(), address: m[2].trim() }] } : (v ? { value: [{ name: '', address: v }] } : null); };
  const date = new Date(h('Date'));
  return {
    messageId: h('Message-ID'), inReplyTo: h('In-Reply-To'), references: h('References') || undefined, subject: h('Subject') || '(message could not be read)',
    from: addr(h('From')), to: addr(h('To')), cc: null, bcc: null, replyTo: null, date: Number.isNaN(date.getTime()) ? null : date,
    text: `This message could not be read completely (${err.message}). Download the original to open it in another program.`, html: null, attachments: [], headers: new Map(),
  };
}

// List-* headers (mail/lists.js uses them); here because parsing runs on a worker thread without the database.
const unfold = (v) => String(v || '').replace(/\r?\n[ \t]+/g, ' ').trim();

/** { listId, listName, listPost, oneClick } from a header getter (name → value or null), or null without List-Id/Post. */
export function listHeaders(header) {
  const id = unfold(header('list-id'));
  const post = unfold(header('list-post'));
  const oneClick = /List-Unsubscribe=One-Click/i.test(header('list-unsubscribe-post') || '');
  const m = id.match(/^(.*?)<([^>]+)>/);
  const listId = (m ? m[2] : id).trim().toLowerCase() || null;
  const listName = (m ? m[1] : '').trim().replace(/^"|"$/g, '').trim() || null;
  const listPost = !!post && !/^NO\b/i.test(post);
  return listId || listPost || oneClick ? { listId, listName, listPost, oneClick } : null;
}

/** A header's value as sent (unfolded), from mailparser's headerLines; null when absent. */
export function headerValue(lines, key) {
  const l = (lines || []).find((x) => x.key === key);
  return l ? l.line.slice(l.line.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ').trim() || null : null;
}

/** The same from the header block of a raw message (a Buffer of at least its headers). */
export function rawHeaderValue(raw, name) {
  const head = raw.toString('latin1').split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  return head.match(new RegExp(`^${name}:[ \t]*(.*)$`, 'mi'))?.[1].trim() || null;
}

/** Everything ingest stores from a raw message, as plain values (it crosses from the worker thread). */
export async function digest(raw) {
  let parsed;
  try { parsed = await simpleParse(raw); } catch (e) { parsed = fallbackParse(raw, e); }
  const inReplyTo = cleanId(parsed.inReplyTo);
  let refs = parsed.references ? (Array.isArray(parsed.references) ? parsed.references : String(parsed.references).split(/\s+/)) : [];
  refs = refs.map(cleanId).filter(Boolean);
  if (inReplyTo && !refs.includes(inReplyTo)) refs.push(inReplyTo);
  const from = addrList(parsed.from)[0] || { name: '', address: '' };
  let html = parsed.html || null;
  let text = parsed.text || (html ? htmlToText(html) : '');
  const listed = await Promise.all((parsed.attachments || []).map(async (a, i) => (
    { index: i, filename: await attachmentName(a, i), contentType: a.contentType, size: a.size, cid: a.cid || null, inline: a.contentDisposition === 'inline' && !!a.cid })));
  const { attachments, tnef } = withTnef(parsed.attachments || [], listed);
  // Outlook's rich text only in winmail.dat: that is the message.
  if (tnef && !html && !text.trim()) { html = tnef.html || null; text = tnef.text || (html ? htmlToText(html) : ''); }
  const ics = (await findIcs(parsed)) || tnefInvite(tnef, from);
  // An invitation sent as calendar data only: its description is the message.
  if (!html && !text.trim() && ics) text = inviteText(ics);
  // Not headers.get('list-unsubscribe'): mailparser folds it into headers.get('list') as an object.
  const unsub = headerValue(parsed.headerLines, 'list-unsubscribe');
  return {
    messageId: cleanId(parsed.messageId), inReplyTo, refs, subject: parsed.subject || '', from,
    to: addrList(parsed.to), cc: addrList(parsed.cc), bcc: addrList(parsed.bcc), replyTo: addrList(parsed.replyTo),
    date: parsed.date ? parsed.date.getTime() : null, html, text, snippet: text.replace(/\s+/g, ' ').trim().slice(0, 240), attachments, ics,
    unsubscribe: unsub, sender: actingSender(parsed.headers, from), list: listHeaders((k) => headerValue(parsed.headerLines, k)),
  };
}

/**
 * The original kept in dir (the account's folder of the mail store), named by its content so each is written once.
 * On the parse worker too: on Windows a write or a new folder sometimes takes long (virus scanners).
 */
export function saveRaw(dir, raw) {
  const file = path.join(dir, `${crypto.createHash('sha1').update(raw).digest('hex')}.eml`);
  if (!fs.existsSync(file)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, raw); }
  return file;
}

/** digest, with the original saved: { ...digest, rawPath }. */
export async function digestAndSave(raw, dir) {
  return { ...(await digest(raw)), rawPath: saveRaw(dir, raw) };
}
