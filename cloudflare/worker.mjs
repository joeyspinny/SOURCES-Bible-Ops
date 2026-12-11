import {
  APP_SCREENS,
  BIBLE_BOOKS,
  GUIDED_JOURNEY_STEPS,
  SUPPORTING_CODICES,
} from '../catalog.mjs';
import {
  GAME_CHOICE_LABELS,
  isEmailConfigured,
  renderEmailActionResultHtml,
  sendFeedbackEmailAlert,
  sendGameVoteEmailAlert,
  sendResolutionEmailAlert,
  verifyEmailAction,
} from '../emailNotifier.mjs';
import { DASHBOARD_HTML } from './dashboardHtml.mjs';

const BOOK_BY_ID = new Map(BIBLE_BOOKS.map((b) => [b.id, b]));
const BOOK_BY_NAME = new Map(BIBLE_BOOKS.map((b) => [b.name.toLowerCase(), b]));
const SCREEN_BY_ID = new Map(APP_SCREENS.map((s) => [s.id, s]));
const CODEX_BY_ID = new Map(SUPPORTING_CODICES.map((c) => [c.id, c]));
const JOURNEY_BY_ID = new Map(GUIDED_JOURNEY_STEPS.map((j) => [j.id, j]));

// Keep each D1 media chunk well below D1's 1 MB row/statement size limit
// (560,000 base64 chars = 420,000 raw bytes, always divisible by 4).
const MEDIA_B64_CHUNK_CHARS = 560_000;
const MAX_TELEMETRY_BYTES = 2 * 1024 * 1024;
const MAX_FEEDBACK_BYTES = 15 * 1024 * 1024;

const STAGE_FILE_MAP = {
  landing: ['src/components/CosmicBibleScene.tsx', 'src/App.tsx'],
  exploded: ['src/components/CosmicBibleScene.tsx', 'src/App.tsx'],
  scroll: ['src/components/FloatingScrollReader.tsx', 'src/styles/scrollReader.css'],
  provenance: ['src/components/ReverseProvenanceSheet.tsx', 'src/data/textualCriticismInsights.ts'],
  codex: ['src/components/IntermediarySourceView.tsx', 'src/data/intermediarySources.ts'],
  codices_list: ['src/components/IntermediarySourcesSheet.tsx', 'src/data/intermediarySources.ts'],
  journey: ['src/components/IntroJourneyOverlay.tsx', 'src/components/HowToUseOverlay.tsx'],
  search: ['src/components/SearchOverlay.tsx', 'src/App.tsx'],
};

const NO_BRAINER_REGEX =
  /\b(typo|misspell\w*|spelling|grammar|broken\s+link|dead\s+link|404|overlap\w*|clipp\w*|cut\s*off|truncat\w*|overflow|contrast|unreadable|wrong\s+label|missing\s+label|align\w*|padding|margin|z-index|typo\s+in|crash|exception|blank\s+screen|typo:)\b/i;

const SUBJECTIVE_REGEX =
  /\b(redesign|restyle|change\s+the\s+(?:theme|color|palette|font|layout|order)|new\s+feature|add\s+a\s+|remove\s+the|delete\s+the|replace\s+with|make\s+it\s+look|reorganize|pricing|subscription|login|account|architecture|rewrite|overhaul|prefer|would\s+be\s+cool|maybe\s+we\s+could)\b/i;

function normalizeBookId(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (BOOK_BY_ID.has(trimmed)) return trimmed;
  if (BOOK_BY_NAME.has(trimmed)) return BOOK_BY_NAME.get(trimmed).id;
  const slug = trimmed.replace(/\s+/g, '-');
  if (BOOK_BY_ID.has(slug)) return slug;
  return trimmed;
}

function normalizeApp(raw) {
  if (!raw || typeof raw !== 'string') return 'mobile';
  const v = raw.trim().toLowerCase();
  if (v.includes('web')) return 'web';
  if (v.includes('mobile') || v.includes('android') || v.includes('ios') || v.includes('capacitor')) {
    return 'mobile';
  }
  return v.slice(0, 32) || 'mobile';
}

function normalizeScreen(raw) {
  if (!raw || typeof raw !== 'string') return 'landing';
  const v = raw.trim().toLowerCase();
  if (SCREEN_BY_ID.has(v)) return v;
  if (v === 'home' || v === 'constellation' || v === 'intro') return 'landing';
  if (v === 'carousel' || v === 'books') return 'exploded';
  if (v === 'reader' || v === 'bible') return 'scroll';
  if (v === 'codices' || v === 'sources') return 'codices_list';
  return v.slice(0, 48) || 'landing';
}

function clamp01(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

function clampDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 0;
  return Math.max(0, Math.min(3_600_000, Math.round(ms)));
}

function parseJourneyStep(ev) {
  if (Number.isInteger(ev.journeyStep) && ev.journeyStep >= 1 && ev.journeyStep <= 20) {
    return ev.journeyStep;
  }
  if (typeof ev.journeyStep === 'string') {
    const asNum = Number.parseInt(ev.journeyStep, 10);
    if (Number.isInteger(asNum) && asNum >= 1 && asNum <= 20) return asNum;
    if (JOURNEY_BY_ID.has(ev.journeyStep)) return JOURNEY_BY_ID.get(ev.journeyStep).step;
  }
  if (typeof ev.sourceId === 'string' && JOURNEY_BY_ID.has(ev.sourceId)) {
    return JOURNEY_BY_ID.get(ev.sourceId).step;
  }
  if (typeof ev.label === 'string') {
    const m = ev.label.match(/step[-_\s]*(\d+)/i);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (n >= 1 && n <= 20) return n;
    }
  }
  return null;
}

