-- Email engagement events reported by the kernel (delivered, clicked, bounced, opened).
CREATE TABLE engagement (
  item TEXT NOT NULL,
  contact TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  PRIMARY KEY (item, contact, kind, detail)
);
CREATE INDEX engagement_item ON engagement (item);
CREATE INDEX engagement_contact ON engagement (contact);
