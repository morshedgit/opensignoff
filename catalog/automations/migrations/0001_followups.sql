-- Delayed emails waiting in a workflow, so a deleted contact's can be cancelled.
CREATE TABLE followups (
  instance TEXT PRIMARY KEY,
  contact TEXT NOT NULL,
  automation TEXT NOT NULL,
  handle TEXT,
  due TEXT NOT NULL
);
CREATE INDEX followups_contact ON followups (contact);
CREATE INDEX followups_automation ON followups (automation);
