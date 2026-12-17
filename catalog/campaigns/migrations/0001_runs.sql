-- One row per press of Send: the ACTIVITY handle, its campaign and tallies.
CREATE TABLE runs (
  handle TEXT PRIMARY KEY,
  item TEXT NOT NULL,
  total INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  queued INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  reasons TEXT NOT NULL DEFAULT '{}',
  finished INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL
);
CREATE INDEX runs_item ON runs (item);

-- Who a run already tried, so a skipped person is not retried within the same run.
CREATE TABLE attempts (
  handle TEXT NOT NULL,
  contact TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (handle, contact)
);
CREATE INDEX attempts_contact ON attempts (contact);
