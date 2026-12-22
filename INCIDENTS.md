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

## Problem 6: Duplicate thank-you emails and duplicate leads on double-tap/retry

- **How it was found:** Read `server/app.js`, `server/migrations/001_init.sql`, `server/lib/mailer.js`, and `web/src/EnquiryForm.jsx`. Added three tests in `test/leads.test.js`: `concurrent and repeated submission_id creates one lead and one email` (sending two concurrent and one sequential `POST /api/leads` with the same `submission_id`), `leads without submission_id are not deduplicated`, and `migration 005 clears duplicate submission_ids on later leads without deleting leads or notes`. Ran `npm.cmd test`: the duplicate-submit test failed with `actual: 3, expected: 1` leads inserted, and the migration test failed against the initial `005` with `Migration 005_unique_submission_id.sql failed: UNIQUE constraint failed: leads.submission_id`.
- **Root cause:**
  1. `leads.submission_id` (`server/migrations/001_init.sql`) had no uniqueness constraint or index, so concurrent requests across multiple Lambda instances or retries all inserted new rows.
  2. `POST /api/leads` (`server/app.js`) did not deduplicate on `submission_id` and called `await mailer.send(...)` before inserting the lead, guaranteeing duplicate thank-you emails even if insertion were later guarded.
  3. `web/src/EnquiryForm.jsx` did not disable the Send button or guard `submit` while a request was in flight, allowing mobile users on slow connections to send duplicate requests with the same `submission_id`.
- **Fix:**
  - Added `server/migrations/005_unique_submission_id.sql` (not yet applied in production), which first sets `submission_id = NULL` on all but the earliest lead (by `created_at`, then `id`) of each duplicate `submission_id` group without deleting any leads or notes, and then creates the partial unique index `idx_leads_submission_id` on `leads (submission_id) WHERE submission_id IS NOT NULL` (leaving `001`–`004` untouched and still allowing multiple `NULL` values).
  - Updated `POST /api/leads` in `server/app.js` to normalize blank `submission_id` to `null`, perform an atomic `INSERT ... ON CONFLICT (submission_id) WHERE submission_id IS NOT NULL DO NOTHING` before calling `mailer.send(...)`, and return `200 { id, duplicate: true }` without emailing or incrementing `leadsToday` when `result.changes === 0`.
  - Updated `web/src/EnquiryForm.jsx` with a `sending` state to ignore repeat submits and disable the Send button while sending.
  - Reset and reseeded the local `data/lead-desk.db` so it applies the updated `005_unique_submission_id.sql`, ran `npm.cmd test` (10/10 passing), and ran `npm.cmd run build` (built cleanly).
- **Remaining risk:**
  1. Existing duplicate leads remain in the `leads` table (with `submission_id` cleared to `NULL` on the later rows) for the team to review and clean up manually.
  2. Because the lead is now inserted before calling `mailer.send(...)`, if sending the email fails after the lead is saved, a retry with the same `submission_id` will be treated as a duplicate and will not resend the thank-you email. Reliable email delivery would require a transactional outbox/retry worker.
  3. Callers that omit `submission_id` or send a new UUID per attempt are not deduplicated.

## Problem 1: Late-night leads missing from the next morning's summary

- **How it was found:** Read `server/lib/digest.js` alongside the production notes in `README.md`. Added a regression test in `test/leads.test.js` (`daily digest covers the full IST day even when server timezone is UTC`) that spawns Node with `TZ=UTC` and runs `runDigest` against leads placed around IST day boundaries (`2026-12-20T18:29:59.999Z`, `2026-12-20T19:00:00.000Z`, `2026-12-21T18:00:00.000Z`, `2026-12-21T18:30:00.000Z`). Running `npm.cmd test` failed as expected: `actual: [ 'Late IST' ], expected: [ 'Early IST', 'Late IST' ]`.
- **Root cause:** `digestWindow()` in `server/lib/digest.js` constructed `end` with an explicit `+05:30` offset (`${ymd}T23:59:59.999+05:30`), but constructed `start` without a timezone offset (`${ymd}T00:00:00`), assuming the host clock is in IST because Lambda runs in `ap-south-1`. AWS Lambda runs in UTC regardless of region, so `start` evaluated to `00:00:00Z` (`05:30:00 IST`), dropping every lead received between `00:00:00` and `05:29:59.999 IST`.
- **Fix:**
  - Updated `start` in `server/lib/digest.js` to use an explicit IST offset (`${ymd}T00:00:00.000+05:30`) and updated the comment above it.
  - Added the `TZ=UTC` regression test in `test/leads.test.js`.
  - Ran `npm.cmd test` (11/11 passing).
