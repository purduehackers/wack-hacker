-- A fresh call ID cannot bypass an outstanding identical write to this destination.
CREATE INDEX IF NOT EXISTS action_quarantine ON action_records(provider, tool, destination, argument_hash)
  WHERE status IN ('executing','unknown');
