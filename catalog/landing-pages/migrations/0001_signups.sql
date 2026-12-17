-- Form posts, counted by page path and time only (no contact), for the sign-up totals.
CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX posts_at ON posts (at);

-- Delayed automation emails waiting in a workflow, so a deleted contact's can be cancelled.
CREATE TABLE followups (
  instance TEXT PRIMARY KEY,
  contact TEXT NOT NULL,
  automation TEXT NOT NULL,
  handle TEXT,
  due TEXT NOT NULL
);
CREATE INDEX followups_contact ON followups (contact);
