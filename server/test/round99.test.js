// Several files of an email saved at once (Save all / Save selected): one ZIP, the same name twice kept apart, files of
// an attached email included ("2.0"), other users' mail and unknown indexes left out.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HALCYON_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'halcyon-r99-test-'));
process.env.HALCYON_LOG_LEVEL = 'error';
process.env.HALCYON_DEMO = '1';

let app, base, cookie = '', db, account, folder, ingestMessage, zipEntries;
async function api(method, url, body) {
  const r = await fetch(base + url, { method, headers: body === undefined ? { cookie } : { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}

const inner = ['From: Ana <ana@example.com>', 'To: me@example.org', 'Subject: Inner', 'Date: Tue, 1 Dec 2026 10:00:00 +0000', 'Content-Type: multipart/mixed; boundary=IN', '',
  '--IN', 'Content-Type: text/plain', '', 'inner body', '--IN', 'Content-Type: text/plain; name=inner.txt', 'Content-Disposition: attachment; filename=inner.txt', '', 'inner file', '--IN--', ''].join('\r\n');
const raw = ['Message-ID: <r99-1@x>', 'From: Cene <cene@example.com>', 'To: me@example.org', 'Subject: Files: Q4 / report', `Date: ${new Date().toUTCString()}`,
  'Content-Type: multipart/mixed; boundary=OUT', '', '--OUT', 'Content-Type: text/plain', '', 'See the files.',
  '--OUT', 'Content-Type: text/plain; name=report.txt', 'Content-Disposition: attachment; filename=report.txt', '', 'first report',
  '--OUT', 'Content-Type: text/plain; name=report.txt', 'Content-Disposition: attachment; filename=report.txt', '', 'second report',
  '--OUT', 'Content-Type: message/rfc822', 'Content-Disposition: attachment', '', inner, '--OUT--', ''].join('\r\n');

before(async () => {
  const { buildServer } = await import('../src/index.js');
  app = await buildServer({ background: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${app.server.address().port}`;
  ({ db } = await import('../src/db/index.js'));
  ({ ingestMessage } = await import('../src/mail/store.js'));
  ({ zipEntries } = await import('../src/util/zip.js'));
  await api('POST', '/api/auth/setup', { email: 'me@example.org', name: 'Me', password: 'password123' });
  const uid = db.prepare('SELECT id FROM users').get().id;
  account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(db.prepare('INSERT INTO accounts (user_id, email, sync_enabled, created_at) VALUES (?, ?, 0, ?)').run(uid, 'me@example.org', Date.now()).lastInsertRowid);
  folder = db.prepare('SELECT * FROM folders WHERE id = ?').get(db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, 'INBOX', 'INBOX', '\\Inbox')").run(account.id).lastInsertRowid);
});
after(async () => { await app?.close(); setTimeout(() => process.exit(0), 50).unref(); });

async function zipOf(url) {
  const r = await fetch(base + url, { headers: { cookie } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/zip');
  const file = path.join(process.env.HALCYON_DATA_DIR, `t${Date.now()}.zip`);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return { disposition: r.headers.get('content-disposition'), files: Object.fromEntries(zipEntries(file).map((e) => [e.name, e.read().toString('utf8')])) };
}

test('selected files of an email download as one ZIP, names kept apart, files of an attached email included', async () => {
  const { id } = await ingestMessage({ account, folder, uid: 1, flags: [], raw: Buffer.from(raw) });
  const { disposition, files } = await zipOf(`/api/messages/${id}/attachments.zip?i=0,1,2.0,9,bad`);
  assert.match(disposition, /filename\*=UTF-8''Files%20Q4%20report\.zip$/);
  assert.deepEqual(files, { 'report.txt': 'first report', 'report (2).txt': 'second report', 'inner.txt': 'inner file' });

  const one = await zipOf(`/api/messages/${id}/attachments.zip?i=1`);
  assert.deepEqual(one.files, { 'report.txt': 'second report' });

  // Nothing that exists, or not this user's message: not found.
  assert.equal((await fetch(`${base}/api/messages/${id}/attachments.zip?i=7`, { headers: { cookie } })).status, 404);
  assert.equal((await fetch(`${base}/api/messages/${id}/attachments.zip?i=0`)).status, 401);
  assert.equal((await fetch(`${base}/api/messages/${id + 1000}/attachments.zip?i=0`, { headers: { cookie } })).status, 404);
});
