-- Added in 1.1.0 for the front desk board. Existing rows count as done.
ALTER TABLE visits ADD COLUMN status TEXT NOT NULL DEFAULT 'done';
