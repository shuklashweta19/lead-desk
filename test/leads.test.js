import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { startTestServer, addUser } from './helpers.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('notes created before migration 003 keep their text after migrating', async () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of ['001_init.sql', '002_notes.sql']) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const { lastInsertRowid: leadId } = db
    .prepare("INSERT INTO leads (name, email, message) VALUES ('A', 'a@mail.example', 'Hi')")
    .run();
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Called customer');

  migrate(db);

  const app = createApp({ db });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
      headers: { 'x-user-id': '1' },
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.notes.length, 1);
    assert.equal(body.notes[0].text, 'Called customer');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
