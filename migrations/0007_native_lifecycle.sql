-- Each persistent name belongs to one generation and one Discord audience for life.
CREATE TABLE IF NOT EXISTS native_computers (
  workspace TEXT PRIMARY KEY NOT NULL,
  audience TEXT NOT NULL,
  generation TEXT NOT NULL UNIQUE,
  retired_at INTEGER
);
--> statement-breakpoint
-- Record the digest of the operator's evidence with the reconciled outcome.
ALTER TABLE native_operations ADD COLUMN reconciliation TEXT CHECK(length(reconciliation) = 64);
