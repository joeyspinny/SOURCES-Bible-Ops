#!/usr/bin/env node
/**
 * Idempotent Cloudflare D1 migration script for Campaigns, Two-Witness Proposals,
 * and Non-Anonymous Contributor Leaderboard.
 *
 * Usage:
 *   node scripts/migrate_d1_campaigns.mjs --remote
 *   node scripts/migrate_d1_campaigns.mjs --local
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

function main() {
  const args = process.argv.slice(2);
  const isRemote = !args.includes('--local');

  console.log(`[migrate] Target: ${DB_NAME} (${isRemote ? 'remote' : 'local'})`);

  const wvCols = getTableColumns('word_validations', isRemote);
  const wvMigrations = [
    ['latest_proposal_box_pct_json', 'TEXT'],
    ['latest_proposal_by_uid', 'TEXT'],
    ['latest_proposal_by_name', 'TEXT'],
    ['latest_proposal_at', 'INTEGER'],
    ['confirmed_by_names_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['campaign_slug', 'TEXT'],
  ];

  for (const [col, def] of wvMigrations) {
    if (wvCols.has(col)) {
      console.log(`[migrate] word_validations.${col} already exists (skip)`);
    } else {
      console.log(`[migrate] Adding word_validations.${col} (${def})...`);
      runWranglerD1(`ALTER TABLE word_validations ADD COLUMN ${col} ${def};`, isRemote);
    }
  }

  const votesCols = getTableColumns('word_validation_votes', isRemote);
  if (votesCols.has('contributor_name')) {
    console.log(`[migrate] word_validation_votes.contributor_name already exists (skip)`);
  } else {
    console.log(`[migrate] Adding word_validation_votes.contributor_name (TEXT)...`);
    runWranglerD1(`ALTER TABLE word_validation_votes ADD COLUMN contributor_name TEXT;`, isRemote);
  }

  console.log('[migrate] Ensuring contributors table and indexes...');
  runWranglerD1(
    `
    CREATE TABLE IF NOT EXISTS contributors (
      voter_uid TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      verifications_count INTEGER NOT NULL DEFAULT 0,
      proposals_count INTEGER NOT NULL DEFAULT 0,
      confirmations_count INTEGER NOT NULL DEFAULT 0,
      xp INTEGER NOT NULL DEFAULT 0,
      last_campaign TEXT,
      updated_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_word_validations_campaign ON word_validations(campaign_slug, status);
    CREATE INDEX IF NOT EXISTS idx_word_validation_votes_created ON word_validation_votes(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_contributors_xp ON contributors(xp DESC, verifications_count DESC, updated_at ASC);
    `.trim(),
    isRemote
  );

  console.log('[migrate] Migration complete.');
}

main();
