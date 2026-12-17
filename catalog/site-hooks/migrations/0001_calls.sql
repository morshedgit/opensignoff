-- One row per call a hook accepted: its receipt. Counts only (a new contact,
-- consent), never what the person typed: the answers go on the contact's
-- timeline. contact_id is cleared when the contact is deleted on request.
CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  hook_id TEXT NOT NULL,
  at TEXT NOT NULL,
  keyed INTEGER NOT NULL,
  contact_id TEXT,
  new_contact INTEGER NOT NULL,
  consent TEXT NOT NULL,
  event_id TEXT
);
CREATE INDEX calls_hook_at ON calls (hook_id, at);
CREATE INDEX calls_at ON calls (at);
CREATE INDEX calls_contact ON calls (contact_id);
