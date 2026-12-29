-- Keep revisions immutable. Each approved mutation can create at most one revision.
CREATE TABLE IF NOT EXISTS reminder_versions (
  bot_id TEXT NOT NULL,
  reminder_id TEXT NOT NULL CHECK(length(reminder_id) = 32),
  revision INTEGER NOT NULL CHECK(revision > 0),
  parent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  policy_hash TEXT NOT NULL CHECK(length(policy_hash) = 64),
  action_id TEXT NOT NULL CHECK(length(action_id) = 64),
  approved_at INTEGER NOT NULL,
  message TEXT NOT NULL,
  schedule TEXT NOT NULL,
  once_at INTEGER,
  PRIMARY KEY(bot_id, reminder_id, revision),
  UNIQUE(bot_id, action_id),
  CHECK ((message = '') = (schedule = '')),
  CHECK (once_at IS NULL OR once_at > approved_at)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reminder_owners ON reminder_versions(bot_id, parent_id, owner_id, approved_at DESC);
