// Emails attached to emails (forwarded as attachment, .eml): named by their subject, read in the reader with their own
// pictures and files (also of an email attached in turn), and forwarded with them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HALCYON_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'halcyon-r96-test-'));
process.env.HALCYON_LOG_LEVEL = 'error';
process.env.HALCYON_DEMO = '1';

let app, base, cookie = '', db, account, folder, ingestMessage, buildMime;
async function call(method, url) {
  const r = await fetch(base + url, { method, headers: { cookie } });
  return r;
}
async function api(method, url, body) {
  const r = await fetch(base + url, { method, headers: body === undefined ? { cookie } : { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}

const innermost = 'From: Bor <bor@example.net>\r\nTo: ana@example.com\r\nSubject: Original contract\r\nDate: Mon, 30 Nov 2026 09:00:00 +0000\r\nContent-Type: text/plain\r\n\r\nThe contract text.\r\n';
const inner = ['From: Ana <ana@example.com>', 'To: team@example.com', 'Cc: Cene <cene@example.com>', 'Subject: =?UTF-8?Q?Pozdrav_=C5=BEivjo?=', 'Date: Tue, 1 Dec 2026 10:00:00 +0000',
  'Content-Type: multipart/mixed; boundary=IN', '', '--IN', 'Content-Type: text/html', '',
  '<p>Hello <img src="cid:pic1"> <img src="https://tracker.example/x.png"></p>', '--IN', 'Content-Type: image/png', 'Content-ID: <pic1>', 'Content-Disposition: inline',
  'Content-Transfer-Encoding: base64', '', 'iVBORw0KGgo=', '--IN', 'Content-Type: text/plain; name=notes.txt', 'Content-Disposition: attachment; filename=notes.txt', '', 'the notes',
  '--IN', 'Content-Type: message/rfc822', '', innermost, '--IN', 'Content-Type: message/delivery-status; name="Portion de message joint.tmp"', 'Content-Disposition: attachment', '',
  'Reporting-MTA: dns; mx.example.net', '', 'Final-Recipient: rfc822; x@example.org', 'Action: failed', '--IN--', ''].join('\r\n');
const outer = ['Message-ID: <r96-1@x>', 'From: Cene <cene@example.com>', 'To: me@example.org', 'Subject: Fwd: see the attached email', `Date: ${new Date().toUTCString()}`,
  'Content-Type: multipart/mixed; boundary=OUT', '', '--OUT', 'Content-Type: text/plain', '', 'See below.', '--OUT', 'Content-Type: message/rfc822', 'Content-Disposition: attachment', '',
  inner, '--OUT--', ''].join('\r\n');

before(async () => {
  const { buildServer } = await import('../src/index.js');
  app = await buildServer({ background: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${app.server.address().port}`;
  ({ db } = await import('../src/db/index.js'));
  ({ ingestMessage } = await import('../src/mail/store.js'));
  ({ buildMime } = await import('../src/mail/send.js'));
  await api('POST', '/api/auth/setup', { email: 'me@example.org', name: 'Me', password: 'password123' });
  const uid = db.prepare('SELECT id FROM users').get().id;
  account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(db.prepare('INSERT INTO accounts (user_id, email, sync_enabled, created_at) VALUES (?, ?, 0, ?)').run(uid, 'me@example.org', Date.now()).lastInsertRowid);
  folder = db.prepare('SELECT * FROM folders WHERE id = ?').get(db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, 'INBOX', 'INBOX', '\\Inbox')").run(account.id).lastInsertRowid);
});
after(async () => { await app?.close(); setTimeout(() => process.exit(0), 50).unref(); });

test('an attached email is named by its subject, marked as an email, and opens with its pictures and files', async () => {
  const { id } = await ingestMessage({ account, folder, uid: 1, flags: [], raw: Buffer.from(outer) });
  const m = await api('GET', `/api/messages/${id}`);
  const msg = m.messages ? m.messages.find((x) => x.id === id) : m;
  assert.deepEqual(msg.attachments.map((a) => [a.filename, !!a.email]), [['Pozdrav živjo.eml', true]]);

  const e = await api('GET', `/api/messages/${id}/attachments/0/email`);
  assert.equal(e.subject, 'Pozdrav živjo');
  assert.deepEqual(e.from, { name: 'Ana', address: 'ana@example.com' });
  assert.deepEqual(e.cc.map((a) => a.address), ['cene@example.com']);
  assert.equal(e.blockedRemote, 1, 'remote images are blocked as in any message');
  assert.match(e.html, new RegExp(`/api/messages/${id}/cid/pic1\\?in=0`));
  assert.deepEqual(e.attachments.map((a) => [a.index, a.filename, !!a.email]), [['0.1', 'notes.txt', false], ['0.2', 'Original contract.eml', true], ['0.3', 'Portion de message joint.tmp', false]]);
  // A bounce report opens as text instead of downloading as .tmp.
  const report = await call('GET', `/api/messages/${id}/attachments/0.3?inline=1`);
  assert.match(report.headers.get('content-type'), /^text\/plain/);
  assert.match(report.headers.get('content-disposition'), /^inline/);
  assert.match(await report.text(), /Action: failed/);

  // Its picture, its file, and the email attached to it in turn.
  const pic = await call('GET', `/api/messages/${id}/cid/pic1?in=0`);
  assert.equal(pic.status, 200);
  assert.equal(pic.headers.get('content-type'), 'image/png');
  const notes = await call('GET', `/api/messages/${id}/attachments/0.1`);
  assert.equal((await notes.text()).trim(), 'the notes');
  const deep = await api('GET', `/api/messages/${id}/attachments/0.2/email`);
  assert.equal(deep.subject, 'Original contract');
  assert.match(deep.text, /The contract text/);

  // Downloaded, the email keeps its name with .eml.
  const raw = await call('GET', `/api/messages/${id}/attachments/0`);
  assert.match(raw.headers.get('content-disposition'), /filename\*=UTF-8''Pozdrav%20%C5%BEivjo\.eml/);
  assert.match(await raw.text(), /Subject: =\?UTF-8\?Q\?Pozdrav/);

  // Remote images on request; a file that is not an email, an index past the end and a bad index are refused.
  assert.equal((await api('GET', `/api/messages/${id}/attachments/0/email?images=1`)).blockedRemote, 0);
  assert.equal((await call('GET', `/api/messages/${id}/attachments/0.1/email`)).status, 404);
  assert.equal((await call('GET', `/api/messages/${id}/attachments/0.9`)).status, 404);
  assert.equal((await call('GET', `/api/messages/${id}/attachments/0.x`)).status, 404);
});

test("Outlook's ForwardedMessage.eml is named by the email's subject", async () => {
  const raw = outer.replace('Message-ID: <r96-1@x>', 'Message-ID: <r96-2@x>').replace('Content-Type: message/rfc822\r\nContent-Disposition: attachment',
    'Content-Type: message/rfc822; name="ForwardedMessage.eml"\r\nContent-Disposition: attachment; filename="ForwardedMessage.eml"');
  const { id } = await ingestMessage({ account, folder, uid: 2, flags: [], raw: Buffer.from(raw) });
  const m = await api('GET', `/api/messages/${id}`);
  const msg = m.messages ? m.messages.find((x) => x.id === id) : m;
  assert.deepEqual(msg.attachments.map((a) => a.filename), ['Pozdrav živjo.eml']);
});

test('files of an attached email can be forwarded, and the email itself goes with its name', async () => {
  const id = db.prepare("SELECT id FROM messages WHERE message_id = 'r96-1@x'").get().id;
  const mime = (await buildMime(account, { to: [{ address: 'x@example.com' }], subject: 'Fwd', text: 'here', attachments: [{ fromMessageId: id, index: '0.1' }, { fromMessageId: id, index: 0 }] })).toString();
  assert.match(mime, /filename=notes\.txt/);
  assert.match(mime, /the notes|dGhlIG5vdGVz/);
  assert.match(mime, /Pozdrav/);
  assert.match(mime, /\.eml/);
});