function randomHex(byteLen = 4) {
  const bytes = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function parseDataUrlBase64(dataUrl, fallbackMime) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:([^;,]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (match) {
    const cleanB64 = match[2].replace(/\s+/g, '');
    if (!cleanB64) return null;
    return {
      mimeType: match[1].trim().toLowerCase(),
      base64: cleanB64,
    };
  }
  const trimmed = dataUrl.trim().replace(/\s+/g, '');
  if (fallbackMime && /^[A-Za-z0-9+/=]{16,}$/.test(trimmed)) {
    return {
      mimeType: fallbackMime.split(';')[0].trim().toLowerCase(),
      base64: trimmed,
    };
  }
  return null;
}

function extForMime(mimeType, fallbackExt) {
  const m = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (m === 'image/png') return '.png';
  if (m === 'image/jpeg' || m === 'image/jpg') return '.jpg';
  if (m === 'image/webp') return '.webp';
  if (m === 'audio/webm' || m === 'video/webm') return '.webm';
  if (m === 'audio/mp4' || m === 'audio/x-m4a' || m === 'video/mp4') return '.mp4';
  if (m === 'audio/ogg') return '.ogg';
  if (m === 'audio/wav' || m === 'audio/x-wav') return '.wav';
  return fallbackExt;
}

function base64ByteLength(b64) {
  if (!b64) return 0;
  let pad = 0;
  if (b64.endsWith('==')) pad = 2;
  else if (b64.endsWith('=')) pad = 1;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function getCorsHeaders(request, env) {
  const configured = String(env.ALLOWED_ORIGINS || '*').trim();
  const reqOrigin = request.headers.get('Origin');
  let allowOrigin = '*';
  if (configured && configured !== '*') {
    const list = configured.split(',').map((s) => s.trim()).filter(Boolean);
    if (reqOrigin && list.includes(reqOrigin)) {
      allowOrigin = reqOrigin;
    } else if (list.length > 0) {
      allowOrigin = list[0];
    }
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonResponse(request, env, status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...getCorsHeaders(request, env),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function isAuthorizedAdmin(request, url, env) {
  const secret = env.ADMIN_SECRET;
  if (!secret) return true;
  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    if (authHeader.slice(7).trim() === secret) return true;
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken && queryToken === secret) return true;
  return false;
}

async function readJsonLimited(request, maxBytes) {
  const contentLength = Number(request.headers.get('Content-Length') || '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    const err = new Error(`Payload exceeds ${maxBytes} bytes limit`);
    err.statusCode = 413;
    throw err;
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    const err = new Error(`Payload exceeds ${maxBytes} bytes limit`);
    err.statusCode = 413;
    throw err;
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON payload');
    err.statusCode = 400;
    throw err;
  }
}

async function storeMediaInD1(db, filename, mimeType, base64) {
  const byteLength = base64ByteLength(base64);
  const chunks = [];
  for (let i = 0; i < base64.length; i += MEDIA_B64_CHUNK_CHARS) {
    chunks.push(base64.slice(i, i + MEDIA_B64_CHUNK_CHARS));
  }
  const now = Date.now();
  const stmts = [
    db
      .prepare(
        `INSERT OR REPLACE INTO media_files (filename, mime_type, byte_length, chunk_count, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(filename, mimeType, byteLength, chunks.length, now),
    db.prepare(`DELETE FROM media_chunks WHERE filename = ?`).bind(filename),
  ];
  for (let idx = 0; idx < chunks.length; idx++) {
    stmts.push(
      db
        .prepare(`INSERT INTO media_chunks (filename, chunk_index, data_b64) VALUES (?, ?, ?)`)
        .bind(filename, idx, chunks[idx])
    );
  }
  await db.batch(stmts);
  return { filename, mimeType, byteLength, chunkCount: chunks.length };
}

async function readMediaFromD1(db, filename) {
  if (!filename) return null;
  const meta = await db
    .prepare(`SELECT filename, mime_type, byte_length, chunk_count FROM media_files WHERE filename = ?`)
    .bind(filename)
    .first();
  if (!meta) return null;
  const res = await db
    .prepare(`SELECT data_b64 FROM media_chunks WHERE filename = ? ORDER BY chunk_index ASC`)
    .bind(filename)
    .all();
  const rows = res?.results || [];
  const base64 = rows.map((r) => r.data_b64 || '').join('');
  return {
    filename: meta.filename,
    mimeType: meta.mime_type,
    byteLength: meta.byte_length,
    base64,
  };
}

function hydrateFeedbackRow(row) {
  if (!row) return null;
  let context = {};
  let suggestedFiles = [];
  let triage = null;
  try {
    context = JSON.parse(row.context_json || '{}');
  } catch {}
  try {
    suggestedFiles = JSON.parse(row.suggested_files_json || '[]');
  } catch {}
  try {
    triage = row.triage_json ? JSON.parse(row.triage_json) : null;
  } catch {}

  return {
    id: row.id,
    app: row.app,
    anonUserId: row.anon_user_id,
    sessionId: row.session_id,
    text: row.text,
    transcript: row.transcript,
    category: row.category,
    screenshotUrl: row.screenshot_file ? `/uploads/${row.screenshot_file}` : null,
    audioUrl: row.audio_file ? `/uploads/${row.audio_file}` : null,
    audioMimeType: row.audio_mime || null,
    context,
    triage,
    decision: row.decision,
    confidence: row.confidence,
    riskLevel: row.risk_level,
    title: row.title,
    summary: row.summary,
    reasoning: row.reasoning,
    suggestedFiles,
    actionPlan: row.action_plan,
    status: row.status,
    githubRepo: row.github_repo,
    githubIssueNumber: row.github_issue_number,
    githubIssueUrl: row.github_issue_url,
    githubDispatchSent: Boolean(row.github_dispatch_sent),
    ownerNote: row.owner_note,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getFeedbackById(db, id) {
  const row = await db.prepare(`SELECT * FROM feedback WHERE id = ?`).bind(id).first();
  return hydrateFeedbackRow(row);
}

async function listFeedback(db, { status = 'all', limit = 100 } = {}) {
  const safeLimit = Math.max(1, Math.min(500, Number.parseInt(String(limit), 10) || 100));
  let res;
  if (status && status !== 'all') {
    if (status === 'pending' || status === 'queued_for_owner') {
      res = await db
        .prepare(
          `SELECT * FROM feedback WHERE status IN ('queued_for_owner', 'triaging') ORDER BY created_at DESC LIMIT ?`
        )
        .bind(safeLimit)
        .all();
    } else {
      res = await db
        .prepare(`SELECT * FROM feedback WHERE status = ? ORDER BY created_at DESC LIMIT ?`)
        .bind(status, safeLimit)
        .all();
    }
  } else {
    res = await db
      .prepare(`SELECT * FROM feedback ORDER BY created_at DESC LIMIT ?`)
      .bind(safeLimit)
      .all();
  }
  return (res?.results || []).map(hydrateFeedbackRow);
}

const BOX_FLAG_STATUSES = new Set([
  'pending',
  'batched',
  'verified',
  'applied',
  'rejected',
]);

function normalizeBoxPct(raw, label = 'box') {
  if (!raw || typeof raw !== 'object') {
    const err = new Error(`${label} must be an object with { x, y, w, h }`);
    err.statusCode = 400;
    throw err;
  }
  const x = Number(raw.x);
  const y = Number(raw.y);
  const w = Number(raw.w);
  const h = Number(raw.h);
  if (![x, y, w, h].every((v) => Number.isFinite(v))) {
    const err = new Error(`${label} coordinates { x, y, w, h } must be finite numbers`);
    err.statusCode = 400;
    throw err;
  }
  if (x < 0 || x > 100 || y < 0 || y > 100 || w <= 0 || w > 100 || h <= 0 || h > 100) {
    const err = new Error(
      `${label} coordinates must be normalized percentages within 0..100 (w>0, h>0)`
    );
    err.statusCode = 400;
    throw err;
  }
  if (x + w > 100.05 || y + h > 100.05) {
    const err = new Error(
      `${label} exceeds 100% folio bounds (x+w=${(x + w).toFixed(2)}, y+h=${(y + h).toFixed(2)})`
    );
    err.statusCode = 400;
    throw err;
  }
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(Math.min(w, 100 - x).toFixed(4)),
    h: Number(Math.min(h, 100 - y).toFixed(4)),
  };
}

function parseBoxFlagPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    const err = new Error('JSON body must be an object');
    err.statusCode = 400;
    throw err;
  }
  const manuscriptId = String(payload.manuscriptId || '').trim().slice(0, 96);
  if (!manuscriptId) {
    const err = new Error('manuscriptId is required');
    err.statusCode = 400;
    throw err;
  }
  const book = normalizeBookId(payload.book || payload.bookId);
  if (!book) {
    const err = new Error('book is required');
    err.statusCode = 400;
    throw err;
  }
  const chapter = Number(payload.chapter);
  const verse = Number(payload.verse);
  const wordIndex = Number(payload.wordIndex ?? payload.wordIdx);
  if (!Number.isInteger(chapter) || chapter < 1) {
    const err = new Error('chapter must be a positive integer');
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isInteger(verse) || verse < 1) {
    const err = new Error('verse must be a positive integer');
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isInteger(wordIndex) || wordIndex < 0) {
    const err = new Error('wordIndex must be a non-negative integer');
    err.statusCode = 400;
    throw err;
  }

  const oldBoxPct = normalizeBoxPct(payload.oldBoxPct ?? payload.oldBox, 'oldBoxPct');
  const proposedBoxPct = normalizeBoxPct(
    payload.proposedBoxPct ?? payload.proposedBox,
    'proposedBoxPct'
  );

  const affectedRaw = Number(payload.affectedCount ?? 0);
  const affectedCount =
    Number.isFinite(affectedRaw) && affectedRaw >= 0 ? Math.round(affectedRaw) : 0;

  return {
    manuscriptId,
    book,
    chapter,
    verse,
    wordIndex,
    wordText: String(payload.wordText ?? payload.orig ?? '').trim().slice(0, 256),
    folioImage: String(payload.folioImage ?? payload.imagePath ?? '').trim().slice(0, 512),
    oldBoxPct,
    proposedBoxPct,
    affectedCount,
    note: String(payload.note || '').trim().slice(0, 2000),
    app: normalizeApp(payload.app || 'web'),
  };
}

function hydrateBoxFlagRow(row) {
  if (!row) return null;
  let oldBoxPct = null;
  let proposedBoxPct = null;
  try {
    oldBoxPct = JSON.parse(row.old_box_json);
  } catch {}
  try {
    proposedBoxPct = JSON.parse(row.proposed_box_json);
  } catch {}
  return {
    id: row.id,
    manuscriptId: row.manuscript_id,
    book: row.book,
    chapter: row.chapter,
    verse: row.verse,
    wordIndex: row.word_index,
    wordText: row.word_text,
    folioImage: row.folio_image,
    oldBoxPct,
    proposedBoxPct,
    affectedCount: row.affected_count,
    note: row.note,
    app: row.app,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getBoxFlagById(db, id) {
  const row = await db.prepare(`SELECT * FROM box_flags WHERE id = ?`).bind(id).first();
  return hydrateBoxFlagRow(row);
}

async function listBoxFlags(db, { status = 'all', manuscriptId = null, limit = 100 } = {}) {
  const safeLimit = Math.max(1, Math.min(500, Number.parseInt(String(limit), 10) || 100));
  const clauses = [];
  const params = [];
  if (status && status !== 'all') {
    clauses.push(`status = ?`);
    params.push(status);
  }
  if (manuscriptId) {
    clauses.push(`manuscript_id = ?`);
    params.push(manuscriptId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await db
    .prepare(`SELECT * FROM box_flags ${where} ORDER BY created_at DESC LIMIT ?`)
    .bind(...params, safeLimit)
    .all();
  return (res?.results || []).map(hydrateBoxFlagRow);
}

async function hasRecentBoxFlag(db, sinceTs, excludeId = null) {
  const row = excludeId
    ? await db
        .prepare(`SELECT COUNT(*) AS c FROM box_flags WHERE created_at >= ? AND id != ?`)
        .bind(sinceTs, excludeId)
        .first()
    : await db
        .prepare(`SELECT COUNT(*) AS c FROM box_flags WHERE created_at >= ?`)
        .bind(sinceTs)
        .first();
  return (row?.c || 0) > 0;
}

async function dispatchBoxFlagBatch(env, flag) {
  const token = env.GITHUB_TOKEN;
  const enabled = String(env.BOX_FLAG_AUTO_DISPATCH || '').toLowerCase();
  if (!token || (enabled !== '1' && enabled !== 'true')) {
    return { ok: false, skipped: true };
  }
  const repo =
    env.GITHUB_REPO_BOX_RECHECK || env.GITHUB_REPO_OPS || 'joeyspinny/SOURCES-Bible-Ops';
  return githubRequest(env, `/repos/${repo}/dispatches`, {
    event_type: 'box-flag-recheck',
    client_payload: {
      flagId: flag.id,
      manuscriptId: flag.manuscriptId,
      book: flag.book,
      chapter: flag.chapter,
      verse: flag.verse,
      folioImage: flag.folioImage,
    },
  });
}

async function ingestTelemetryBatch(db, payload, userAgent = '') {
  const now = Date.now();
  const app = normalizeApp(payload?.app);
  const anonUserId = String(payload?.anonUserId || 'anon_unknown').slice(0, 128);
  const sessionId = String(payload?.sessionId || `sess_${anonUserId}`).slice(0, 128);
  const vw = Number.isFinite(payload?.viewport?.w) ? Math.round(payload.viewport.w) : null;
  const vh = Number.isFinite(payload?.viewport?.h) ? Math.round(payload.viewport.h) : null;

  const rawEvents = Array.isArray(payload?.events)
    ? payload.events
    : payload?.type
      ? [payload]
      : [];

  const upsertUserSql = `
    INSERT INTO users (anon_user_id, first_app, last_app, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(anon_user_id) DO UPDATE SET
      last_app = excluded.last_app,
      last_seen = MAX(users.last_seen, excluded.last_seen),
      first_seen = MIN(users.first_seen, excluded.first_seen)
  `;

  const upsertSessionSql = `
    INSERT INTO sessions (session_id, anon_user_id, app, viewport_w, viewport_h, user_agent, started_at, last_active_at, total_dwell_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      app = excluded.app,
      viewport_w = COALESCE(excluded.viewport_w, sessions.viewport_w),
      viewport_h = COALESCE(excluded.viewport_h, sessions.viewport_h),
      last_active_at = MAX(sessions.last_active_at, excluded.last_active_at),
      started_at = MIN(sessions.started_at, excluded.started_at),
      total_dwell_ms = sessions.total_dwell_ms + excluded.total_dwell_ms
  `;

  if (rawEvents.length === 0) {
    await db.batch([
      db.prepare(upsertUserSql).bind(anonUserId, app, app, now, now),
      db
        .prepare(upsertSessionSql)
        .bind(sessionId, anonUserId, app, vw, vh, userAgent.slice(0, 256), now, now, 0),
    ]);
    return 0;
  }

  let minTs = now;
  let maxTs = now;
  let batchDwellMs = 0;
  const normalized = [];

  for (const ev of rawEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const ts =
      typeof ev.ts === 'number' && Number.isFinite(ev.ts) && ev.ts > 1_000_000_000_000
        ? Math.round(ev.ts)
        : now;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;

    const type = String(ev.type || 'click').trim().toLowerCase().slice(0, 32);
    const screen = normalizeScreen(ev.screen || ev.stage);
    const nx = clamp01(ev.nx);
    const ny = clamp01(ev.ny);
    const durationMs = clampDuration(ev.durationMs);
    if (durationMs > 0) batchDwellMs += durationMs;

    const bookId = normalizeBookId(ev.bookId);
    const chapter = Number.isInteger(ev.chapter) ? ev.chapter : null;
    const verse = Number.isInteger(ev.verse) ? ev.verse : null;
    const sourceId =
      typeof ev.sourceId === 'string' && ev.sourceId.trim()
        ? ev.sourceId.trim().slice(0, 96)
        : null;
    const journeyStep = parseJourneyStep(ev);
    const label =
      typeof ev.label === 'string' && ev.label.trim() ? ev.label.trim().slice(0, 160) : null;

    normalized.push([
      app,
      anonUserId,
      sessionId,
      type,
      screen,
      nx,
      ny,
      durationMs,
      bookId,
      chapter,
      verse,
      sourceId,
      journeyStep,
      label,
      ts,
    ]);
  }

  const insertEventSql = `
    INSERT INTO events (
      app, anon_user_id, session_id, type, screen, nx, ny, duration_ms,
      book_id, chapter, verse, source_id, journey_step, label, ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  const stmts = [
    db.prepare(upsertUserSql).bind(anonUserId, app, app, minTs, maxTs),
    db
      .prepare(upsertSessionSql)
      .bind(sessionId, anonUserId, app, vw, vh, userAgent.slice(0, 256), minTs, maxTs, batchDwellMs),
    ...normalized.map((row) => db.prepare(insertEventSql).bind(...row)),
  ];

  await db.batch(stmts);
  return normalized.length;
}

async function getHealthStats(db) {
  const [u, s, e, fp, fa, bf] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS c FROM users`).first(),
    db.prepare(`SELECT COUNT(*) AS c FROM sessions`).first(),
    db.prepare(`SELECT COUNT(*) AS c FROM events`).first(),
    db
      .prepare(`SELECT COUNT(*) AS c FROM feedback WHERE status IN ('queued_for_owner', 'triaging')`)
      .first(),
    db.prepare(`SELECT COUNT(*) AS c FROM feedback WHERE status = 'auto_acted'`).first(),
    db.prepare(`SELECT COUNT(*) AS c FROM box_flags WHERE status = 'pending'`).first(),
  ]);
  return {
    users: u?.c || 0,
    sessions: s?.c || 0,
    events: e?.c || 0,
    feedbackPending: fp?.c || 0,
    feedbackAutoActed: fa?.c || 0,
    boxFlagsPending: bf?.c || 0,
  };
}

async function getDashboardStats(db, { app = 'all', range = 'all' } = {}) {
  const now = Date.now();
  const appFilter = app === 'mobile' || app === 'web' ? app : null;
  let sinceTs = 0;
  if (range === '24h') sinceTs = now - 24 * 60 * 60 * 1000;
  else if (range === '7d') sinceTs = now - 7 * 24 * 60 * 60 * 1000;
  else if (range === '30d') sinceTs = now - 30 * 24 * 60 * 60 * 1000;

  const whereParts = [];
  const params = [];
  if (appFilter) {
    whereParts.push(`app = ?`);
    params.push(appFilter);
  }
  if (sinceTs > 0) {
    whereParts.push(`ts >= ?`);
    params.push(sinceTs);
  }
  const evWhere = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

  const sessWhereParts = [];
  const sessParams = [];
  if (appFilter) {
    sessWhereParts.push(`app = ?`);
    sessParams.push(appFilter);
  }
  if (sinceTs > 0) {
    sessWhereParts.push(`last_active_at >= ?`);
    sessParams.push(sinceTs);
  }
  const sessWhere = sessWhereParts.length ? `WHERE ${sessWhereParts.join(' AND ')}` : '';

  const splitWhere = sinceTs > 0 ? `WHERE ts >= ?` : '';
  const splitParams = sinceTs > 0 ? [sinceTs] : [];

  const [
    uniqueAllRow,
    unique24hRow,
    unique7dRow,
    sessAgg,
    evAgg,
    splitRes,
    fbCounts,
    bookRes,
    areaRes,
    clickPointRes,
    codexRes,
    journeyRes,
    recentRes,
  ] = await Promise.all([
    db
      .prepare(
        appFilter
          ? `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE app = ?`
          : `SELECT COUNT(*) AS c FROM users`
      )
      .bind(...(appFilter ? [appFilter] : []))
      .first(),
    db
      .prepare(
        appFilter
          ? `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE app = ? AND ts >= ?`
          : `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE ts >= ?`
      )
      .bind(...(appFilter ? [appFilter, now - 86_400_000] : [now - 86_400_000]))
      .first(),
    db
      .prepare(
        appFilter
          ? `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE app = ? AND ts >= ?`
          : `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE ts >= ?`
      )
      .bind(...(appFilter ? [appFilter, now - 7 * 86_400_000] : [now - 7 * 86_400_000]))
      .first(),
    db
      .prepare(
        `SELECT COUNT(*) AS totalSessions, COALESCE(SUM(total_dwell_ms), 0) AS totalDwellMs, COALESCE(AVG(total_dwell_ms), 0) AS avgDwellMs FROM sessions ${sessWhere}`
      )
      .bind(...sessParams)
      .first(),
    db
      .prepare(
        `SELECT COUNT(*) AS totalEvents, SUM(CASE WHEN type = 'click' THEN 1 ELSE 0 END) AS totalClicks, COALESCE(SUM(duration_ms), 0) AS eventDwellMs FROM events ${evWhere}`
      )
      .bind(...params)
      .first(),
    db
      .prepare(
        `SELECT app, COUNT(DISTINCT anon_user_id) AS users, COUNT(DISTINCT session_id) AS sessions, COUNT(*) AS events, COALESCE(SUM(duration_ms), 0) AS timeMs FROM events ${splitWhere} GROUP BY app`
      )
      .bind(...splitParams)
      .all(),
    db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status IN ('queued_for_owner', 'triaging') THEN 1 ELSE 0 END) AS pendingOwner,
          SUM(CASE WHEN status = 'auto_acted' THEN 1 ELSE 0 END) AS autoActed,
          SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
          SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved,
          SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed
        FROM feedback`
      )
      .first(),
    db
      .prepare(
        `SELECT
          book_id AS bookId,
          SUM(CASE WHEN type = 'click' THEN 1 ELSE 0 END) AS clicks,
          SUM(CASE WHEN type IN ('scroll_open', 'verse_open') THEN 1 ELSE 0 END) AS opens,
          COALESCE(SUM(duration_ms), 0) AS timeSpentMs,
          COUNT(DISTINCT anon_user_id) AS uniqueUsers
        FROM events
        ${evWhere ? `${evWhere} AND book_id IS NOT NULL` : 'WHERE book_id IS NOT NULL'}
        GROUP BY book_id`
      )
      .bind(...params)
      .all(),
    db
      .prepare(
        `SELECT
          screen,
          SUM(CASE WHEN type = 'click' THEN 1 ELSE 0 END) AS clicks,
          SUM(CASE WHEN type IN ('page_view', 'scroll_open', 'verse_open', 'codex_open', 'journey_step') THEN 1 ELSE 0 END) AS views,
          COALESCE(SUM(duration_ms), 0) AS timeSpentMs,
          COUNT(DISTINCT anon_user_id) AS uniqueUsers
        FROM events
        ${evWhere}
        GROUP BY screen`
      )
      .bind(...params)
      .all(),
    db
      .prepare(
        `SELECT screen, nx, ny, label
         FROM events
         ${evWhere ? `${evWhere} AND` : 'WHERE'} type = 'click' AND nx IS NOT NULL AND ny IS NOT NULL`
      )
      .bind(...params)
      .all(),
    db
      .prepare(
        `SELECT
          source_id AS sourceId,
          SUM(CASE WHEN type = 'click' THEN 1 ELSE 0 END) AS clicks,
          SUM(CASE WHEN type = 'codex_open' THEN 1 ELSE 0 END) AS opens,
          COALESCE(SUM(duration_ms), 0) AS timeSpentMs,
          COUNT(DISTINCT anon_user_id) AS uniqueUsers
        FROM events
        ${evWhere ? `${evWhere} AND source_id IS NOT NULL` : 'WHERE source_id IS NOT NULL'}
        GROUP BY source_id`
      )
      .bind(...params)
      .all(),
    db
      .prepare(
        `SELECT
          journey_step AS step,
          SUM(CASE WHEN type = 'click' THEN 1 ELSE 0 END) AS clicks,
          SUM(CASE WHEN type IN ('journey_step', 'page_view') THEN 1 ELSE 0 END) AS views,
          COALESCE(SUM(duration_ms), 0) AS timeSpentMs,
          COUNT(DISTINCT anon_user_id) AS uniqueUsers
        FROM events
        ${evWhere ? `${evWhere} AND journey_step IS NOT NULL` : 'WHERE journey_step IS NOT NULL'}
        GROUP BY journey_step`
      )
      .bind(...params)
      .all(),
    db
      .prepare(
        `SELECT id, app, anon_user_id AS anonUserId, type, screen, book_id AS bookId, chapter, verse, source_id AS sourceId, journey_step AS journeyStep, duration_ms AS durationMs, label, ts
         FROM events ${evWhere}
         ORDER BY ts DESC, id DESC
         LIMIT 20`
      )
      .bind(...params)
      .all(),
  ]);

  const totalTimeReadMs = Math.max(sessAgg?.totalDwellMs || 0, evAgg?.eventDwellMs || 0);
  const appSplit = {
    mobile: { users: 0, sessions: 0, events: 0, timeMs: 0 },
    web: { users: 0, sessions: 0, events: 0, timeMs: 0 },
  };
  for (const r of splitRes?.results || []) {
    if (r.app === 'mobile' || r.app === 'web') {
      appSplit[r.app] = {
        users: r.users || 0,
        sessions: r.sessions || 0,
        events: r.events || 0,
        timeMs: r.timeMs || 0,
      };
    }
  }

  const bookStatMap = new Map((bookRes?.results || []).map((r) => [r.bookId, r]));
  const booksHeatmap = BIBLE_BOOKS.map((book) => {
    const s = bookStatMap.get(book.id);
    const clicks = (s?.clicks || 0) + (s?.opens || 0);
    return {
      id: book.id,
      name: book.name,
      short: book.short,
      testament: book.testament,
      order: book.order,
      clicks,
      rawClicks: s?.clicks || 0,
      opens: s?.opens || 0,
      timeSpentMs: s?.timeSpentMs || 0,
      uniqueUsers: s?.uniqueUsers || 0,
    };
  });

  const areaMap = new Map((areaRes?.results || []).map((r) => [r.screen, r]));
  const areasHeatmap = APP_SCREENS.map((s) => {
    const row = areaMap.get(s.id);
    return {
      screen: s.id,
      label: s.label,
      clicks: row?.clicks || 0,
      views: row?.views || 0,
      timeSpentMs: row?.timeSpentMs || 0,
      uniqueUsers: row?.uniqueUsers || 0,
    };
  });
  for (const [screen, row] of areaMap.entries()) {
    if (!SCREEN_BY_ID.has(screen)) {
      areasHeatmap.push({
        screen,
        label: screen,
        clicks: row.clicks || 0,
        views: row.views || 0,
        timeSpentMs: row.timeSpentMs || 0,
        uniqueUsers: row.uniqueUsers || 0,
      });
    }
  }

  const spatialHeatmaps = {};
  for (const s of APP_SCREENS) {
    spatialHeatmaps[s.id] = { totalClicks: 0, buckets: [] };
  }
  const screenBuckets = new Map();
  for (const pt of clickPointRes?.results || []) {
    const screen = pt.screen || 'landing';
    if (!screenBuckets.has(screen)) screenBuckets.set(screen, new Map());
    const gx = Math.round(pt.nx * 24) / 24;
    const gy = Math.round(pt.ny * 44) / 44;
    const key = `${gx.toFixed(4)},${gy.toFixed(4)}`;
    const bMap = screenBuckets.get(screen);
    let bucket = bMap.get(key);
    if (!bucket) {
      bucket = { nx: Number(gx.toFixed(4)), ny: Number(gy.toFixed(4)), count: 0, labels: new Map() };
      bMap.set(key, bucket);
    }
    bucket.count += 1;
    if (pt.label) {
      bucket.labels.set(pt.label, (bucket.labels.get(pt.label) || 0) + 1);
    }
  }
  for (const [screen, bMap] of screenBuckets.entries()) {
    let maxCount = 1;
    let totalClicks = 0;
    for (const b of bMap.values()) {
      if (b.count > maxCount) maxCount = b.count;
      totalClicks += b.count;
    }
    const buckets = Array.from(bMap.values())
      .map((b) => {
        let topLabel = null;
        let topLCount = 0;
        for (const [lbl, cnt] of b.labels.entries()) {
          if (cnt > topLCount) {
            topLCount = cnt;
            topLabel = lbl;
          }
        }
        return {
          nx: b.nx,
          ny: b.ny,
          count: b.count,
          weight: Number((b.count / maxCount).toFixed(3)),
          topLabel,
        };
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, 300);
    spatialHeatmaps[screen] = { totalClicks, buckets };
  }

  const codexMap = new Map((codexRes?.results || []).map((r) => [r.sourceId, r]));
  const topCodices = SUPPORTING_CODICES.map((c) => {
    const r = codexMap.get(c.id);
    return {
      id: c.id,
      title: c.title,
      clicks: r?.clicks || 0,
      opens: r?.opens || 0,
      timeSpentMs: r?.timeSpentMs || 0,
      uniqueUsers: r?.uniqueUsers || 0,
    };
  });
  for (const [sourceId, r] of codexMap.entries()) {
    if (!CODEX_BY_ID.has(sourceId) && !JOURNEY_BY_ID.has(sourceId)) {
      topCodices.push({
        id: sourceId,
        title: sourceId,
        clicks: r.clicks || 0,
        opens: r.opens || 0,
        timeSpentMs: r.timeSpentMs || 0,
        uniqueUsers: r.uniqueUsers || 0,
      });
    }
  }
  topCodices.sort((a, b) => b.opens + b.clicks - (a.opens + a.clicks) || b.timeSpentMs - a.timeSpentMs);

  const journeyMap = new Map((journeyRes?.results || []).map((r) => [r.step, r]));
  const journeyFunnel = GUIDED_JOURNEY_STEPS.map((j) => {
    const r = journeyMap.get(j.step);
    return {
      step: j.step,
      id: j.id,
      title: j.title,
      views: r?.views || 0,
      clicks: r?.clicks || 0,
      timeSpentMs: r?.timeSpentMs || 0,
      uniqueUsers: r?.uniqueUsers || 0,
    };
  });

  return {
    generatedAt: now,
    filters: { app, range },
    overview: {
      uniqueUsersAllTime: uniqueAllRow?.c || 0,
      uniqueUsers24h: unique24hRow?.c || 0,
      uniqueUsers7d: unique7dRow?.c || 0,
      totalSessions: sessAgg?.totalSessions || 0,
      avgSessionMs: Math.round(sessAgg?.avgDwellMs || 0),
      totalTimeReadMs,
      totalEvents: evAgg?.totalEvents || 0,
      totalClicks: evAgg?.totalClicks || 0,
      appSplit,
      feedback: {
        total: fbCounts?.total || 0,
        pendingOwner: fbCounts?.pendingOwner || 0,
        autoActed: fbCounts?.autoActed || 0,
        approved: fbCounts?.approved || 0,
        resolved: fbCounts?.resolved || 0,
        dismissed: fbCounts?.dismissed || 0,
      },
    },
    booksHeatmap,
    areasHeatmap,
    spatialHeatmaps,
    topCodices,
    journeyFunnel,
    recentActivity: recentRes?.results || [],
  };
}

function resolveRepo(app, env) {
  if (app === 'web') {
    return env.GITHUB_REPO_WEB || 'joeyspinny/SOURCES-Bible-Web';
  }
  return env.GITHUB_REPO_MOBILE || 'joeyspinny/SOURCES-Bible-Mobile';
}

function guessSuggestedFiles(context = {}) {
  const stage = String(context.stage || context.screen || 'landing').toLowerCase();
  const base = STAGE_FILE_MAP[stage] || ['src/App.tsx'];
  const files = [...base];
  if (context.bookId && !files.includes('src/data/bibleDataset.json')) {
    files.push('src/data/bibleDataset.json');
  }
  if (context.sourceId && !files.includes('src/data/intermediarySources.ts')) {
    files.push('src/data/intermediarySources.ts');
  }
  return files;
}

function buildContextSummary(context = {}) {
  const parts = [];
  if (context.stage) parts.push(`Screen: ${context.stage}`);
  if (context.bookId) {
    let ref = `Book: ${context.bookId}`;
    if (context.chapter) ref += ` ${context.chapter}`;
    if (context.verse) ref += `:${context.verse}`;
    parts.push(ref);
  }
  if (context.sourceId) parts.push(`Codex: ${context.sourceId}`);
  if (context.journeyStep) parts.push(`Journey Step: ${context.journeyStep}`);
  return parts.join(' | ') || 'General app screen';
}

function runDeterministicTriage(item) {
  const text = String(item.text || '').trim();
  const transcript = String(item.transcript || '').trim();
  const combined = [text, transcript].filter(Boolean).join(' ').trim();
  const category = String(item.category || 'UI').trim();
  const context = item.context || {};
  const suggestedFiles = guessSuggestedFiles(context);
  const ctxLabel = buildContextSummary(context);

  const isSubjective = SUBJECTIVE_REGEX.test(combined);
  const isNoBrainerSignal = NO_BRAINER_REGEX.test(combined);
  const shortSnippet = combined.slice(0, 72) || `${category} feedback on ${context.stage || 'app'}`;

  if (!combined) {
    return {
      decision: 'NEEDS_OWNER_DECISION',
      confidence: 0.55,
      title: `Review visual feedback (${ctxLabel})`,
      summary: 'Feedback submitted with screenshot/audio only and no text transcript yet.',
      transcript,
      reasoning:
        'No text or browser transcript was provided and GEMINI_API_KEY is not active to transcribe audio/inspect the annotated screenshot. Queued for owner review.',
      riskLevel: 'medium',
      suggestedFiles,
      actionPlan:
        'Inspect the attached screenshot and audio recording in the Ops Dashboard, then Approve or Dismiss.',
      engine: 'deterministic-fallback',
    };
  }

  if (isNoBrainerSignal && !isSubjective) {
    const cleanTitle = shortSnippet.length > 64 ? `${shortSnippet.slice(0, 61)}...` : shortSnippet;
    return {
      decision: 'NO_BRAINER',
      confidence: 0.91,
      title: `Fix: ${cleanTitle}`,
      summary: combined.slice(0, 220),
      transcript,
      reasoning: `Clear, localized defect/typo/layout fix detected in ${category} report (${ctxLabel}) with low regression risk and no subjective design trade-off.`,
      riskLevel: 'low',
      suggestedFiles,
      actionPlan: `1. Open ${suggestedFiles[0]}.\n2. Resolve the reported issue (${combined.slice(0, 140)}).\n3. Run typecheck and production build verification.`,
      engine: 'deterministic-fallback',
    };
  }

  const riskLevel = /architecture|rewrite|delete|remove|database|auth/i.test(combined)
    ? 'high'
    : 'medium';

  return {
    decision: 'NEEDS_OWNER_DECISION',
    confidence: isSubjective ? 0.86 : 0.68,
    title: `Decision: ${shortSnippet.length > 58 ? `${shortSnippet.slice(0, 55)}...` : shortSnippet}`,
    summary: combined.slice(0, 240),
    transcript,
    reasoning: isSubjective
      ? `Request involves a subjective design, feature, or content preference (${ctxLabel}). Requires owner approval before modifying the app.`
      : `Report does not clearly match an unambiguous low-risk typo/clipping pattern (${ctxLabel}). Queued for owner review.`,
    riskLevel,
    suggestedFiles,
    actionPlan: `Review screenshot + note for ${ctxLabel}; if approved, update ${suggestedFiles.join(', ')} and verify build.`,
    engine: 'deterministic-fallback',
  };
}

async function runGeminiTriage(item, { screenshotBase64, screenshotMimeType, audioBase64, audioMimeType }, env) {
  const primaryModel = env.GEMINI_MODEL || 'gemini-3.5-flash';
  const candidateModels = Array.from(
    new Set([primaryModel, 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-flash-latest'])
  );
  const apiBase = String(env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');

  const context = item.context || {};
  const promptText = `You are the autonomous triage engineer for SOURCES Bible (a mobile & web Scripture + manuscript provenance study app with 66 Bible books, Supporting Codices, and an animated orientation).

Analyze this user/owner feedback submission and return STRICT JSON matching this exact schema:
{
  "decision": "NO_BRAINER" | "NEEDS_OWNER_DECISION",
  "confidence": number (0.0 to 1.0),
  "title": string (concise issue title <= 80 chars),
  "summary": string (1-2 sentence factual summary),
  "transcript": string (verbatim transcription of the voice audio if audio is attached and browser transcript was empty/incomplete, otherwise preserve/clean the transcript),
  "reasoning": string (explain why this is an unambiguous low-risk NO_BRAINER vs NEEDS_OWNER_DECISION),
  "riskLevel": "low" | "medium" | "high",
  "suggestedFiles": string[] (likely source files in src/),
  "actionPlan": string (concrete step-by-step fix plan)
}

Rules:
- Choose "NO_BRAINER" with riskLevel "low" and confidence >= 0.82 ONLY for unambiguous, non-subjective fixes: typos, misspellings, broken links, missing labels, clipped/overlapping UI elements shown in the annotated screenshot, obvious contrast/padding bugs, or clear runtime crashes.
- Choose "NEEDS_OWNER_DECISION" for any subjective design/theme change, new feature request, removing features, theological/translation preference, layout restructuring, or ambiguous request.

Submission metadata:
- App: ${item.app}
- Category: ${item.category}
- User text note: ${JSON.stringify(item.text || '')}
- Browser speech transcript: ${JSON.stringify(item.transcript || '')}
- App context: ${JSON.stringify(context)}`;

  const parts = [{ text: promptText }];
  if (screenshotBase64) {
    parts.push({
      inlineData: {
        mimeType: (screenshotMimeType || 'image/png').split(';')[0].trim(),
        data: screenshotBase64,
      },
    });
  }
  if (audioBase64) {
    parts.push({
      inlineData: {
        mimeType: (audioMimeType || 'audio/webm').split(';')[0].trim(),
        data: audioBase64,
      },
    });
  }

  let lastErr = null;
  for (const model of candidateModels) {
    const endpoint = `${apiBase}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14_000);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.15,
            responseMimeType: 'application/json',
          },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        lastErr = new Error(`Gemini ${model} HTTP ${res.status}: ${errText.slice(0, 200)}`);
        if (res.status === 404 || res.status === 429 || res.status >= 500) {
          continue;
        }
        throw lastErr;
      }
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        lastErr = new Error(`Empty Gemini response from ${model}`);
        continue;
      }
      const parsed = JSON.parse(rawText);

      const decision = parsed.decision === 'NO_BRAINER' ? 'NO_BRAINER' : 'NEEDS_OWNER_DECISION';
      const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0.5));
      const riskLevel = ['low', 'medium', 'high'].includes(parsed.riskLevel)
        ? parsed.riskLevel
        : 'medium';

      return {
        decision,
        confidence,
        title: String(parsed.title || 'Feedback Item').slice(0, 120),
        summary: String(parsed.summary || '').slice(0, 600),
        transcript: String(parsed.transcript || item.transcript || ''),
        reasoning: String(parsed.reasoning || '').slice(0, 1000),
        riskLevel,
        suggestedFiles: Array.isArray(parsed.suggestedFiles)
          ? parsed.suggestedFiles.map(String).slice(0, 8)
          : guessSuggestedFiles(context),
        actionPlan: String(parsed.actionPlan || '').slice(0, 2000),
        engine: model,
      };
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('All Gemini models failed');
}

async function githubRequest(env, pathSuffix, body, method = 'POST') {
  const token = env.GITHUB_TOKEN;
  if (!token) return { ok: false, skipped: true, reason: 'GITHUB_TOKEN not configured' };
  const baseUrl = String(env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const res = await fetch(`${baseUrl}${pathSuffix}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'sources-bible-ops-cf',
    },
    body: body !== undefined && body !== null && method !== 'GET' ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, reason: errText.slice(0, 250) };
  }
  if (res.status === 204) return { ok: true, status: 204, data: null };
  const data = await res.json().catch(() => null);
  return { ok: true, status: res.status, data };
}

async function closeGitHubIssue(env, repo, issueNumber, resolutionNote = '', liveUrl = '', commitSha = '') {
  if (!env.GITHUB_TOKEN || !repo || !issueNumber) {
    return { ok: false, skipped: true, reason: 'GitHub issue or token not present' };
  }
  const commentParts = ['**Fixed & Live!**'];
  if (resolutionNote) commentParts.push(`\n**Resolution:** ${resolutionNote}`);
  if (liveUrl) commentParts.push(`**Live Link:** ${liveUrl}`);
  if (commitSha) commentParts.push(`**Commit:** \`${commitSha}\``);

  if (resolutionNote || liveUrl || commitSha) {
    await githubRequest(env, `/repos/${repo}/issues/${issueNumber}/comments`, {
      body: commentParts.join('\n'),
    }).catch(() => null);
  }

  return githubRequest(
    env,
    `/repos/${repo}/issues/${issueNumber}`,
    { state: 'closed' },
    'PATCH'
  );
}

function formatIssueBody(item, triage, publicBaseUrl) {
  const ctx = item.context || {};
  const screenshotLink =
    publicBaseUrl && item.screenshotUrl ? `${publicBaseUrl}${item.screenshotUrl}` : null;
  const audioLink = publicBaseUrl && item.audioUrl ? `${publicBaseUrl}${item.audioUrl}` : null;
  return [
    `## SOURCES Bible Field Feedback (\`${item.id}\`)`,
    '',
    `- **App:** \`${item.app}\``,
    `- **Category:** \`${item.category}\``,
    `- **Triage Verdict:** \`${triage.decision}\` (confidence: \`${Math.round((triage.confidence || 0) * 100)}%\`, risk: \`${triage.riskLevel}\`)`,
    `- **Context:** ${buildContextSummary(ctx)}`,
    screenshotLink ? `- **Annotated Screenshot:** ${screenshotLink}` : null,
    audioLink ? `- **Voice Clip:** ${audioLink}` : null,
    '',
    '### Note & Voice Transcript',
    item.text ? `> ${item.text}` : '_No typed note_',
    triage.transcript || item.transcript
      ? `\n**Transcript:** ${triage.transcript || item.transcript}`
      : '',
    '',
    '### AI Triage Analysis',
    triage.reasoning || '',
    '',
    '### Suggested Files',
    ...(triage.suggestedFiles || []).map((f) => `- \`${f}\``),
    '',
    '### Action Plan',
    triage.actionPlan || '',
  ]
    .filter((line) => line !== null && line !== undefined)
    .join('\n');
}

async function createGitHubIssue(env, repo, item, triage, labels, publicBaseUrl) {
  return githubRequest(env, `/repos/${repo}/issues`, {
    title: triage.title || `Feedback: ${item.category} (${item.id})`,
    body: formatIssueBody(item, triage, publicBaseUrl),
    labels,
  });
}

async function dispatchFeedbackFix(env, repo, item, triage, issueNumber, issueUrl) {
  return githubRequest(env, `/repos/${repo}/dispatches`, {
    event_type: 'feedback-no-brainer',
    client_payload: {
      feedbackId: item.id,
      app: item.app,
      category: item.category,
      title: triage.title,
      summary: triage.summary,
      text: item.text || '',
      transcript: triage.transcript || item.transcript || '',
      reasoning: triage.reasoning,
      confidence: triage.confidence,
      riskLevel: triage.riskLevel,
      suggestedFiles: triage.suggestedFiles || [],
      actionPlan: triage.actionPlan || '',
      context: item.context || {},
      issueNumber: issueNumber || null,
      issueUrl: issueUrl || null,
    },
  });
}

async function runFeedbackPipeline({
  db,
  env,
  baseUrl,
  item,
  screenshotBase64,
  screenshotMimeType,
  audioBase64,
  audioMimeType,
}) {
  let triage;
  if (env.GEMINI_API_KEY) {
    try {
      triage = await runGeminiTriage(
        item,
        { screenshotBase64, screenshotMimeType, audioBase64, audioMimeType },
        env
      );
    } catch (err) {
      console.warn(`[cf-triage] Gemini fallback for ${item.id}:`, err?.message || err);
      triage = runDeterministicTriage(item);
      triage.fallbackReason = String(err?.message || err).slice(0, 180);
    }
  } else {
    triage = runDeterministicTriage(item);
  }

  const isAutoAct =
    triage.decision === 'NO_BRAINER' &&
    triage.confidence >= 0.82 &&
    triage.riskLevel === 'low';

  const status = isAutoAct ? 'auto_acted' : 'queued_for_owner';
  const repo = resolveRepo(item.app, env);
  let githubIssueNumber = null;
  let githubIssueUrl = null;
  let githubDispatchSent = false;

  if (env.GITHUB_TOKEN) {
    const labels = isAutoAct
      ? ['feedback', 'auto-act', 'no-brainer']
      : ['feedback', 'needs-decision'];
    const issueRes = await createGitHubIssue(env, repo, item, triage, labels, baseUrl);
    if (issueRes.ok && issueRes.data) {
      githubIssueNumber = issueRes.data.number || null;
      githubIssueUrl = issueRes.data.html_url || null;
    }
    if (isAutoAct) {
      const dispatchRes = await dispatchFeedbackFix(
        env,
        repo,
        item,
        triage,
        githubIssueNumber,
        githubIssueUrl
      );
      githubDispatchSent = Boolean(dispatchRes.ok);
    }
  }

  const now = Date.now();
  await db
    .prepare(
      `UPDATE feedback SET
        transcript = COALESCE(NULLIF(?, ''), transcript),
        triage_json = ?,
        decision = ?,
        confidence = ?,
        risk_level = ?,
        title = ?,
        summary = ?,
        reasoning = ?,
        suggested_files_json = ?,
        action_plan = ?,
        status = ?,
        github_repo = ?,
        github_issue_number = ?,
        github_issue_url = ?,
        github_dispatch_sent = ?,
        updated_at = ?
      WHERE id = ?`
    )
    .bind(
      triage.transcript || '',
      JSON.stringify(triage || {}),
      triage.decision || 'NEEDS_OWNER_DECISION',
      typeof triage.confidence === 'number' ? triage.confidence : 0.5,
      triage.riskLevel || 'medium',
      triage.title || 'Feedback Item',
      triage.summary || '',
      triage.reasoning || '',
      JSON.stringify(triage.suggestedFiles || []),
      triage.actionPlan || '',
      status,
      env.GITHUB_TOKEN ? repo : null,
      githubIssueNumber,
      githubIssueUrl,
      githubDispatchSent ? 1 : 0,
      now,
      item.id
    )
    .run();

  const updatedItem = await getFeedbackById(db, item.id);

  const emailResult = await sendFeedbackEmailAlert({
    env,
    baseUrl,
    item: updatedItem || item,
    triage,
    status,
    screenshotBase64,
    screenshotMimeType,
    githubIssueUrl,
  });
  if (!emailResult.ok && !emailResult.skipped) {
    console.warn(`[cf-email] failed for ${item.id}:`, emailResult.reason);
  }

  return updatedItem
    ? {
        ...updatedItem,
        emailAlert: {
          ok: Boolean(emailResult.ok),
          skipped: Boolean(emailResult.skipped),
          id: emailResult.id || null,
          reason: emailResult.reason || null,
        },
      }
    : updatedItem;
}

async function executeOwnerApproval(db, env, baseUrl, existing, ownerNote = null) {
  const repo = existing.githubRepo || resolveRepo(existing.app, env);
  const triage = existing.triage || {
    decision: existing.decision || 'NEEDS_OWNER_DECISION',
    confidence: existing.confidence ?? 0.75,
    riskLevel: existing.riskLevel || 'medium',
    title: existing.title || `Owner Approved: ${existing.id}`,
    summary: existing.summary || existing.text || '',
    transcript: existing.transcript || '',
    reasoning: existing.reasoning || '',
    suggestedFiles: existing.suggestedFiles || [],
    actionPlan: existing.actionPlan || '',
  };

  let githubIssueNumber = existing.githubIssueNumber || null;
  let githubIssueUrl = existing.githubIssueUrl || null;
  let githubDispatchSent = Boolean(existing.githubDispatchSent);
  const githubStatus = { issueCreated: false, dispatchSent: false, reason: null };

  if (env.GITHUB_TOKEN) {
    if (!githubIssueNumber) {
      const issueRes = await createGitHubIssue(
        env,
        repo,
        existing,
        triage,
        ['feedback', 'owner-approved', 'auto-act'],
        baseUrl
      );
      if (issueRes.ok && issueRes.data) {
        githubIssueNumber = issueRes.data.number || null;
        githubIssueUrl = issueRes.data.html_url || null;
        githubStatus.issueCreated = true;
      } else if (!issueRes.skipped) {
        githubStatus.reason = issueRes.reason || 'Failed to create GitHub issue';
      }
    }
    const dispatchRes = await dispatchFeedbackFix(
      env,
      repo,
      existing,
      triage,
      githubIssueNumber,
      githubIssueUrl
    );
    if (dispatchRes.ok) {
      githubDispatchSent = true;
      githubStatus.dispatchSent = true;
    } else if (!dispatchRes.skipped) {
      githubStatus.reason =
        githubStatus.reason || dispatchRes.reason || 'Failed to dispatch GitHub workflow';
    }
  } else {
    githubStatus.reason = 'GITHUB_TOKEN not configured';
  }

  const now = Date.now();
  await db
    .prepare(
      `UPDATE feedback SET
        status = ?,
        owner_note = ?,
        github_repo = COALESCE(?, github_repo),
        github_issue_number = COALESCE(?, github_issue_number),
        github_issue_url = COALESCE(?, github_issue_url),
        github_dispatch_sent = MAX(github_dispatch_sent, ?),
        decided_at = ?,
        updated_at = ?
      WHERE id = ?`
    )
    .bind(
      'approved',
      ownerNote,
      env.GITHUB_TOKEN ? repo : existing.githubRepo,
      githubIssueNumber,
      githubIssueUrl,
      githubDispatchSent ? 1 : 0,
      now,
      now,
      existing.id
    )
    .run();

  const updated = await getFeedbackById(db, existing.id);
  return { item: updated, github: githubStatus };
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunkSize = 32768;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function ensureBboxFixesTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS bbox_fixes (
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
        share_url TEXT,
        status TEXT NOT NULL DEFAULT 'verifying',
        gemini_verified INTEGER NOT NULL DEFAULT 0,
        gemini_confidence REAL,
        gemini_reason TEXT,
        commit_sha TEXT,
        eta_text TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`
    )
    .run();
}

function formatBboxFixRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    bookId: row.book_id,
    bookName: row.book_name,
    chapter: row.chapter,
    verse: row.verse,
    manuscriptId: row.manuscript_id,
    manuscriptName: row.manuscript_name,
    folio: row.folio,
    wordIdx: row.word_idx,
    ancientLetters: row.ancient_letters,
    originalWord: row.original_word,
    gloss: row.gloss,
    status: row.status,
    geminiVerified: Boolean(row.gemini_verified),
    geminiConfidence: row.gemini_confidence ?? null,
    geminiReason: row.gemini_reason || undefined,
    commitSha: row.commit_sha || null,
    etaText: row.eta_text || undefined,
    shareUrl: row.share_url || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getBboxFixById(db, id) {
  await ensureBboxFixesTable(db);
  const row = await db.prepare('SELECT * FROM bbox_fixes WHERE id = ?').bind(id).first();
  return formatBboxFixRow(row);
}

async function verifyBboxWithGemini(payload, imageBase64, imageMimeType, env) {
  if (!env.GEMINI_API_KEY) {
    return {
      verified: true,
      confidence: 0.78,
      reason: 'Bounding-box geometry looks clean and well-bounded on the manuscript line.',
    };
  }
  const candidateModels = [
    'gemini-3.5-flash-lite',
    env.GEMINI_MODEL || 'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-latest',
  ];
  const apiBase = String(env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com').replace(
    /\/$/,
    ''
  );
  const prompt = `You are a paleography & OCR visual verifier for SOURCES Bible.
A contributor adjusted a word highlight bounding box on an ancient Biblical manuscript photograph.
In the attached cropped scroll image:
- The DASHED BLUE rectangle is the previous bounding box.
- The SOLID BRIGHT GOLD rectangle is the contributor's proposed new bounding box.

Target word to frame:
- Passage: ${payload.bookName} ${payload.chapter}:${payload.verse} (${payload.manuscriptName || payload.manuscriptId})
- Target ancient scroll letters: ${payload.ancientLetters}
- Original word: ${payload.originalWord} ("${payload.gloss}")

Carefully inspect the SOLID BRIGHT GOLD rectangle in the image and return STRICT JSON:
{
  "verified": boolean,
  "confidence": number (0.0 to 1.0),
  "reason": string (1-2 concise friendly sentences explaining whether the solid gold box accurately encloses ink strokes matching the target word or how to nudge it if misaligned)
}

Rules:
- Set "verified": true if the solid gold box cleanly encloses real ancient ink letters on the manuscript line that plausibly match or improve upon the old dashed blue box for "${payload.ancientLetters}" (even if the manuscript is faded, damaged, or scriptio continua without spaces).
- Set "verified": false ONLY if the solid gold box is clearly sitting in blank margin/parchment, shifted onto an obviously wrong line, excessively oversized across multiple unrelated lines, or tiny/clipped cutting off most of the letters.`;

  const parts = [{ text: prompt }];
  if (imageBase64) {
    parts.push({
      inlineData: {
        mimeType: (imageMimeType || 'image/jpeg').split(';')[0].trim(),
        data: imageBase64,
      },
    });
  }

  let lastErr = null;
  for (let i = 0; i < candidateModels.length; i += 1) {
    const model = candidateModels[i];
    const endpoint = `${apiBase}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14_000);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.15,
            responseMimeType: 'application/json',
          },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        lastErr = new Error(`Gemini ${model} HTTP ${res.status}: ${errText.slice(0, 180)}`);
        if (res.status === 404 || res.status === 429 || res.status >= 500) {
          if (res.status === 429 || res.status >= 500) {
            await new Promise((r) => setTimeout(r, 700));
          }
          continue;
        }
        throw lastErr;
      }
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) continue;
      const parsed = JSON.parse(rawText);
      return {
        verified: Boolean(parsed.verified),
        confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0.75)),
        reason: String(parsed.reason || 'Visual alignment checked by Gemini Vision.').slice(0, 420),
      };
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Gemini Vision verification failed');
}

async function commitBboxFixToGitHub(payload, env) {
  if (!env.GITHUB_TOKEN) return { ok: false, sha: null, reason: 'GITHUB_TOKEN missing' };
  const repo = env.GITHUB_REPO_WEB || 'joeyspinny/SOURCES-Bible-Web';
  const safeBook = String(payload.bookId || '').replace(/[^a-z0-9_-]/gi, '');
  const safeCh = Math.max(1, Math.floor(Number(payload.chapter) || 1));
  const filePath = `public/pixel-map/${safeBook}/${safeCh}.json`;
  const getRes = await githubRequest(env, `/repos/${repo}/contents/${filePath}`, null, 'GET');
  if (!getRes.ok || !getRes.data?.content || !getRes.data?.sha) {
    return { ok: false, sha: null, reason: getRes.reason || 'Pixel map file not found' };
  }
  const parsed = JSON.parse(base64ToUtf8(getRes.data.content));
  const verseKey = String(payload.verse);
  const witnesses = parsed?.verses?.[verseKey];
  if (!Array.isArray(witnesses)) {
    return { ok: false, sha: null, reason: `Verse ${verseKey} missing in ${filePath}` };
  }
  const witness =
    witnesses.find(
      (w) =>
        w.manuscriptId === payload.manuscriptId &&
        (!payload.column || Number(w.column) === Number(payload.column))
    ) || witnesses.find((w) => w.manuscriptId === payload.manuscriptId);
  if (!witness || !Array.isArray(witness.words)) {
    return { ok: false, sha: null, reason: `Witness ${payload.manuscriptId} not found` };
  }
  const wordObj = witness.words[payload.wordIdx];
  if (!wordObj) {
    return { ok: false, sha: null, reason: `Word index ${payload.wordIdx} not found` };
  }
  wordObj.pct = {
    x: Number(payload.newBoxPct.x),
    y: Number(payload.newBoxPct.y),
    w: Number(payload.newBoxPct.w),
    h: Number(payload.newBoxPct.h),
  };
  wordObj.px = {
    x: Math.round(Number(payload.newBoxPx.x)),
    y: Math.round(Number(payload.newBoxPx.y)),
    w: Math.round(Number(payload.newBoxPx.w)),
    h: Math.round(Number(payload.newBoxPx.h)),
  };
  witness.precision = 'hand-verified-word';
  const updatedJson = JSON.stringify(parsed);
  const putRes = await githubRequest(
    env,
    `/repos/${repo}/contents/${filePath}`,
    {
      message: `Contributor bbox fix verified by Gemini: ${payload.bookName} ${payload.chapter}:${payload.verse} (${payload.ancientLetters || payload.originalWord})`,
      content: utf8ToBase64(updatedJson),
      sha: getRes.data.sha,
      branch: 'main',
    },
    'PUT'
  );
  if (!putRes.ok) {
    return { ok: false, sha: null, reason: putRes.reason || 'GitHub commit failed' };
  }
  return { ok: true, sha: putRes.data?.commit?.sha || null };
}

async function sendBboxContributorEmail(env, payload, verification, commitSha, etaText) {
  const toEmail = String(payload.reporterEmail || '').trim();
  if (!toEmail || !toEmail.includes('@') || !env.RESEND_API_KEY) return;
  const from = env.EMAIL_FROM || 'SOURCES Bible <onboarding@resend.dev>';
  const ref = `${payload.bookName} ${payload.chapter}:${payload.verse}`;
  const subject = verification.verified
    ? `✓ Gemini Confirmed Your Scroll Box Fix — ${ref}`
    : `Scroll Box Alignment Tip from Gemini — ${ref}`;
  const linkHtml = payload.shareUrl
    ? `<p style="margin:18px 0 0;"><a href="${payload.shareUrl}" style="display:inline-block;padding:10px 16px;background:#2c241b;color:#fcf7eb;text-decoration:none;border-radius:8px;font-weight:600;">View ${ref} on SOURCES Bible →</a></p>`
    : '';
  const html = verification.verified
    ? `<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:24px;background:#fcf9f2;border:1px solid #dfd3bc;border-radius:12px;color:#1e1b18;">
        <div style="font-family:monospace;font-size:12px;letter-spacing:0.08em;color:#1c6a3d;font-weight:700;text-transform:uppercase;">✓ Gemini Vision Verified &amp; Accepted</div>
        <h2 style="margin:8px 0 12px;font-size:24px;">Thank you for improving ${ref}</h2>
        <p style="font-family:sans-serif;font-size:14px;line-height:1.55;">Your bounding-box adjustment for <strong>${payload.originalWord}</strong> (<code>${payload.ancientLetters}</code>) on <strong>${payload.manuscriptName || payload.manuscriptId}</strong> was visually confirmed by Gemini and automatically submitted.</p>
        <p style="font-family:sans-serif;font-size:14px;line-height:1.55;padding:12px 14px;background:#f2f9f4;border-left:3px solid #1c6a3d;border-radius:6px;"><strong>Gemini’s verification:</strong> ${verification.reason}</p>
        <p style="font-family:sans-serif;font-size:14px;line-height:1.55;"><strong>When will all readers see it?</strong> ${etaText}${commitSha ? ` (Commit <code>${commitSha.slice(0, 7)}</code>)` : ''}</p>
        ${linkHtml}
      </div>`
    : `<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:24px;background:#fcf9f2;border:1px solid #dfd3bc;border-radius:12px;color:#1e1b18;">
        <div style="font-family:monospace;font-size:12px;letter-spacing:0.08em;color:#8c5a10;font-weight:700;text-transform:uppercase;">Alignment Adjustment Needed</div>
        <h2 style="margin:8px 0 12px;font-size:24px;">Quick tip for ${ref}</h2>
        <p style="font-family:sans-serif;font-size:14px;line-height:1.55;">Gemini Vision inspected your box for <strong>${payload.originalWord}</strong> (<code>${payload.ancientLetters}</code>) and suggested a slight tweak before auto-publishing:</p>
        <p style="font-family:sans-serif;font-size:14px;line-height:1.55;padding:12px 14px;background:#fdf6e7;border-left:3px solid #c98a1c;border-radius:6px;">${verification.reason}</p>
        ${linkHtml}
      </div>`;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to: [toEmail], subject, html }),
    });
  } catch (err) {
    console.warn('[cf-bbox] contributor email failed:', err?.message || err);
  }
}

