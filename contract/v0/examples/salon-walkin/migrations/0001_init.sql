-- Walk-in visits. The contact itself lives in the core CRM; this table keeps
-- only what the core has no place for.
CREATE TABLE visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id TEXT NOT NULL,
  name TEXT NOT NULL,
  service TEXT NOT NULL,
  shade TEXT NOT NULL,
  visited_at TEXT NOT NULL
);
CREATE INDEX visits_contact ON visits (contact_id);
