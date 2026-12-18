-- One row per item and person: what happened the last time this plugin
-- tried to send the item to them. sent, queued, sending or unknown means the
-- person has it (or it is on its way), so they never get the item again;
-- skipped, failed, cancelled, held or refused lets a later trigger try again.
CREATE TABLE deliveries (
  item TEXT NOT NULL,
  contact TEXT NOT NULL,
  status TEXT NOT NULL,
  why TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  PRIMARY KEY (item, contact)
);
CREATE INDEX deliveries_contact ON deliveries (contact);