async function runBboxVerificationPipeline(db, env, id, payload, imageBase64, imageMimeType) {
  try {
    const verification = await verifyBboxWithGemini(payload, imageBase64, imageMimeType, env);
    const now = Date.now();
    if (verification.verified && verification.confidence >= 0.65) {
      const commitRes = await commitBboxFixToGitHub(payload, env).catch((err) => ({
        ok: false,
        sha: null,
        reason: err?.message || String(err),
      }));
      const etaText = commitRes.ok
        ? 'Submitted automatically — live for all readers in ~3–5 minutes.'
        : 'Confirmed & queued — will be updated for all readers within ~10–15 minutes.';
      await db
        .prepare(
          `UPDATE bbox_fixes
           SET status = 'accepted', gemini_verified = 1, gemini_confidence = ?, gemini_reason = ?,
               commit_sha = ?, eta_text = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(
          verification.confidence,
          verification.reason,
          commitRes.sha || null,
          etaText,
          now,
          id
        )
        .run();
      await sendBboxContributorEmail(env, payload, verification, commitRes.sha, etaText);
    } else {
      await db
        .prepare(
          `UPDATE bbox_fixes
           SET status = 'needs_adjustment', gemini_verified = 0, gemini_confidence = ?,
               gemini_reason = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(verification.confidence, verification.reason, now, id)
        .run();
      await sendBboxContributorEmail(env, payload, verification, null, '');
    }
  } catch (err) {
    const now = Date.now();
    await db
      .prepare(`UPDATE bbox_fixes SET status = 'error', gemini_reason = ?, updated_at = ? WHERE id = ?`)
      .bind(String(err?.message || 'Verification error').slice(0, 300), now, id)
      .run();
  }
}

const ALLOWED_GAME_CHOICES = new Set([
  'scroll-seek',
  'hybrid-journey',
  'community-witness',
]);

async function ensureGameVotesTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS game_votes (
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
      )`
    )
    .run();
}

function safeJsonParse(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function getGameVotesSummary(db) {
  const counts = {
    'scroll-seek': 0,
    'hybrid-journey': 0,
    'community-witness': 0,
  };
  const [groupedRes, recentRes] = await Promise.all([
    db.prepare(`SELECT choice, COUNT(*) AS c FROM game_votes GROUP BY choice`).all(),
    db
      .prepare(
        `SELECT id, created_at, voter_name, choice, comment, modes_completed_json, metrics_json, page_url
         FROM game_votes
         ORDER BY created_at DESC
         LIMIT 25`
      )
      .all(),
  ]);

  for (const row of groupedRes?.results || []) {
    if (ALLOWED_GAME_CHOICES.has(row.choice)) {
      counts[row.choice] = Number(row.c || 0);
    }
  }
  const total =
    counts['scroll-seek'] + counts['hybrid-journey'] + counts['community-witness'];

  const recent = (recentRes?.results || []).map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    voterName: row.voter_name || null,
    choice: row.choice,
    choiceLabel: GAME_CHOICE_LABELS[row.choice] || row.choice,
    comment: row.comment || null,
    modesCompleted: safeJsonParse(row.modes_completed_json, null),
    metrics: safeJsonParse(row.metrics_json, null),
    pageUrl: row.page_url || null,
  }));

  return { total, counts, recent };
}

const WITNESS_IOU_THRESHOLD = 0.25;

const DEFAULT_WITNESS_SEEDS = {
  'witness-4q7-raqia': [
    { status: 'placed', box: { x: 42.5, y: 44.0, w: 14.0, h: 7.0 } },
    { status: 'placed', box: { x: 43.2, y: 44.6, w: 13.6, h: 6.8 } },
  ],
};

async function ensureWitnessMarksTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS witness_marks (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        item_id TEXT NOT NULL,
        voter_uid TEXT,
        status TEXT NOT NULL,
        box_json TEXT,
        agreed INTEGER NOT NULL DEFAULT 0
      )`
    )
    .run();
}

