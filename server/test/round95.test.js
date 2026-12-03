// Search that missed recent mail: results sorted by date over all matches (not just the best 100), further pages of
// matches, a gentle recency preference in relevance order, and the search index checked against the mail.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HALCYON_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'halcyon-r95-test-'));
process.env.HALCYON_LOG_LEVEL = 'error';
process.env.HALCYON_DEMO = '1';

let app, base, cookie = '', db, uid, account, folder, ingestMessage, n = 0;
async function api(method, url, body) {
  const r = await fetch(base + url, { method, headers: body === undefined ? { cookie } : { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}
async function arrive(subject, body, ageDays) {
  const raw = `Message-ID: <r95-${++n}@x>\r\nFrom: <someone@example.com>\r\nTo: me@example.org\r\nSubject: ${subject}\r\nDate: ${new Date(Date.now() - ageDays * 864e5).toUTCString()}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`;
  return (await ingestMessage({ account, folder, uid: n, flags: [], raw: Buffer.from(raw) })).id;
}

before(async () => {
  const { buildServer } = await import('../src/index.js');
  app = await buildServer({ background: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${app.server.address().port}`;
  ({ db } = await import('../src/db/index.js'));
  ({ ingestMessage } = await import('../src/mail/store.js'));
  await api('POST', '/api/auth/setup', { email: 'me@example.org', name: 'Me', password: 'password123' });
  uid = db.prepare('SELECT id FROM users').get().id;
  account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(db.prepare('INSERT INTO accounts (user_id, email, sync_enabled, created_at) VALUES (?, ?, 0, ?)').run(uid, 'me@example.org', Date.now()).lastInsertRowid);
  folder = db.prepare('SELECT * FROM folders WHERE id = ?').get(db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, 'INBOX', 'INBOX', '\Inbox')").run(account.id).lastInsertRowid);
});
after(async () => { await app?.close(); setTimeout(() => process.exit(0), 50).unref(); });

test('newest matches first over all matches, and further pages', async () => {
  for (let i = 0; i < 130; i++) await arrive(`Regatta results ${i}`, 'Regatta regatta regatta.', 400 + i);
  const recent = await arrive('Weekend plans', 'Maybe the regatta.', 1);
  const q = '/api/messages?q=regatta&semantic=0&threads=0';
  const byDate = await api('GET', `${q}&order=date`);
  assert.equal(byDate.items[0].id, recent, 'the newest match leads the date order');
  assert.equal(byDate.items.length, 100);
  assert.equal(byDate.hasMore, true);
  const page2 = await api('GET', `${q}&order=date&offset=${byDate.nextOffset}`);
  assert.equal(page2.items.length, 31);
  assert.equal(page2.hasMore, false);
  assert.equal(new Set([...byDate.items, ...page2.items].map((m) => m.id)).size, 131, 'no match twice, none lost');
  const asc = await api('GET', `${q}&order=date-asc&offset=100`);
  assert.equal(asc.items.at(-1).id, recent);
  // Relevance: every page holds what it should too.
  const rel = await api('GET', q);
  const rel2 = await api('GET', `${q}&offset=${rel.nextOffset}`);
  assert.ok([...rel.items, ...rel2.items].some((m) => m.id === recent));
});

test('in relevance order an equal match from last week beats one from last year', async () => {
  const old = await arrive('Kayak rental', 'Kayak rental for the group.', 365);
  const fresh = await arrive('Kayak rental', 'Kayak rental for the group.', 7);
  const r = await api('GET', '/api/messages?q=kayak%20rental&semantic=0&threads=0');
  assert.deepEqual(r.items.map((m) => m.id), [fresh, old]);
});

test('the search index is checked against the mail: gaps filled, stale rows dropped', async () => {
  const { repairSearchIndex } = await import('../src/mail/store.js');
  const id = await arrive('Lighthouse keeper', 'About the lamp.', 2);
  db.prepare('DELETE FROM messages_fts WHERE rowid = ?').run(id);
  db.prepare("INSERT INTO messages_fts (rowid, subject, sender, recipients, body) VALUES (999999, 'Ghost', '', '', 'phantom')").run();
  assert.equal((await api('GET', '/api/messages?q=lighthouse&semantic=0')).items.length, 0);
  assert.deepEqual(await repairSearchIndex(), { added: 1, removed: 1 });
  assert.deepEqual((await api('GET', '/api/messages?q=lighthouse&semantic=0&threads=0')).items.map((m) => m.id), [id]);
  assert.deepEqual((await api('GET', '/api/messages?q=from:someone%20lamp&semantic=0&threads=0')).items.map((m) => m.id), [id], 'sender indexed too');
  assert.deepEqual(await repairSearchIndex(), { added: 0, removed: 0 });
});
