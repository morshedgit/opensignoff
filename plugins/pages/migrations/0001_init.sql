-- Every saved version of every draft, one row per (path, version). The
-- newest version of a path is its current draft. Rows are never changed or
-- deleted, so any earlier version can be checked and published again
-- (roll back, docs/public.md section 9a).
CREATE TABLE draft_versions (
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  html TEXT NOT NULL,
  css TEXT,
  -- JSON array of the form ids the HTML places with <os-form ref="...">.
  forms TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  saved_by TEXT,
  PRIMARY KEY (path, version)
);

-- Each publish this plugin asked for: which draft version went to the
-- approval queue, and its ticket. The outcome is the kernel's to keep.
CREATE TABLE publish_requests (
  approval_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  requested_at TEXT NOT NULL,
  requested_by TEXT
);
CREATE INDEX publish_requests_by_path ON publish_requests (path, requested_at);
