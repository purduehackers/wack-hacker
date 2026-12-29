-- A retry in the same bot cannot replace the occurrence's original scope or policy.
CREATE TABLE IF NOT EXISTS routine_occurrences (
    bot_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL,
    routine_id TEXT NOT NULL,
    scheduled_at INTEGER NOT NULL,
    destination_id TEXT NOT NULL,
    policy_revision INTEGER NOT NULL CHECK (policy_revision > 0),
    policy_hash TEXT NOT NULL CHECK (length(policy_hash) = 64),
    expires_at INTEGER NOT NULL CHECK (expires_at > scheduled_at),
    source_id TEXT,
    speaker_id TEXT,
    phase TEXT NOT NULL DEFAULT 'scheduled' CHECK (phase IN (
        'scheduled', 'eligible', 'claimed', 'investigating', 'prepared', 'submitted',
        'completed', 'skipped', 'cancelled', 'expired', 'failed', 'unknown'
    )),
    claim_token TEXT,
    lease_until INTEGER,
    reason TEXT,
    PRIMARY KEY (bot_id, occurrence_id),
    CHECK ((claim_token IS NULL) = (lease_until IS NULL)),
    CHECK ((claim_token IS NOT NULL) = (phase IN ('claimed', 'investigating', 'prepared', 'submitted'))),
    CHECK (phase <> 'completed' OR (reason IS NOT NULL AND length(reason) > 0))
);
--> statement-breakpoint
-- The recovery sweep only needs unfinished work, regardless of the audit retention window.
CREATE INDEX IF NOT EXISTS routine_occurrences_pending
ON routine_occurrences (bot_id, phase, scheduled_at);
