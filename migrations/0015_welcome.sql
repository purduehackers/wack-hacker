-- Only the community daemon uses these records. Keep funnel counts after the member link expires.
CREATE TABLE IF NOT EXISTS welcome_sessions (
  id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  member TEXT,
  joined INTEGER NOT NULL,
  phase TEXT NOT NULL DEFAULT 'waiting' CHECK(phase IN ('waiting','sending','active','blocked','failed','stopped')),
  sent INTEGER,
  activity INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  goal TEXT,
  topics TEXT NOT NULL DEFAULT '[]',
  project INTEGER,
  email_offer INTEGER,
  email_attempts INTEGER NOT NULL DEFAULT 0,
  email_attempted INTEGER,
  email_requested INTEGER,
  skipped INTEGER,
  chats INTEGER NOT NULL DEFAULT 0,
  reminded INTEGER,
  posted INTEGER,
  intro TEXT,
  suggested TEXT,
  contact TEXT,
  reply TEXT,
  conversation INTEGER,
  week_two INTEGER,
  UNIQUE(bot, member)
);
CREATE INDEX IF NOT EXISTS welcome_due ON welcome_sessions(bot, activity)
  WHERE phase = 'active' AND reminded IS NULL AND posted IS NULL;
CREATE INDEX IF NOT EXISTS welcome_intro ON welcome_sessions(bot, intro);
CREATE INDEX IF NOT EXISTS welcome_contact ON welcome_sessions(bot, contact);
CREATE TABLE IF NOT EXISTS welcome_turns (
  event TEXT PRIMARY KEY,
  session TEXT NOT NULL REFERENCES welcome_sessions(id),
  at INTEGER NOT NULL,
  input TEXT NOT NULL,
  output TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS welcome_recent ON welcome_turns(session, at);
CREATE INDEX IF NOT EXISTS welcome_retention ON welcome_turns(at);
