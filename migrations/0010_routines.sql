-- Coalesce provider notifications and recover missed updates across gateway handoffs.
CREATE TABLE IF NOT EXISTS routine_provider_checks (
    bot_id TEXT NOT NULL,
    destination_id TEXT NOT NULL,
    checked_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, destination_id)
);
