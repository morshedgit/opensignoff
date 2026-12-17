-- The Drive folder of each target (the folder name an Owner approved), found
-- or made by this plugin, so it is not looked up on every call.
CREATE TABLE folders (
  target TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  at TEXT NOT NULL
);

-- What the kernel asked for, for the screen: the newest 2000 uploads and
-- failed calls.
CREATE TABLE calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  op TEXT NOT NULL,
  target TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER,
  error TEXT
);
