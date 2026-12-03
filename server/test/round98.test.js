// winmail.dat (application/ms-tnef) from Outlook: its files are listed as the message's attachments (and open,
// download and forward like any), its body is the message when the email has none (HTML wrapped in compressed RTF,
// or plain RTF as text), and older mail is read the same way when opened.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HALCYON_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'halcyon-r98-test-'));
process.env.HALCYON_LOG_LEVEL = 'error';
process.env.HALCYON_DEMO = '1';

let app, base, cookie = '', db, account, folder, ingestMessage, buildMime, tnef, n = 0;
async function api(method, url, body) {
  const r = await fetch(base + url, { method, headers: body === undefined ? { cookie } : { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}
const get = (url) => fetch(base + url, { headers: { cookie } });

// ---- a small TNEF writer ([MS-OXTNEF])
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const padded = (b) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
function attr(level, id, data) {
  let sum = 0;
  for (const x of data) sum = (sum + x) % 65536;
  return Buffer.concat([Buffer.from([level]), u32(id), u32(data.length), data, u16(sum)]);
}
// props: [[type, id, Buffer | ms, named?]]: 0x1f unicode, 0x1e string8, 0x102 binary, 0x40 time (ms), 0x0b boolean;
// named: [set GUID (first 4 bytes, as a number), lid] for ids from 0x8000.
const filetime = (ms) => { const t = BigInt(ms + 11644473600000) * 10000n; const b = Buffer.alloc(8); b.writeBigUInt64LE(t); return b; };
const guid = (first) => Buffer.concat([u32(first), Buffer.alloc(12)]);
function props(list) {
  return Buffer.concat([u32(list.length), ...list.map(([type, id, data, named]) => Buffer.concat([u16(type), u16(id), ...(named ? [guid(named[0]), u32(0), u32(named[1])] : []),
    ...(type === 0x40 ? [filetime(data)] : type === 0x0b ? [u32(data ? 1 : 0)] : [u32(1), u32(data.length), padded(data)])]))]);
}
const unicode = (s) => Buffer.from(`${s}\0`, 'utf16le');
const MELA = (rtf) => { const b = Buffer.from(rtf, 'latin1'); return Buffer.concat([u32(b.length + 12), u32(b.length), u32(0x414c454d), u32(0), b]); };
function tnefFile({ files = [], rtf = null, html = null, codepage = 1252, cls = 'IPM.Note', extra = [] }) {
  const parts = [u32(0x223e9f78), u16(0x0001), attr(1, 0x00089006, u32(0x00010000)), attr(1, 0x00069007, Buffer.concat([u32(codepage), u32(0)])),
    attr(1, 0x00078008, Buffer.from(`${cls}\0`))];
  const mp = [...extra];
  if (rtf) mp.push([0x0102, 0x1009, MELA(rtf)]);
  if (html) mp.push([0x0102, 0x1013, Buffer.from(html, 'utf8')]);
  if (mp.length) parts.push(attr(1, 0x00069003, props(mp)));
  for (const f of files) {
    parts.push(attr(2, 0x00069002, Buffer.alloc(14)), attr(2, 0x00018010, Buffer.from(`${f.short}\0`)), attr(2, 0x0006800f, Buffer.from(f.content)));
    parts.push(attr(2, 0x00069005, props([[0x001f, 0x3707, unicode(f.name)], [0x001f, 0x370e, unicode(f.type)], ...(f.cid ? [[0x001f, 0x3712, unicode(f.cid)]] : [])])));
  }
  return Buffer.concat(parts);
}
function mailWith(dat, { text = '', id = `r98-${++n}@x` } = {}) {
  return Buffer.from([`Message-ID: <${id}>`, 'From: Outlook User <ou@example.com>', 'To: me@example.org', 'Subject: From Outlook', `Date: ${new Date().toUTCString()}`,
    'Content-Type: multipart/mixed; boundary=B', '', '--B', 'Content-Type: text/plain; charset=utf-8', '', text, '--B',
    'Content-Type: application/ms-tnef; name="winmail.dat"', 'Content-Disposition: attachment; filename="winmail.dat"', 'Content-Transfer-Encoding: base64', '',
    dat.toString('base64').replace(/.{76}/g, '$&\r\n'), '--B--', ''].join('\r\n'));
}

const WRAPPED = '{\\rtf1\\ansi\\ansicpg1250\\fromhtml1 \\deff0{\\fonttbl{\\f0 Arial;}}{\\*\\htmltag19 <html>}{\\*\\htmltag34 <body>}\\htmlrtf {\\htmlrtf0 '
  + "Dober dan, \\'9eelim lep pozdrav \\u8364?{\\*\\htmltag84 <img src=\"cid:logo@x\">}\\htmlrtf }\\htmlrtf0 {\\*\\htmltag42 </body>}{\\*\\htmltag27 </html>}}";

before(async () => {
  const { buildServer } = await import('../src/index.js');
  app = await buildServer({ background: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${app.server.address().port}`;
  ({ db } = await import('../src/db/index.js'));
  ({ ingestMessage } = await import('../src/mail/store.js'));
  ({ buildMime } = await import('../src/mail/send.js'));
  tnef = await import('../src/mail/tnef.js');
  await api('POST', '/api/auth/setup', { email: 'me@example.org', name: 'Me', password: 'password123' });
  const uid = db.prepare('SELECT id FROM users').get().id;
  account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(db.prepare('INSERT INTO accounts (user_id, email, sync_enabled, created_at) VALUES (?, ?, 0, ?)').run(uid, 'me@example.org', Date.now()).lastInsertRowid);
  folder = db.prepare('SELECT * FROM folders WHERE id = ?').get(db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, 'INBOX', 'INBOX', '\\Inbox')").run(account.id).lastInsertRowid);
});
after(async () => { await app?.close(); setTimeout(() => process.exit(0), 50).unref(); });

test('compressed RTF is unpacked (the example of MS-OXRTFCP)', () => {
  const buf = Buffer.from('2d0000002b0000004c5a4675f1c5c7a703000a007263706731323542320af32068656c090020627705b06c647d0a800fa0', 'hex');
  assert.equal(tnef.decompressRtf(buf), '{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\r\n');
  assert.deepEqual(tnef.rtfToBody(tnef.decompressRtf(buf)), { text: 'hello world' });
});

test('HTML wrapped in RTF comes out as the HTML, in its code page', () => {
  const { html } = tnef.rtfToBody(WRAPPED);
  assert.equal(html, '<html><body>Dober dan, želim lep pozdrav €<img src="cid:logo@x"></body></html>');
});

test("text in a font of another character set is read in that font's code page", () => {
  // Outlook in a Western code page writing Slovenian: the font says Central European (fcharset238 → 1250).
  const rtf = "{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\deff0{\\fonttbl{\\f0\\fswiss Arial;}{\\f1\\fswiss\\fcharset238 Calibri;}}{\\*\\htmltag34 <body>}\\htmlrtf {\\f1\\htmlrtf0 ra\\'e8unal, \\'9eaba}\\htmlrtf0  caf\\'e9{\\*\\htmltag42 </body>}}";
  assert.equal(tnef.rtfToBody(rtf).html, '<body>računal, žaba café</body>');
});

test('plain RTF gives its text without fonts and styles', () => {
  const r = tnef.rtfToBody('{\\rtf1\\ansi{\\fonttbl{\\f0 Calibri;}}{\\colortbl;\\red0\\green0\\blue0;}\\pard First line\\par Second\\tab end\\par}');
  assert.deepEqual(r, { text: 'First line\nSecond\tend' });
});

test('the files in winmail.dat are the attachments; they open, download and forward', async () => {
  const dat = tnefFile({ files: [{ short: 'REPORT~1.PDF', name: 'Quarterly report.pdf', type: 'application/pdf', content: '%PDF-1.4 report' }, { short: 'NOTES.TXT', name: 'notes.txt', type: 'text/plain', content: 'the notes' }] });
  const { id } = await ingestMessage({ account, folder, uid: ++n, flags: [], raw: mailWith(dat, { text: 'Please see the files.' }) });
  const m = await api('GET', `/api/messages/${id}`);
  assert.deepEqual(m.attachments.map((a) => [a.index, a.filename, a.contentType]), [['0.0', 'Quarterly report.pdf', 'application/pdf'], ['0.1', 'notes.txt', 'text/plain']]);
  assert.match(m.text, /Please see the files/);
  const r = await get(`/api/messages/${id}/attachments/0.0`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /Quarterly%20report\.pdf/);
  assert.equal(await r.text(), '%PDF-1.4 report');
  assert.equal(await (await get(`/api/messages/${id}/attachments/0.1?inline=1`)).text(), 'the notes');
  // Found by the file names, forwarded with the files.
  const found = (await api('GET', '/api/messages?q=attachment:quarterly&semantic=0&threads=0')).items.map((x) => x.id);
  assert.ok(found.includes(id));
  const mime = (await buildMime(account, { to: [{ address: 'x@example.com' }], subject: 'Fwd', text: 'here', attachments: [{ fromMessageId: id, index: '0.0' }] })).toString();
  assert.match(mime, /Quarterly report\.pdf/);
});

test('a message whose body is only in winmail.dat shows it, with its pictures', async () => {
  const dat = tnefFile({ rtf: WRAPPED, files: [{ short: 'LOGO.PNG', name: 'logo.png', type: 'image/png', content: 'PNGDATA', cid: 'logo@x' }] });
  const { id } = await ingestMessage({ account, folder, uid: ++n, flags: [], raw: mailWith(dat) });
  const m = await api('GET', `/api/messages/${id}`);
  assert.match(m.html, /želim lep pozdrav €/);
  assert.match(m.html, new RegExp(`/api/messages/${id}/cid/logo%40x`));
  assert.deepEqual(m.attachments, [], 'the picture is in the text, not a file');
  const pic = await get(`/api/messages/${id}/cid/logo%40x`);
  assert.equal(pic.status, 200);
  assert.equal(await pic.text(), 'PNGDATA');
  const found = (await api('GET', '/api/messages?q=pozdrav&semantic=0&threads=0')).items.map((x) => x.id);
  assert.ok(found.includes(id));
});

test('files without a type get one by their extension', () => {
  const t = tnef.readTnef(tnefFile({ files: [{ short: 'A.PDF', name: 'a.pdf', type: '', content: 'x' }, { short: 'B.DOC', name: 'b.docx', type: '', content: 'y' }, { short: 'C', name: 'c.weird', type: '', content: 'z' }] }));
  assert.deepEqual(t.attachments.map((a) => a.contentType), ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream']);
});

test('a meeting only in winmail.dat becomes an invitation that can be answered', async () => {
  const start = Date.UTC(2026, 9, 26, 12), end = Date.UTC(2026, 9, 26, 13);
  const dat = tnefFile({ cls: 'IPM.Appointment', extra: [
    [0x001e, 0x0070, Buffer.from('uskladitveni sestanek\0')],
    [0x0040, 0x8005, start, [0x00062002, 0x820d]], [0x0040, 0x8006, end, [0x00062002, 0x820e]],
    [0x001f, 0x8007, unicode('Room 12, F7'), [0x00062002, 0x8208]],
    [0x001e, 0x8008, Buffer.from('IPM.Schedule.Meeting.Request\0'), [0x00062008, 0x85d8]],
    [0x0102, 0x8009, Buffer.from('040000008200E00074C5B7101A82E008', 'hex'), [0x6ed8da90, 0x3]],
  ] });
  const { id } = await ingestMessage({ account, folder, uid: ++n, flags: [], raw: mailWith(dat) });
  const ics = db.prepare('SELECT calendar_ics FROM messages WHERE id = ?').get(id).calendar_ics;
  assert.match(ics, /METHOD:REQUEST/);
  assert.match(ics, /UID:040000008200E00074C5B7101A82E008/);
  assert.match(ics, /DTSTART:20261026T120000Z/);
  assert.match(ics, /ORGANIZER;CN="Outlook User":mailto:ou@example.com/);
  const inv = await api('GET', `/api/messages/${id}/invitation`);
  assert.equal(inv.event.title, 'uskladitveni sestanek');
  assert.equal(inv.event.location, 'Room 12, F7');
  assert.equal(inv.event.start, start);
  assert.equal(inv.event.organizer.email, 'ou@example.com');
  const m = await api('GET', `/api/messages/${id}`);
  assert.equal(m.hasInvite, true);
  assert.match(m.text, /Room 12/);
});

test('older mail with winmail.dat is read when opened; an unreadable one stays a file', async () => {
  const dat = tnefFile({ html: '<p>Body from HTML property</p>', files: [{ short: 'A.TXT', name: 'a.txt', type: 'text/plain', content: 'aaa' }] });
  const { id } = await ingestMessage({ account, folder, uid: ++n, flags: [], raw: mailWith(dat) });
  // As stored before: winmail.dat listed, no body.
  db.prepare("UPDATE messages SET attachments_json = ?, body_html = NULL, body_text = '' WHERE id = ?")
    .run(JSON.stringify([{ index: 0, filename: 'winmail.dat', contentType: 'application/ms-tnef', size: dat.length, cid: null, inline: false }]), id);
  const m = await api('GET', `/api/messages/${id}`);
  assert.deepEqual(m.attachments.map((a) => a.filename), ['a.txt']);
  assert.match(m.html, /Body from HTML property/);
  assert.match(db.prepare('SELECT body_text FROM messages WHERE id = ?').get(id).body_text, /Body from HTML property/);

  const { id: bad } = await ingestMessage({ account, folder, uid: ++n, flags: [], raw: mailWith(Buffer.from('not tnef at all'), { text: 'x' }) });
  const b = await api('GET', `/api/messages/${bad}`);
  assert.deepEqual(b.attachments.map((a) => a.filename), ['winmail.dat']);
});