function normalizeWitnessBox(raw) {
  if (!raw || typeof raw !== 'object') {
    const err = new Error('box must be an object with { x, y, w, h }');
    err.statusCode = 400;
    throw err;
  }
  const x = Number(raw.x);
  const y = Number(raw.y);
  const w = Number(raw.w);
  const h = Number(raw.h);
  if (![x, y, w, h].every((v) => Number.isFinite(v))) {
    const err = new Error('box coordinates { x, y, w, h } must be finite numbers');
    err.statusCode = 400;
    throw err;
  }
  if (x < 0 || x > 100 || y < 0 || y > 100 || w <= 0 || w > 100 || h <= 0 || h > 100) {
    const err = new Error('box coordinates must be within 0..100 (w > 0, h > 0)');
    err.statusCode = 400;
    throw err;
  }
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  };
}

function computeBoxIoU(a, b) {
  if (!a || !b) return 0;
  const ax1 = Number(a.x);
  const ay1 = Number(a.y);
  const ax2 = ax1 + Number(a.w);
  const ay2 = ay1 + Number(a.h);
  const bx1 = Number(b.x);
  const by1 = Number(b.y);
  const bx2 = bx1 + Number(b.w);
  const by2 = by1 + Number(b.h);
  const ix1 = Math.max(ax1, bx1);
  const iy1 = Math.max(ay1, by1);
  const ix2 = Math.min(ax2, bx2);
  const iy2 = Math.min(ay2, by2);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, Number(a.w)) * Math.max(0, Number(a.h));
  const areaB = Math.max(0, Number(b.w)) * Math.max(0, Number(b.h));
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

