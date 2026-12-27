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

CREATE INDEX IF NOT EXISTS idx_users_first_seen ON users(first_seen, first_app);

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

CREATE INDEX IF NOT EXISTS idx_sessions_app_user ON sessions(app, anon_user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_app_last_active ON sessions(app, last_active_at, total_dwell_ms);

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
CREATE INDEX IF NOT EXISTS idx_events_ts_user ON events(ts, anon_user_id);
CREATE INDEX IF NOT EXISTS idx_events_app_ts ON events(app, ts);
CREATE INDEX IF NOT EXISTS idx_events_app_ts_user ON events(app, ts, anon_user_id);
CREATE INDEX IF NOT EXISTS idx_events_app_user_ts ON events(app, anon_user_id, ts);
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
  user_id TEXT,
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

-- Contributor-submitted interactive pixel-box fixes verified by Gemini Vision
CREATE TABLE IF NOT EXISTS bbox_fixes (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  book_name TEXT NOT NULL,
  chapter INTEGER NOT NULL,
  verse INTEGER NOT NULL,
  manuscript_id TEXT NOT NULL,
  manuscript_name TEXT NOT NULL DEFAULT '',
  folio TEXT NOT NULL DEFAULT '',
  col_num INTEGER NOT NULL DEFAULT 1,
  word_idx INTEGER NOT NULL,
  ancient_letters TEXT NOT NULL DEFAULT '',
  original_word TEXT NOT NULL DEFAULT '',
  gloss TEXT NOT NULL DEFAULT '',
  old_box_pct_json TEXT NOT NULL,
  new_box_pct_json TEXT NOT NULL,
  old_box_px_json TEXT NOT NULL,
  new_box_px_json TEXT NOT NULL,
  reporter_email TEXT,
  reporter_uid TEXT,
  user_id TEXT,
  share_url TEXT,
  status TEXT NOT NULL DEFAULT 'verifying',
  gemini_verified INTEGER NOT NULL DEFAULT 0,
  gemini_confidence REAL,
  gemini_reason TEXT,
  commit_sha TEXT,
  eta_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bbox_fixes_created ON bbox_fixes(created_at DESC);

-- Daily Run Variation Votes
CREATE TABLE IF NOT EXISTS game_votes (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  voter_uid TEXT,
  voter_name TEXT,
  choice TEXT NOT NULL,
  comment TEXT,
  modes_completed_json TEXT,
  metrics_json TEXT,
  page_url TEXT,
  user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_game_votes_created ON game_votes(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_game_votes_uid ON game_votes(voter_uid);

-- Variation 3 ("Two or Three Witnesses") community manuscript box marks
CREATE TABLE IF NOT EXISTS witness_marks (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  item_id TEXT NOT NULL,
  voter_uid TEXT,
  status TEXT NOT NULL,
  box_json TEXT,
  agreed INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_witness_marks_item ON witness_marks(item_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_witness_marks_item_uid ON witness_marks(item_id, voter_uid);

-- Unified Manuscript Word-Box Validation Pool & Votes
CREATE TABLE IF NOT EXISTS word_validations (
  word_key TEXT PRIMARY KEY,
  manuscript_id TEXT NOT NULL,
  manuscript_name TEXT NOT NULL,
  siglum TEXT NOT NULL DEFAULT '',
  date_display TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT 'Hebrew',
  folio TEXT NOT NULL DEFAULT '',
  image_path TEXT NOT NULL,
  image_width INTEGER NOT NULL DEFAULT 1200,
  image_height INTEGER NOT NULL DEFAULT 800,
  book_id TEXT NOT NULL,
  book_name TEXT NOT NULL,
  chapter INTEGER NOT NULL,
  verse INTEGER NOT NULL,
  word_idx INTEGER NOT NULL DEFAULT 0,
  orig_word TEXT NOT NULL,
  ancient_word TEXT NOT NULL DEFAULT '',
  translit TEXT NOT NULL DEFAULT '',
  gloss TEXT NOT NULL DEFAULT '',
  full_verse_en TEXT NOT NULL DEFAULT '',
  english_phrase TEXT NOT NULL DEFAULT '',
  precision_source TEXT NOT NULL DEFAULT 'ai',
  neural_confidence REAL,
  moe_tier TEXT NOT NULL DEFAULT 'dss_cv_ocr',
  exception_reason TEXT,
  spix_word_id TEXT,
  aligner_method TEXT,
  ai_box_pct_json TEXT NOT NULL,
  validated_box_pct_json TEXT,
  status TEXT NOT NULL DEFAULT 'unvalidated',
  yes_votes INTEGER NOT NULL DEFAULT 0,
  no_votes INTEGER NOT NULL DEFAULT 0,
  damaged_votes INTEGER NOT NULL DEFAULT 0,
  proposals_json TEXT NOT NULL DEFAULT '[]',
  latest_proposal_box_pct_json TEXT,
  latest_proposal_by_uid TEXT,
  latest_proposal_by_name TEXT,
  latest_proposal_at INTEGER,
  confirmed_by_names_json TEXT NOT NULL DEFAULT '[]',
  campaign_slug TEXT,
  validated_by TEXT,
  validated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_word_validations_status_ms ON word_validations(status, manuscript_id);
CREATE INDEX IF NOT EXISTS idx_word_validations_ref ON word_validations(book_id, chapter, verse);
CREATE INDEX IF NOT EXISTS idx_word_validations_status_updated ON word_validations(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_word_validations_campaign ON word_validations(campaign_slug, status);
CREATE INDEX IF NOT EXISTS idx_word_validations_campaign_tier ON word_validations(campaign_slug, moe_tier, status);
CREATE INDEX IF NOT EXISTS idx_word_validations_status_valby ON word_validations(status, validated_by);

CREATE TABLE IF NOT EXISTS word_validation_votes (
  id TEXT PRIMARY KEY,
  word_key TEXT NOT NULL,
  voter_uid TEXT NOT NULL,
  contributor_name TEXT,
  voter_role TEXT NOT NULL DEFAULT 'user',
  verdict TEXT NOT NULL,
  proposed_box_pct_json TEXT,
  source TEXT NOT NULL DEFAULT 'bonus_sprint',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_word_validation_votes_key_uid ON word_validation_votes(word_key, voter_uid);
CREATE INDEX IF NOT EXISTS idx_word_validation_votes_created ON word_validation_votes(created_at DESC);

CREATE TABLE IF NOT EXISTS contributors (
  voter_uid TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  verifications_count INTEGER NOT NULL DEFAULT 0,
  proposals_count INTEGER NOT NULL DEFAULT 0,
  confirmations_count INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0,
  show_on_leaderboard INTEGER NOT NULL DEFAULT 0,
  user_id TEXT,
  last_campaign TEXT,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contributors_xp ON contributors(xp DESC, verifications_count DESC, updated_at ASC);

-- Persisted daily usage history (per day x app, plus app='all' for cross-app distinct users).
-- Populated by the hourly Cron Trigger and on-demand by GET /api/dashboard/trends.
-- Days are bucketed using USAGE_TZ_OFFSET_MINUTES (default -480, US Pacific).
CREATE TABLE IF NOT EXISTS daily_usage (
  day TEXT NOT NULL,
  app TEXT NOT NULL,
  users INTEGER NOT NULL DEFAULT 0,
  new_users INTEGER NOT NULL DEFAULT 0,
  sessions INTEGER NOT NULL DEFAULT 0,
  events INTEGER NOT NULL DEFAULT 0,
  time_ms INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day, app)
);

-- Optional Authenticated User Accounts (distinct from telemetry `users` table)
CREATE TABLE IF NOT EXISTS auth_users (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_sub TEXT NOT NULL,
  email TEXT,
  display_name TEXT,
  avatar_url TEXT,
  show_on_leaderboard INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0,
  tier_level INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, provider_sub)
);

CREATE INDEX IF NOT EXISTS idx_auth_users_email ON auth_users(email);
CREATE INDEX IF NOT EXISTS idx_auth_users_xp ON auth_users(xp DESC, updated_at ASC);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

CREATE TABLE IF NOT EXISTS magic_login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  display_name TEXT,
  redirect_url TEXT,
  anon_uid TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS engagement_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_uid TEXT NOT NULL,
  user_id TEXT,
  event_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  xp INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_engagement_events_actor ON engagement_events(actor_uid, event_key);
CREATE INDEX IF NOT EXISTS idx_engagement_events_user ON engagement_events(user_id, event_key);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  recipient_uid TEXT,
  user_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  deep_link TEXT,
  related_id TEXT,
  xp_awarded INTEGER NOT NULL DEFAULT 0,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_uid_read ON notifications(recipient_uid, is_read, created_at);

CREATE TABLE IF NOT EXISTS improvement_likes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL,
  actor_uid TEXT NOT NULL,
  user_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(item_id, actor_uid)
);

CREATE INDEX IF NOT EXISTS idx_improvement_likes_item ON improvement_likes(item_id);

-- Connections Bible (connections-bible.pages.dev) optional accounts, reading state & shareable lists
CREATE TABLE IF NOT EXISTS cb_users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  display_name TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS cb_magic_links (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cb_magic_links_email ON cb_magic_links(email);

CREATE TABLE IF NOT EXISTS cb_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cb_sessions_user ON cb_sessions(user_id);

CREATE TABLE IF NOT EXISTS cb_user_state (
  user_id TEXT PRIMARY KEY,
  read_verses_json TEXT NOT NULL DEFAULT '[]',
  unread_random_only INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cb_lists (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  share_slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  is_favorites INTEGER NOT NULL DEFAULT 0,
  verses_json TEXT NOT NULL DEFAULT '[]',
  is_public INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cb_lists_user ON cb_lists(user_id);

CREATE TABLE IF NOT EXISTS cb_trails (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  share_slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  steps_json TEXT NOT NULL DEFAULT '[]',
  is_public INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cb_trails_user ON cb_trails(user_id);
