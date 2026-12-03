// Search shows an email once when it is stored twice: in a mailbox and in an archive imported from it, or in two
// folders. The mailbox's copy wins; an archive copy stays when the archive is searched on its own.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HALCYON_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'halcyon-r97-test-'));
process.env.HALCYON_LOG_LEVEL = 'error';
process.env.HALCYON_DEMO = '1';

let app, base, cookie = '', db, ingestMessage, uid, n = 0;
let mail, archive, inbox, trash, archived, allMail;
async function api(method, url, body) {
  const r = await fetch(base + url, { method, headers: body === undefined ? { cookie } : { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}
const raw = (msgId, subject) => Buffer.from(`Message-ID: <${msgId}>\r\nFrom: <someone@example.com>\r\nTo: me@example.org\r\nSubject: ${subject}\r\nDate: ${new Date(Date.now() - 3600e3).toUTCString()}\r\nContent-Type: text/plain\r\n\r\nAbout the harbour.\r\n`);
const put = async (account, folder, msgId, subject) => (await ingestMessage({ account, folder, uid: ++n, flags: [], raw: raw(msgId, subject) })).id;
const search = async (q, extra = '') => (await api('GET', `/api/messages?view=unified&semantic=0&threads=0&q=${encodeURIComponent(q)}${extra}`)).items.map((m) => m.id).sort((a, b) => a - b);

before(async () => {
  const { buildServer } = await import('../src/index.js');
  app = await buildServer({ background: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${app.server.address().port}`;
  ({ db } = await import('../src/db/index.js'));
  ({ ingestMessage } = await import('../src/mail/store.js'));
  await api('POST', '/api/auth/setup', { email: 'me@example.org', name: 'Me', password: 'password123' });
  uid = db.prepare('SELECT id FROM users').get().id;
  const account = (email, kind) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(db.prepare('INSERT INTO accounts (user_id, email, kind, sync_enabled, created_at) VALUES (?, ?, ?, 0, ?)').run(uid, email, kind, Date.now()).lastInsertRowid);
  const folder = (a, p, special) => db.prepare('SELECT * FROM folders WHERE id = ?').get(db.prepare('INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)').run(a.id, p, p, special).lastInsertRowid);
  mail = account('me@example.org', 'mail');
  archive = account('', 'archive');
  inbox = folder(mail, 'INBOX', '\\Inbox');
  trash = folder(mail, 'Trash', '\\Trash');
  allMail = folder(mail, 'All Mail', '\\All');
  archived = folder(archive, 'me@example.org', null);
});
after(async () => { await app?.close(); setTimeout(() => process.exit(0), 50).unref(); });

test('an email in the mailbox and in its archive is found once, as the mailbox copy', async () => {
  const live = await put(mail, inbox, 'dup-1@x', 'Lighthouse report');
  await put(archive, archived, 'dup-1@x', 'Lighthouse report');
  const onlyArchived = await put(archive, archived, 'old-1@x', 'Lighthouse history');
  assert.deepEqual(await search('lighthouse'), [live, onlyArchived]);
});

test('two folders of one mailbox: once', async () => {
  const a = await put(mail, inbox, 'dup-2@x', 'Breakwater plan');
  const b = await put(mail, allMail, 'dup-2@x', 'Breakwater plan');
  const got = await search('breakwater');
  assert.equal(got.length, 1);
  assert.ok([a, b].includes(got[0]));
});

test('the archive searched on its own keeps its copy; with a mailbox copy in Trash it is still found once', async () => {
  const arch = db.prepare("SELECT id FROM messages WHERE message_id = 'dup-1@x' AND account_id = ?").get(archive.id).id;
  assert.deepEqual(await search('lighthouse report', `&inAccount=${archive.id}`), [arch]);
  const trashed = await put(mail, trash, 'dup-3@x', 'Pier repair');
  const kept = await put(archive, archived, 'dup-3@x', 'Pier repair');
  const got = await search('pier');
  assert.equal(got.length, 1, 'still once');
  assert.ok([trashed, kept].includes(got[0]));});