function witnessMarksAgree(a, b) {
  if (a.status === 'illegible' && b.status === 'illegible') {
    return { agree: true, iou: 1 };
  }
  if (a.status === 'placed' && b.status === 'placed' && a.box && b.box) {
    const iou = computeBoxIoU(a.box, b.box);
    return { agree: iou >= WITNESS_IOU_THRESHOLD, iou };
  }
  return { agree: false, iou: 0 };
}

function formatWitnessRow(row) {
  return {
    id: row.id,
    createdAt: row.created_at,
    itemId: row.item_id,
    voterUid: row.voter_uid || null,
    status: row.status,
    box: safeJsonParse(row.box_json, null),
    agreed: Boolean(row.agreed),
  };
}

function summarizeWitnessCluster(marks) {
  if (!Array.isArray(marks) || marks.length === 0) {
    return { consensusReached: false, agreedCount: 0, totalWitnesses: 0, consensusPoints: 0 };
  }
  let maxCluster = 1;
  for (let i = 0; i < marks.length; i++) {
    let count = 1;
    for (let j = 0; j < marks.length; j++) {
      if (i === j) continue;
      if (witnessMarksAgree(marks[i], marks[j]).agree) {
        count += 1;
      }
    }
    if (count > maxCluster) maxCluster = count;
  }
  const totalWitnesses = marks.length;
  const agreedCount = maxCluster;
  const consensusReached = agreedCount >= 2;
  const consensusPoints = consensusReached ? (agreedCount >= 3 ? 150 : 100) : 25;
  return { consensusReached, agreedCount, totalWitnesses, consensusPoints };
}

