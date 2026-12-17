-- Form posts, counted by form path and time only (no contact), for sign-up totals.
CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX posts_path_at ON posts (path, at);
