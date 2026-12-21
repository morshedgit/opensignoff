-- The website feed the list "posts" reads, and how the last read went.
CREATE TABLE feed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  url TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  read_at TEXT,
  read_error TEXT
);
