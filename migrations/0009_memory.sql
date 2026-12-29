-- Only commitments with a source-authored, unambiguous time can trigger a reminder.
CREATE TABLE IF NOT EXISTS memory_deadlines (
  memory_id TEXT PRIMARY KEY NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL CHECK (due_at > 0)
);
CREATE INDEX IF NOT EXISTS memory_due ON memory_deadlines (due_at);

-- Each scheduled pass rotates past unavailable evidence, even if a planner fails.
CREATE TABLE IF NOT EXISTS memory_dream_queue (
  memory_id TEXT PRIMARY KEY NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  queued_at INTEGER NOT NULL,
  attempted_at INTEGER
);
CREATE INDEX IF NOT EXISTS memory_dream_pending ON memory_dream_queue (attempted_at, queued_at);
