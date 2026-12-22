-- Clear duplicate submission_ids on all but the earliest lead per group
-- (ordered by created_at, then id) without deleting any leads or notes.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM leads earlier
    WHERE earlier.submission_id = leads.submission_id
      AND (
        earlier.created_at < leads.created_at
        OR (earlier.created_at = leads.created_at AND earlier.id < leads.id)
      )
  );

-- Prevent duplicate leads when a form submission is retried or double-tapped.
-- Partial index keeps legacy rows with NULL submission_id allowed.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;
