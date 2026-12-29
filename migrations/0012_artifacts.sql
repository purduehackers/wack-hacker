-- Only a receipt crosses the Eve boundary. Never store a public URL.
CREATE TABLE IF NOT EXISTS discord_artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  scope TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 8000000),
  content TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS discord_artifacts_expiry ON discord_artifacts(expires_at);