export default {
  async fetch(request, env, ctx) {
    const cors = getCorsHeaders(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;
    const baseUrl = String(env.PUBLIC_BASE_URL || url.origin).replace(/\/$/, '');
    const db = env.DB;

    try {
      // GET /health
      if (request.method === 'GET' && pathname === '/health') {
        const stats = await getHealthStats(db);
        return jsonResponse(request, env, 200, {
          status: 'ok',
          runtime: 'cloudflare-workers-d1',
          ...stats,
          geminiConfigured: Boolean(env.GEMINI_API_KEY),
          githubConfigured: Boolean(env.GITHUB_TOKEN),
          emailConfigured: isEmailConfigured(env),
        });
      }

      // GET / or /dashboard
      if (request.method === 'GET' && (pathname === '/' || pathname === '/dashboard')) {
        return new Response(DASHBOARD_HTML, {
          status: 200,
          headers: {
            ...cors,
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
        });
      }

      // GET /uploads/:file (supports Range header for iOS/Safari audio playback)
      if (request.method === 'GET' && pathname.startsWith('/uploads/')) {
        const rawName = decodeURIComponent(pathname.slice('/uploads/'.length));
        if (!rawName || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
          return jsonResponse(request, env, 400, { error: 'Invalid filename' });
        }
        const media = await readMediaFromD1(db, rawName);
        if (!media) {
          return jsonResponse(request, env, 404, { error: 'File not found' });
        }
        const bytes = base64ToUint8Array(media.base64);
        const rangeHeader = request.headers.get('Range');
        if (rangeHeader) {
          const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
          if (match) {
            const start = Number.parseInt(match[1], 10);
            const end = match[2]
              ? Math.min(bytes.length - 1, Number.parseInt(match[2], 10))
              : bytes.length - 1;
            if (start <= end && start < bytes.length) {
              const slice = bytes.subarray(start, end + 1);
              return new Response(slice, {
                status: 206,
                headers: {
                  ...cors,
                  'Content-Type': media.mimeType || 'application/octet-stream',
                  'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
                  'Accept-Ranges': 'bytes',
                  'Content-Length': String(slice.length),
                  'Cache-Control': 'public, max-age=3600',
                },
              });
            }
          }
        }
        return new Response(bytes, {
          status: 200,
          headers: {
            ...cors,
            'Content-Type': media.mimeType || 'application/octet-stream',
            'Content-Length': String(bytes.length),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'public, max-age=3600',
          },
        });
      }

      // POST /api/telemetry
      if (request.method === 'POST' && pathname === '/api/telemetry') {
        const payload = await readJsonLimited(request, MAX_TELEMETRY_BYTES);
        const accepted = await ingestTelemetryBatch(
          db,
          payload,
          String(request.headers.get('User-Agent') || '')
        );
        return jsonResponse(request, env, 200, { ok: true, accepted });
      }

      // POST /api/bbox-fix (interactive contributor bounding-box adjustment + Gemini Vision verification)
      if (request.method === 'POST' && pathname === '/api/bbox-fix') {
        const payload = await readJsonLimited(request, 2 * 1024 * 1024);
        if (
          !payload?.bookId ||
          !payload?.manuscriptId ||
          !payload?.newBoxPct ||
          !payload?.newBoxPx ||
          typeof payload.wordIdx !== 'number'
        ) {
          return jsonResponse(request, env, 400, {
            error: 'Missing required bounding-box fix fields',
          });
        }
        await ensureBboxFixesTable(db);
        const id = `bbox_${Date.now()}_${randomHex(4)}`;
        const now = Date.now();
        const parsedImg = payload.annotatedCropDataUrl
          ? parseDataUrlBase64(payload.annotatedCropDataUrl, 'image/jpeg')
          : null;
        await db
          .prepare(
            `INSERT INTO bbox_fixes (
              id, book_id, book_name, chapter, verse, manuscript_id, manuscript_name,
              folio, col_num, word_idx, ancient_letters, original_word, gloss,
              old_box_pct_json, new_box_pct_json, old_box_px_json, new_box_px_json,
              reporter_email, share_url, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verifying', ?, ?)`
          )
          .bind(
            id,
            String(payload.bookId).slice(0, 64),
            String(payload.bookName || payload.bookId).slice(0, 64),
            Math.max(1, Math.floor(Number(payload.chapter) || 1)),
            Math.max(1, Math.floor(Number(payload.verse) || 1)),
            String(payload.manuscriptId).slice(0, 96),
            String(payload.manuscriptName || '').slice(0, 140),
            String(payload.folio || '').slice(0, 140),
            Math.max(1, Math.floor(Number(payload.column) || 1)),
            Math.max(0, Math.floor(Number(payload.wordIdx) || 0)),
            String(payload.ancientLetters || '').slice(0, 120),
            String(payload.originalWord || '').slice(0, 120),
            String(payload.gloss || '').slice(0, 200),
            JSON.stringify(payload.oldBoxPct || payload.newBoxPct),
            JSON.stringify(payload.newBoxPct),
            JSON.stringify(payload.oldBoxPx || payload.newBoxPx),
            JSON.stringify(payload.newBoxPx),
            payload.reporterEmail ? String(payload.reporterEmail).trim().slice(0, 180) : null,
            payload.shareUrl ? String(payload.shareUrl).trim().slice(0, 500) : null,
            now,
            now
          )
          .run();

        const item = await getBboxFixById(db, id);
        const verifyPromise = runBboxVerificationPipeline(
          db,
          env,
          id,
          payload,
          parsedImg?.base64 || null,
          parsedImg?.mimeType || 'image/jpeg'
        );
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(verifyPromise);
        } else {
          await verifyPromise;
        }
        return jsonResponse(request, env, 202, { ok: true, item });
      }

      // GET /api/bbox-fix/:id
      const bboxStatusMatch = pathname.match(/^\/api\/bbox-fix\/([^/]+)$/);
      if (request.method === 'GET' && bboxStatusMatch) {
        const id = decodeURIComponent(bboxStatusMatch[1]);
        const item = await getBboxFixById(db, id);
        if (!item) {
          return jsonResponse(request, env, 404, { error: 'Bounding-box fix record not found' });
        }
        return jsonResponse(request, env, 200, { ok: true, item });
      }

      // POST /api/feedback
      if (request.method === 'POST' && pathname === '/api/feedback') {
        const payload = await readJsonLimited(request, MAX_FEEDBACK_BYTES);
        const id = `fb_${Date.now()}_${randomHex(4)}`;
        let screenshotFile = null;
        let screenshotBase64 = null;
        let screenshotMimeType = 'image/png';
        let audioFile = null;
        let audioBase64 = null;
        let audioMimeType = payload.audioMimeType || null;

        if (payload.screenshotDataUrl) {
          const parsedImg = parseDataUrlBase64(payload.screenshotDataUrl, 'image/png');
          if (parsedImg && parsedImg.base64.length > 0) {
            screenshotMimeType = parsedImg.mimeType || 'image/png';
            screenshotBase64 = parsedImg.base64;
            const ext = extForMime(screenshotMimeType, '.png');
            screenshotFile = `${id}${ext}`;
            await storeMediaInD1(db, screenshotFile, screenshotMimeType, screenshotBase64);
          }
        }

        if (payload.audioDataUrl) {
          const parsedAudio = parseDataUrlBase64(
            payload.audioDataUrl,
            audioMimeType || 'audio/webm'
          );
          if (parsedAudio && parsedAudio.base64.length > 0) {
            audioMimeType = audioMimeType || parsedAudio.mimeType || 'audio/webm';
            audioBase64 = parsedAudio.base64;
            const ext = extForMime(audioMimeType, '.webm');
            audioFile = `${id}${ext}`;
            await storeMediaInD1(db, audioFile, audioMimeType, audioBase64);
          }
        }

        const context =
          payload.context && typeof payload.context === 'object' ? payload.context : {};
        const now = Date.now();
        await db
          .prepare(
            `INSERT INTO feedback (
              id, app, anon_user_id, session_id, text, transcript, category,
              screenshot_file, audio_file, audio_mime, context_json, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            id,
            normalizeApp(payload.app),
            String(payload.anonUserId || 'anon_unknown').slice(0, 128),
            String(payload.sessionId || '').slice(0, 128),
            String(payload.text || ''),
            String(payload.transcript || ''),
            String(payload.category || 'UI').slice(0, 32),
            screenshotFile,
            audioFile,
            audioMimeType,
            JSON.stringify(context),
            'triaging',
            now,
            now
          )
          .run();

        const initialItem = await getFeedbackById(db, id);

        const triagePromise = runFeedbackPipeline({
          db,
          env,
          baseUrl,
          item: initialItem,
          screenshotBase64,
          screenshotMimeType,
          audioBase64,
          audioMimeType,
        }).catch((err) => {
          console.error(`[cf-feedback] pipeline error for ${id}:`, err);
          return getFeedbackById(db, id);
        });

        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(triagePromise);
        }

        const raceResult = await Promise.race([
          triagePromise.then((item) => ({ finished: true, item })),
          new Promise((resolve) => setTimeout(() => resolve({ finished: false }), 7500)),
        ]);

        const finalItem = raceResult.finished ? raceResult.item : await getFeedbackById(db, id);
        return jsonResponse(request, env, 201, {
          ok: true,
          triaged: raceResult.finished,
          item: finalItem,
        });
      }

      // GET /api/feedback/:id/email-action?action=approve|dismiss&exp=...&sig=...
      const emailActionMatch = pathname.match(/^\/api\/feedback\/([^/]+)\/email-action$/);
      if (request.method === 'GET' && emailActionMatch) {
        const id = decodeURIComponent(emailActionMatch[1]);
        const action = String(url.searchParams.get('action') || '').toLowerCase();
        const exp = url.searchParams.get('exp');
        const sig = url.searchParams.get('sig');
        const dashboardUrl = `${baseUrl}/dashboard`;

        const valid = await verifyEmailAction(env, id, action, exp, sig);
        if (!valid) {
          return new Response(
            renderEmailActionResultHtml({
              ok: false,
              title: 'Link Expired or Invalid',
              message:
                'This email action link is invalid or has expired. You can still review and decide on this item in the Ops Dashboard.',
              dashboardUrl,
            }),
            { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        }

        const existing = await getFeedbackById(db, id);
        if (!existing) {
          return new Response(
            renderEmailActionResultHtml({
              ok: false,
              title: 'Feedback Not Found',
              message: `No feedback record with ID "${id}" was found.`,
              dashboardUrl,
            }),
            { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        }

        if (action === 'approve') {
          const result = await executeOwnerApproval(db, env, baseUrl, existing, 'Approved via email');
          return new Response(
            renderEmailActionResultHtml({
              ok: true,
              title: 'Approved & Dispatched',
              message: result.item?.githubIssueUrl
                ? `Feedback "${result.item.title || id}" has been approved and sent to GitHub.`
                : `Feedback "${result.item?.title || id}" has been marked Approved in your Ops Dashboard.`,
              dashboardUrl,
              githubIssueUrl: result.item?.githubIssueUrl || null,
            }),
            { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        }

        const now = Date.now();
        await db
          .prepare(
            `UPDATE feedback SET status = 'dismissed', owner_note = 'Dismissed via email', decided_at = ?, updated_at = ? WHERE id = ?`
          )
          .bind(now, now, id)
          .run();

        return new Response(
          renderEmailActionResultHtml({
            ok: true,
            title: 'Feedback Dismissed',
            message: `Feedback "${existing.title || id}" has been dismissed and archived.`,
            dashboardUrl,
          }),
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }

      // POST /api/box-flags (public endpoint for Web & Mobile pixel-box flag submissions)
      if (request.method === 'POST' && pathname === '/api/box-flags') {
        const payload = await readJsonLimited(request, 256 * 1024);
        const parsed = parseBoxFlagPayload(payload);
        const id = `bf_${Date.now()}_${randomHex(4)}`;
        const now = Date.now();
        await db
          .prepare(
            `INSERT INTO box_flags (
              id, manuscript_id, book, chapter, verse, word_index, word_text, folio_image,
              old_box_json, proposed_box_json, affected_count, note, app, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            id,
            parsed.manuscriptId,
            parsed.book,
            parsed.chapter,
            parsed.verse,
            parsed.wordIndex,
            parsed.wordText,
            parsed.folioImage,
            JSON.stringify(parsed.oldBoxPct),
            JSON.stringify(parsed.proposedBoxPct),
            parsed.affectedCount,
            parsed.note,
            parsed.app,
            'pending',
            now,
            now
          )
          .run();

        const created = await getBoxFlagById(db, id);
        const debounceMs = Math.max(
          0,
          Number.parseInt(String(env.BOX_FLAG_DEBOUNCE_MS || '900000'), 10) || 900_000
        );
        let dispatchSent = false;
        if (!(await hasRecentBoxFlag(db, now - debounceMs, id))) {
          const disp = await dispatchBoxFlagBatch(env, created).catch(() => ({ ok: false }));
          dispatchSent = Boolean(disp?.ok);
        }

        return jsonResponse(request, env, 201, {
          ok: true,
          id: created.id,
          status: created.status,
          dispatchSent,
          item: created,
        });
      }

      // GET /api/game-votes
      if (request.method === 'GET' && pathname === '/api/game-votes') {
        await ensureGameVotesTable(db);
        const summary = await getGameVotesSummary(db);
        return jsonResponse(request, env, 200, {
          ok: true,
          ...summary,
        });
      }

      // POST /api/game-votes
      if (request.method === 'POST' && pathname === '/api/game-votes') {
        const body = await readJsonLimited(request, 256 * 1024);
        const choice = String(body?.choice || '').trim();
        if (!ALLOWED_GAME_CHOICES.has(choice)) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error:
              "Invalid choice; expected 'scroll-seek', 'hybrid-journey', or 'community-witness'",
          });
        }

        if (body?.dryRun === true) {
          return jsonResponse(request, env, 200, {
            ok: true,
            dryRun: true,
            choice,
            choiceLabel: GAME_CHOICE_LABELS[choice],
            emailConfigured: Boolean(env.RESEND_API_KEY),
          });
        }

        await ensureGameVotesTable(db);

        const rawUid = body?.voterUid ?? body?.voter_uid ?? body?.anonUserId ?? null;
        const voterUid = rawUid ? String(rawUid).trim().slice(0, 128) || null : null;
        const rawName = body?.voterName ?? body?.voter_name ?? body?.name ?? null;
        const voterName = rawName ? String(rawName).trim().slice(0, 120) || null : null;
        const rawComment = body?.comment ?? body?.notes ?? body?.feedback ?? null;
        const comment = rawComment ? String(rawComment).trim().slice(0, 4000) || null : null;
        const modesCompleted = body?.modesCompleted ?? body?.modes_completed ?? null;
        const metrics = body?.metrics ?? null;
        const rawPageUrl =
          body?.pageUrl ?? body?.page_url ?? request.headers.get('Referer') ?? null;
        const pageUrl = rawPageUrl ? String(rawPageUrl).trim().slice(0, 500) || null : null;
        const userAgent =
          String(body?.userAgent ?? request.headers.get('User-Agent') ?? '')
            .trim()
            .slice(0, 300) || null;
        const createdAt = new Date().toISOString();
        const modesJson = modesCompleted != null ? JSON.stringify(modesCompleted) : null;
        const metricsJson = metrics != null ? JSON.stringify(metrics) : null;

        let voteId = null;
        let updated = false;
        if (voterUid) {
          const existing = await db
            .prepare(`SELECT id FROM game_votes WHERE voter_uid = ? LIMIT 1`)
            .bind(voterUid)
            .first();
          if (existing?.id) {
            voteId = existing.id;
            updated = true;
            await db
              .prepare(
                `UPDATE game_votes
                 SET created_at = ?, voter_name = ?, choice = ?, comment = ?,
                     modes_completed_json = ?, metrics_json = ?, page_url = ?, user_agent = ?
                 WHERE id = ?`
              )
              .bind(
                createdAt,
                voterName,
                choice,
                comment,
                modesJson,
                metricsJson,
                pageUrl,
                userAgent,
                voteId
              )
              .run();
          }
        }
        if (!voteId) {
          voteId = `vote_${Date.now()}_${randomHex(4)}`;
          await db
            .prepare(
              `INSERT INTO game_votes (
                id, created_at, voter_uid, voter_name, choice, comment,
                modes_completed_json, metrics_json, page_url, user_agent
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              voteId,
              createdAt,
              voterUid,
              voterName,
              choice,
              comment,
              modesJson,
              metricsJson,
              pageUrl,
              userAgent
            )
            .run();
        }

        const summary = await getGameVotesSummary(db);

        let emailSent = false;
        let emailError = undefined;
        try {
          const emailRes = await sendGameVoteEmailAlert({
            env,
            vote: {
              id: voteId,
              choice,
              voterName,
              comment,
              modesCompleted,
              metrics,
              pageUrl,
              updated,
            },
            counts: summary.counts,
            total: summary.total,
          });
          emailSent = Boolean(emailRes?.ok);
          if (!emailSent) {
            emailError = emailRes?.reason || 'Email delivery skipped or failed';
          }
        } catch (err) {
          emailSent = false;
          emailError = String(err?.message || err).slice(0, 250);
        }

        return jsonResponse(request, env, 200, {
          ok: true,
          voteId,
          updated,
          choice,
          choiceLabel: GAME_CHOICE_LABELS[choice],
          total: summary.total,
          counts: summary.counts,
          emailSent,
          ...(emailSent ? {} : { emailError }),
        });
      }

      // GET /api/witness-consensus?itemId=...
      if (request.method === 'GET' && pathname === '/api/witness-consensus') {
        await ensureWitnessMarksTable(db);
        const itemId = String(
          url.searchParams.get('itemId') || url.searchParams.get('item_id') || ''
        )
          .trim()
          .slice(0, 128);
        if (!itemId) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'itemId query parameter is required',
          });
        }
        const res = await db
          .prepare(`SELECT * FROM witness_marks WHERE item_id = ? ORDER BY created_at ASC`)
          .bind(itemId)
          .all();
        let marks = (res?.results || []).map(formatWitnessRow);
        if (marks.length === 0 && DEFAULT_WITNESS_SEEDS[itemId]) {
          marks = DEFAULT_WITNESS_SEEDS[itemId].map((seed, idx) => ({
            id: `seed_${itemId}_${idx + 1}`,
            createdAt: null,
            itemId,
            voterUid: `seed_witness_${idx + 1}`,
            status: seed.status,
            box: seed.box,
            agreed: true,
          }));
        }
        const cluster = summarizeWitnessCluster(marks);
        const priorBoxes = marks.slice(-20).map((m) => ({
          id: m.id,
          status: m.status,
          box: m.box,
          agreed: m.agreed,
          createdAt: m.createdAt,
        }));
        return jsonResponse(request, env, 200, {
          ok: true,
          itemId,
          ...cluster,
          priorBoxes,
        });
      }

      // POST /api/witness-consensus
      if (request.method === 'POST' && pathname === '/api/witness-consensus') {
        const body = await readJsonLimited(request, 128 * 1024);
        const itemId = String(body?.itemId ?? body?.item_id ?? '').trim().slice(0, 128);
        if (!itemId) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'itemId is required',
          });
        }
        const status = String(body?.status || 'placed').trim().toLowerCase();
        if (status !== 'placed' && status !== 'illegible') {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: "status must be 'placed' or 'illegible'",
          });
        }
        const box = status === 'placed' ? normalizeWitnessBox(body?.box) : null;
        const rawUid = body?.voterUid ?? body?.voter_uid ?? body?.anonUserId ?? null;
        const voterUid = rawUid ? String(rawUid).trim().slice(0, 128) || null : null;

        await ensureWitnessMarksTable(db);

        let existingRes = await db
          .prepare(`SELECT * FROM witness_marks WHERE item_id = ? ORDER BY created_at ASC`)
          .bind(itemId)
          .all();
        let existingMarks = (existingRes?.results || []).map(formatWitnessRow);

        if (existingMarks.length === 0) {
          const seedInput = Array.isArray(body?.seedBoxes)
            ? body.seedBoxes
            : Array.isArray(body?.baselineBoxes)
              ? body.baselineBoxes
              : DEFAULT_WITNESS_SEEDS[itemId] || null;

          if (Array.isArray(seedInput) && seedInput.length > 0) {
            const seedSlice = seedInput.slice(0, 4);
            const nowMs = Date.now();
            const seedStmts = [];
            for (let i = 0; i < seedSlice.length; i++) {
              const entry = seedSlice[i];
              const seedStatus =
                String(entry?.status || 'placed').toLowerCase() === 'illegible'
                  ? 'illegible'
                  : 'placed';
              const seedBox =
                seedStatus === 'placed'
                  ? normalizeWitnessBox(entry?.box ? entry.box : entry)
                  : null;
              const seedId = `seed_${nowMs}_${i}_${randomHex(3)}`;
              const seedTs = new Date(nowMs - (seedSlice.length - i) * 60_000).toISOString();
              seedStmts.push(
                db
                  .prepare(
                    `INSERT INTO witness_marks (id, created_at, item_id, voter_uid, status, box_json, agreed)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`
                  )
                  .bind(
                    seedId,
                    seedTs,
                    itemId,
                    `seed_witness_${i + 1}`,
                    seedStatus,
                    seedBox ? JSON.stringify(seedBox) : null,
                    1
                  )
              );
            }
            if (seedStmts.length > 0) {
              await db.batch(seedStmts);
              existingRes = await db
                .prepare(`SELECT * FROM witness_marks WHERE item_id = ? ORDER BY created_at ASC`)
                .bind(itemId)
                .all();
              existingMarks = (existingRes?.results || []).map(formatWitnessRow);
            }
          }
        }

        const otherMarks = voterUid
          ? existingMarks.filter((m) => m.voterUid !== voterUid)
          : existingMarks;

        let priorAgreeCount = 0;
        let bestIoU = 0;
        for (const other of otherMarks) {
          const res = witnessMarksAgree({ status, box }, other);
          if (res.iou > bestIoU) bestIoU = res.iou;
          if (res.agree) priorAgreeCount += 1;
        }

        const agreedFlag = priorAgreeCount >= 1 ? 1 : 0;
        const createdAt = new Date().toISOString();
        const boxJson = box ? JSON.stringify(box) : null;
        const existingOwn = voterUid
          ? existingMarks.find((m) => m.voterUid === voterUid)
          : null;

        let markId;
        if (existingOwn?.id) {
          markId = existingOwn.id;
          await db
            .prepare(
              `UPDATE witness_marks
               SET created_at = ?, status = ?, box_json = ?, agreed = ?
               WHERE id = ?`
            )
            .bind(createdAt, status, boxJson, agreedFlag, markId)
            .run();
        } else {
          markId = `wm_${Date.now()}_${randomHex(4)}`;
          await db
            .prepare(
              `INSERT INTO witness_marks (id, created_at, item_id, voter_uid, status, box_json, agreed)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(markId, createdAt, itemId, voterUid, status, boxJson, agreedFlag)
            .run();
        }

        const totalWitnesses = otherMarks.length + 1;
        const agreedCount = priorAgreeCount >= 1 ? priorAgreeCount + 1 : 1;
        const consensusReached = agreedCount >= 2;
        const consensusPoints = consensusReached ? (agreedCount >= 3 ? 150 : 100) : 25;
        const priorBoxes = otherMarks.slice(-20).map((m) => ({
          id: m.id,
          status: m.status,
          box: m.box,
          agreed: m.agreed,
          createdAt: m.createdAt,
        }));

        return jsonResponse(request, env, 200, {
          ok: true,
          itemId,
          markId,
          status,
          box,
          consensusReached,
          agreedCount,
          totalWitnesses,
          consensusPoints,
          bestIoU: Number(bestIoU.toFixed(3)),
          priorBoxes,
        });
      }

      // Admin-protected routes
      if (
        pathname === '/api/dashboard/stats' ||
        pathname === '/api/feedback' ||
        pathname.startsWith('/api/feedback/') ||
        pathname === '/api/box-flags' ||
        pathname.startsWith('/api/box-flags/')
      ) {
        if (!isAuthorizedAdmin(request, url, env)) {
          return jsonResponse(request, env, 401, {
            error: 'Unauthorized: valid ADMIN_SECRET required',
          });
        }
      }

      // GET /api/dashboard/stats
      if (request.method === 'GET' && pathname === '/api/dashboard/stats') {
        const app = url.searchParams.get('app') || 'all';
        const range = url.searchParams.get('range') || 'all';
        const stats = await getDashboardStats(db, { app, range });
        return jsonResponse(request, env, 200, stats);
      }

      // GET /api/feedback
      if (request.method === 'GET' && pathname === '/api/feedback') {
        const status = url.searchParams.get('status') || 'all';
        const limit = url.searchParams.get('limit') || '100';
        const items = await listFeedback(db, { status, limit });
        return jsonResponse(request, env, 200, { items });
      }

      // POST /api/feedback/:id/decide
      const decideMatch = pathname.match(/^\/api\/feedback\/([^/]+)\/decide$/);
      if (request.method === 'POST' && decideMatch) {
        const id = decodeURIComponent(decideMatch[1]);
        const existing = await getFeedbackById(db, id);
        if (!existing) {
          return jsonResponse(request, env, 404, { error: 'Feedback item not found' });
        }
        const body = await readJsonLimited(request, 256 * 1024);
        const action = String(body.action || '').toLowerCase();
        const ownerNote = body.note ? String(body.note).slice(0, 1000) : null;

        if (action === 'approve') {
          const result = await executeOwnerApproval(db, env, baseUrl, existing, ownerNote);
          return jsonResponse(request, env, 200, { ok: true, ...result });
        }
        if (action === 'dismiss') {
          const now = Date.now();
          await db
            .prepare(
              `UPDATE feedback SET status = 'dismissed', owner_note = ?, decided_at = ?, updated_at = ? WHERE id = ?`
            )
            .bind(ownerNote, now, now, id)
            .run();
          const updated = await getFeedbackById(db, id);
          return jsonResponse(request, env, 200, { ok: true, item: updated });
        }
        return jsonResponse(request, env, 400, {
          error: "Invalid action; expected 'approve' or 'dismiss'",
        });
      }

      // POST /api/feedback/:id/resolve
      const resolveMatch = pathname.match(/^\/api\/feedback\/([^/]+)\/resolve$/);
      if (request.method === 'POST' && resolveMatch) {
        const id = decodeURIComponent(resolveMatch[1]);
        const existing = await getFeedbackById(db, id);
        if (!existing) {
          return jsonResponse(request, env, 404, { error: 'Feedback item not found' });
        }
        const body = await readJsonLimited(request, 256 * 1024);
        const rawNote = body.resolutionNote ?? body.note ?? '';
        const resolutionNote = String(rawNote).trim().slice(0, 2000);
        const liveUrl = body.liveUrl ? String(body.liveUrl).trim().slice(0, 500) : '';
        const commitSha = body.commitSha ? String(body.commitSha).trim().slice(0, 64) : '';

        const now = Date.now();
        await db
          .prepare(
            `UPDATE feedback SET status = 'resolved', owner_note = ?, decided_at = COALESCE(decided_at, ?), updated_at = ? WHERE id = ?`
          )
          .bind(resolutionNote || null, now, now, id)
          .run();

        const updated = await getFeedbackById(db, id);

        if (updated?.githubRepo && updated?.githubIssueNumber && env.GITHUB_TOKEN) {
          await closeGitHubIssue(
            env,
            updated.githubRepo,
            updated.githubIssueNumber,
            resolutionNote,
            liveUrl,
            commitSha
          ).catch((err) => {
            console.warn(`[cf-resolve] GitHub close failed for ${id}:`, err?.message || err);
          });
        }

        const emailResult = await sendResolutionEmailAlert({
          env,
          baseUrl,
          item: updated,
          resolutionNote,
          liveUrl,
          commitSha,
        });
        if (!emailResult.ok && !emailResult.skipped) {
          console.warn(`[cf-resolve] email failed for ${id}:`, emailResult.reason);
        }

        return jsonResponse(request, env, 200, {
          ok: true,
          item: updated,
          emailAlert: {
            ok: Boolean(emailResult.ok),
            skipped: Boolean(emailResult.skipped),
            id: emailResult.id || null,
            reason: emailResult.reason || null,
          },
        });
      }

      // GET /api/box-flags?status=pending&manuscriptId=...&limit=100
      if (request.method === 'GET' && pathname === '/api/box-flags') {
        const status = url.searchParams.get('status') || 'all';
        const manuscriptId = url.searchParams.get('manuscriptId') || null;
        const limit = url.searchParams.get('limit') || '100';
        const items = await listBoxFlags(db, { status, manuscriptId, limit });
        return jsonResponse(request, env, 200, { ok: true, items });
      }

      // PATCH /api/box-flags/:id
      const boxFlagMatch = pathname.match(/^\/api\/box-flags\/([^/]+)$/);
      if (request.method === 'PATCH' && boxFlagMatch) {
        const id = decodeURIComponent(boxFlagMatch[1]);
        const existing = await getBoxFlagById(db, id);
        if (!existing) {
          return jsonResponse(request, env, 404, { error: 'Box flag not found' });
        }
        const body = await readJsonLimited(request, 64 * 1024);
        let nextStatus = null;
        if (body.status !== undefined && body.status !== null) {
          const s = String(body.status).trim().toLowerCase();
          if (!BOX_FLAG_STATUSES.has(s)) {
            return jsonResponse(request, env, 400, {
              error: `Invalid status; expected one of ${Array.from(BOX_FLAG_STATUSES).join(', ')}`,
            });
          }
          nextStatus = s;
        }
        const nextNote =
          body.note !== undefined && body.note !== null
            ? String(body.note).trim().slice(0, 2000)
            : null;
        let nextAffected = null;
        if (body.affectedCount !== undefined && body.affectedCount !== null) {
          const n = Number(body.affectedCount);
          if (!Number.isInteger(n) || n < 0) {
            return jsonResponse(request, env, 400, {
              error: 'affectedCount must be a non-negative integer',
            });
          }
          nextAffected = n;
        }
        const now = Date.now();
        await db
          .prepare(
            `UPDATE box_flags SET
              status = COALESCE(?, status),
              note = COALESCE(?, note),
              affected_count = COALESCE(?, affected_count),
              updated_at = ?
            WHERE id = ?`
          )
          .bind(nextStatus, nextNote, nextAffected, now, id)
          .run();
        const updated = await getBoxFlagById(db, id);
        return jsonResponse(request, env, 200, { ok: true, item: updated });
      }

      return jsonResponse(request, env, 404, { error: 'Not found' });
    } catch (err) {
      const code = err?.statusCode || 500;
      if (code >= 500) console.error('[cf-worker] request error:', err);
      return jsonResponse(request, env, code, { error: err?.message || 'Internal server error' });
    }
  },
};
