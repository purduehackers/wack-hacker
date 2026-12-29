-- Retain observations separately from approved knowledge. Scope and evidence are independent fences.
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY NOT NULL,
  guild_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  organizer INTEGER NOT NULL CHECK (organizer IN (0,1)),
  kind TEXT NOT NULL CHECK (kind IN ('fact','decision','preference','procedure','commitment','observation','lore')),
  scope_type TEXT NOT NULL CHECK (scope_type IN ('public','organizers','project','member')),
  scope_id TEXT NOT NULL,
  content TEXT NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 500),
  status TEXT NOT NULL CHECK (status IN ('candidate','review','verified','disputed','discarded','merged','rejected','expired','superseded','revoked')),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  expires_on INTEGER,
  superseded_by TEXT REFERENCES memories(id) CHECK (superseded_by <> id),
  replaces TEXT REFERENCES memories(id) CHECK (replaces <> id),
  replaces_revision INTEGER,
  admission_key TEXT NOT NULL,
  UNIQUE (guild_id, admission_key),
  CHECK (kind <> 'preference' OR (scope_type = 'member' AND scope_id = owner_id)),
  CHECK (kind <> 'commitment' OR (expires_at IS NOT NULL AND owner_id <> '')),
  CHECK (status <> 'superseded' OR superseded_by IS NOT NULL),
  CHECK ((replaces IS NULL) = (replaces_revision IS NULL))
);
CREATE INDEX IF NOT EXISTS memory_scope ON memories (guild_id, parent_id, thread_id, status, scope_type, scope_id, updated_at);
CREATE INDEX IF NOT EXISTS memory_expiry ON memories (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_candidates ON memories (guild_id, status, created_at);

CREATE TABLE IF NOT EXISTS memory_evidence (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('discord','receipt')),
  source_id TEXT NOT NULL,
  source_scope TEXT NOT NULL CHECK (source_scope IN ('public','organizers','project','member')),
  scope_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (memory_id, source_type, source_id)
);
CREATE INDEX IF NOT EXISTS memory_source ON memory_evidence (source_type, source_id);

CREATE TABLE IF NOT EXISTS memory_reviews (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  reviewer_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject','dispute','resolve','supersede','revoke')),
  reviewed_at INTEGER NOT NULL,
  action_id TEXT UNIQUE,
  PRIMARY KEY (memory_id, revision, reviewer_id),
  UNIQUE (memory_id, revision)
);
