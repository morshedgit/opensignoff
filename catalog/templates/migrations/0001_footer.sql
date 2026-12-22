-- Issue #477: the one email footer templates use, and the footer each
-- template's plain text ends with, so it is replaced only when it is still
-- exactly what was put there.
CREATE TABLE footer_in_use (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  footer TEXT NOT NULL
);
CREATE TABLE text_footers (
  template TEXT PRIMARY KEY,
  block TEXT NOT NULL
);
