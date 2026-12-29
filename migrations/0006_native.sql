-- One reservation per Eve tool call. Commands and output remain in the session.
CREATE TABLE IF NOT EXISTS native_operations (
  operation_key TEXT PRIMARY KEY NOT NULL CHECK(length(operation_key) = 64),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64),
  effect_key TEXT NOT NULL CHECK(length(effect_key) = 64),
  workspace TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('running', 'completed', 'denied', 'unavailable', 'unknown')),
  exit_code INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK((state = 'completed') = (exit_code IS NOT NULL))
);
--> statement-breakpoint
-- A stop without an acknowledgement holds the workspace until the remote VM times out.
CREATE UNIQUE INDEX IF NOT EXISTS native_writer ON native_operations(workspace)
  WHERE state = 'running';
--> statement-breakpoint
-- A new call ID cannot repeat a shared mutation after a lost provider response.
CREATE UNIQUE INDEX IF NOT EXISTS native_uncertain ON native_operations(effect_key)
  WHERE state IN ('running', 'unknown');
