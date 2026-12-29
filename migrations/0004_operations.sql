-- Immutable call coordinates and argument digests keep approval checks independent of Eve replay.
-- Store only provider receipt identifiers. The payload stays in the original workflow.
CREATE TABLE IF NOT EXISTS action_records (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id) = 64),
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  interaction_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  tool TEXT NOT NULL,
  destination TEXT NOT NULL,
  argument_hash TEXT NOT NULL CHECK(length(argument_hash) = 64),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64),
  revision INTEGER NOT NULL CHECK(revision >= 0),
  risk TEXT NOT NULL CHECK(risk IN ('write','communication','high-impact')),
  status TEXT NOT NULL CHECK(status IN (
    'pending','denied','authorized','expired','invalidated','executing','confirmed','failed','unknown'
  )),
  approver_id TEXT,
  provider_receipt TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE(session_id, turn_id, call_id),
  UNIQUE(session_id, interaction_id),
  CHECK(approver_id IS NULL OR ((approver_id <> principal_id) = (risk = 'high-impact'))),
  CHECK(approver_id IS NOT NULL OR status IN ('pending','denied','expired','invalidated')),
  CHECK((status = 'confirmed') = (provider_receipt IS NOT NULL)),
  CHECK(length(provider_receipt) BETWEEN 1 AND 256)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS action_expiry ON action_records(expires_at)
  WHERE status IN ('pending','authorized');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS action_recovery ON action_records(updated_at)
  WHERE status = 'executing';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS action_unresolved ON action_records(provider, tool)
  WHERE status = 'unknown';
