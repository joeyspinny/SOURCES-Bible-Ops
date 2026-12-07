#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(__dirname, '.agy_listener.env'));
if (path.resolve(process.cwd()) !== path.resolve(__dirname)) {
  loadEnvFile(path.join(process.cwd(), '.agy_listener.env'));
}

const DEFAULT_OPS_URL = 'https://sources-bible-ops.sources-bible.workers.dev';
const OPS_URL = String(process.env.OPS_URL || DEFAULT_OPS_URL).replace(/\/+$/, '');
const ADMIN_SECRET = String(process.env.ADMIN_SECRET || '').trim();
const POLL_MS = Math.max(500, Number.parseInt(process.env.POLL_MS || '5000', 10) || 5000);
const INBOX_DIR = String(process.env.INBOX_DIR || '/tmp/agy_feedback_inbox');
const ONCE = process.argv.includes('--once');

function buildHeaders(extra = {}) {
  const headers = { ...extra };
  if (ADMIN_SECRET) {
    headers.Authorization = `Bearer ${ADMIN_SECRET}`;
  }
  return headers;
}

async function downloadAsset(assetUrl, fallbackName, inboxDir) {
  if (!assetUrl) return null;
  let fullUrl;
  try {
    fullUrl = new URL(assetUrl, `${OPS_URL}/`).toString();
  } catch (err) {
    console.error(`[agy_listener] Invalid asset URL "${assetUrl}": ${err.message}`);
    return null;
  }

  let filename = fallbackName;
  try {
    const parsed = new URL(fullUrl);
    const base = path.basename(decodeURIComponent(parsed.pathname));
    if (base && !base.includes('..')) {
      filename = base;
    }
  } catch {}

  const destPath = path.join(inboxDir, filename);
  try {
    const res = await fetch(fullUrl, {
      headers: buildHeaders(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.error(`[agy_listener] Failed to download ${fullUrl}: HTTP ${res.status}`);
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(destPath, buf);
    return destPath;
  } catch (err) {
    console.error(`[agy_listener] Asset download warning (${fullUrl}): ${err?.message || err}`);
    return null;
  }
}

async function fetchFeedbackOnce() {
  const endpoint = `${OPS_URL}/api/feedback?status=all&limit=100`;
  const res = await fetch(endpoint, {
    headers: buildHeaders({ Accept: 'application/json' }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} from ${endpoint}${errText ? `: ${errText.slice(0, 180)}` : ''}`);
  }
  const data = await res.json();
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.filter(
    (item) => item && (item.status === 'auto_acted' || item.status === 'approved')
  );
}

async function processActionableItems(actionableItems) {
  fs.mkdirSync(INBOX_DIR, { recursive: true });
  const results = [];

  for (const item of actionableItems) {
    const [localScreenshotPath, localAudioPath] = await Promise.all([
      downloadAsset(item.screenshotUrl, `${item.id}.png`, INBOX_DIR),
      downloadAsset(item.audioUrl, `${item.id}.webm`, INBOX_DIR),
    ]);

    results.push({
      id: item.id,
      app: item.app,
      status: item.status,
      decision: item.decision ?? null,
      title: item.title ?? null,
      text: item.text ?? '',
      transcript: item.transcript ?? '',
      context: item.context ?? {},
      localScreenshotPath,
      localAudioPath,
      githubIssueUrl: item.githubIssueUrl ?? null,
    });
  }

  console.log('=== AGY_LIVE_FEEDBACK_READY ===');
  console.log(JSON.stringify({ count: results.length, items: results }, null, 2));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopping = true;
    process.exit(0);
  });
}

async function main() {
  if (ONCE) {
    try {
      const actionable = await fetchFeedbackOnce();
      if (actionable.length > 0) {
        await processActionableItems(actionable);
      } else {
        console.error('[agy_listener] No actionable feedback items found (--once).');
      }
      process.exit(0);
    } catch (err) {
      console.error(`[agy_listener] Poll failed (--once): ${err?.message || err}`);
      process.exit(1);
    }
  }

  console.error(`[agy_listener] Watching ${OPS_URL}/api/feedback every ${POLL_MS}ms (inbox: ${INBOX_DIR})`);
  while (!stopping) {
    try {
      const actionable = await fetchFeedbackOnce();
      if (actionable.length > 0) {
        await processActionableItems(actionable);
        process.exit(0);
      }
    } catch (err) {
      console.error(`[agy_listener] Transient poll warning: ${err?.message || err}`);
    }
    await sleep(POLL_MS);
  }
}

main();
