import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

test('manager only sees leads from their own team in the list', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });

    const salesLead = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Sales Lead', email: 's@mail.example', message: 'Hi', team: 'sales' },
    });
    const accountsLead = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Hi', team: 'accounts' },
    });

    const salesRes = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesRes.status, 200);
    assert.deepEqual(
      salesRes.body.map((l) => l.id),
      [salesLead.body.id],
    );

    const accountsRes = await t.request('/api/leads', { userId: 3 });
    assert.equal(accountsRes.status, 200);
    assert.deepEqual(
      accountsRes.body.map((l) => l.id),
      [accountsLead.body.id],
    );
  } finally {
    await t.close();
  }
});

test('single-lead read and note creation enforce leadScope', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });
    addUser(t.db, { id: 5, role: 'member', team: 'sales' });

    const accountsLead = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Hi', team: 'accounts' },
    });
    const otherMemberLead = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Owned Lead', email: 'o@mail.example', message: 'Hi', team: 'sales' },
    });
    t.db.prepare('UPDATE leads SET owner_id = ? WHERE id = ?').run(5, otherMemberLead.body.id);

    assert.equal((await t.request(`/api/leads/${accountsLead.body.id}`, { userId: 2 })).status, 404);
    assert.equal(
      (
        await t.request(`/api/leads/${accountsLead.body.id}/notes`, {
          method: 'POST',
          userId: 2,
          body: { text: 'Should be blocked' },
        })
      ).status,
      404,
    );
    assert.equal((await t.request(`/api/leads/${otherMemberLead.body.id}`, { userId: 4 })).status, 404);
    assert.equal(
      (
        await t.request(`/api/leads/${otherMemberLead.body.id}/notes`, {
          method: 'POST',
          userId: 4,
          body: { text: 'Should be blocked' },
        })
      ).status,
      404,
    );
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
  } finally {
    await t.close();
  }
});

test('concurrent and repeated submission_id creates one lead and one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Double Tap',
      email: 'tap@mail.example',
      message: 'Please call me',
      submission_id: 'sub-abc-123',
    };
    const [r1, r2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);
    const r3 = await t.request('/api/leads', { method: 'POST', body: payload });

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    const onlyId = t.db.prepare('SELECT id FROM leads').get().id;
    assert.equal(r1.body.id, onlyId);
    assert.equal(r2.body.id, onlyId);
    assert.equal(r3.body.id, onlyId);
    assert.ok([200, 201].includes(r1.status));
    assert.ok([200, 201].includes(r2.status));
    assert.equal(r3.status, 200);
    assert.equal(r3.body.duplicate, true);
  } finally {
    await t.close();
  }
});

test('leads without submission_id are not deduplicated', async () => {
  const t = await startTestServer();
  try {
    const r1 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'One', email: 'one@mail.example', message: 'Hi' },
    });
    const r2 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Two', email: 'two@mail.example', message: 'Hi', submission_id: '   ' },
    });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  } finally {
    await t.close();
  }
});

test('migration 005 clears duplicate submission_ids on later leads without deleting leads or notes', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of ['001_init.sql', '002_notes.sql', '003_notes_content.sql', '004_backfill_notes_content.sql']) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }
  addUser(db, { id: 1, role: 'admin', team: 'sales' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, submission_id, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const firstId = Number(insertLead.run('First', 'f@mail.example', 'Hi', 'dup-1', '2026-01-01T10:00:00.000Z').lastInsertRowid);
  const secondId = Number(insertLead.run('Second', 's@mail.example', 'Hi', 'dup-1', '2026-01-01T10:01:00.000Z').lastInsertRowid);
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    secondId,
    1,
    'Note on duplicate',
    'Note on duplicate',
  );

  migrate(db);

  const rows = db
    .prepare('SELECT id, submission_id FROM leads ORDER BY id')
    .all()
    .map((r) => ({ id: r.id, submission_id: r.submission_id }));
  assert.deepEqual(rows, [
    { id: firstId, submission_id: 'dup-1' },
    { id: secondId, submission_id: null },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 1);
});

