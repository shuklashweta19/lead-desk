# Incidents

## Problem 5: Notes on every lead show up empty after migration 003

- **How it was found:** Inspected `server/db.js`, `server/migrate.js`, `server/migrations/001_init.sql`–`003_notes_content.sql`, `server/seed.js`, `server/app.js`, and `web/src/LeadDetail.jsx`. Queried the seeded `data/lead-desk.db` read-only and confirmed `notes` had `total: 399`, `with_body: 399`, and `with_content: 0`. Added a regression test in `test/leads.test.js` simulating a migration upgrade from `002` to latest and ran `npm.cmd test`, which failed with `actual: null, expected: 'Called customer'`.
- **Root cause:**
  1. `server/migrations/003_notes_content.sql` added `content TEXT` (defaulting to `NULL` on existing rows) and then ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`. The inverted `WHERE` clause matched zero rows, leaving `content` as `NULL` for all pre-existing notes. `GET /api/leads/:id` (`server/app.js`) reads `notes.content AS text`, which `web/src/LeadDetail.jsx` renders directly, so notes appeared blank even though the original text was preserved in `notes.body`.
  2. `server/seed.js` runs `migrate(db)` before inserting data and only populated `body`, leaving `content` as `NULL` for freshly seeded notes.
- **Fix:**
  - Added `server/migrations/004_backfill_notes_content.sql` (`UPDATE notes SET content = body WHERE content IS NULL;`) without modifying migrations `001`–`003`.
  - Updated `server/seed.js` to insert both `body` and `content`.
  - Added the regression test `notes created before migration 003 keep their text after migrating` in `test/leads.test.js`.
  - Ran `npm.cmd test` (5/5 passing) and `npm.cmd run migrate` (applied `004_backfill_notes_content.sql`; verified `data/lead-desk.db` now has `total: 399`, `with_body: 399`, `with_content: 399`, `null_content: 0`).
- **Remaining risk:** Production still needs `npm run migrate` run so `004_backfill_notes_content.sql` backfills existing production notes. While both `body` and `content` remain in the schema, any future script or query that inserts only `body` (bypassing `POST /api/leads/:id/notes`) would create notes with `NULL` `content` until `body` is retired or made obsolete.

## Problem 4: Sales manager can see Accounts team leads

- **How it was found:** Read `server/lib/access.js` and `server/app.js`. Added two regression tests in `test/leads.test.js` (`manager only sees leads from their own team in the list` and `single-lead read and note creation enforce leadScope`) and ran `npm.cmd test`. Both failed as expected: `GET /api/leads` for a sales manager returned `[2, 1]` instead of `[1]`, and `GET /api/leads/:id` for an accounts lead returned `200` instead of `404`.
- **Root cause:**
  1. `leadScope()` in `server/lib/access.js` checked `user.role === 'admin' || user.role === 'manager'` and returned `{ where: '1 = 1', params: [] }` for both, ignoring the manager's team.
  2. `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js` fetched the lead by `id` alone without applying `leadScope(req.user)`, allowing out-of-scope reads and note writes by ID.
- **Fix:**
  - Updated `leadScope()` in `server/lib/access.js` so `manager` returns `{ where: 'leads.team = ?', params: [user.team] }`.
  - Applied `leadScope(req.user)` in both `GET /api/leads/:id` and `POST /api/leads/:id/notes` (`WHERE id = ? AND (${scope.where})`), returning `404` when a lead is missing or out of scope.
  - Added the two regression tests in `test/leads.test.js` (using `try`/`finally` to close the test server on failure).
  - Ran `npm.cmd test` (7/7 passing).
- **Remaining risk:** Authentication still relies on the client-supplied `x-user-id` header with no login or session verification, so anyone who can change that header can impersonate an admin or another user. That is outside the scope of this fix and inherent to the app's current design noted in `README.md`.
