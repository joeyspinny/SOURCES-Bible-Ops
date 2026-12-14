#!/usr/bin/env node
/**
 * Idempotent Cloudflare D1 migration script for scripture-pixels v1.1.0 +
 * Kraken 7.3 Neural CTC metadata columns on `word_validations`.
 *
 * Usage:
 *   node scripts/migrate_d1_spix.mjs --remote
 *   node scripts/migrate_d1_spix.mjs --local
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

  console.log(`[migrate-spix] Target: ${DB_NAME} (${isRemote ? 'remote' : 'local'})`);

  const wvCols = getTableColumns('word_validations', isRemote);
  const spixColumns = [
    ['neural_confidence', 'REAL'],
    ['moe_tier', "TEXT NOT NULL DEFAULT 'dss_cv_ocr'"],
    ['exception_reason', 'TEXT'],
    ['spix_word_id', 'TEXT'],
    ['aligner_method', 'TEXT'],
  ];

  for (const [col, def] of spixColumns) {
    if (wvCols.has(col)) {
      console.log(`[migrate-spix] word_validations.${col} already exists (skip)`);
    } else {
      console.log(`[migrate-spix] Adding word_validations.${col} (${def})...`);
      runWranglerD1(`ALTER TABLE word_validations ADD COLUMN ${col} ${def};`, isRemote);
    }
  }

  console.log('[migrate-spix] Ensuring spix campaign/tier index...');
  runWranglerD1(
    `CREATE INDEX IF NOT EXISTS idx_word_validations_campaign_tier ON word_validations(campaign_slug, moe_tier, status);`,
    isRemote
  );

  console.log('[migrate-spix] Migration complete.');
}

main();