test('daily digest covers the full IST day even when server timezone is UTC', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { openDb, migrate } from './server/db.js';
    import { runDigest } from './server/lib/digest.js';
    import { createMailer } from './server/lib/mailer.js';

    const db = openDb(':memory:');
    migrate(db);
    const ins = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
    ins.run('Prev Day', 'prev@mail.example', 'Hi', '2026-12-20T18:29:59.999Z');     // Dec 20 23:59:59.999 IST
    ins.run('Early IST', 'early@mail.example', 'Hi', '2026-12-20T19:00:00.000Z');   // Dec 21 00:30:00 IST
    ins.run('Late IST', 'late@mail.example', 'Hi', '2026-12-21T18:00:00.000Z');     // Dec 21 23:30:00 IST
    ins.run('Next Day', 'next@mail.example', 'Hi', '2026-12-21T18:30:00.000Z');     // Dec 22 00:00:00 IST

    const result = await runDigest(db, createMailer(db, { delayMs: 0 }), new Date('2026-12-22T03:30:00.000Z'));
    assert.equal(result.date, '2026-12-21');
    assert.deepEqual(
      result.leads.map((l) => l.name),
      ['Early IST', 'Late IST'],
    );
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    stdio: 'pipe',
  });
});

test('stats leadsToday is shared across app instances and survives restarts', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const clock = () => new Date();
  const app1 = createApp({ db, clock });
  const app2 = createApp({ db, clock });
  const s1 = await new Promise((resolve) => {
    const s = app1.listen(0, () => resolve(s));
  });
  const s2 = await new Promise((resolve) => {
    const s = app2.listen(0, () => resolve(s));
  });
  try {
    const createRes = await fetch(`http://127.0.0.1:${s1.address().port}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'A', email: 'a@mail.example', message: 'Hi' }),
    });
    assert.equal(createRes.status, 201);

    const statsRes = await fetch(`http://127.0.0.1:${s2.address().port}/api/stats`);
    assert.equal(statsRes.status, 200);
    assert.deepEqual(await statsRes.json(), { leadsToday: 1 });
  } finally {
    await new Promise((r) => s1.close(r));
    await new Promise((r) => s2.close(r));
  }
});

test('stats leadsToday counts the current IST day and resets at IST midnight', async () => {
  let now = new Date('2026-12-21T03:00:00.000Z'); // Dec 21 08:30 IST
  const t = await startTestServer({ clock: () => now });
  try {
    const ins = t.db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
    ins.run('Yesterday', 'y@mail.example', 'Hi', '2026-12-20T18:29:59.999Z'); // Dec 20 23:59:59.999 IST
    ins.run('Today', 't@mail.example', 'Hi', '2026-12-20T18:30:00.000Z');     // Dec 21 00:00:00 IST

    assert.deepEqual((await t.request('/api/stats')).body, { leadsToday: 1 });

    now = new Date('2026-12-21T18:30:00.000Z'); // Dec 22 00:00:00 IST
    assert.deepEqual((await t.request('/api/stats')).body, { leadsToday: 0 });
  } finally {
    await t.close();
  }
});

test('GET /api/leads avoids N+1 queries while preserving response shape and access rules', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });

    const insLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 50; i++) {
      const team = i % 2 === 0 ? 'sales' : 'accounts';
      const ownerId = i % 3 === 0 ? null : team === 'sales' ? 2 : 3;
      const created = new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString();
      const leadId = Number(insLead.run(`Lead ${i}`, `l${i}@mail.example`, 'Hi', team, ownerId, created).lastInsertRowid);
      for (let n = 0; n < i % 3; n++) {
        insNote.run(leadId, 1, `Note ${n}`, `Note ${n}`);
      }
    }

    let queries = 0;
    const origPrepare = t.db.prepare.bind(t.db);
    t.db.prepare = (sql) => {
      queries += 1;
      return origPrepare(sql);
    };

    const adminRes = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.body.length, 50);
    const newest = adminRes.body[0]; // i = 49: accounts, owner 3, 49 % 3 = 1 note
    assert.equal(newest.name, 'Lead 49');
    assert.equal(newest.owner_name, 'User 3');
    assert.equal(newest.notes_count, 1);
    const unassigned = adminRes.body.find((l) => l.name === 'Lead 48'); // i = 48: sales, owner null, 0 notes
    assert.equal(unassigned.owner_name, null);
    assert.equal(unassigned.notes_count, 0);
    assert.deepEqual(
      Object.keys(newest).sort(),
      ['created_at', 'email', 'id', 'message', 'name', 'notes_count', 'owner_id', 'owner_name', 'phone', 'source', 'submission_id', 'team'],
    );
    assert.ok(queries <= 2, `Expected at most 2 DB queries for GET /api/leads, got ${queries}`);

    queries = 0;
    const salesRes = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesRes.status, 200);
    assert.equal(salesRes.body.length, 25);
    assert.ok(salesRes.body.every((l) => l.team === 'sales'));
    assert.ok(queries <= 2, `Expected at most 2 DB queries for manager GET /api/leads, got ${queries}`);
  } finally {
    await t.close();
  }
});
