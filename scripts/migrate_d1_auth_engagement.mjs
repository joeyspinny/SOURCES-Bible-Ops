#!/usr/bin/env node
/**
 * Idempotent Cloudflare D1 migration script for Optional OAuth / Magic-Link Auth,
 * 5-Tier Engagement Progression Ladder, Optional-Name Leaderboard, and Notifications.
 *
 * Usage:
 *   node scripts/migrate_d1_auth_engagement.mjs --remote
 *   node scripts/migrate_d1_auth_engagement.mjs --local
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DB_NAME = 'sources-bible-ops-db';

function runWranglerD1(sql, isRemote) {
  const args = [
    'wrangler',
    'd1',
    'execute',
    DB_NAME,
    isRemote ? '--remote' : '--local',
    '--config',
    'cloudflare/wrangler.toml',
    '--json',
    '--command',
    sql,
  ];
  const raw = execFileSync('npx', args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(raw);
}

function getTableColumns(tableName, isRemote) {
  const res = runWranglerD1(`PRAGMA table_info(${tableName});`, isRemote);
  const rows = res?.[0]?.results || [];
  return new Set(rows.map((r) => String(r.name)));
}

function ensureColumns(tableName, columns, isRemote) {
  const existing = getTableColumns(tableName, isRemote);
  if (existing.size === 0) {
    console.log(`[migrate-auth-engage] Table ${tableName} does not exist yet (skip column check)`);
    return;
  }
  for (const [col, def] of columns) {
    if (existing.has(col)) {
      console.log(`[migrate-auth-engage] ${tableName}.${col} already exists (skip)`);
    } else {
      console.log(`[migrate-auth-engage] Adding ${tableName}.${col} (${def})...`);
      runWranglerD1(`ALTER TABLE ${tableName} ADD COLUMN ${col} ${def};`, isRemote);
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  const isRemote = !args.includes('--local');

  console.log(`[migrate-auth-engage] Target: ${DB_NAME} (${isRemote ? 'remote' : 'local'})`);

  ensureColumns(
    'contributors',
    [
      ['show_on_leaderboard', 'INTEGER NOT NULL DEFAULT 0'],
      ['user_id', 'TEXT'],
    ],
    isRemote
  );

  ensureColumns('feedback', [['user_id', 'TEXT']], isRemote);

  ensureColumns(
    'bbox_fixes',
    [
      ['reporter_uid', 'TEXT'],
      ['user_id', 'TEXT'],
    ],
    isRemote
  );

  console.log('[migrate-auth-engage] Ensuring auth, engagement, and notifications tables & indexes...');
  runWranglerD1(
    `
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
    `.trim(),
    isRemote
  );

  console.log('[migrate-auth-engage] Migration complete.');
}

main();
