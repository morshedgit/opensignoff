-- Files this plugin copied in from a listed website, newest first on its page.
CREATE TABLE imports (
  file TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  size INTEGER NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX imports_at ON imports (at);
