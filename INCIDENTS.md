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
