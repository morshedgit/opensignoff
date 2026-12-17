-- One row per object this plugin uploaded and has not deleted: what the
-- screen shows (the last upload, its size). Names and sizes only; the bytes
-- are encrypted and stay in the bucket.
CREATE TABLE uploads (
  key TEXT PRIMARY KEY,
  place TEXT NOT NULL,
  size INTEGER NOT NULL,
  parts INTEGER NOT NULL,
  at TEXT NOT NULL
);
