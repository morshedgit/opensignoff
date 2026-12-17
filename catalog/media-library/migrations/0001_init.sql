-- Folders, tags and descriptions for the workspace's files, keyed by the kernel's file id.
CREATE TABLE files (
  file_id TEXT PRIMARY KEY,
  folder TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  alt TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE INDEX files_folder ON files (folder);

-- What each person last chose to see in the grid.
CREATE TABLE filters (
  user_id TEXT PRIMARY KEY,
  folder TEXT NOT NULL DEFAULT '',
  tag TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT ''
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
