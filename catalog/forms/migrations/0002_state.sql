-- Where each form stands with the site: its live address, the approved and
-- waiting versions and the approval asked for. Kept here, out of the form's
-- fields, because nobody edits these by hand.
CREATE TABLE state (
  form_id TEXT PRIMARY KEY,
  path TEXT,
  live_hash TEXT,
  pending_hash TEXT,
  approval_id TEXT
);
CREATE INDEX state_approval ON state (approval_id);
