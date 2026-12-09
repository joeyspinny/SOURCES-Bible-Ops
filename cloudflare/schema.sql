-- SOURCES Bible Ops — Cloudflare D1 (SQLite) Schema
-- Apply locally:  npx wrangler d1 execute sources-bible-ops-db --local  --file=cloudflare/schema.sql
-- Apply remotely: npx wrangler d1 execute sources-bible-ops-db --remote --file=cloudflare/schema.sql

CREATE TABLE IF NOT EXISTS users (
  anon_user_id TEXT PRIMARY KEY,
  first_app TEXT NOT NULL,
  last_app TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  anon_user_id TEXT NOT NULL,
  app TEXT NOT NULL,
  viewport_w INTEGER,
  viewport_h INTEGER,
  user_agent TEXT,
  started_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  total_dwell_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app TEXT NOT NULL,
  anon_user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL,
  screen TEXT NOT NULL,
  nx REAL,
  ny REAL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  book_id TEXT,
  chapter INTEGER,
  verse INTEGER,
  source_id TEXT,
  journey_step INTEGER,
  label TEXT,
  ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_app_ts ON events(app, ts);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
CREATE INDEX IF NOT EXISTS idx_events_screen ON events(screen);
CREATE INDEX IF NOT EXISTS idx_events_book ON events(book_id);
CREATE INDEX IF NOT EXISTS idx_events_source ON events(source_id);
CREATE INDEX IF NOT EXISTS idx_events_user ON events(anon_user_id);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  anon_user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  transcript TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'UI',
  screenshot_file TEXT,
  audio_file TEXT,
  audio_mime TEXT,
  context_json TEXT NOT NULL DEFAULT '{}',
  triage_json TEXT,
  decision TEXT,
  confidence REAL,
  risk_level TEXT,
  title TEXT,
  summary TEXT,
  reasoning TEXT,
  suggested_files_json TEXT NOT NULL DEFAULT '[]',
  action_plan TEXT,
  status TEXT NOT NULL DEFAULT 'triaging',
  github_repo TEXT,
  github_issue_number INTEGER,
  github_issue_url TEXT,
  github_dispatch_sent INTEGER NOT NULL DEFAULT 0,
  owner_note TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback(status, created_at DESC);

-- Chunked media storage inside D1 (keeps every row safely under D1's 1 MB row limit,
-- allowing annotated PNG screenshots and voice recordings up to 10+ MB on the $0 free tier
-- without needing R2 or a credit card).
CREATE TABLE IF NOT EXISTS media_files (
  filename TEXT PRIMARY KEY,
  mime_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS media_chunks (
  filename TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data_b64 TEXT NOT NULL,
  PRIMARY KEY (filename, chunk_index)
);

-- User-flagged pixel-box regional re-check queue
CREATE TABLE IF NOT EXISTS box_flags (
  id TEXT PRIMARY KEY,
  manuscript_id TEXT NOT NULL,
  book TEXT NOT NULL,
  chapter INTEGER NOT NULL,
  verse INTEGER NOT NULL,
  word_index INTEGER NOT NULL,
  word_text TEXT NOT NULL DEFAULT '',
  folio_image TEXT NOT NULL DEFAULT '',
  old_box_json TEXT NOT NULL,
  proposed_box_json TEXT NOT NULL,
  affected_count INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  app TEXT NOT NULL DEFAULT 'web',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_box_flags_status ON box_flags(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_box_flags_folio ON box_flags(manuscript_id, folio_image, status);