- **Remaining risk:**
  1. `POST /api/internal/digest` is not idempotent or locked — if the scheduler retries or fires twice on the same morning, it will send a duplicate summary email.
  2. Past morning summaries that already went out missed leads from `00:00`–`05:30 IST` and were not resent by this fix.
  3. Lexicographic range comparison on `leads.created_at` relies on every row storing normalized UTC ISO-8601 strings ending in `Z` (as produced by the column default and `seed.js`).

## Problem 2: Leads today counter sometimes drops back to zero on the live site

- **How it was found:** Read `server/app.js` and `web/src/Dashboard.jsx` alongside the production notes in `README.md`. Added two regression tests in `test/leads.test.js`: `stats leadsToday is shared across app instances and survives restarts` (two `createApp` instances sharing one DB) and `stats leadsToday counts the current IST day and resets at IST midnight`. Running `npm.cmd test` failed both tests with `actual: { leadsToday: 0 }, expected: { leadsToday: 1 }`.
- **Root cause:**
  1. `leadsToday` and `counterDay` were stored in process memory inside `createApp()` (`server/app.js`). On AWS Lambda, multiple instances handle requests and idle instances are frozen or shut down, so a request routed to a different or freshly started instance saw `leadsToday = 0`. Locally, a single long-lived Node process masked the issue.
  2. `GET /api/stats` never checked whether the day had changed, so it could return yesterday's stale count until a new lead arrived.
  3. The rollover check used `clock().toDateString()`, which depends on the host timezone (UTC on Lambda) instead of IST.
- **Fix:**
  - Extracted `istDateString()` and `istDayBounds()` from `server/lib/digest.js` and reused them in `digestWindow()`.
  - Removed the in-memory `leadsToday` / `counterDay` variables and increment block from `server/app.js`.
  - Updated `GET /api/stats` in `server/app.js` to count rows in `leads` directly for the current IST day (`created_at >= ? AND created_at <= ?`).
  - Added the two regression tests in `test/leads.test.js`.
  - Ran `npm.cmd test` (13/13 passing).
- **Remaining risk:**
  1. `leads.created_at` has no index yet, so `GET /api/stats` scans the `leads` table on each dashboard poll (every 10 seconds per open dashboard). At large table sizes, an index on `leads(created_at)` will be worthwhile.
  2. As with Problem 1, `created_at` range comparisons rely on normalized UTC ISO-8601 strings ending in `Z`.

## Problem 3: Leads list takes several seconds to load with a few hundred leads

- **How it was found:** Read `server/app.js` alongside the production note in `README.md` that every SQLite query is a ~10 ms network round trip. Added `GET /api/leads avoids N+1 queries while preserving response shape and access rules` in `test/leads.test.js` with 50 leads (mix of `sales`/`accounts`, owned/unassigned, and 0–2 notes) wrapping `db.prepare` to count queries. Running `npm.cmd test` failed as expected: `Expected at most 2 DB queries for GET /api/leads, got 85`.
- **Root cause:** `GET /api/leads` (`server/app.js`) fetched the leads list and then ran up to two extra queries per lead inside `.map()` (one to `users` for `owner_name` when `owner_id` is set, and one `COUNT(*)` to `notes` for `notes_count`). Over a hosted SQLite connection with ~10 ms per query, a few hundred leads triggered hundreds of sequential round trips (~5–8 seconds).
- **Fix:**
  - Replaced the N+1 `.map()` queries in `GET /api/leads` (`server/app.js`) with a single SQL query using `LEFT JOIN users ON users.id = leads.owner_id` and `LEFT JOIN (SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id) AS note_counts ON note_counts.lead_id = leads.id`, wrapped in `COALESCE(note_counts.count, 0)`.
  - Preserved `leadScope(req.user)`, `ORDER BY leads.created_at DESC`, and the exact JSON response shape.
  - Added the query-counting regression test in `test/leads.test.js` (also verifying exact keys, `owner_name`, `notes_count`, and manager team filtering).
  - Ran `npm.cmd test` (14/14 passing; `GET /api/leads` executes at most 2 DB queries: `requireUser` + the single leads query).
- **Remaining risk:** `GET /api/leads` is still unpaginated, there are no indexes on `leads(created_at)`, `leads(team, created_at)`, or `notes(lead_id)`, and the `GROUP BY lead_id` subquery scans all `notes` even for users scoped to a subset of leads. If the tables grow much larger, adding indexes and pagination will help keep query time low.
