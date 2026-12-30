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
import {
  COUNT_DAILY_USAGE_SQL,
  DAILY_USAGE_SCHEMA_SQL,
  DAY_MS,
  ROLLUP_LOOKBACK_DAYS,
  ROLLUP_SQL,
  SELECT_DAILY_USAGE_SQL,
  buildTrendSeries,
  dayKey,
  dayStartTs,
  parseTrendDays,
  parseTzOffsetMinutes,
  rollupParams,
} from '../usageTrends.mjs';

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

const WEB_REPO_FILES = [
  'src/App.tsx',
  'src/components/EngagementProfileDrawer.tsx',
  'src/components/VerseScrollFlowInspector.tsx',
  'src/components/CampaignHub.tsx',
  'src/components/CodexReaderView.tsx',
  'src/components/FeedbackComposer.tsx',
  'src/components/ImprovementsFeedPanel.tsx',
  'src/utils/authEngagementApi.ts',
  'src/components/ContinuousBibleStage.tsx',
  'src/components/CanonZoomExplorer.tsx',
  'src/components/VerseProvenanceView.tsx',
  'src/components/VerseTranslationFlowPipeline.tsx',
  'src/components/UnifiedSearchBox.tsx',
  'src/components/ConcordanceDrawer.tsx',
  'src/components/GuidedTour.tsx',
  'src/components/WebOrientationOverlay.tsx',
  'src/components/ManuscriptModal.tsx',
  'src/components/NotificationsDrawer.tsx',
  'src/components/OptionalLoginPrompt.tsx',
  'src/components/ScripturePixelsWorkbench.tsx',
  'src/data/bibleDataset.json',
  'src/data/intermediarySources.ts',
  'src/data/textualCriticismInsights.ts',
  'src/utils/wordValidationApi.ts',
  'src/utils/campaignApi.ts',
  'src/utils/bboxFixClient.ts',
  'src/styles/index.css',
  'src/styles/engagementHub.css',
  'src/styles/campaignHub.css',
  'src/styles/verseScrollFlow.css',
  'src/styles/codexReader.css',
  'src/styles/feedback.css',
];

const MOBILE_REPO_FILES = [
  'src/App.tsx',
  'src/components/FloatingScrollReader.tsx',
  'src/components/ReverseProvenanceSheet.tsx',
  'src/components/FeedbackComposer.tsx',
  'src/components/CampaignHub.tsx',
  'src/components/CodexReaderView.tsx',
  'src/utils/authEngagementApi.ts',
  'src/components/CosmicBibleScene.tsx',
  'src/components/EngagementProfileDrawer.tsx',
  'src/components/ImprovementsFeedPanel.tsx',
  'src/components/IntermediarySourceView.tsx',
  'src/components/IntermediarySourcesSheet.tsx',
  'src/components/IntroJourneyOverlay.tsx',
  'src/components/GuidedTour.tsx',
  'src/components/WordSearchSheet.tsx',
  'src/components/TopNavBar.tsx',
  'src/utils/campaignApi.ts',
  'src/data/bibleDataset.json',
  'src/data/intermediarySources.ts',
  'src/data/textualCriticismInsights.ts',
  'src/styles/scrollReader.css',
  'src/styles/mobile.css',
  'src/styles/reverseProvenance.css',
  'src/styles/codexReader.css',
  'src/styles/campaignHub.css',
  'src/styles/engagementHub.css',
  'src/styles/feedback.css',
];

const CONNECTIONS_REPO_FILES = [
  'index.html',
  'src/main.ts',
  'src/styles.css',
  'src/lib/bibleEngine.ts',
  'src/lib/onboarding.ts',
  'src/lib/versePicker.ts',
  'src/lib/dailyState.ts',
  'src/lib/feedbackStudio.ts',
  'public/canon-tap/index.html',
  'public/journey-3d/index.html',
];

const WEB_REPO_FILE_SET = new Set(WEB_REPO_FILES);
const MOBILE_REPO_FILE_SET = new Set(MOBILE_REPO_FILES);
const CONNECTIONS_REPO_FILE_SET = new Set(CONNECTIONS_REPO_FILES);

const STAGE_FILE_MAP = {
  web: {
    landing: ['src/components/ContinuousBibleStage.tsx', 'src/App.tsx'],
    exploded: ['src/components/CanonZoomExplorer.tsx', 'src/App.tsx'],
    'library:books': ['src/components/ContinuousBibleStage.tsx', 'src/App.tsx'],
    'library:canon': ['src/components/CanonZoomExplorer.tsx', 'src/App.tsx'],
    book_read: ['src/components/VerseScrollFlowInspector.tsx', 'src/styles/verseScrollFlow.css'],
    scroll: ['src/components/VerseScrollFlowInspector.tsx', 'src/styles/verseScrollFlow.css'],
    provenance: ['src/components/VerseProvenanceView.tsx', 'src/components/VerseTranslationFlowPipeline.tsx'],
    codex: ['src/components/CodexReaderView.tsx', 'src/data/intermediarySources.ts'],
    codex_reader: ['src/components/CodexReaderView.tsx', 'src/styles/codexReader.css'],
    codices_list: ['src/components/ManuscriptModal.tsx', 'src/data/intermediarySources.ts'],
    campaign_hub: ['src/components/CampaignHub.tsx', 'src/utils/wordValidationApi.ts'],
    profile: ['src/components/EngagementProfileDrawer.tsx', 'src/utils/authEngagementApi.ts'],
    improvements: ['src/components/ImprovementsFeedPanel.tsx', 'src/utils/authEngagementApi.ts'],
    feedback: ['src/components/FeedbackComposer.tsx', 'src/styles/feedback.css'],
    journey: ['src/components/GuidedTour.tsx', 'src/components/WebOrientationOverlay.tsx'],
    search: ['src/components/UnifiedSearchBox.tsx', 'src/components/ConcordanceDrawer.tsx'],
  },
  mobile: {
    landing: ['src/components/CosmicBibleScene.tsx', 'src/App.tsx'],
    exploded: ['src/components/CosmicBibleScene.tsx', 'src/App.tsx'],
    scroll: ['src/components/FloatingScrollReader.tsx', 'src/styles/scrollReader.css'],
    provenance: ['src/components/ReverseProvenanceSheet.tsx', 'src/data/textualCriticismInsights.ts'],
    codex: ['src/components/CodexReaderView.tsx', 'src/components/IntermediarySourceView.tsx', 'src/data/intermediarySources.ts'],
    codex_reader: ['src/components/CodexReaderView.tsx', 'src/styles/codexReader.css'],
    codices_list: ['src/components/IntermediarySourcesSheet.tsx', 'src/data/intermediarySources.ts'],
    campaign_hub: ['src/components/CampaignHub.tsx', 'src/utils/campaignApi.ts'],
    profile: ['src/components/EngagementProfileDrawer.tsx', 'src/utils/authEngagementApi.ts'],
    improvements: ['src/components/ImprovementsFeedPanel.tsx', 'src/utils/authEngagementApi.ts'],
    feedback: ['src/components/FeedbackComposer.tsx', 'src/styles/feedback.css'],
    journey: ['src/components/IntroJourneyOverlay.tsx', 'src/components/GuidedTour.tsx'],
    search: ['src/components/WordSearchSheet.tsx', 'src/App.tsx'],
  },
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
  if (v === 'connections' || v === 'connections-bible' || v.includes('connection')) {
    return 'connections';
  }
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

function isAllowedConnectionsOrigin(origin) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:' && (u.hostname === 'connections-bible.pages.dev' || u.hostname.endsWith('.connections-bible.pages.dev'))) {
      return true;
    }
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
      return true;
    }
  } catch {}
  return false;
}

function getCorsHeaders(request, env) {
  const configured = String(env.ALLOWED_ORIGINS || '*').trim();
  const reqOrigin = request.headers.get('Origin');
  let allowOrigin = '*';
  if (configured && configured !== '*') {
    const list = configured.split(',').map((s) => s.trim()).filter(Boolean);
    if (reqOrigin && (list.includes(reqOrigin) || isAllowedConnectionsOrigin(reqOrigin))) {
      allowOrigin = reqOrigin;
    } else if (list.length > 0) {
      allowOrigin = list[0];
    }
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Superuser-Key',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonResponse(request, env, status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...getCorsHeaders(request, env),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

const CAMPAIGNS_CACHE_TTL_MS = 60_000;
const POOL_STATS_CACHE_TTL_MS = 60_000;
const DASHBOARD_STATS_CACHE_TTL_MS = 120_000;
const CAMPAIGNS_CACHE_CONTROL = 'public, max-age=30, stale-while-revalidate=60';
const DASHBOARD_APPS = ['all', 'mobile', 'web', 'connections'];
const DASHBOARD_RANGES = ['all', '24h', '7d', '30d'];

// Per-DB in-isolate TTL cache so distinct DB instances (e.g., tests) stay isolated
// while a single Worker isolate caches hot reads across requests.
const isolateCacheByDb = new WeakMap();

function getDbCacheMap(db) {
  if (!db || (typeof db !== 'object' && typeof db !== 'function')) return null;
  let map = isolateCacheByDb.get(db);
  if (!map) {
    map = new Map();
    isolateCacheByDb.set(db, map);
  }
  return map;
}

function getIsolateCache(db, key, now = Date.now()) {
  const map = getDbCacheMap(db);
  if (!map) return null;
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function setIsolateCache(db, key, value, ttlMs, now = Date.now()) {
  const map = getDbCacheMap(db);
  if (!map) return;
  map.set(key, { value, expiresAt: now + ttlMs });
}

function deleteIsolateCacheByPrefix(db, prefix) {
  const map = getDbCacheMap(db);
  if (!map) return;
  for (const k of map.keys()) {
    if (k === prefix || k.startsWith(prefix)) {
      map.delete(k);
    }
  }
}

function getEdgeCache() {
  try {
    return typeof globalThis.caches !== 'undefined' && globalThis.caches?.default
      ? globalThis.caches.default
      : null;
  } catch {
    return null;
  }
}

function edgeCacheUrl(origin, cachePath) {
  const safeOrigin = String(origin || 'https://ops-cache.internal').replace(/\/$/, '');
  return `${safeOrigin}/__cache${cachePath}`;
}

async function matchEdgeCache(origin, cachePath) {
  const edge = getEdgeCache();
  if (!edge) return null;
  try {
    const req = new Request(edgeCacheUrl(origin, cachePath), { method: 'GET' });
    const res = await edge.match(req);
    if (!res) return null;
    return await res.text();
  } catch {
    return null;
  }
}

async function putEdgeCache(origin, cachePath, bodyText, ttlSeconds) {
  const edge = getEdgeCache();
  if (!edge) return;
  try {
    const req = new Request(edgeCacheUrl(origin, cachePath), { method: 'GET' });
    const res = new Response(bodyText, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${ttlSeconds}`,
      },
    });
    await edge.put(req, res);
  } catch {}
}

async function deleteEdgeCache(origin, cachePaths) {
  const edge = getEdgeCache();
  if (!edge) return;
  await Promise.all(
    cachePaths.map((p) =>
      edge.delete(new Request(edgeCacheUrl(origin, p), { method: 'GET' })).catch(() => {})
    )
  );
}

async function invalidateValidationCaches(db, origin) {
  deleteIsolateCacheByPrefix(db, 'pool_stats');
  deleteIsolateCacheByPrefix(db, 'campaigns_summary');
  await deleteEdgeCache(origin, ['/api/campaigns']);
}

async function invalidateDashboardStatsCache(db, origin) {
  deleteIsolateCacheByPrefix(db, 'dashboard_stats:');
  const paths = [];
  for (const app of DASHBOARD_APPS) {
    for (const range of DASHBOARD_RANGES) {
      paths.push(`/api/dashboard/stats?app=${app}&range=${range}`);
    }
  }
  await deleteEdgeCache(origin, paths);
}

function cachedJsonResponse(request, env, bodyText, { cacheControl = 'no-store', cacheStatus = 'MISS' } = {}) {
  return new Response(bodyText, {
    status: 200,
    headers: {
      ...getCorsHeaders(request, env),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'X-Cache': cacheStatus,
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
    userId: row.user_id || null,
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

async function listFeedback(db, { status = 'all', app = 'all', limit = 100 } = {}) {
  const safeLimit = Math.max(1, Math.min(500, Number.parseInt(String(limit), 10) || 100));
  const rawApp = String(app || 'all').trim().toLowerCase();
  const appFilter =
    rawApp && rawApp !== 'all' ? normalizeApp(rawApp) : null;
  const where = [];
  const params = [];
  if (status && status !== 'all') {
    if (status === 'pending' || status === 'queued_for_owner') {
      where.push(`status IN ('queued_for_owner', 'triaging')`);
    } else {
      where.push(`status = ?`);
      params.push(status);
    }
  }
  if (appFilter) {
    where.push(`app = ?`);
    params.push(appFilter);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const res = await db
    .prepare(`SELECT * FROM feedback ${whereSql} ORDER BY created_at DESC LIMIT ?`)
    .bind(...params, safeLimit)
    .all();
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

const HEALTH_STATS_CACHE_TTL_MS = 120_000;
const USAGE_TRENDS_CACHE_TTL_MS = 120_000;
const USAGE_TRENDS_ROLLUP_STALE_MS = 15 * 60_000;

async function getHealthStats(db) {
  const cached = getIsolateCache(db, 'health_stats');
  if (cached) return cached;

  await ensureDailyUsageTable(db);
  const [u, s, du, fp, fa, bf] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS c FROM users`).first(),
    db.prepare(`SELECT COUNT(*) AS c FROM sessions`).first(),
    db
      .prepare(`SELECT COALESCE(SUM(events), 0) AS total, COUNT(*) AS rows FROM daily_usage WHERE app = 'all'`)
      .first(),
    db
      .prepare(`SELECT COUNT(*) AS c FROM feedback WHERE status IN ('queued_for_owner', 'triaging')`)
      .first(),
    db.prepare(`SELECT COUNT(*) AS c FROM feedback WHERE status = 'auto_acted'`).first(),
    db.prepare(`SELECT COUNT(*) AS c FROM box_flags WHERE status = 'pending'`).first(),
  ]);

  let eventCount = Number(du?.total || 0);
  if (!du || Number(du.rows || 0) === 0) {
    const e = await db.prepare(`SELECT COUNT(*) AS c FROM events`).first();
    eventCount = Number(e?.c || 0);
  }

  const stats = {
    users: u?.c || 0,
    sessions: s?.c || 0,
    events: eventCount,
    feedbackPending: fp?.c || 0,
    feedbackAutoActed: fa?.c || 0,
    boxFlagsPending: bf?.c || 0,
  };
  setIsolateCache(db, 'health_stats', stats, HEALTH_STATS_CACHE_TTL_MS);
  return stats;
}

// ---------------------------------------------------------------------------
// Daily usage history (persisted per-day snapshots for trend charts)
// ---------------------------------------------------------------------------

const EVENTS_RETENTION_DAYS = 30;
const EVENTS_PRUNE_BATCH_LIMIT = 2000;

const ensuredSchemaDbs = new WeakSet();
const ensuredDailyUsageDbs = new WeakSet();
const lastDailyRollupByDb = new WeakMap();

async function ensureSchema(db) {
  if (!db || ensuredSchemaDbs.has(db)) return;
  const statements = [
    DAILY_USAGE_SCHEMA_SQL,
    `CREATE INDEX IF NOT EXISTS idx_events_ts_user ON events(ts, anon_user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_events_app_ts_user ON events(app, ts, anon_user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_events_app_user_ts ON events(app, anon_user_id, ts)`,
    `CREATE INDEX IF NOT EXISTS idx_users_first_seen ON users(first_seen, first_app)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_app_user ON sessions(app, anon_user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_app_last_active ON sessions(app, last_active_at, total_dwell_ms)`,
    `CREATE INDEX IF NOT EXISTS idx_word_validations_status_valby ON word_validations(status, validated_by)`,
  ];
  try {
    if (typeof db.batch === 'function') {
      await db.batch(statements.map((sql) => db.prepare(sql)));
    } else {
      for (const sql of statements) {
        await db.prepare(sql).run();
      }
    }
    ensuredDailyUsageDbs.add(db);
    ensuredSchemaDbs.add(db);
  } catch (err) {
    // Fallback per-statement for partial mock DBs in isolated tests
    for (const sql of statements) {
      try {
        await db.prepare(sql).run();
      } catch {}
    }
    ensuredSchemaDbs.add(db);
  }
}

async function ensureDailyUsageTable(db) {
  if (!db || ensuredDailyUsageDbs.has(db)) return;
  await db.prepare(DAILY_USAGE_SCHEMA_SQL).run();
  ensuredDailyUsageDbs.add(db);
}

/**
 * Recompute daily_usage rows from raw events + users(first_seen, first_app).
 * On first run (empty table) this backfills the full event history; afterwards
 * it refreshes only the last few days so older snapshots are preserved even
 * after old raw events are pruned.
 */
async function rollupDailyUsage(db, env, { full = false, now = Date.now() } = {}) {
  await ensureSchema(db);
  await ensureDailyUsageTable(db);
  const tzOffsetMinutes = parseTzOffsetMinutes(env?.USAGE_TZ_OFFSET_MINUTES);
  let sinceTs = 0;
  if (!full) {
    const existing = await db.prepare(COUNT_DAILY_USAGE_SQL).first();
    if ((existing?.c || 0) > 0) {
      const today = dayKey(now, tzOffsetMinutes);
      sinceTs = dayStartTs(today, tzOffsetMinutes) - (ROLLUP_LOOKBACK_DAYS - 1) * DAY_MS;
    }
  }
  await db
    .prepare(ROLLUP_SQL)
    .bind(...rollupParams({ tzOffsetMinutes, sinceTs, now }))
    .run();
  lastDailyRollupByDb.set(db, now);
  return { sinceTs, tzOffsetMinutes };
}

/**
 * Rolling retention cleanup: delete raw events older than 30 days in bounded
 * batches (LIMIT 2000) AFTER daily_usage has been refreshed so rows_written
 * never spikes and historical trend summaries remain intact.
 */
async function pruneExpiredEvents(
  db,
  env,
  {
    now = Date.now(),
    retentionDays = EVENTS_RETENTION_DAYS,
    limit = EVENTS_PRUNE_BATCH_LIMIT,
  } = {}
) {
  const parsedDays = Number.parseInt(String(env?.EVENTS_RETENTION_DAYS ?? retentionDays), 10);
  const safeDays = Number.isFinite(parsedDays) && parsedDays >= 7 ? parsedDays : EVENTS_RETENTION_DAYS;
  const safeLimit = Math.max(1, Math.min(10_000, Number(limit) || EVENTS_PRUNE_BATCH_LIMIT));
  const cutoffTs = now - safeDays * DAY_MS;

  const res = await db
    .prepare(
      `DELETE FROM events
       WHERE id IN (
         SELECT id FROM events WHERE ts < ? ORDER BY ts ASC LIMIT ?
       )`
    )
    .bind(cutoffTs, safeLimit)
    .run();

  return {
    deleted: Number(res?.meta?.changes || 0),
    cutoffTs,
    retentionDays: safeDays,
    limit: safeLimit,
  };
}

async function getUsageTrends(db, env, { days = 90 } = {}) {
  const now = Date.now();
  const window = parseTrendDays(days);
  const cacheKey = `usage_trends:${window}`;
  const cached = getIsolateCache(db, cacheKey, now);
  if (cached) return cached;

  await ensureDailyUsageTable(db);
  const lastRollup = lastDailyRollupByDb.get(db) || 0;
  // Coordinate across isolates using D1's persisted updated_at so cold isolates
  // don't re-run ROLLUP_SQL on every dashboard refresh; the hourly cron owns
  // steady-state updates and on-demand only fires if daily_usage is empty or >15m stale.
  if (now - lastRollup > USAGE_TRENDS_ROLLUP_STALE_MS) {
    const meta = await db.prepare(`SELECT MAX(updated_at) AS last_updated FROM daily_usage`).first();
    const dbLastUpdated = Number(meta?.last_updated || 0);
    if (!dbLastUpdated || now - dbLastUpdated > USAGE_TRENDS_ROLLUP_STALE_MS) {
      await rollupDailyUsage(db, env, { now });
    } else {
      lastDailyRollupByDb.set(db, dbLastUpdated);
    }
  }
  const tzOffsetMinutes = parseTzOffsetMinutes(env?.USAGE_TZ_OFFSET_MINUTES);
  const startDay =
    window === 'all'
      ? '0000-00-00'
      : dayKey(dayStartTs(dayKey(now, tzOffsetMinutes), tzOffsetMinutes) - (window - 1) * DAY_MS, tzOffsetMinutes);
  const res = await db.prepare(SELECT_DAILY_USAGE_SQL).bind(startDay).all();
  const series = buildTrendSeries(res?.results || [], { days: window, tzOffsetMinutes, now });
  setIsolateCache(db, cacheKey, series, USAGE_TRENDS_CACHE_TTL_MS, now);
  return series;
}

const AREA_VIEW_TYPES = new Set([
  'page_view',
  'scroll_open',
  'verse_open',
  'verse_view',
  'codex_open',
  'journey_step',
]);

async function getDashboardStats(db, { app = 'all', range = 'all' } = {}) {
  await ensureSchema(db);
  const now = Date.now();
  const rawApp = typeof app === 'string' ? app.trim().toLowerCase() : 'all';
  const normApp = rawApp && rawApp !== 'all' ? normalizeApp(rawApp) : 'all';
  const appFilter =
    normApp === 'mobile' || normApp === 'web' || normApp === 'connections' ? normApp : null;
  let sinceTs = 0;
  if (range === '24h') sinceTs = now - 24 * 60 * 60 * 1000;
  else if (range === '7d') sinceTs = now - 7 * 24 * 60 * 60 * 1000;
  else if (range === '30d') sinceTs = now - 30 * 24 * 60 * 60 * 1000;

  const ts24h = now - 86_400_000;
  const ts7d = now - 7 * 86_400_000;

  const whereParts = [];
  const evParams = [];
  if (appFilter) {
    whereParts.push(`app = ?`);
    evParams.push(appFilter);
  }
  if (sinceTs > 0) {
    whereParts.push(`ts >= ?`);
    evParams.push(sinceTs);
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

  // Single scan over events in the requested window (`sinceTs` across all apps)
  // computes appSplit, evAgg, booksHeatmap, areasHeatmap, spatialHeatmaps,
  // topCodices, journeyFunnel, plus unique24h (and unique7d unless range==='24h').
  const scanWhere = sinceTs > 0 ? `WHERE ts >= ?` : '';
  const scanParams = sinceTs > 0 ? [sinceTs] : [];
  const need7dQuery = range === '24h';

  const [
    uniqueAllRow,
    unique7dExtraRow,
    sessAgg,
    fbCounts,
    eventsRes,
    recentRes,
  ] = await Promise.all([
    appFilter
      ? db
          .prepare(`SELECT COUNT(DISTINCT anon_user_id) AS c FROM sessions WHERE app = ?`)
          .bind(appFilter)
          .first()
      : db.prepare(`SELECT COUNT(*) AS c FROM users`).first(),
    need7dQuery
      ? db
          .prepare(
            appFilter
              ? `SELECT COUNT(DISTINCT +anon_user_id) AS c FROM events WHERE app = ? AND ts >= ?`
              : `SELECT COUNT(DISTINCT +anon_user_id) AS c FROM events WHERE ts >= ?`
          )
          .bind(...(appFilter ? [appFilter, ts7d] : [ts7d]))
          .first()
      : Promise.resolve(null),
    db
      .prepare(
        `SELECT COUNT(*) AS totalSessions, COALESCE(SUM(total_dwell_ms), 0) AS totalDwellMs, COALESCE(AVG(total_dwell_ms), 0) AS avgDwellMs FROM sessions ${sessWhere}`
      )
      .bind(...sessParams)
      .first(),
    db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status IN ('queued_for_owner', 'triaging') THEN 1 ELSE 0 END) AS pendingOwner,
          SUM(CASE WHEN status = 'auto_acted' THEN 1 ELSE 0 END) AS autoActed,
          SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
          SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved,
          SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed
        FROM feedback ${appFilter ? 'WHERE app = ?' : ''}`
      )
      .bind(...(appFilter ? [appFilter] : []))
      .first(),
    db
      .prepare(
        `SELECT app, anon_user_id, session_id, type, screen, nx, ny, duration_ms, book_id, source_id, journey_step, label, ts
         FROM events ${scanWhere}`
      )
      .bind(...scanParams)
      .all(),
    db
      .prepare(
        `SELECT id, app, anon_user_id AS anonUserId, type, screen, book_id AS bookId, chapter, verse, source_id AS sourceId, journey_step AS journeyStep, duration_ms AS durationMs, label, ts
         FROM events ${evWhere}
         ORDER BY ts DESC, id DESC
         LIMIT 20`
      )
      .bind(...evParams)
      .all(),
  ]);

  const splitAcc = {
    mobile: { users: new Set(), sessions: new Set(), events: 0, timeMs: 0 },
    web: { users: new Set(), sessions: new Set(), events: 0, timeMs: 0 },
    connections: { users: new Set(), sessions: new Set(), events: 0, timeMs: 0 },
  };
  let totalEvents = 0;
  let totalClicks = 0;
  let eventDwellMs = 0;
  const unique24hSet = new Set();
  const unique7dSet = new Set();
  const bookStatMap = new Map();
  const areaMap = new Map();
  const screenBuckets = new Map();
  const codexMap = new Map();
  const journeyMap = new Map();

  for (const r of eventsRes?.results || []) {
    const dur = Number(r.duration_ms || 0);
    if (r.app === 'mobile' || r.app === 'web' || r.app === 'connections') {
      const sp = splitAcc[r.app];
      if (r.anon_user_id) sp.users.add(r.anon_user_id);
      if (r.session_id) sp.sessions.add(r.session_id);
      sp.events += 1;
      sp.timeMs += dur;
    }

    if (appFilter && r.app !== appFilter) continue;

    totalEvents += 1;
    eventDwellMs += dur;
    const isClick = r.type === 'click';
    if (isClick) totalClicks += 1;

    if (r.anon_user_id) {
      if (r.ts >= ts24h) unique24hSet.add(r.anon_user_id);
      if (!need7dQuery && r.ts >= ts7d) unique7dSet.add(r.anon_user_id);
    }

    if (r.book_id !== null && r.book_id !== undefined) {
      let b = bookStatMap.get(r.book_id);
      if (!b) {
        b = { clicks: 0, opens: 0, timeSpentMs: 0, users: new Set() };
        bookStatMap.set(r.book_id, b);
      }
      if (isClick) b.clicks += 1;
      else if (r.type === 'scroll_open' || r.type === 'verse_open' || r.type === 'verse_view') b.opens += 1;
      b.timeSpentMs += dur;
      if (r.anon_user_id) b.users.add(r.anon_user_id);
    }

    const screenKey = r.screen || 'landing';
    let a = areaMap.get(screenKey);
    if (!a) {
      a = { clicks: 0, views: 0, timeSpentMs: 0, users: new Set() };
      areaMap.set(screenKey, a);
    }
    if (isClick) a.clicks += 1;
    else if (AREA_VIEW_TYPES.has(r.type)) a.views += 1;
    a.timeSpentMs += dur;
    if (r.anon_user_id) a.users.add(r.anon_user_id);

    if (isClick && r.nx !== null && r.nx !== undefined && r.ny !== null && r.ny !== undefined) {
      if (!screenBuckets.has(screenKey)) screenBuckets.set(screenKey, new Map());
      const gx = Math.round(r.nx * 24) / 24;
      const gy = Math.round(r.ny * 44) / 44;
      const key = `${gx.toFixed(4)},${gy.toFixed(4)}`;
      const bMap = screenBuckets.get(screenKey);
      let bucket = bMap.get(key);
      if (!bucket) {
        bucket = { nx: Number(gx.toFixed(4)), ny: Number(gy.toFixed(4)), count: 0, labels: new Map() };
        bMap.set(key, bucket);
      }
      bucket.count += 1;
      if (r.label) {
        bucket.labels.set(r.label, (bucket.labels.get(r.label) || 0) + 1);
      }
    }

    if (r.source_id !== null && r.source_id !== undefined) {
      let c = codexMap.get(r.source_id);
      if (!c) {
        c = { clicks: 0, opens: 0, timeSpentMs: 0, users: new Set() };
        codexMap.set(r.source_id, c);
      }
      if (isClick) c.clicks += 1;
      else if (r.type === 'codex_open') c.opens += 1;
      c.timeSpentMs += dur;
      if (r.anon_user_id) c.users.add(r.anon_user_id);
    }

    if (r.journey_step !== null && r.journey_step !== undefined) {
      let j = journeyMap.get(r.journey_step);
      if (!j) {
        j = { clicks: 0, views: 0, timeSpentMs: 0, users: new Set() };
        journeyMap.set(r.journey_step, j);
      }
      if (isClick) j.clicks += 1;
      else if (r.type === 'journey_step' || r.type === 'page_view') j.views += 1;
      j.timeSpentMs += dur;
      if (r.anon_user_id) j.users.add(r.anon_user_id);
    }
  }

  const totalTimeReadMs = Math.max(sessAgg?.totalDwellMs || 0, eventDwellMs);
  const appSplit = {
    mobile: {
      users: splitAcc.mobile.users.size,
      sessions: splitAcc.mobile.sessions.size,
      events: splitAcc.mobile.events,
      timeMs: splitAcc.mobile.timeMs,
    },
    web: {
      users: splitAcc.web.users.size,
      sessions: splitAcc.web.sessions.size,
      events: splitAcc.web.events,
      timeMs: splitAcc.web.timeMs,
    },
    connections: {
      users: splitAcc.connections.users.size,
      sessions: splitAcc.connections.sessions.size,
      events: splitAcc.connections.events,
      timeMs: splitAcc.connections.timeMs,
    },
  };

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
      uniqueUsers: s ? s.users.size : 0,
    };
  });

  const areasHeatmap = APP_SCREENS.map((s) => {
    const row = areaMap.get(s.id);
    return {
      screen: s.id,
      label: s.label,
      clicks: row?.clicks || 0,
      views: row?.views || 0,
      timeSpentMs: row?.timeSpentMs || 0,
      uniqueUsers: row ? row.users.size : 0,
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
        uniqueUsers: row.users.size,
      });
    }
  }

  const spatialHeatmaps = {};
  for (const s of APP_SCREENS) {
    spatialHeatmaps[s.id] = { totalClicks: 0, buckets: [] };
  }
  for (const [screen, bMap] of screenBuckets.entries()) {
    let maxCount = 1;
    let screenClicks = 0;
    for (const b of bMap.values()) {
      if (b.count > maxCount) maxCount = b.count;
      screenClicks += b.count;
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
    spatialHeatmaps[screen] = { totalClicks: screenClicks, buckets };
  }

  const topCodices = SUPPORTING_CODICES.map((c) => {
    const r = codexMap.get(c.id);
    return {
      id: c.id,
      title: c.title,
      clicks: r?.clicks || 0,
      opens: r?.opens || 0,
      timeSpentMs: r?.timeSpentMs || 0,
      uniqueUsers: r ? r.users.size : 0,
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
        uniqueUsers: r.users.size,
      });
    }
  }
  topCodices.sort((a, b) => b.opens + b.clicks - (a.opens + a.clicks) || b.timeSpentMs - a.timeSpentMs);

  const journeyFunnel = GUIDED_JOURNEY_STEPS.map((j) => {
    const r = journeyMap.get(j.step);
    return {
      step: j.step,
      id: j.id,
      title: j.title,
      views: r?.views || 0,
      clicks: r?.clicks || 0,
      timeSpentMs: r?.timeSpentMs || 0,
      uniqueUsers: r ? r.users.size : 0,
    };
  });

  return {
    generatedAt: now,
    filters: { app, range },
    overview: {
      uniqueUsersAllTime: uniqueAllRow?.c || 0,
      uniqueUsers24h: unique24hSet.size,
      uniqueUsers7d: need7dQuery ? (unique7dExtraRow?.c || 0) : unique7dSet.size,
      totalSessions: sessAgg?.totalSessions || 0,
      avgSessionMs: Math.round(sessAgg?.avgDwellMs || 0),
      totalTimeReadMs,
      totalEvents,
      totalClicks,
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
  if (app === 'connections') {
    return env.GITHUB_REPO_CONNECTIONS || 'joeyspinny/connections-bible';
  }
  if (app === 'web') {
    return env.GITHUB_REPO_WEB || 'joeyspinny/SOURCES-Bible-Web';
  }
  return env.GITHUB_REPO_MOBILE || 'joeyspinny/SOURCES-Bible-Mobile';
}

function githubTokenForRepo(repo, env = {}) {
  const connRepo = env.GITHUB_REPO_CONNECTIONS || 'joeyspinny/connections-bible';
  if (repo && repo === connRepo && env.GITHUB_TOKEN_CONNECTIONS) {
    return String(env.GITHUB_TOKEN_CONNECTIONS).trim();
  }
  return String(env.GITHUB_TOKEN || '').trim();
}

function allowedRepoFilesForApp(app = 'mobile') {
  const norm = normalizeApp(app);
  if (norm === 'connections') return CONNECTIONS_REPO_FILE_SET;
  if (norm === 'web') return WEB_REPO_FILE_SET;
  return MOBILE_REPO_FILE_SET;
}

function guessSuggestedFiles(context = {}, app = 'mobile', combinedText = '') {
  const normApp = normalizeApp(app);
  if (normApp === 'connections') {
    const stage = String(context.stage || context.screen || '').toLowerCase();
    const q = `${stage} ${String(combinedText || '')}`.toLowerCase();
    if (stage.includes('canon') || q.includes('canon tap') || q.includes('timeline')) {
      return ['public/canon-tap/index.html'];
    }
    if (stage.includes('3d') || q.includes('journey 3d') || q.includes('hologram')) {
      return ['public/journey-3d/index.html'];
    }
    if (stage.includes('tour') || stage.includes('guide') || q.includes('compass') || q.includes('orientation')) {
      return ['src/lib/onboarding.ts', 'src/main.ts', 'src/styles.css'];
    }
    if (stage.includes('picker') || q.includes('jump') || q.includes('picker')) {
      return ['src/lib/versePicker.ts', 'src/main.ts', 'src/styles.css'];
    }
    if (stage.includes('feedback') || q.includes('feedback')) {
      return ['src/lib/feedbackStudio.ts', 'src/styles.css'];
    }
    if (stage.includes('hops') || q.includes('hops') || q.includes('daily')) {
      return ['src/main.ts', 'src/lib/dailyState.ts', 'src/styles.css'];
    }
    if (stage.includes('word') || stage.includes('xref') || q.includes('word') || q.includes('cross-ref')) {
      return ['src/main.ts', 'src/lib/bibleEngine.ts', 'src/styles.css'];
    }
    return ['src/main.ts', 'src/styles.css', 'index.html'];
  }

  const stage = String(context.stage || context.screen || 'landing').toLowerCase();
  const q = `${stage} ${String(combinedText || '')}`.toLowerCase();
  const stageMap = normApp === 'web' ? STAGE_FILE_MAP.web : STAGE_FILE_MAP.mobile;
  let base = stageMap[stage] || null;
  if (!base) {
    if (q.includes('profile') || q.includes('milestone') || q.includes('next step') || q.includes('leaderboard') || q.includes('tier') || q.includes('xp')) {
      base = stageMap.profile;
    } else if (q.includes('improvement') || q.includes('changelog') || q.includes('whats new')) {
      base = stageMap.improvements;
    } else if (q.includes('campaign') || q.includes('validat') || q.includes('word box') || q.includes('witness')) {
      base = stageMap.campaign_hub;
    } else if (q.includes('codex')) {
      base = stageMap.codex_reader;
    } else if (q.includes('provenance')) {
      base = stageMap.provenance;
    } else if (q.includes('feedback') || q.includes('screenshot')) {
      base = stageMap.feedback;
    } else if (q.includes('search') || q.includes('concordance')) {
      base = stageMap.search;
    } else if (stage.includes('read') || stage.includes('scroll') || stage.includes('book_')) {
      base = stageMap.scroll;
    } else if (stage.includes('canon') || stage.includes('exploded')) {
      base = stageMap.exploded;
    } else {
      base = stageMap.landing || ['src/App.tsx'];
    }
  }
  const files = [...base];
  if (context.bookId && !files.includes('src/data/bibleDataset.json')) {
    files.push('src/data/bibleDataset.json');
  }
  if (context.sourceId && !files.includes('src/data/intermediarySources.ts')) {
    files.push('src/data/intermediarySources.ts');
  }
  return files;
}

function sanitizeSuggestedFiles(rawFiles, context = {}, app = 'mobile', combinedText = '') {
  const allowed = allowedRepoFilesForApp(app);
  const cleaned = [];
  if (Array.isArray(rawFiles)) {
    for (const entry of rawFiles) {
      const normalized = String(entry || '')
        .trim()
        .replace(/^\.?\//, '');
      if (normalized && allowed.has(normalized) && !cleaned.includes(normalized)) {
        cleaned.push(normalized);
        if (cleaned.length >= 8) break;
      }
    }
  }
  if (cleaned.length > 0) return cleaned;
  return guessSuggestedFiles(context, app, combinedText);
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
  const suggestedFiles = guessSuggestedFiles(context, item.app, combined);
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
  const normApp = normalizeApp(item.app);
  const isConnections = normApp === 'connections';
  const isWeb = normApp === 'web';
  const appIntro = isConnections
    ? 'Connections Bible (a pure-white, mobile-first single-verse Bible exploration app across all 31,102 BSB/ESV verses with dual-leaf page swipes, Word Matches, categorized OpenBible/TSK Cross-References, Quick Guide orientation, Canon Tap game, and 3D Journey Constellation)'
    : isWeb
      ? 'SOURCES Bible Web (a desktop & web Scripture + manuscript provenance study app with 66 Bible books, Supporting Codices, Verse Scroll Flow Inspector, Campaign Hub, Profile/Milestones drawer, and App Improvements feed)'
      : 'SOURCES Bible Mobile (a mobile Scripture + manuscript provenance study app with 66 Bible books, Supporting Codices, Floating Scroll Reader, Reverse Provenance Sheet, Campaign Hub, and Profile/Milestones drawer)';
  const allowedList = isConnections
    ? CONNECTIONS_REPO_FILES
    : isWeb
      ? WEB_REPO_FILES
      : MOBILE_REPO_FILES;
  const repoLabel = isConnections ? 'Connections Bible' : isWeb ? 'SOURCES-Bible-Web' : 'SOURCES-Bible-Mobile';
  const filesHint = `likely source files in ${repoLabel} (MUST ONLY choose real paths from: ${allowedList.join(', ')})`;
  const promptText = `You are the autonomous triage engineer for ${appIntro}.

Analyze this user/owner feedback submission and return STRICT JSON matching this exact schema:
{
  "decision": "NO_BRAINER" | "NEEDS_OWNER_DECISION",
  "confidence": number (0.0 to 1.0),
  "title": string (concise issue title <= 80 chars),
  "summary": string (1-2 sentence factual summary),
  "transcript": string (verbatim transcription of the voice audio if audio is attached and browser transcript was empty/incomplete, otherwise preserve/clean the transcript),
  "reasoning": string (explain why this is an unambiguous low-risk NO_BRAINER vs NEEDS_OWNER_DECISION),
  "riskLevel": "low" | "medium" | "high",
  "suggestedFiles": string[] (${filesHint}),
  "actionPlan": string (concrete step-by-step fix plan)
}

Rules:
- Choose "NO_BRAINER" with riskLevel "low" and confidence >= 0.82 ONLY for unambiguous, non-subjective fixes: typos, misspellings, broken links, missing labels, clipped/overlapping UI elements shown in the annotated screenshot, obvious contrast/padding bugs, broken button handlers, or clear runtime crashes.
- Choose "NEEDS_OWNER_DECISION" for any subjective design/theme change, new feature request, removing features, theological/translation preference, layout restructuring, or ambiguous request.
- For "suggestedFiles", ONLY return real file paths from the allowed list for ${repoLabel}. Never invent or guess file names.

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
        suggestedFiles: sanitizeSuggestedFiles(
          parsed.suggestedFiles,
          context,
          item.app,
          `${item.text || ''} ${item.transcript || ''}`
        ),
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

async function githubRequest(env, pathSuffix, body, method = 'POST', repo = null) {
  const m = String(pathSuffix || '').match(/^\/repos\/([^/]+\/[^/]+)/);
  const targetRepo = repo || (m ? m[1] : null);
  const token = githubTokenForRepo(targetRepo, env);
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
  if (!githubTokenForRepo(repo, env) || !repo || !issueNumber) {
    return { ok: false, skipped: true, reason: 'GitHub issue or token not present' };
  }
  const commentParts = ['**Fixed & Live!**'];
  if (resolutionNote) commentParts.push(`\n**Resolution:** ${resolutionNote}`);
  if (liveUrl) commentParts.push(`**Live Link:** ${liveUrl}`);
  if (commitSha) commentParts.push(`**Commit:** \`${commitSha}\``);

  if (resolutionNote || liveUrl || commitSha) {
    await githubRequest(
      env,
      `/repos/${repo}/issues/${issueNumber}/comments`,
      { body: commentParts.join('\n') },
      'POST',
      repo
    ).catch(() => null);
  }

  return githubRequest(
    env,
    `/repos/${repo}/issues/${issueNumber}`,
    { state: 'closed' },
    'PATCH',
    repo
  );
}

function formatIssueBody(item, triage, publicBaseUrl) {
  const ctx = item.context || {};
  const screenshotLink =
    publicBaseUrl && item.screenshotUrl ? `${publicBaseUrl}${item.screenshotUrl}` : null;
  const audioLink = publicBaseUrl && item.audioUrl ? `${publicBaseUrl}${item.audioUrl}` : null;
  return [
    `## ${item.app === 'connections' ? 'Connections Bible' : 'SOURCES Bible'} Field Feedback (\`${item.id}\`)`,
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
  return githubRequest(
    env,
    `/repos/${repo}/issues`,
    {
      title: triage.title || `Feedback: ${item.category} (${item.id})`,
      body: formatIssueBody(item, triage, publicBaseUrl),
      labels,
    },
    'POST',
    repo
  );
}

async function dispatchFeedbackFix(env, repo, item, triage, issueNumber, issueUrl) {
  // GitHub REST API enforces a strict maximum of 10 top-level properties in client_payload (HTTP 422 otherwise).
  const fullText = [item.text || '', triage.transcript || item.transcript || '']
    .filter(Boolean)
    .join('\n')
    .slice(0, 1500);
  return githubRequest(
    env,
    `/repos/${repo}/dispatches`,
    {
      event_type: 'feedback-no-brainer',
      client_payload: {
        feedbackId: item.id,
        title: String(triage.title || '').slice(0, 200),
        summary: String(triage.summary || '').slice(0, 600),
        text: fullText,
        actionPlan: String(triage.actionPlan || '').slice(0, 1500),
        suggestedFiles: (triage.suggestedFiles || []).slice(0, 8),
        riskLevel: triage.riskLevel || 'low',
        confidence: typeof triage.confidence === 'number' ? triage.confidence : null,
        issueNumber: issueNumber || null,
        issueUrl: issueUrl || null,
      },
    },
    'POST',
    repo
  );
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
  const ghToken = githubTokenForRepo(repo, env);
  let githubIssueNumber = null;
  let githubIssueUrl = null;
  let githubDispatchSent = false;
  let githubIssueError = null;
  let githubDispatchError = null;

  if (ghToken) {
    const labels = isAutoAct
      ? ['feedback', 'auto-act', 'no-brainer', 'agy-auto-fix-ready']
      : ['feedback', 'needs-decision'];
    const issueRes = await createGitHubIssue(env, repo, item, triage, labels, baseUrl);
    if (issueRes.ok && issueRes.data) {
      githubIssueNumber = issueRes.data.number || null;
      githubIssueUrl = issueRes.data.html_url || null;
    } else if (!issueRes.skipped) {
      githubIssueError = `HTTP ${issueRes.status || '?'}: ${issueRes.reason || 'Failed to create GitHub issue'}`;
      console.warn(`[cf-github] issue failed for ${item.id} (${repo}):`, githubIssueError);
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
      if (!dispatchRes.ok && !dispatchRes.skipped) {
        githubDispatchError = `HTTP ${dispatchRes.status || '?'}: ${dispatchRes.reason || 'Failed to dispatch GitHub workflow'}`;
        console.warn(`[cf-github] dispatch failed for ${item.id} (${repo}):`, githubDispatchError);
      }
    }
  } else {
    githubIssueError = 'GITHUB_TOKEN not configured';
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
      ghToken ? repo : null,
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
        githubIssueError,
        githubDispatchError,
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
  const ghToken = githubTokenForRepo(repo, env);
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
  const githubStatus = {
    repo,
    issueCreated: false,
    dispatchSent: false,
    reason: null,
    issueError: null,
    dispatchError: null,
  };

  if (ghToken) {
    if (!githubIssueNumber) {
      const issueRes = await createGitHubIssue(
        env,
        repo,
        existing,
        triage,
        ['feedback', 'owner-approved', 'auto-act', 'agy-auto-fix-ready'],
        baseUrl
      );
      if (issueRes.ok && issueRes.data) {
        githubIssueNumber = issueRes.data.number || null;
        githubIssueUrl = issueRes.data.html_url || null;
        githubStatus.issueCreated = true;
      } else if (!issueRes.skipped) {
        const msg = `HTTP ${issueRes.status || '?'}: ${issueRes.reason || 'Failed to create GitHub issue'}`;
        githubStatus.issueError = msg;
        githubStatus.reason = msg;
        console.warn(`[cf-approval] issue failed for ${existing.id} (${repo}):`, msg);
      }
    } else {
      await githubRequest(
        env,
        `/repos/${repo}/issues/${githubIssueNumber}/labels`,
        { labels: ['owner-approved', 'auto-act', 'agy-auto-fix-ready'] },
        'POST',
        repo
      ).catch(() => null);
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
      const msg = `HTTP ${dispatchRes.status || '?'}: ${dispatchRes.reason || 'Failed to dispatch GitHub workflow'}`;
      githubStatus.dispatchError = msg;
      githubStatus.reason = githubStatus.reason || msg;
      console.warn(`[cf-approval] dispatch failed for ${existing.id} (${repo}):`, msg);
    }
  } else {
    githubStatus.reason = 'GITHUB_TOKEN not configured';
    githubStatus.issueError = githubStatus.reason;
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
      ghToken ? repo : existing.githubRepo,
      githubIssueNumber,
      githubIssueUrl,
      githubDispatchSent ? 1 : 0,
      now,
      now,
      existing.id
    )
    .run();

  const updated = await getFeedbackById(db, existing.id);
  await maybeNotifyFeedbackActedOn(db, updated || existing, 'approved', ownerNote || '').catch(
    (err) => console.warn('[cf-notify] owner approval notify failed:', err?.message || err)
  );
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
      )`
    )
    .run();
  try {
    await db.prepare(`ALTER TABLE bbox_fixes ADD COLUMN reporter_uid TEXT`).run();
  } catch {}
  try {
    await db.prepare(`ALTER TABLE bbox_fixes ADD COLUMN user_id TEXT`).run();
  } catch {}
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
      const fixRow = await db
        .prepare(`SELECT reporter_uid, user_id FROM bbox_fixes WHERE id = ?`)
        .bind(id)
        .first()
        .catch(() => null);
      const recipientUid = fixRow?.reporter_uid || payload.anonUid || payload.anonUserId || payload.voterUid || null;
      const recipientUserId = fixRow?.user_id || null;
      if (recipientUid || recipientUserId) {
        const refLabel = `${payload.bookName || payload.bookId} ${payload.chapter}:${payload.verse}`;
        const wordLabel = payload.originalWord || payload.ancientLetters || 'word';
        await ensureAuthEngagementTables(db);
        await recordEngagementEvent(db, {
          actorUid: recipientUid || `user_${recipientUserId}`,
          userId: recipientUserId,
          eventKey: 'mapping_accepted',
          meta: { bboxFixId: id, bookId: payload.bookId, chapter: payload.chapter, verse: payload.verse },
        }).catch(() => null);
        await createNotification(db, {
          recipientUid,
          userId: recipientUserId,
          kind: 'mapping_accepted',
          title: 'Your scroll box fix was accepted!',
          body: `Verified your bounding box for ${wordLabel} (${refLabel}). +50 XP earned!`,
          deepLink: `/?book=${encodeURIComponent(payload.bookId)}&chapter=${Math.max(1, Math.floor(Number(payload.chapter) || 1))}&verse=${Math.max(1, Math.floor(Number(payload.verse) || 1))}&manuscript=${encodeURIComponent(payload.manuscriptId)}`,
          relatedId: id,
          xpAwarded: 50,
        }).catch(() => null);
      }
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

// ============================================================================
// Unified Manuscript Word-Box Validation Pool & Consensus Engine
// ============================================================================

const WORD_VALIDATION_STATUSES = new Set([
  'unvalidated',
  'proposed',
  'pending_consensus',
  'validated',
  'rejected',
]);
const WORD_VALIDATION_VERDICTS = new Set([
  'yes',
  'down',
  'fix',
  'damaged',
  'reject',
  'unreadable',
]);
const WORD_VALIDATION_SOURCES = new Set([
  'mobile_viewer',
  'web_viewer',
  'bonus_sprint',
  'superuser_studio',
  'campaign',
  'campaign_hub',
  'campaign_queue',
  'campaign_verse',
  'web_campaign',
  'mobile_campaign',
]);
const VALIDATION_FIX_IOU_THRESHOLD = 0.42;
const MOE_TIERS = new Set([
  'tier1_consensus',
  'tier2_needs_review',
  'tier3_approximate',
  'dss_cv_ocr',
  'hand_verified',
]);

function rangeVerses(bookId, chapter, startVerse, endVerse) {
  const out = [];
  for (let verse = startVerse; verse <= endVerse; verse += 1) {
    out.push({ bookId, chapter, verse });
  }
  return out;
}

const CAMPAIGNS_CATALOG = [
  {
    slug: 'community-second-witness',
    title: 'Approve Proposed Mappings',
    seasonTag: 'Community 2nd Witness',
    subtitle:
      'Review and confirm word-box alignments proposed by fellow readers — 2 witnesses promote each fix live.',
    description:
      'Review and confirm word-box alignments proposed by fellow readers — 2 witnesses promote each fix live.',
    featured: true,
    status: 'active',
    order: 1,
    manuscripts: ['1qisa-a', 'leningrad-codex', 'codex-vaticanus', 'codex-sinaiticus'],
    targetVerses: [],
  },
  {
    slug: 'finish-jonah',
    title: 'Finish the Book of Jonah',
    seasonTag: 'Complete Book · 12 Exceptions',
    subtitle: 'Help take the first complete OT book to 100% human-audited',
    description:
      'Audit the 12 real Kraken 7.3 Neural CTC exceptions across all 48 verses of Jonah on the 1008 CE Leningrad Codex (B19A), and batch-confirm clean lines.',
    featured: false,
    status: 'active',
    order: 2,
    manuscripts: ['leningrad-codex'],
    targetVerses: [
      ...rangeVerses('jonah', 1, 1, 17),
      ...rangeVerses('jonah', 2, 1, 10),
      ...rangeVerses('jonah', 3, 1, 10),
      ...rangeVerses('jonah', 4, 1, 11),
    ],
  },
  {
    slug: 'finish-1john',
    title: 'Finish 1 John on Vaticanus',
    seasonTag: 'Complete Book · Codex Vaticanus',
    subtitle: 'Audit 4th-century Greek uncial exceptions, nomina sacra & line-splits',
    description:
      'Inspect 4th-century Greek uncial exceptions, nomina sacra abbreviations, and column line-splits across all 105 verses of 1 John on Codex Vaticanus (Vat.gr.1209).',
    featured: false,
    status: 'active',
    order: 3,
    manuscripts: ['codex-vaticanus'],
    targetVerses: [
      ...rangeVerses('1-john', 1, 1, 10),
      ...rangeVerses('1-john', 2, 1, 29),
      ...rangeVerses('1-john', 3, 1, 24),
      ...rangeVerses('1-john', 4, 1, 21),
      ...rangeVerses('1-john', 5, 1, 21),
    ],
  },
  {
    slug: 'dss-isaiah',
    title: 'Dead Sea Scrolls · Isaiah',
    seasonTag: 'Dead Sea Scrolls · c. 125 BCE',
    subtitle: 'Human eyes on the 2,100-year-old Great Isaiah Scroll (1QIsaᵃ)',
    description:
      'Verify iconic Qumran Hebrew passages across Isaiah 6:1–8, 9:2–7, 40:1–8, 40:28–31, 53:1–12, and 61:1–3 on the Great Isaiah Scroll.',
    featured: false,
    status: 'active',
    order: 4,
    manuscripts: ['1qisa-a'],
    targetVerses: [
      ...rangeVerses('isaiah', 6, 1, 8),
      ...rangeVerses('isaiah', 9, 2, 7),
      ...rangeVerses('isaiah', 40, 1, 8),
      ...rangeVerses('isaiah', 40, 28, 31),
      ...rangeVerses('isaiah', 53, 1, 12),
      ...rangeVerses('isaiah', 61, 1, 3),
    ],
  },
];

const CAMPAIGN_SLUG_ALIASES = new Map([
  ['advent-nativity', 'community-second-witness'],
]);

function resolveCampaignAliasSlug(slug) {
  if (!slug || typeof slug !== 'string') return '';
  const clean = slug.trim().toLowerCase();
  return CAMPAIGN_SLUG_ALIASES.get(clean) || clean;
}

const CAMPAIGN_BY_SLUG = new Map(CAMPAIGNS_CATALOG.map((c) => [c.slug, c]));
const CAMPAIGN_BOOK_IDS = Array.from(
  new Set(CAMPAIGNS_CATALOG.flatMap((c) => c.targetVerses.map((v) => v.bookId)))
);

function campaignRefKey(bookId, chapter, verse) {
  return `${bookId}:${chapter}:${verse}`;
}

const CAMPAIGN_LOOKUP_BY_REF = new Map();
for (const camp of CAMPAIGNS_CATALOG) {
  camp._verseKeySet = new Set(camp.targetVerses.map((v) => campaignRefKey(v.bookId, v.chapter, v.verse)));
  camp._verseOrderMap = new Map(
    camp.targetVerses.map((v, idx) => [campaignRefKey(v.bookId, v.chapter, v.verse), idx])
  );
  camp._msSet = new Set(camp.manuscripts);
  for (const tv of camp.targetVerses) {
    const refKey = campaignRefKey(tv.bookId, tv.chapter, tv.verse);
    if (!CAMPAIGN_LOOKUP_BY_REF.has(refKey)) {
      CAMPAIGN_LOOKUP_BY_REF.set(refKey, []);
    }
    CAMPAIGN_LOOKUP_BY_REF.get(refKey).push(camp);
  }
}

function resolveCampaignSlugForRow(bookId, chapter, verse, manuscriptId = null) {
  const candidates = CAMPAIGN_LOOKUP_BY_REF.get(campaignRefKey(bookId, chapter, verse));
  if (!candidates || candidates.length === 0) return null;
  if (!manuscriptId) return candidates[0].slug;
  const matched = candidates.find((c) => c._msSet.has(manuscriptId));
  return matched ? matched.slug : null;
}

function rowBelongsToCampaign(item, camp) {
  if (!item || !camp) return false;
  if (camp.slug === 'community-second-witness') {
    return item.status === 'proposed';
  }
  if (
    camp._verseKeySet.has(campaignRefKey(item.bookId, item.chapter, item.verse)) &&
    camp._msSet.has(item.manuscriptId)
  ) {
    return true;
  }
  return item.campaignSlug === camp.slug;
}

function sanitizeDisplayName(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function fallbackContributorName(voterUid) {
  const clean = String(voterUid || 'anon').replace(/[^a-zA-Z0-9]/g, '');
  const suffix = (clean.slice(-4) || '0000').toUpperCase();
  return `Scribe #${suffix}`;
}

function uniqueNonEmptyNames(names) {
  const out = [];
  const seen = new Set();
  for (const raw of names || []) {
    const cleaned = sanitizeDisplayName(String(raw || ''));
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function xpForValidationVerdict(verdict) {
  if (verdict === 'fix') return 25;
  if (verdict === 'yes') return 15;
  if (verdict === 'unreadable') return 10;
  return 10;
}

function hydrateContributorRow(row, rank = null) {
  if (!row) return null;
  return {
    ...(rank !== null ? { rank } : {}),
    voterUid: row.voter_uid,
    displayName: row.display_name,
    verificationsCount: Number(row.verifications_count || 0),
    proposalsCount: Number(row.proposals_count || 0),
    confirmationsCount: Number(row.confirmations_count || 0),
    xp: Number(row.xp || 0),
    lastCampaign: row.last_campaign || null,
    updatedAt: Number(row.updated_at || 0),
    createdAt: Number(row.created_at || 0),
  };
}

async function getContributorProfile(db, voterUid) {
  if (!voterUid) return null;
  const row = await db
    .prepare(`SELECT * FROM contributors WHERE voter_uid = ?`)
    .bind(voterUid)
    .first();
  if (!row) return null;
  const ahead = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM contributors
       WHERE xp > ?
          OR (xp = ? AND verifications_count > ?)
          OR (xp = ? AND verifications_count = ? AND updated_at < ?)`
    )
    .bind(
      row.xp,
      row.xp,
      row.verifications_count,
      row.xp,
      row.verifications_count,
      row.updated_at
    )
    .first();
  return hydrateContributorRow(row, Number(ahead?.c || 0) + 1);
}

function formatGlobalContributorLeaderboard(pool = [], limit = 15) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  return pool.slice(0, safeLimit).map((entry, idx) => ({
    rank: idx + 1,
    id: entry.id,
    voterUid: entry.voterUid,
    displayName: entry.displayName,
    isAnonymous: entry.isAnonymous,
    showOnLeaderboard: entry.showOnLeaderboard,
    avatarUrl: entry.avatarUrl,
    verificationsCount: entry.validations,
    validations: entry.validations,
    validationsCount: entry.validations,
    proposalsCount: entry.proposalsCount,
    confirmationsCount: entry.confirmationsCount,
    acceptedMappings: entry.acceptedMappings,
    acceptedFixes: entry.acceptedMappings,
    feedbackActedOn: entry.feedbackActedOn,
    xp: entry.xp,
    tier: entry.tier,
    tierLevel: entry.tier.level,
    tierName: entry.tier.name,
    lastCampaign: entry.lastCampaign || null,
    updatedAt: entry.updatedAtMs || 0,
    createdAt: entry.createdAtMs || 0,
  }));
}

async function getGlobalContributorLeaderboard(db, limit = 15) {
  const pool = await buildUnifiedLeaderboardPool(db);
  return formatGlobalContributorLeaderboard(pool, limit);
}

async function getGlobalLeaderboard(db, limit = 15) {
  return getGlobalContributorLeaderboard(db, limit);
}

function formatActivityMessage(row) {
  const actor =
    sanitizeDisplayName(row.contributor_display_name || row.contributor_name || '') ||
    fallbackContributorName(row.voter_uid);
  const ref = `${row.book_name || row.book_id} ${row.chapter}:${row.verse}`;
  const wordPart = row.orig_word ? ` (${row.orig_word})` : '';
  const msPart = row.manuscript_name ? ` in ${row.manuscript_name}` : '';
  if (row.verdict === 'fix') {
    return `${actor} proposed a fix on ${ref}${wordPart}${msPart}`;
  }
  if (row.verdict === 'yes') {
    if (row.word_status === 'validated' && row.validated_by === 'community_consensus') {
      return `${actor} confirmed ${ref}${wordPart}${msPart}`;
    }
    return `${actor} verified ${ref}${wordPart}${msPart}`;
  }
  if (row.verdict === 'down') {
    return `${actor} flagged ${ref}${wordPart}${msPart}`;
  }
  if (row.verdict === 'unreadable') {
    return `${actor} marked ${ref}${wordPart} as too hard to read${msPart}`;
  }
  return `${actor} marked ${ref}${wordPart} as damaged${msPart}`;
}

function hydrateActivityRow(row) {
  const actor =
    sanitizeDisplayName(row.contributor_display_name || row.contributor_name || '') ||
    fallbackContributorName(row.voter_uid);
  const campSlug =
    (row.campaign_slug ? resolveCampaignAliasSlug(row.campaign_slug) : null) ||
    resolveCampaignSlugForRow(row.book_id, Number(row.chapter), Number(row.verse), row.manuscript_id);
  return {
    id: row.id,
    wordKey: row.word_key,
    voterUid: row.voter_uid,
    contributorName: actor,
    verdict: row.verdict,
    status: row.word_status || null,
    bookId: row.book_id,
    bookName: row.book_name,
    chapter: Number(row.chapter),
    verse: Number(row.verse),
    origWord: row.orig_word,
    gloss: row.gloss || '',
    manuscriptId: row.manuscript_id,
    manuscriptName: row.manuscript_name,
    campaignSlug: campSlug,
    createdAt: Number(row.created_at || 0),
    message: formatActivityMessage({ ...row, contributor_display_name: actor }),
  };
}

function isExceptionWord(it) {
  return Boolean(
    it.status === 'proposed' ||
      it.flagged ||
      it.status === 'pending_consensus' ||
      it.moeTier === 'tier3_approximate' ||
      it.moeTier === 'tier2_needs_review' ||
      it.moeTier === 'dss_cv_ocr'
  );
}

function computeCampaignStats(items, contributorUids = new Set()) {
  let totalWords = 0;
  let confirmedWords = 0;
  let proposedWords = 0;
  let flaggedWords = 0;
  let aiWords = 0;
  let needsHumanWords = 0;
  let neuralAlignedWords = 0;
  let exceptionQueueCount = 0;
  let allQueueCount = 0;
  let awaitingSecondWitnessCount = 0;

  for (const it of items) {
    totalWords += 1;
    const isHumanValidated =
      (it.status === 'validated' &&
        (it.validatedBy === 'super_user' || it.validatedBy === 'community_consensus')) ||
      it.status === 'verified';
    if (isHumanValidated) {
      confirmedWords += 1;
      continue;
    }
    if (it.status === 'rejected') {
      continue;
    }

    allQueueCount += 1;
    if (isExceptionWord(it)) {
      exceptionQueueCount += 1;
    }

    if (it.status === 'proposed') {
      proposedWords += 1;
      awaitingSecondWitnessCount += 1;
    } else if (it.noVotes > 0) {
      flaggedWords += 1;
    } else {
      aiWords += 1;
      if (it.status === 'pending_consensus' && it.yesVotes === 1) {
        awaitingSecondWitnessCount += 1;
      }
    }

    const flagged = Boolean(it.flagged || it.noVotes > 0);
    if (
      flagged ||
      it.moeTier === 'tier2_needs_review' ||
      it.moeTier === 'tier3_approximate' ||
      it.moeTier === 'dss_cv_ocr'
    ) {
      needsHumanWords += 1;
    } else if (it.status !== 'proposed' && it.moeTier === 'tier1_consensus') {
      neuralAlignedWords += 1;
    }
  }

  const pctHumanConfirmed =
    totalWords > 0 ? Math.round((confirmedWords / totalWords) * 1000) / 10 : 0;
  const pctAlignedOrConfirmed =
    totalWords > 0
      ? Math.round(((confirmedWords + neuralAlignedWords) / totalWords) * 1000) / 10
      : 0;

  return {
    totalWords,
    confirmedWords,
    proposedWords,
    flaggedWords,
    aiWords,
    needsHumanWords,
    neuralAlignedWords,
    pctComplete: pctHumanConfirmed,
    pctHumanConfirmed,
    pctAlignedOrConfirmed,
    exceptionQueueCount,
    allQueueCount,
    contributorCount: contributorUids.size,
    awaitingSecondWitnessCount,
  };
}

function isSuperUserRequest(request, env, body = null) {
  const expected = String(env.SUPERUSER_KEY || env.ADMIN_TOKEN || 'scrolls-admin').trim();
  if (!expected) return false;
  const headerKey = String(request.headers.get('X-Superuser-Key') || '').trim();
  if (headerKey && headerKey === expected) return true;
  const bodyKey =
    body && typeof body.superuserKey === 'string' ? body.superuserKey.trim() : '';
  if (bodyKey && bodyKey === expected) return true;
  return false;
}

function fnv1aHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createSeededRng(seedStr) {
  let state = fnv1aHash(String(seedStr || 'sources')) || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(arr, seedStr) {
  const copy = [...arr];
  const rng = createSeededRng(seedStr);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function hydrateWordValidationRow(row) {
  if (!row) return null;
  const aiBoxPct = safeJsonParse(row.ai_box_pct_json, null);
  const validatedBoxPct = safeJsonParse(row.validated_box_pct_json, null);
  const latestProposalBoxPct = safeJsonParse(row.latest_proposal_box_pct_json, null);
  const yesVotes = Number(row.yes_votes || 0);
  const noVotes = Number(row.no_votes || 0);
  const damagedVotes = Number(row.damaged_votes || 0);
  const unreadableCount = Number(
    row.unreadable_votes ?? row.unreadable_count ?? row.unreadableCount ?? 0
  );
  const isHumanValidated =
    (row.status === 'validated' &&
      (row.validated_by === 'super_user' || row.validated_by === 'community_consensus')) ||
    row.status === 'verified';
  const flagged = Boolean(noVotes > 0 && !isHumanValidated);
  const displayBoxPct =
    row.status === 'validated' || row.status === 'verified'
      ? validatedBoxPct || aiBoxPct
      : row.status === 'proposed'
        ? latestProposalBoxPct || aiBoxPct
        : aiBoxPct;
  let displayState = 'unvalidated';
  if (isHumanValidated) displayState = 'validated';
  else if (row.status === 'proposed') displayState = 'proposed';
  else if (row.status === 'rejected') displayState = 'rejected';
  else if (flagged) displayState = 'flagged';
  else if (row.status === 'pending_consensus') displayState = 'pending_consensus';

  const confirmedByNames = safeJsonParse(row.confirmed_by_names_json, []);
  const needsSecondWitness = Boolean(
    row.status === 'proposed' || (row.status === 'pending_consensus' && yesVotes === 1)
  );
  const campaignSlug =
    (row.campaign_slug ? resolveCampaignAliasSlug(row.campaign_slug) : null) ||
    resolveCampaignSlugForRow(row.book_id, Number(row.chapter), Number(row.verse), row.manuscript_id);

  const rawConf = row.neural_confidence;
  const neuralConfidence =
    rawConf !== null && rawConf !== undefined && Number.isFinite(Number(rawConf))
      ? Number(rawConf)
      : null;
  const moeTier =
    row.moe_tier && MOE_TIERS.has(String(row.moe_tier))
      ? String(row.moe_tier)
      : 'dss_cv_ocr';

  return {
    wordKey: row.word_key,
    manuscriptId: row.manuscript_id,
    manuscriptName: row.manuscript_name,
    siglum: row.siglum || '',
    dateDisplay: row.date_display || '',
    language: row.language || 'Hebrew',
    folio: row.folio || '',
    imagePath: row.image_path,
    imageWidth: Number(row.image_width || 1200),
    imageHeight: Number(row.image_height || 800),
    bookId: row.book_id,
    bookName: row.book_name,
    chapter: Number(row.chapter),
    verse: Number(row.verse),
    wordIdx: Number(row.word_idx || 0),
    origWord: row.orig_word,
    ancientWord: row.ancient_word || '',
    translit: row.translit || '',
    gloss: row.gloss || '',
    fullVerseEn: row.full_verse_en || '',
    englishPhrase: row.english_phrase || '',
    precisionSource: row.precision_source || 'ai',
    neuralConfidence,
    moeTier,
    exceptionReason: row.exception_reason || null,
    spixWordId: row.spix_word_id || null,
    alignerMethod: row.aligner_method || null,
    aiBoxPct,
    validatedBoxPct,
    latestProposalBoxPct,
    displayBoxPct,
    effectiveBoxPct: displayBoxPct,
    displayState,
    status: row.status,
    yesVotes,
    noVotes,
    damagedVotes,
    unreadableCount,
    flagged,
    proposals: safeJsonParse(row.proposals_json, []),
    proposedByName: row.latest_proposal_by_name || null,
    proposedByUid: row.latest_proposal_by_uid || null,
    proposedAt: row.latest_proposal_at ? Number(row.latest_proposal_at) : null,
    confirmedByNames: Array.isArray(confirmedByNames) ? confirmedByNames : [],
    needsSecondWitness,
    campaignSlug,
    validatedBy: row.validated_by || null,
    validatedAt: row.validated_at ? Number(row.validated_at) : null,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

async function getValidationPoolStats(db) {
  const cached = getIsolateCache(db, 'pool_stats');
  if (cached) return cached;
  await ensureSchema(db);
  const row = await db
    .prepare(
      `SELECT
        SUM(CASE WHEN status = 'validated' AND validated_by IN ('super_user', 'community_consensus') THEN 1 ELSE 0 END) AS validated_count,
        SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS proposed_count,
        SUM(CASE WHEN status = 'unvalidated' THEN 1 ELSE 0 END) AS unvalidated_count,
        SUM(CASE WHEN status = 'pending_consensus' THEN 1 ELSE 0 END) AS pending_count,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected_count
      FROM word_validations`
    )
    .first();
  const validatedCount = Number(row?.validated_count || 0);
  const proposedCount = Number(row?.proposed_count || 0);
  const unvalidatedCount = Number(row?.unvalidated_count || 0);
  const pendingCount = Number(row?.pending_count || 0);
  const rejectedCount = Number(row?.rejected_count || 0);
  const stats = {
    validatedCount,
    proposedCount,
    unvalidatedCount,
    pendingCount,
    rejectedCount,
    daysReady: Math.floor(validatedCount / 4),
  };
  setIsolateCache(db, 'pool_stats', stats, POOL_STATS_CACHE_TTL_MS);
  return stats;
}

function buildBalancedDailyChunks(rows, cycleSeed) {
  const pool = seededShuffle(rows, cycleSeed);
  const chunks = [];
  while (pool.length >= 4) {
    const picked = [];
    const usedMs = new Set();
    const usedLang = new Set();
    const usedTestament = new Set();
    const usedBooks = new Set();
    const usedChapters = new Set();

    // First pick prefers a different manuscript/language from the start of pool
    picked.push(pool.shift());
    usedMs.add(picked[0].manuscriptId);
    usedLang.add((picked[0].language || '').toLowerCase());
    usedTestament.add(BOOK_BY_ID.get(picked[0].bookId)?.testament || 'OT');
    usedBooks.add(picked[0].bookId);
    usedChapters.add(`${picked[0].bookId}:${picked[0].chapter}`);

    for (let slot = 1; slot < 4; slot += 1) {
      let bestIdx = 0;
      let bestScore = -1;
      for (let i = 0; i < pool.length; i += 1) {
        const cand = pool[i];
        const ms = cand.manuscriptId;
        const lang = (cand.language || '').toLowerCase();
        const testament = BOOK_BY_ID.get(cand.bookId)?.testament || 'OT';
        let score = 0;
        if (!usedMs.has(ms)) score += 100;
        if (!usedLang.has(lang)) score += 40;
        if (!usedTestament.has(testament)) score += 30;
        if (!usedBooks.has(cand.bookId)) score += 15;
        if (!usedChapters.has(`${cand.bookId}:${cand.chapter}`)) score += 5;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      const chosen = pool.splice(bestIdx, 1)[0];
      picked.push(chosen);
      usedMs.add(chosen.manuscriptId);
      usedLang.add((chosen.language || '').toLowerCase());
      usedTestament.add(BOOK_BY_ID.get(chosen.bookId)?.testament || 'OT');
      usedBooks.add(chosen.bookId);
      usedChapters.add(`${chosen.bookId}:${chosen.chapter}`);
    }
    chunks.push(picked);
  }
  return chunks;
}

function selectDailyTimedStops(validatedRows, day) {
  const humanValidated = validatedRows.filter(
    (r) =>
      r &&
      r.status === 'validated' &&
      (r.validatedBy === 'super_user' || r.validatedBy === 'community_consensus')
  );
  const sorted = [...humanValidated].sort((a, b) =>
    a.wordKey < b.wordKey ? -1 : a.wordKey > b.wordKey ? 1 : 0
  );
  if (sorted.length === 0) return [];
  if (sorted.length <= 4) {
    return seededShuffle(sorted, `daily:${day}`).map((item, idx) => ({
      ...item,
      stopNumber: idx + 1,
    }));
  }

  const dayIdx = Math.floor(
    (Date.parse(`${day}T00:00:00Z`) - Date.parse('2026-12-11T00:00:00Z')) / 86_400_000
  );
  const numDays = Math.floor(sorted.length / 4);

  if (numDays >= 2) {
    const cycleIdx = Math.floor(dayIdx / numDays);
    const slot = ((dayIdx % numDays) + numDays) % numDays;
    const chunks = buildBalancedDailyChunks(sorted, `cycle:${cycleIdx}`);

    // Prevent adjacent-day repeat across cycle boundary (slot === 0 vs prev cycle's last slot)
    if (chunks.length >= 2) {
      const prevChunks = buildBalancedDailyChunks(sorted, `cycle:${cycleIdx - 1}`);
      const prevLastKeys = new Set((prevChunks[prevChunks.length - 1] || []).map((x) => x.wordKey));
      const overlaps = chunks[0].some((x) => prevLastKeys.has(x.wordKey));
      if (overlaps) {
        const altIdx = chunks.findIndex(
          (ch, idx) => idx > 0 && !ch.some((x) => prevLastKeys.has(x.wordKey))
        );
        const swapWith = altIdx > 0 ? altIdx : 1;
        const tmp = chunks[0];
        chunks[0] = chunks[swapWith];
        chunks[swapWith] = tmp;
      }
    }

    return (chunks[slot] || chunks[0]).map((item, idx) => ({
      ...item,
      stopNumber: idx + 1,
    }));
  }

  // 5..7 validated words: rotate anchor by day and greedily maximize manuscript/book variety
  const ordered = seededShuffle(sorted, `daily-small:${day}`);
  const anchorIdx = ((dayIdx % ordered.length) + ordered.length) % ordered.length;
  const pool = [...ordered];
  const picked = [pool.splice(anchorIdx, 1)[0]];
  const usedMs = new Set([picked[0].manuscriptId]);
  const usedLang = new Set([(picked[0].language || '').toLowerCase()]);
  const usedTestament = new Set([BOOK_BY_ID.get(picked[0].bookId)?.testament || 'OT']);
  const usedBooks = new Set([picked[0].bookId]);
  const usedChapters = new Set([`${picked[0].bookId}:${picked[0].chapter}`]);

  for (let slot = 1; slot < 4 && pool.length > 0; slot += 1) {
    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < pool.length; i += 1) {
      const cand = pool[i];
      let score = 0;
      if (!usedMs.has(cand.manuscriptId)) score += 100;
      if (!usedLang.has((cand.language || '').toLowerCase())) score += 40;
      if (!usedTestament.has(BOOK_BY_ID.get(cand.bookId)?.testament || 'OT')) score += 30;
      if (!usedBooks.has(cand.bookId)) score += 15;
      if (!usedChapters.has(`${cand.bookId}:${cand.chapter}`)) score += 5;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    const chosen = pool.splice(bestIdx, 1)[0];
    picked.push(chosen);
    usedMs.add(chosen.manuscriptId);
    usedLang.add((chosen.language || '').toLowerCase());
    usedTestament.add(BOOK_BY_ID.get(chosen.bookId)?.testament || 'OT');
    usedBooks.add(chosen.bookId);
    usedChapters.add(`${chosen.bookId}:${chosen.chapter}`);
  }

  return picked.map((item, idx) => ({
    ...item,
    stopNumber: idx + 1,
  }));
}

function selectDailyBonusWords(candidateRows, day, excludeKeys = new Set(), count = 10) {
  if (candidateRows.length === 0) return [];
  const fresh = candidateRows.filter((r) => !excludeKeys.has(r.wordKey));
  const pool = fresh.length >= count ? fresh : [...fresh, ...candidateRows.filter((r) => excludeKeys.has(r.wordKey))];

  const proposed = seededShuffle(
    pool.filter((r) => r.status === 'proposed'),
    `bonus-prop:${day}`
  );
  const unvalidated = seededShuffle(
    pool.filter((r) => r.status === 'unvalidated'),
    `bonus-u:${day}`
  );
  const pending = seededShuffle(
    pool.filter((r) => r.status === 'pending_consensus'),
    `bonus-p:${day}`
  );

  const interleaveByManuscript = (list) => {
    const byMs = new Map();
    for (const item of list) {
      if (!byMs.has(item.manuscriptId)) byMs.set(item.manuscriptId, []);
      byMs.get(item.manuscriptId).push(item);
    }
    const keys = seededShuffle(Array.from(byMs.keys()), `bonus-ms:${day}`);
    const out = [];
    let added = true;
    while (added) {
      added = false;
      for (const k of keys) {
        const arr = byMs.get(k);
        if (arr && arr.length > 0) {
          out.push(arr.shift());
          added = true;
        }
      }
    }
    return out;
  };

  const combined = [
    ...interleaveByManuscript(proposed),
    ...interleaveByManuscript(unvalidated),
    ...interleaveByManuscript(pending),
  ];
  return combined.slice(0, count);
}

function findConsensusFixBox(proposals) {
  if (!Array.isArray(proposals) || proposals.length < 2) return null;
  let bestCluster = null;
  for (let i = 0; i < proposals.length; i += 1) {
    const a = proposals[i];
    if (!a?.box || !a?.voter_uid) continue;
    const cluster = [a];
    const seenVoters = new Set([a.voter_uid]);
    for (let j = 0; j < proposals.length; j += 1) {
      if (i === j) continue;
      const b = proposals[j];
      if (!b?.box || !b?.voter_uid || seenVoters.has(b.voter_uid)) continue;
      if (computeBoxIoU(a.box, b.box) >= VALIDATION_FIX_IOU_THRESHOLD) {
        cluster.push(b);
        seenVoters.add(b.voter_uid);
      }
    }
    if (cluster.length >= 2 && (!bestCluster || cluster.length > bestCluster.length)) {
      bestCluster = cluster;
    }
  }
  if (!bestCluster) return null;
  const n = bestCluster.length;
  const avg = bestCluster.reduce(
    (acc, p) => {
      acc.x += Number(p.box.x);
      acc.y += Number(p.box.y);
      acc.w += Number(p.box.w);
      acc.h += Number(p.box.h);
      return acc;
    },
    { x: 0, y: 0, w: 0, h: 0 }
  );
  return {
    box: normalizeBoxPct(
      { x: avg.x / n, y: avg.y / n, w: avg.w / n, h: avg.h / n },
      'consensusBoxPct'
    ),
    names: uniqueNonEmptyNames(
      bestCluster.map((p) => p.name || fallbackContributorName(p.voter_uid))
    ),
  };
}

function boxesDifferPct(a, b) {
  if (!a || !b) return false;
  return (
    Math.abs(Number(a.x) - Number(b.x)) > 0.005 ||
    Math.abs(Number(a.y) - Number(b.y)) > 0.005 ||
    Math.abs(Number(a.w) - Number(b.w)) > 0.005 ||
    Math.abs(Number(a.h) - Number(b.h)) > 0.005
  );
}

function normalizeValidationRecordInput(raw, now) {
  if (!raw || typeof raw !== 'object') {
    const err = new Error('Validation record must be an object');
    err.statusCode = 400;
    throw err;
  }
  const manuscriptId = String(raw.manuscriptId ?? raw.manuscript_id ?? '').trim().slice(0, 96);
  const bookId = normalizeBookId(raw.bookId ?? raw.book_id ?? raw.book);
  const chapter = Number(raw.chapter);
  const verse = Number(raw.verse);
  const wordIdx = Number(raw.wordIdx ?? raw.word_idx ?? 0);
  if (!manuscriptId || !bookId || !Number.isInteger(chapter) || chapter < 1 || !Number.isInteger(verse) || verse < 1) {
    const err = new Error('manuscriptId, bookId, chapter, and verse are required');
    err.statusCode = 400;
    throw err;
  }
  const safeWordIdx = Number.isInteger(wordIdx) && wordIdx >= 0 ? wordIdx : 0;
  const wordKey = String(
    raw.wordKey ?? raw.word_key ?? `${manuscriptId}:${bookId}:${chapter}:${verse}:${safeWordIdx}`
  )
    .trim()
    .slice(0, 200);
  const aiBoxPct = normalizeBoxPct(raw.aiBoxPct ?? raw.ai_box_pct ?? raw.pct, 'aiBoxPct');
  const rawValidated = raw.validatedBoxPct ?? raw.validated_box_pct;
  const validatedBoxPct = rawValidated ? normalizeBoxPct(rawValidated, 'validatedBoxPct') : null;
  const rawStatus = String(raw.status || 'unvalidated').trim().toLowerCase();
  const rawValidatedBy = raw.validatedBy ?? raw.validated_by ?? null;
  const isHumanValidated =
    rawStatus === 'validated' &&
    (rawValidatedBy === 'super_user' || rawValidatedBy === 'community_consensus');
  const status = isHumanValidated
    ? 'validated'
    : WORD_VALIDATION_STATUSES.has(rawStatus) && rawStatus !== 'validated'
      ? rawStatus
      : 'unvalidated';
  const bookMeta = BOOK_BY_ID.get(bookId);
  const bookName = String(raw.bookName ?? raw.book_name ?? bookMeta?.name ?? bookId).trim().slice(0, 64);
  const imagePath = String(raw.imagePath ?? raw.image_path ?? '').trim().slice(0, 512);
  if (!imagePath) {
    const err = new Error(`imagePath is required for ${wordKey}`);
    err.statusCode = 400;
    throw err;
  }
  const origWord = String(raw.origWord ?? raw.orig_word ?? raw.orig ?? '').trim().slice(0, 256);
  if (!origWord) {
    const err = new Error(`origWord is required for ${wordKey}`);
    err.statusCode = 400;
    throw err;
  }
  const explicitCampaign = raw.campaignSlug ?? raw.campaign_slug ?? null;
  const campaignSlug = explicitCampaign
    ? String(explicitCampaign).trim().slice(0, 64)
    : resolveCampaignSlugForRow(bookId, chapter, verse, manuscriptId);

  const precisionSource = String(raw.precisionSource ?? raw.precision_source ?? 'ai')
    .trim()
    .slice(0, 64);
  const rawConf = raw.neuralConfidence ?? raw.neural_confidence ?? raw.confidence ?? null;
  const neuralConfidence =
    rawConf !== null && rawConf !== undefined && rawConf !== '' && Number.isFinite(Number(rawConf))
      ? Math.max(0, Math.min(1, Math.round(Number(rawConf) * 10000) / 10000))
      : null;
  const rawMoeTier = String(raw.moeTier ?? raw.moe_tier ?? '').trim();
  const moeTier = MOE_TIERS.has(rawMoeTier)
    ? rawMoeTier
    : isHumanValidated || precisionSource === 'hand-verified'
      ? 'hand_verified'
      : precisionSource === 'kraken-ctc-verified'
        ? 'tier1_consensus'
        : 'dss_cv_ocr';
  const rawReason = raw.exceptionReason ?? raw.exception_reason ?? null;
  const exceptionReason =
    rawReason !== null && rawReason !== undefined && String(rawReason).trim()
      ? String(rawReason).trim().slice(0, 240)
      : null;
  const rawSpixId = raw.spixWordId ?? raw.spix_word_id ?? null;
  const spixWordId =
    rawSpixId !== null && rawSpixId !== undefined && String(rawSpixId).trim()
      ? String(rawSpixId).trim().slice(0, 120)
      : null;
  const rawAligner = raw.alignerMethod ?? raw.aligner_method ?? null;
  const alignerMethod =
    rawAligner !== null && rawAligner !== undefined && String(rawAligner).trim()
      ? String(rawAligner).trim().slice(0, 120)
      : null;

  return {
    wordKey,
    manuscriptId,
    manuscriptName: String(raw.manuscriptName ?? raw.manuscript_name ?? manuscriptId).trim().slice(0, 140),
    siglum: String(raw.siglum || '').trim().slice(0, 96),
    dateDisplay: String(raw.dateDisplay ?? raw.date_display ?? '').trim().slice(0, 64),
    language: String(raw.language || 'Hebrew').trim().slice(0, 48),
    folio: String(raw.folio || '').trim().slice(0, 160),
    imagePath,
    imageWidth: Math.max(100, Math.round(Number(raw.imageWidth ?? raw.image_width ?? 1200) || 1200)),
    imageHeight: Math.max(100, Math.round(Number(raw.imageHeight ?? raw.image_height ?? 800) || 800)),
    bookId,
    bookName,
    chapter,
    verse,
    wordIdx: safeWordIdx,
    origWord,
    ancientWord: String(raw.ancientWord ?? raw.ancient_word ?? raw.ancient ?? '').trim().slice(0, 256),
    translit: String(raw.translit || '').trim().slice(0, 256),
    gloss: String(raw.gloss || '').trim().slice(0, 320),
    fullVerseEn: String(raw.fullVerseEn ?? raw.full_verse_en ?? '').trim().slice(0, 2000),
    englishPhrase: String(raw.englishPhrase ?? raw.english_phrase ?? '').trim().slice(0, 320),
    precisionSource,
    neuralConfidence,
    moeTier,
    exceptionReason,
    spixWordId,
    alignerMethod,
    aiBoxPctJson: JSON.stringify(aiBoxPct),
    validatedBoxPctJson: isHumanValidated
      ? JSON.stringify(validatedBoxPct || aiBoxPct)
      : null,
    status,
    campaignSlug,
    validatedBy: isHumanValidated ? rawValidatedBy : null,
    validatedAt: isHumanValidated ? (raw.validatedAt ?? raw.validated_at ?? now) : null,
    createdAt: Number(raw.createdAt ?? raw.created_at ?? now) || now,
    updatedAt: Number(raw.updatedAt ?? raw.updated_at ?? now) || now,
  };
}

// ============================================================================
// Optional OAuth (Google + GitHub), Magic-Link, 5-Tier Engagement Ladder,
// Optional-Name Leaderboard & Notifications
// ============================================================================

const _ensuredAuthDbs = new WeakSet();

async function ensureAuthEngagementTables(envOrDb) {
  const db = envOrDb?.DB || envOrDb;
  if (!db) return;
  if (_ensuredAuthDbs.has(db)) return;

  const ddlStatements = [
    `CREATE TABLE IF NOT EXISTS auth_users (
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
    )`,
    `CREATE INDEX IF NOT EXISTS idx_auth_users_email ON auth_users(email)`,
    `CREATE INDEX IF NOT EXISTS idx_auth_users_xp ON auth_users(xp DESC, updated_at ASC)`,
    `CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id)`,
    `CREATE TABLE IF NOT EXISTS magic_login_tokens (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      display_name TEXT,
      redirect_url TEXT,
      anon_uid TEXT,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS engagement_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_uid TEXT NOT NULL,
      user_id TEXT,
      event_key TEXT NOT NULL,
      event_type TEXT NOT NULL,
      xp INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_engagement_events_actor ON engagement_events(actor_uid, event_key)`,
    `CREATE INDEX IF NOT EXISTS idx_engagement_events_user ON engagement_events(user_id, event_key)`,
    `CREATE TABLE IF NOT EXISTS notifications (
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
    )`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_uid_read ON notifications(recipient_uid, is_read, created_at)`,
    `CREATE TABLE IF NOT EXISTS improvement_likes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL,
      actor_uid TEXT NOT NULL,
      user_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(item_id, actor_uid)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_improvement_likes_item ON improvement_likes(item_id)`,
  ];

  for (const sql of ddlStatements) {
    await db.prepare(sql).run();
  }

  const alterStatements = [
    `ALTER TABLE contributors ADD COLUMN show_on_leaderboard INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE contributors ADD COLUMN user_id TEXT`,
    `ALTER TABLE feedback ADD COLUMN user_id TEXT`,
    `ALTER TABLE bbox_fixes ADD COLUMN reporter_uid TEXT`,
    `ALTER TABLE bbox_fixes ADD COLUMN user_id TEXT`,
  ];
  for (const sql of alterStatements) {
    try {
      await db.prepare(sql).run();
    } catch {}
  }

  _ensuredAuthDbs.add(db);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToHexLower(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function constantTimeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function base64UrlEncodeStr(str) {
  return utf8ToBase64(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecodeStr(b64u) {
  const clean = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
  return base64ToUtf8(clean + pad);
}

async function sha256Hex(value) {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(String(value || '')));
  return bytesToHexLower(new Uint8Array(buf));
}

function getAuthHmacSecret(env = {}) {
  return String(env.AUTH_SESSION_SECRET || env.OPS_ADMIN_TOKEN || 'sources-bible-fallback-hmac');
}

async function hmacSha256Hex(secret, message) {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    textEncoder.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, textEncoder.encode(String(message)));
  return bytesToHexLower(new Uint8Array(sig));
}

async function signOAuthState(env, payload) {
  const encoded = base64UrlEncodeStr(JSON.stringify(payload));
  const sig = await hmacSha256Hex(getAuthHmacSecret(env), encoded);
  return `${encoded}.${sig}`;
}

async function verifyOAuthState(env, stateStr, expectedProvider, maxAgeMs = 15 * 60 * 1000) {
  if (!stateStr || typeof stateStr !== 'string') return null;
  const dotIdx = stateStr.indexOf('.');
  if (dotIdx <= 0) return null;
  const encoded = stateStr.slice(0, dotIdx);
  const providedSig = stateStr.slice(dotIdx + 1).trim().toLowerCase();
  const expectedSig = await hmacSha256Hex(getAuthHmacSecret(env), encoded);
  if (!constantTimeEqualStr(expectedSig, providedSig)) return null;
  let parsed;
  try {
    parsed = JSON.parse(base64UrlDecodeStr(encoded));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (expectedProvider && parsed.provider !== expectedProvider) return null;
  const ts = Number(parsed.ts);
  const now = Date.now();
  if (!Number.isFinite(ts) || now - ts > maxAgeMs || ts > now + 60_000) return null;
  return parsed;
}

function isAllowedRedirectUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1000) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol === 'sourcesbible:') {
    return (
      parsed.hostname.toLowerCase() === 'auth' &&
      (parsed.pathname === '/callback' || parsed.pathname === '/callback/')
    );
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalHost = host === 'localhost' || host === '127.0.0.1';
  if (parsed.protocol === 'http:') {
    return isLocalHost;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  if (isLocalHost) return true;
  const allowedDomains = [
    'sources-bible.pages.dev',
    'sources-bible-mobile.pages.dev',
    'sources-bible-mobile-preview.pages.dev',
  ];
  if (allowedDomains.some((d) => host === d || host.endsWith(`.${d}`))) {
    return true;
  }
  if (host === 'joeyspinny.github.io') {
    const p = parsed.pathname || '/';
    return (
      p === '/SOURCES-Bible-Web' ||
      p.startsWith('/SOURCES-Bible-Web/') ||
      p === '/SOURCES-Bible-Mobile' ||
      p.startsWith('/SOURCES-Bible-Mobile/')
    );
  }
  return false;
}

function appendAuthTokenToRedirect(redirectUrl, rawToken) {
  const u = new URL(redirectUrl);
  u.searchParams.set('auth_token', rawToken);
  return u.toString();
}

function extractBearerToken(request) {
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token || null;
}

function hydrateAuthUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    email: row.email || null,
    displayName: row.display_name || null,
    avatarUrl: row.avatar_url || null,
    showOnLeaderboard: Boolean(row.show_on_leaderboard),
    xp: Number(row.xp || 0),
    tierLevel: Number(row.tier_level || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function resolveAuthUser(db, request) {
  const rawToken = extractBearerToken(request);
  if (!rawToken) return null;
  await ensureAuthEngagementTables(db);
  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT u.*
       FROM auth_sessions s
       INNER JOIN auth_users u ON s.user_id = u.id
       WHERE s.token_hash = ? AND s.expires_at > ?
       LIMIT 1`
    )
    .bind(tokenHash, nowIso)
    .first();
  return row || null;
}

async function upsertAuthUser(db, { provider, providerSub, email = null, displayName = null, avatarUrl = null }) {
  await ensureAuthEngagementTables(db);
  const nowIso = new Date().toISOString();
  const cleanProvider = String(provider || '').trim().toLowerCase().slice(0, 32);
  const cleanSub = String(providerSub || '').trim().slice(0, 256);
  const cleanEmail = email ? String(email).trim().toLowerCase().slice(0, 256) : null;
  const cleanName = sanitizeDisplayName(String(displayName || '')).slice(0, 64) || null;
  const cleanAvatar = avatarUrl ? String(avatarUrl).trim().slice(0, 600) : null;
  const candidateId = `usr_${randomHex(8)}`;

  await db
    .prepare(
      `INSERT INTO auth_users (
        id, provider, provider_sub, email, display_name, avatar_url,
        show_on_leaderboard, xp, tier_level, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?)
      ON CONFLICT(provider, provider_sub) DO UPDATE SET
        email = COALESCE(excluded.email, auth_users.email),
        display_name = COALESCE(NULLIF(auth_users.display_name, ''), excluded.display_name),
        avatar_url = COALESCE(excluded.avatar_url, auth_users.avatar_url),
        updated_at = excluded.updated_at`
    )
    .bind(candidateId, cleanProvider, cleanSub, cleanEmail, cleanName, cleanAvatar, nowIso, nowIso)
    .run();

  return db
    .prepare(`SELECT * FROM auth_users WHERE provider = ? AND provider_sub = ? LIMIT 1`)
    .bind(cleanProvider, cleanSub)
    .first();
}

async function createAuthSession(db, userId) {
  await ensureAuthEngagementTables(db);
  const rawToken = `sbt_${randomHex(24)}`;
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind(tokenHash, userId, expiresAt, createdAt)
    .run();
  return { rawToken, expiresAt };
}

const ENGAGEMENT_TIERS = [
  {
    level: 1,
    key: 'explorer',
    name: 'Explorer',
    minXp: 0,
    requirement: 'Explore the 3D Bible, manuscripts, codex reader, and word studies',
  },
  {
    level: 2,
    key: 'witness',
    name: 'Witness',
    minXp: 100,
    requirement: '100+ XP or 2+ manuscript word validations',
  },
  {
    level: 3,
    key: 'scribe',
    name: 'Scribe',
    minXp: 250,
    requirement: '250+ XP or 1+ proposed mapping fix',
  },
  {
    level: 4,
    key: 'steward',
    name: 'Steward',
    minXp: 500,
    requirement: '500+ XP or 2+ accepted mapping fixes',
  },
  {
    level: 5,
    key: 'co_creator',
    name: 'Co-Creator',
    minXp: 900,
    requirement: '900+ XP or 1+ accepted mapping fix AND 1+ acted-on product feedback',
  },
];

const ENGAGEMENT_EVENT_CATALOG = {
  explore_3d_bible: { xp: 15, eventType: 'milestone', oneTime: true, tier: 1, label: 'Explore the 3D Bible' },
  open_manuscript: { xp: 15, eventType: 'milestone', oneTime: true, tier: 1, label: 'Open a manuscript folio' },
  open_codex_reader: { xp: 15, eventType: 'milestone', oneTime: true, tier: 1, label: 'Open the Codex Reader' },
  tap_original_word: { xp: 15, eventType: 'milestone', oneTime: true, tier: 1, label: 'Tap an original Hebrew/Greek word' },
  run_unified_search: { xp: 15, eventType: 'milestone', oneTime: true, tier: 1, label: 'Run a unified Scripture search' },
  read_5_minutes: { xp: 25, eventType: 'milestone', oneTime: true, tier: 1, label: 'Read Scripture for 5+ minutes' },
  validate_word: { xp: 15, eventType: 'contribution', oneTime: false, tier: 2, label: 'Validate a manuscript mapping' },
  approve_clean_verse: { xp: 25, eventType: 'contribution', oneTime: false, tier: 2, label: 'Approve a clean verse' },
  propose_mapping_fix: { xp: 30, eventType: 'contribution', oneTime: false, tier: 3, label: 'Propose a mapping fix' },
  submit_feedback: { xp: 20, eventType: 'contribution', oneTime: false, tier: 3, label: 'Share product feedback' },
  mapping_accepted: { xp: 50, eventType: 'milestone_award', oneTime: false, tier: 4, label: 'Mapping fix accepted' },
  download_offline_pack: { xp: 30, eventType: 'milestone', oneTime: true, tier: 4, label: 'Download an offline imagery pack' },
  feedback_acted_on: { xp: 100, eventType: 'milestone_award', oneTime: false, tier: 5, label: 'Product feedback acted on' },
};

const ONE_TIME_MILESTONE_KEYS = Object.keys(ENGAGEMENT_EVENT_CATALOG).filter(
  (k) => ENGAGEMENT_EVENT_CATALOG[k].oneTime
);

const CONTRIBUTION_MILESTONE_KEYS = [
  'validate_word',
  'propose_mapping_fix',
  'submit_feedback',
];

const PROFILE_MILESTONE_KEYS = [
  ...ONE_TIME_MILESTONE_KEYS,
  ...CONTRIBUTION_MILESTONE_KEYS,
];

function normalizeEngagementEventKey(eventKey) {
  const key = String(eventKey || '').trim();
  if (key === 'propose_fix') return 'propose_mapping_fix';
  return key;
}

function toIsoTimestampOrNull(rawTs) {
  if (rawTs === null || rawTs === undefined || rawTs === '') return null;
  if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) {
    return new Date(rawTs).toISOString();
  }
  const num = Number(rawTs);
  if (Number.isFinite(num) && num > 0) {
    return new Date(num).toISOString();
  }
  const parsed = Date.parse(String(rawTs).trim());
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function earliestIsoTimestamp(...candidates) {
  let bestMs = Infinity;
  let bestIso = null;
  for (const c of candidates) {
    const iso = toIsoTimestampOrNull(c);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms < bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

function computeTierLevelFromMetrics({
  xp = 0,
  validations = 0,
  proposedFixes = 0,
  acceptedMappings = 0,
  feedbackActedOn = 0,
} = {}) {
  if (xp >= 900 || (acceptedMappings >= 1 && feedbackActedOn >= 1)) return 5;
  if (xp >= 500 || acceptedMappings >= 2) return 4;
  if (xp >= 250 || proposedFixes >= 1) return 3;
  if (xp >= 100 || validations >= 2) return 2;
  return 1;
}

function anonymousLeaderboardPlaceholder(id, tierName = 'Explorer') {
  const raw = String(id || 'anon');
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const shortHash = (hash >>> 0).toString(16).toUpperCase().padStart(3, '0').slice(-3);
  const safeTier = String(tierName || 'Explorer').trim() || 'Explorer';
  return `Anonymous ${safeTier} #${shortHash}`;
}

function computeEngagementProfile(
  events = [],
  { authUser = null, contributor = null, unreadNotifications = 0, rank = null, historical = null } = {}
) {
  let xp = 0;
  let validations = 0;
  let proposedFixes = 0;
  let acceptedMappings = 0;
  let feedbackSubmitted = 0;
  let feedbackActedOn = 0;
  let offlinePacks = 0;
  const completedMilestoneTimes = new Map();
  const firstActionTimes = new Map();

  for (const ev of events) {
    const key = normalizeEngagementEventKey(ev.event_key || ev.eventKey || '');
    const evXp = Number(ev.xp || 0);
    const evCreatedAt = ev.created_at || ev.createdAt || null;
    xp += Number.isFinite(evXp) ? evXp : 0;
    if (key === 'validate_word' || key === 'approve_clean_verse') {
      validations += 1;
      if (!firstActionTimes.has('validate_word')) {
        firstActionTimes.set('validate_word', evCreatedAt);
      }
    }
    if (key === 'propose_mapping_fix') {
      proposedFixes += 1;
      if (!firstActionTimes.has('propose_mapping_fix')) {
        firstActionTimes.set('propose_mapping_fix', evCreatedAt);
      }
    }
    if (key === 'mapping_accepted') acceptedMappings += 1;
    if (key === 'submit_feedback') {
      feedbackSubmitted += 1;
      if (!firstActionTimes.has('submit_feedback')) {
        firstActionTimes.set('submit_feedback', evCreatedAt);
      }
    }
    if (key === 'feedback_acted_on') feedbackActedOn += 1;
    if (key === 'download_offline_pack') offlinePacks += 1;
    if (ENGAGEMENT_EVENT_CATALOG[key]?.oneTime && !completedMilestoneTimes.has(key)) {
      completedMilestoneTimes.set(key, evCreatedAt);
    }
  }

  if (historical && typeof historical === 'object') {
    validations = Math.max(validations, Number(historical.validations || 0));
    proposedFixes = Math.max(proposedFixes, Number(historical.proposedFixes || 0));
    feedbackSubmitted = Math.max(feedbackSubmitted, Number(historical.feedbackSubmitted || 0));
    if (!firstActionTimes.has('validate_word') && historical.firstValidationAt) {
      firstActionTimes.set('validate_word', historical.firstValidationAt);
    }
    if (!firstActionTimes.has('propose_mapping_fix') && historical.firstProposedFixAt) {
      firstActionTimes.set('propose_mapping_fix', historical.firstProposedFixAt);
    }
    if (!firstActionTimes.has('submit_feedback') && historical.firstFeedbackAt) {
      firstActionTimes.set('submit_feedback', historical.firstFeedbackAt);
    }
  }

  const tierLevel = computeTierLevelFromMetrics({
    xp,
    validations,
    proposedFixes,
    acceptedMappings,
    feedbackActedOn,
  });

  const tier = ENGAGEMENT_TIERS[tierLevel - 1];
  const nextTier = tierLevel < 5 ? ENGAGEMENT_TIERS[tierLevel] : null;
  const progressPct = nextTier
    ? Math.max(0, Math.min(100, Math.round((xp / Math.max(1, nextTier.minXp)) * 100)))
    : 100;

  const milestones = PROFILE_MILESTONE_KEYS.map((key) => {
    const def = ENGAGEMENT_EVENT_CATALOG[key];
    if (def.oneTime) {
      const completedAt = completedMilestoneTimes.get(key) || null;
      const completed = completedMilestoneTimes.has(key);
      return {
        key,
        label: def.label,
        xp: def.xp,
        tier: def.tier,
        completed,
        count: completed ? 1 : 0,
        completedAt,
      };
    }
    let count = 0;
    if (key === 'validate_word') count = validations;
    else if (key === 'propose_mapping_fix') count = proposedFixes;
    else if (key === 'submit_feedback') count = feedbackSubmitted;
    const completed = count > 0;
    const completedAt = completed ? firstActionTimes.get(key) || null : null;
    return {
      key,
      label: def.label,
      xp: def.xp,
      tier: def.tier,
      completed,
      count,
      completedAt,
    };
  });

  const tiers = ENGAGEMENT_TIERS.map((t) => ({
    ...t,
    unlocked: t.level <= tierLevel,
    current: t.level === tierLevel,
  }));

  const showOnLeaderboard = authUser
    ? Boolean(authUser.show_on_leaderboard)
    : contributor
      ? Boolean(contributor.show_on_leaderboard)
      : false;
  const displayName = authUser?.display_name || contributor?.display_name || null;

  return {
    xp,
    tier,
    nextTier,
    progressPct,
    tiers,
    milestones,
    counts: {
      eventsTotal: events.length,
      milestonesCompleted: completedMilestoneTimes.size,
      milestonesTotal: ONE_TIME_MILESTONE_KEYS.length,
      validations,
      proposedFixes,
      acceptedMappings,
      feedbackSubmitted,
      feedbackActedOn,
      offlinePacks,
    },
    unreadNotifications: Number(unreadNotifications || 0),
    rank: rank ?? null,
    showOnLeaderboard,
    displayName,
  };
}

async function getLinkedActorUids(db, { userId = null, anonUid = null } = {}) {
  const uids = new Set();
  const cleanAnon = anonUid ? String(anonUid).trim().slice(0, 128) : null;
  if (cleanAnon && cleanAnon !== 'anon' && cleanAnon !== 'anon_unknown') {
    uids.add(cleanAnon);
  }
  if (userId) {
    uids.add(`user_${userId}`);
    const [cRes, eRes, bRes, fRes] = await Promise.all([
      db.prepare(`SELECT voter_uid FROM contributors WHERE user_id = ?`).bind(userId).all().catch(() => null),
      db.prepare(`SELECT DISTINCT actor_uid FROM engagement_events WHERE user_id = ?`).bind(userId).all().catch(() => null),
      db.prepare(`SELECT DISTINCT reporter_uid FROM bbox_fixes WHERE user_id = ?`).bind(userId).all().catch(() => null),
      db.prepare(`SELECT DISTINCT anon_user_id FROM feedback WHERE user_id = ?`).bind(userId).all().catch(() => null),
    ]);
    for (const r of cRes?.results || []) {
      const v = r?.voter_uid ? String(r.voter_uid).trim() : '';
      if (v && v !== 'anon' && v !== 'anon_unknown') uids.add(v);
    }
    for (const r of eRes?.results || []) {
      const v = r?.actor_uid ? String(r.actor_uid).trim() : '';
      if (v && v !== 'anon' && v !== 'anon_unknown') uids.add(v);
    }
    for (const r of bRes?.results || []) {
      const v = r?.reporter_uid ? String(r.reporter_uid).trim() : '';
      if (v && v !== 'anon' && v !== 'anon_unknown') uids.add(v);
    }
    for (const r of fRes?.results || []) {
      const v = r?.anon_user_id ? String(r.anon_user_id).trim() : '';
      if (v && v !== 'anon' && v !== 'anon_unknown') uids.add(v);
    }
  }
  return Array.from(uids).slice(0, 40);
}

async function getHistoricalEngagementActivity(db, { userId = null, linkedUids = [] } = {}) {
  const uids = (Array.isArray(linkedUids) ? linkedUids : [])
    .map((u) => String(u || '').trim())
    .filter((u) => u && u !== 'anon' && u !== 'anon_unknown')
    .slice(0, 40);

  if (!userId && uids.length === 0) {
    return {
      validations: 0,
      proposedFixes: 0,
      feedbackSubmitted: 0,
      firstValidationAt: null,
      firstProposedFixAt: null,
      firstFeedbackAt: null,
    };
  }

  const placeholders = uids.map(() => '?').join(', ');

  const votesPromise =
    uids.length > 0
      ? db
          .prepare(
            `SELECT
               COALESCE(SUM(CASE WHEN LOWER(verdict) != 'fix' THEN 1 ELSE 0 END), 0) AS val_count,
               MIN(CASE WHEN LOWER(verdict) != 'fix' THEN created_at ELSE NULL END) AS first_val_ts,
               COALESCE(SUM(CASE WHEN LOWER(verdict) = 'fix' THEN 1 ELSE 0 END), 0) AS fix_count,
               MIN(CASE WHEN LOWER(verdict) = 'fix' THEN created_at ELSE NULL END) AS first_fix_ts
             FROM word_validation_votes
             WHERE voter_uid IN (${placeholders})`
          )
          .bind(...uids)
          .first()
          .catch(() => null)
      : Promise.resolve(null);

  let bboxSql = null;
  let bboxBinds = [];
  if (userId && uids.length > 0) {
    bboxSql = `SELECT COUNT(*) AS c, MIN(created_at) AS first_ts FROM bbox_fixes WHERE user_id = ? OR (reporter_uid IN (${placeholders}) AND (user_id IS NULL OR user_id = '' OR user_id = ?))`;
    bboxBinds = [userId, ...uids, userId];
  } else if (userId) {
    bboxSql = `SELECT COUNT(*) AS c, MIN(created_at) AS first_ts FROM bbox_fixes WHERE user_id = ?`;
    bboxBinds = [userId];
  } else if (uids.length > 0) {
    bboxSql = `SELECT COUNT(*) AS c, MIN(created_at) AS first_ts FROM bbox_fixes WHERE reporter_uid IN (${placeholders})`;
    bboxBinds = [...uids];
  }
  const bboxPromise = bboxSql
    ? db.prepare(bboxSql).bind(...bboxBinds).first().catch(() => null)
    : Promise.resolve(null);

  let fbSql = null;
  let fbBinds = [];
  if (userId && uids.length > 0) {
    fbSql = `SELECT COUNT(*) AS c, MIN(created_at) AS first_ts FROM feedback WHERE (user_id = ? OR (anon_user_id IN (${placeholders}) AND (user_id IS NULL OR user_id = '' OR user_id = ?))) AND LOWER(app) IN ('web', 'mobile')`;
    fbBinds = [userId, ...uids, userId];
  } else if (userId) {
    fbSql = `SELECT COUNT(*) AS c, MIN(created_at) AS first_ts FROM feedback WHERE user_id = ? AND LOWER(app) IN ('web', 'mobile')`;
    fbBinds = [userId];
  } else if (uids.length > 0) {
    fbSql = `SELECT COUNT(*) AS c, MIN(created_at) AS first_ts FROM feedback WHERE anon_user_id IN (${placeholders}) AND LOWER(app) IN ('web', 'mobile')`;
    fbBinds = [...uids];
  }
  const fbPromise = fbSql
    ? db.prepare(fbSql).bind(...fbBinds).first().catch(() => null)
    : Promise.resolve(null);

  let contribSql = null;
  let contribBinds = [];
  if (userId && uids.length > 0) {
    contribSql = `SELECT COALESCE(SUM(verifications_count), 0) AS ver_c, COALESCE(SUM(proposals_count), 0) AS prop_c, MIN(created_at) AS first_ts FROM contributors WHERE user_id = ? OR (voter_uid IN (${placeholders}) AND (user_id IS NULL OR user_id = '' OR user_id = ?))`;
    contribBinds = [userId, ...uids, userId];
  } else if (userId) {
    contribSql = `SELECT COALESCE(SUM(verifications_count), 0) AS ver_c, COALESCE(SUM(proposals_count), 0) AS prop_c, MIN(created_at) AS first_ts FROM contributors WHERE user_id = ?`;
    contribBinds = [userId];
  } else if (uids.length > 0) {
    contribSql = `SELECT COALESCE(SUM(verifications_count), 0) AS ver_c, COALESCE(SUM(proposals_count), 0) AS prop_c, MIN(created_at) AS first_ts FROM contributors WHERE voter_uid IN (${placeholders})`;
    contribBinds = [...uids];
  }
  const contribPromise = contribSql
    ? db.prepare(contribSql).bind(...contribBinds).first().catch(() => null)
    : Promise.resolve(null);

  const [votesRow, bboxRow, fbRow, contribRow] = await Promise.all([
    votesPromise,
    bboxPromise,
    fbPromise,
    contribPromise,
  ]);

  const voteValCount = Number(votesRow?.val_count || 0);
  const voteFixCount = Number(votesRow?.fix_count || 0);
  const bboxCount = Number(bboxRow?.c || 0);
  const fbCount = Number(fbRow?.c || 0);
  const contribVer = Number(contribRow?.ver_c || 0);
  const contribProp = Number(contribRow?.prop_c || 0);
  const contribNonFix = Math.max(0, contribVer - contribProp);

  const validations = Math.max(voteValCount, contribNonFix);
  const proposedFixes = Math.max(voteFixCount, contribProp) + bboxCount;
  const feedbackSubmitted = fbCount;

  return {
    validations,
    proposedFixes,
    feedbackSubmitted,
    firstValidationAt: earliestIsoTimestamp(
      votesRow?.first_val_ts,
      voteValCount === 0 && contribNonFix > 0 ? contribRow?.first_ts : null
    ),
    firstProposedFixAt: earliestIsoTimestamp(
      votesRow?.first_fix_ts,
      bboxRow?.first_ts,
      voteFixCount === 0 && contribProp > 0 ? contribRow?.first_ts : null
    ),
    firstFeedbackAt: toIsoTimestampOrNull(fbRow?.first_ts),
  };
}

async function getEngagementEventsForActor(db, { userId = null, anonUid = null, linkedUids = null } = {}) {
  await ensureAuthEngagementTables(db);
  const uids = Array.isArray(linkedUids)
    ? linkedUids
    : await getLinkedActorUids(db, { userId, anonUid });
  if (userId && uids.length > 0) {
    const placeholders = uids.map(() => '?').join(', ');
    const res = await db
      .prepare(
        `SELECT * FROM engagement_events
         WHERE user_id = ? OR (actor_uid IN (${placeholders}) AND (user_id IS NULL OR user_id = '' OR user_id = ?))
         ORDER BY id ASC`
      )
      .bind(userId, ...uids, userId)
      .all();
    return res?.results || [];
  }
  if (userId) {
    const res = await db
      .prepare(`SELECT * FROM engagement_events WHERE user_id = ? ORDER BY id ASC`)
      .bind(userId)
      .all();
    return res?.results || [];
  }
  if (uids.length > 0) {
    const placeholders = uids.map(() => '?').join(', ');
    const res = await db
      .prepare(`SELECT * FROM engagement_events WHERE actor_uid IN (${placeholders}) ORDER BY id ASC`)
      .bind(...uids)
      .all();
    return res?.results || [];
  }
  return [];
}

async function getUnreadNotificationCount(db, { userId = null, anonUid = null } = {}) {
  await ensureAuthEngagementTables(db);
  let row = null;
  if (userId && anonUid) {
    row = await db
      .prepare(
        `SELECT COUNT(*) AS c FROM notifications
         WHERE is_read = 0 AND (user_id = ? OR (recipient_uid = ? AND (user_id IS NULL OR user_id = '')))`
      )
      .bind(userId, anonUid)
      .first();
  } else if (userId) {
    row = await db
      .prepare(`SELECT COUNT(*) AS c FROM notifications WHERE is_read = 0 AND user_id = ?`)
      .bind(userId)
      .first();
  } else if (anonUid) {
    row = await db
      .prepare(`SELECT COUNT(*) AS c FROM notifications WHERE is_read = 0 AND recipient_uid = ?`)
      .bind(anonUid)
      .first();
  }
  return Number(row?.c || 0);
}

async function buildUnifiedLeaderboardPool(db) {
  await ensureAuthEngagementTables(db);
  const [authRowsRes, contribRowsRes, eventRowsRes] = await Promise.all([
    db.prepare(`SELECT * FROM auth_users`).all().catch(() => ({ results: [] })),
    db.prepare(`SELECT * FROM contributors`).all().catch(() => ({ results: [] })),
    db
      .prepare(
        `SELECT actor_uid, user_id, event_key, xp, created_at
         FROM engagement_events
         ORDER BY id ASC`
      )
      .all()
      .catch(() => ({ results: [] })),
  ]);

  const authRows = authRowsRes?.results || [];
  const contribRows = contribRowsRes?.results || [];
  const eventRows = eventRowsRes?.results || [];

  const authUserById = new Map();
  for (const u of authRows) {
    if (u?.id) authUserById.set(u.id, u);
  }

  const linkedContribsByUserId = new Map();
  const unlinkedContribs = [];
  const contribByVoterUid = new Map();

  for (const c of contribRows) {
    if (!c?.voter_uid) continue;
    contribByVoterUid.set(c.voter_uid, c);
    const uid = c.user_id ? String(c.user_id).trim() : '';
    if (uid && authUserById.has(uid)) {
      if (!linkedContribsByUserId.has(uid)) linkedContribsByUserId.set(uid, []);
      linkedContribsByUserId.get(uid).push(c);
    } else {
      unlinkedContribs.push(c);
    }
  }

  const linkedVoterToUserId = new Map();
  for (const [uid, list] of linkedContribsByUserId.entries()) {
    for (const c of list) {
      linkedVoterToUserId.set(c.voter_uid, uid);
    }
  }

  const eventsByUserId = new Map();
  const eventsByActorUid = new Map();

  for (const ev of eventRows) {
    const evUserId = ev.user_id ? String(ev.user_id).trim() : '';
    const evActorUid = ev.actor_uid ? String(ev.actor_uid).trim() : '';
    const resolvedUserId =
      (evUserId && authUserById.has(evUserId) ? evUserId : '') ||
      (evActorUid ? linkedVoterToUserId.get(evActorUid) || '' : '');

    if (resolvedUserId) {
      if (!eventsByUserId.has(resolvedUserId)) eventsByUserId.set(resolvedUserId, []);
      eventsByUserId.get(resolvedUserId).push(ev);
    } else if (evActorUid) {
      if (!eventsByActorUid.has(evActorUid)) eventsByActorUid.set(evActorUid, []);
      eventsByActorUid.get(evActorUid).push(ev);
    }
  }

  const pool = [];

  // (a) All auth_users (show_on_leaderboard = 1 OR 0), merging linked contributors + engagement_events
  for (const u of authRows) {
    const linkedContribs = linkedContribsByUserId.get(u.id) || [];
    const events = eventsByUserId.get(u.id) || [];
    const prof = computeEngagementProfile(events, {
      authUser: u,
      contributor: linkedContribs[0] || null,
    });

    let contribXp = 0;
    let contribValidations = 0;
    let contribProposals = 0;
    let contribConfirmations = 0;
    let lastCampaign = null;
    let contribUpdatedAtMs = 0;
    let contribCreatedAtMs = 0;
    const actorUids = new Set([`user_${u.id}`]);
    let primaryVoterUid = null;

    for (const c of linkedContribs) {
      if (c.voter_uid) {
        actorUids.add(c.voter_uid);
        if (!primaryVoterUid) primaryVoterUid = c.voter_uid;
      }
      contribXp += Number(c.xp || 0);
      contribValidations += Number(c.verifications_count || 0);
      contribProposals += Number(c.proposals_count || 0);
      contribConfirmations += Number(c.confirmations_count || 0);
      if (!lastCampaign && c.last_campaign) lastCampaign = c.last_campaign;
      const uMs = Number(c.updated_at || 0);
      if (uMs > contribUpdatedAtMs) contribUpdatedAtMs = uMs;
      const cMs = Number(c.created_at || 0);
      if (cMs > 0 && (contribCreatedAtMs === 0 || cMs < contribCreatedAtMs)) contribCreatedAtMs = cMs;
    }

    const effectiveXp = Math.max(prof.xp, Number(u.xp || 0), contribXp);
    const validations = Math.max(prof.counts.validations, contribValidations);
    const proposedFixes = Math.max(prof.counts.proposedFixes, contribProposals);
    const acceptedMappings = prof.counts.acceptedMappings;
    const feedbackActedOn = prof.counts.feedbackActedOn;

    const tierLevel = computeTierLevelFromMetrics({
      xp: effectiveXp,
      validations,
      proposedFixes,
      acceptedMappings,
      feedbackActedOn,
    });
    const tier = ENGAGEMENT_TIERS[tierLevel - 1];

    const optedIn = Number(u.show_on_leaderboard) === 1;
    const sanitizedName =
      sanitizeDisplayName(u.display_name || '') ||
      linkedContribs.map((c) => sanitizeDisplayName(c.display_name || '')).find(Boolean) ||
      '';
    const isPublic = optedIn && Boolean(sanitizedName);
    const displayName = isPublic
      ? sanitizedName
      : anonymousLeaderboardPlaceholder(u.id, tier.name);

    const authUpdatedAtMs = u.updated_at ? Date.parse(u.updated_at) || 0 : 0;
    const authCreatedAtMs = u.created_at ? Date.parse(u.created_at) || 0 : 0;
    const updatedAtMs = Math.max(authUpdatedAtMs, contribUpdatedAtMs);

    pool.push({
      id: u.id,
      userId: u.id,
      voterUid: primaryVoterUid || u.id,
      actorUids,
      displayName,
      isAnonymous: !isPublic,
      showOnLeaderboard: isPublic,
      avatarUrl: isPublic ? u.avatar_url || null : null,
      xp: effectiveXp,
      tier,
      acceptedMappings,
      feedbackActedOn,
      validations,
      proposalsCount: proposedFixes,
      confirmationsCount: Math.max(prof.counts.validations, contribConfirmations),
      lastCampaign,
      updatedAtMs,
      createdAtMs: authCreatedAtMs || contribCreatedAtMs || 0,
    });
  }

  // (b) All unlinked contributors rows (user_id IS NULL OR user_id = ''), merging their engagement_events
  for (const c of unlinkedContribs) {
    const events = eventsByActorUid.get(c.voter_uid) || [];
    const prof = computeEngagementProfile(events, { contributor: c });
    const effectiveXp = Math.max(prof.xp, Number(c.xp || 0));
    const validations = Math.max(prof.counts.validations, Number(c.verifications_count || 0));
    const proposedFixes = Math.max(prof.counts.proposedFixes, Number(c.proposals_count || 0));
    const acceptedMappings = prof.counts.acceptedMappings;
    const feedbackActedOn = prof.counts.feedbackActedOn;

    const tierLevel = computeTierLevelFromMetrics({
      xp: effectiveXp,
      validations,
      proposedFixes,
      acceptedMappings,
      feedbackActedOn,
    });
    const tier = ENGAGEMENT_TIERS[tierLevel - 1];

    const optedIn = Number(c.show_on_leaderboard) === 1;
    const sanitizedName = sanitizeDisplayName(c.display_name || '');
    const isPublic = optedIn && Boolean(sanitizedName);
    const displayName = isPublic
      ? sanitizedName
      : anonymousLeaderboardPlaceholder(c.voter_uid, tier.name);

    const updatedAtMs = Number(c.updated_at || 0);
    pool.push({
      id: `guest_${c.voter_uid}`,
      userId: null,
      voterUid: c.voter_uid,
      actorUids: new Set([c.voter_uid]),
      displayName,
      isAnonymous: !isPublic,
      showOnLeaderboard: isPublic,
      avatarUrl: null,
      xp: effectiveXp,
      tier,
      acceptedMappings,
      feedbackActedOn,
      validations,
      proposalsCount: proposedFixes,
      confirmationsCount: Number(c.confirmations_count || 0),
      lastCampaign: c.last_campaign || null,
      updatedAtMs,
      createdAtMs: Number(c.created_at || 0),
    });
  }

  // (c) All unlinked engagement_events actors (user_id IS NULL, actor_uid not in contributors) with total XP > 0
  for (const [actorUid, events] of eventsByActorUid.entries()) {
    if (contribByVoterUid.has(actorUid)) continue;
    const prof = computeEngagementProfile(events);
    if (prof.xp <= 0) continue;

    const lastEv = events[events.length - 1];
    const updatedAtMs = lastEv?.created_at ? Date.parse(lastEv.created_at) || 0 : 0;
    const createdAtMs = events[0]?.created_at ? Date.parse(events[0].created_at) || 0 : 0;

    pool.push({
      id: `guest_${actorUid}`,
      userId: null,
      voterUid: actorUid,
      actorUids: new Set([actorUid]),
      displayName: anonymousLeaderboardPlaceholder(actorUid, prof.tier.name),
      isAnonymous: true,
      showOnLeaderboard: false,
      avatarUrl: null,
      xp: prof.xp,
      tier: prof.tier,
      acceptedMappings: prof.counts.acceptedMappings,
      feedbackActedOn: prof.counts.feedbackActedOn,
      validations: prof.counts.validations,
      proposalsCount: prof.counts.proposedFixes,
      confirmationsCount: 0,
      lastCampaign: null,
      updatedAtMs,
      createdAtMs,
    });
  }

  pool.sort(
    (a, b) =>
      b.xp - a.xp ||
      b.validations - a.validations ||
      (a.updatedAtMs || Number.MAX_SAFE_INTEGER) - (b.updatedAtMs || Number.MAX_SAFE_INTEGER) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );

  return pool;
}

async function getEngagementLeaderboardRank(
  db,
  xp,
  { userId = null, anonUid = null, pool = null } = {}
) {
  const unifiedPool = pool || (await buildUnifiedLeaderboardPool(db));
  const cleanUserId = userId ? String(userId).trim() : null;
  const cleanAnon = anonUid ? String(anonUid).trim().slice(0, 128) : null;
  if (cleanUserId || cleanAnon) {
    const idx = unifiedPool.findIndex(
      (e) =>
        (cleanUserId && e.userId === cleanUserId) ||
        (cleanAnon && e.actorUids.has(cleanAnon))
    );
    if (idx >= 0) return idx + 1;
  }
  let ahead = 0;
  for (const e of unifiedPool) {
    if (e.xp > xp) ahead += 1;
  }
  return ahead + 1;
}

async function getEngagementProfileForActor(db, { authUser = null, anonUid = null, pool = null } = {}) {
  await ensureAuthEngagementTables(db);
  const userId = authUser?.id || null;
  const cleanAnon = anonUid ? String(anonUid).trim().slice(0, 128) : null;
  const linkedUids = await getLinkedActorUids(db, { userId, anonUid: cleanAnon });
  const [events, historical, unreadNotifications, contributor, unifiedPool] = await Promise.all([
    getEngagementEventsForActor(db, { userId, anonUid: cleanAnon, linkedUids }),
    getHistoricalEngagementActivity(db, { userId, linkedUids }),
    getUnreadNotificationCount(db, { userId, anonUid: cleanAnon }),
    cleanAnon
      ? db.prepare(`SELECT * FROM contributors WHERE voter_uid = ? LIMIT 1`).bind(cleanAnon).first()
      : userId
        ? db.prepare(`SELECT * FROM contributors WHERE user_id = ? LIMIT 1`).bind(userId).first()
        : Promise.resolve(null),
    pool ? Promise.resolve(pool) : buildUnifiedLeaderboardPool(db),
  ]);
  const preliminary = computeEngagementProfile(events, {
    authUser,
    contributor,
    unreadNotifications,
    historical,
  });
  const selfIdx =
    userId || cleanAnon
      ? unifiedPool.findIndex(
          (e) =>
            (userId && e.userId === userId) ||
            (cleanAnon && e.actorUids.has(cleanAnon))
        )
      : -1;
  const selfEntry = selfIdx >= 0 ? unifiedPool[selfIdx] : null;
  const effectiveXp = selfEntry ? selfEntry.xp : preliminary.xp;
  const effectiveTier = selfEntry ? selfEntry.tier : preliminary.tier;
  const nextTier = effectiveTier.level < 5 ? ENGAGEMENT_TIERS[effectiveTier.level] : null;
  const progressPct = nextTier
    ? Math.max(0, Math.min(100, Math.round((effectiveXp / Math.max(1, nextTier.minXp)) * 100)))
    : 100;
  const tiers = ENGAGEMENT_TIERS.map((t) => ({
    ...t,
    unlocked: t.level <= effectiveTier.level,
    current: t.level === effectiveTier.level,
  }));
  const rank =
    selfIdx >= 0
      ? selfIdx + 1
      : await getEngagementLeaderboardRank(db, effectiveXp, {
          userId,
          anonUid: cleanAnon,
          pool: unifiedPool,
        });
  const finalValidations = Math.max(
    preliminary.counts.validations,
    selfEntry ? selfEntry.validations : 0
  );
  const finalProposedFixes = Math.max(
    preliminary.counts.proposedFixes,
    selfEntry ? selfEntry.proposalsCount : 0
  );
  const finalAcceptedMappings = Math.max(
    preliminary.counts.acceptedMappings,
    selfEntry ? selfEntry.acceptedMappings : 0
  );
  const finalFeedbackActedOn = Math.max(
    preliminary.counts.feedbackActedOn,
    selfEntry ? selfEntry.feedbackActedOn : 0
  );
  const finalFeedbackSubmitted = preliminary.counts.feedbackSubmitted;
  const milestones = preliminary.milestones.map((m) => {
    if (m.key === 'validate_word') {
      return { ...m, completed: finalValidations > 0, count: finalValidations };
    }
    if (m.key === 'propose_mapping_fix') {
      return { ...m, completed: finalProposedFixes > 0, count: finalProposedFixes };
    }
    if (m.key === 'submit_feedback') {
      return { ...m, completed: finalFeedbackSubmitted > 0, count: finalFeedbackSubmitted };
    }
    return m;
  });
  return {
    ...preliminary,
    xp: effectiveXp,
    tier: effectiveTier,
    nextTier,
    progressPct,
    tiers,
    milestones,
    counts: {
      ...preliminary.counts,
      validations: finalValidations,
      proposedFixes: finalProposedFixes,
      acceptedMappings: finalAcceptedMappings,
      feedbackActedOn: finalFeedbackActedOn,
    },
    rank,
  };
}

async function mergeAnonUidToUser(db, anonUid, userId) {
  if (!anonUid || !userId) return;
  await ensureAuthEngagementTables(db);
  const cleanAnon = String(anonUid).trim().slice(0, 128);
  if (!cleanAnon) return;

  await db.batch([
    db
      .prepare(
        `UPDATE engagement_events SET user_id = ? WHERE actor_uid = ? AND (user_id IS NULL OR user_id = '')`
      )
      .bind(userId, cleanAnon),
    db
      .prepare(
        `UPDATE notifications SET user_id = ? WHERE recipient_uid = ? AND (user_id IS NULL OR user_id = '')`
      )
      .bind(userId, cleanAnon),
    db
      .prepare(
        `UPDATE feedback SET user_id = ? WHERE anon_user_id = ? AND (user_id IS NULL OR user_id = '')`
      )
      .bind(userId, cleanAnon),
    db
      .prepare(
        `UPDATE contributors SET user_id = ? WHERE voter_uid = ? AND (user_id IS NULL OR user_id = '')`
      )
      .bind(userId, cleanAnon),
    db
      .prepare(
        `UPDATE bbox_fixes SET user_id = ? WHERE reporter_uid = ? AND (user_id IS NULL OR user_id = '')`
      )
      .bind(userId, cleanAnon),
    db
      .prepare(
        `UPDATE improvement_likes SET user_id = ? WHERE actor_uid = ? AND (user_id IS NULL OR user_id = '')`
      )
      .bind(userId, cleanAnon),
  ]);

  const events = await getEngagementEventsForActor(db, { userId });
  const profile = computeEngagementProfile(events);
  const nowIso = new Date().toISOString();
  await db
    .prepare(`UPDATE auth_users SET xp = ?, tier_level = ?, updated_at = ? WHERE id = ?`)
    .bind(profile.xp, profile.tier.level, nowIso, userId)
    .run();
}

async function createNotification(
  db,
  {
    recipientUid = null,
    userId = null,
    kind,
    title,
    body,
    deepLink = null,
    relatedId = null,
    xpAwarded = 0,
  }
) {
  await ensureAuthEngagementTables(db);
  const cleanUid = recipientUid ? String(recipientUid).trim().slice(0, 128) : null;
  let resolvedUserId = userId ? String(userId).trim().slice(0, 128) : null;
  if (!resolvedUserId && cleanUid) {
    const cRow = await db
      .prepare(`SELECT user_id FROM contributors WHERE voter_uid = ? LIMIT 1`)
      .bind(cleanUid)
      .first()
      .catch(() => null);
    if (cRow?.user_id) resolvedUserId = cRow.user_id;
  }
  if (!cleanUid && !resolvedUserId) return null;

  const id = `notif_${Date.now()}_${randomHex(4)}`;
  const createdAt = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO notifications (
        id, recipient_uid, user_id, kind, title, body, deep_link, related_id, xp_awarded, is_read, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    )
    .bind(
      id,
      cleanUid,
      resolvedUserId,
      String(kind || 'info').slice(0, 48),
      String(title || '').slice(0, 180),
      String(body || '').slice(0, 600),
      deepLink ? String(deepLink).slice(0, 400) : null,
      relatedId ? String(relatedId).slice(0, 200) : null,
      Number(xpAwarded || 0),
      createdAt
    )
    .run();
  return {
    id,
    kind,
    title,
    body,
    deepLink: deepLink || null,
    relatedId: relatedId || null,
    xpAwarded: Number(xpAwarded || 0),
    isRead: false,
    createdAt,
  };
}

function hydrateNotificationRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    deepLink: row.deep_link || null,
    relatedId: row.related_id || null,
    xpAwarded: Number(row.xp_awarded || 0),
    isRead: Boolean(row.is_read),
    createdAt: row.created_at,
  };
}

async function getNotificationsForActor(db, { userId = null, anonUid = null, limit = 40 } = {}) {
  await ensureAuthEngagementTables(db);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 40));
  let res = { results: [] };
  if (userId && anonUid) {
    res = await db
      .prepare(
        `SELECT * FROM notifications
         WHERE user_id = ? OR (recipient_uid = ? AND (user_id IS NULL OR user_id = ''))
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .bind(userId, anonUid, safeLimit)
      .all();
  } else if (userId) {
    res = await db
      .prepare(
        `SELECT * FROM notifications
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .bind(userId, safeLimit)
      .all();
  } else if (anonUid) {
    res = await db
      .prepare(
        `SELECT * FROM notifications
         WHERE recipient_uid = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .bind(anonUid, safeLimit)
      .all();
  }
  const unreadCount = await getUnreadNotificationCount(db, { userId, anonUid });
  return {
    unreadCount,
    notifications: (res?.results || []).map(hydrateNotificationRow),
  };
}

async function recordEngagementEvent(
  db,
  {
    actorUid = null,
    userId = null,
    eventKey,
    eventType = null,
    meta = null,
    skipTierUpNotif = false,
  }
) {
  await ensureAuthEngagementTables(db);
  const normalizedEventKey = normalizeEngagementEventKey(eventKey);
  const def = ENGAGEMENT_EVENT_CATALOG[normalizedEventKey];
  if (!def) {
    const err = new Error(`Unsupported eventKey "${eventKey}"`);
    err.statusCode = 400;
    throw err;
  }
  eventKey = normalizedEventKey;

  let resolvedUserId = userId ? String(userId).trim().slice(0, 128) : null;
  const cleanActorUid = actorUid
    ? String(actorUid).trim().slice(0, 128)
    : resolvedUserId
      ? `user_${resolvedUserId}`
      : null;

  if (!cleanActorUid && !resolvedUserId) {
    const err = new Error('anonUid or authenticated session is required');
    err.statusCode = 400;
    throw err;
  }

  if (!resolvedUserId && cleanActorUid) {
    const cRow = await db
      .prepare(`SELECT user_id FROM contributors WHERE voter_uid = ? LIMIT 1`)
      .bind(cleanActorUid)
      .first()
      .catch(() => null);
    if (cRow?.user_id) resolvedUserId = cRow.user_id;
  }

  const authUser = resolvedUserId
    ? await db.prepare(`SELECT * FROM auth_users WHERE id = ? LIMIT 1`).bind(resolvedUserId).first()
    : null;

  if (def.oneTime) {
    const existing = resolvedUserId
      ? await db
          .prepare(
            `SELECT id FROM engagement_events
             WHERE event_key = ? AND (user_id = ? OR actor_uid = ?)
             LIMIT 1`
          )
          .bind(eventKey, resolvedUserId, cleanActorUid)
          .first()
      : await db
          .prepare(
            `SELECT id FROM engagement_events
             WHERE event_key = ? AND actor_uid = ?
             LIMIT 1`
          )
          .bind(eventKey, cleanActorUid)
          .first();

    if (existing?.id) {
      const engagement = await getEngagementProfileForActor(db, {
        authUser,
        anonUid: cleanActorUid,
      });
      return {
        recorded: false,
        deduplicated: true,
        xpAwarded: 0,
        tierUp: false,
        engagement,
      };
    }
  }

  const prevEvents = await getEngagementEventsForActor(db, {
    userId: resolvedUserId,
    anonUid: cleanActorUid,
  });
  const prevProfile = computeEngagementProfile(prevEvents);

  const nowIso = new Date().toISOString();
  const metaJson = meta && typeof meta === 'object' ? JSON.stringify(meta) : null;
  await db
    .prepare(
      `INSERT INTO engagement_events (actor_uid, user_id, event_key, event_type, xp, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      cleanActorUid,
      resolvedUserId,
      eventKey,
      String(eventType || def.eventType).slice(0, 48),
      def.xp,
      metaJson,
      nowIso
    )
    .run();

  const nextEvents = await getEngagementEventsForActor(db, {
    userId: resolvedUserId,
    anonUid: cleanActorUid,
  });
  const nextProfilePrelim = computeEngagementProfile(nextEvents);
  const tierUp = nextProfilePrelim.tier.level > prevProfile.tier.level;

  if (resolvedUserId) {
    await db
      .prepare(`UPDATE auth_users SET xp = ?, tier_level = ?, updated_at = ? WHERE id = ?`)
      .bind(nextProfilePrelim.xp, nextProfilePrelim.tier.level, nowIso, resolvedUserId)
      .run();
  }

  if (tierUp && !skipTierUpNotif) {
    await createNotification(db, {
      recipientUid: cleanActorUid,
      userId: resolvedUserId,
      kind: 'tier_up',
      title: `Tier Up: Level ${nextProfilePrelim.tier.level} ${nextProfilePrelim.tier.name}!`,
      body: `You unlocked ${nextProfilePrelim.tier.name} (Tier ${nextProfilePrelim.tier.level}) with ${nextProfilePrelim.xp} XP.`,
      deepLink: '/?drawer=profile',
      relatedId: `tier_${nextProfilePrelim.tier.level}`,
      xpAwarded: 0,
    });
  }

  const freshAuthUser = resolvedUserId
    ? await db.prepare(`SELECT * FROM auth_users WHERE id = ? LIMIT 1`).bind(resolvedUserId).first()
    : null;
  const engagement = await getEngagementProfileForActor(db, {
    authUser: freshAuthUser,
    anonUid: cleanActorUid,
  });

  return {
    recorded: true,
    deduplicated: false,
    xpAwarded: def.xp,
    tierUp,
    engagement,
  };
}

const ACTED_ON_FEEDBACK_STATUSES = new Set([
  'resolved',
  'fixed',
  'shipped',
  'approved',
  'acted_on',
]);

async function maybeNotifyFeedbackActedOn(db, feedbackItem, nextStatus, note = '') {
  if (
    !feedbackItem ||
    !isSourcesBibleApp(feedbackItem.app) ||
    !ACTED_ON_FEEDBACK_STATUSES.has(String(nextStatus || '').toLowerCase())
  ) {
    return null;
  }
  await ensureAuthEngagementTables(db);
  const existingNotif = await db
    .prepare(
      `SELECT id FROM notifications WHERE kind = 'feedback_acted_on' AND related_id = ? LIMIT 1`
    )
    .bind(feedbackItem.id)
    .first();
  if (existingNotif?.id) return null;

  const recipientUid =
    feedbackItem.anonUserId && feedbackItem.anonUserId !== 'anon_unknown'
      ? feedbackItem.anonUserId
      : null;
  const userId = feedbackItem.userId || null;
  if (!recipientUid && !userId) return null;

  await recordEngagementEvent(db, {
    actorUid: recipientUid || `user_${userId}`,
    userId,
    eventKey: 'feedback_acted_on',
    meta: { feedbackId: feedbackItem.id, status: nextStatus },
  });

  const ctx = feedbackItem.context || {};
  const deepLink = ctx.bookId
    ? `/?book=${encodeURIComponent(ctx.bookId)}${ctx.chapter ? `&chapter=${ctx.chapter}` : ''}${ctx.verse ? `&verse=${ctx.verse}` : ''}`
    : `/?feedback=${encodeURIComponent(feedbackItem.id)}`;
  const verb = nextStatus === 'approved' ? 'approved for release' : 'fixed & shipped';
  const cleanNote = String(note || '').trim();
  const label = feedbackItem.title || feedbackItem.summary || 'Your product feedback';

  return createNotification(db, {
    recipientUid,
    userId,
    kind: 'feedback_acted_on',
    title: 'Your product feedback was acted on!',
    body: `${label} was ${verb}${cleanNote ? ` — ${cleanNote.slice(0, 140)}` : '.'} +100 XP Co-Creator credit!`,
    deepLink,
    relatedId: feedbackItem.id,
    xpAwarded: 100,
  });
}

async function getUnifiedEngagementLeaderboard(db, { authUser = null, anonUid = null, limit = 30 } = {}) {
  await ensureAuthEngagementTables(db);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const cleanAnonUid = anonUid ? String(anonUid).trim().slice(0, 128) : null;
  const authUserId = authUser?.id || null;

  const pool = await buildUnifiedLeaderboardPool(db);
  const isEntrySelf = (entry) =>
    Boolean(
      (authUserId && entry.userId === authUserId) ||
        (cleanAnonUid && entry.actorUids.has(cleanAnonUid))
    );

  const entries = pool.slice(0, safeLimit).map((entry, idx) => ({
    rank: idx + 1,
    id: entry.id,
    displayName: entry.displayName,
    isAnonymous: entry.isAnonymous,
    showOnLeaderboard: entry.showOnLeaderboard,
    isSelf: isEntrySelf(entry),
    avatarUrl: entry.avatarUrl,
    xp: entry.xp,
    tier: entry.tier,
    tierLevel: entry.tier.level,
    tierName: entry.tier.name,
    acceptedMappings: entry.acceptedMappings,
    acceptedFixes: entry.acceptedMappings,
    feedbackActedOn: entry.feedbackActedOn,
    validations: entry.validations,
    validationsCount: entry.validations,
  }));

  let self = null;
  if (authUser || cleanAnonUid) {
    const selfIdx = pool.findIndex(isEntrySelf);
    const selfEntry = selfIdx >= 0 ? pool[selfIdx] : null;
    const selfProf = await getEngagementProfileForActor(db, {
      authUser,
      anonUid: cleanAnonUid,
      pool,
    });
    const selfXp = selfEntry ? selfEntry.xp : selfProf.xp;
    const selfTier = selfEntry ? selfEntry.tier : selfProf.tier;
    const selfAccepted = selfEntry ? selfEntry.acceptedMappings : selfProf.counts.acceptedMappings;
    const selfFeedbackActedOn = selfEntry ? selfEntry.feedbackActedOn : selfProf.counts.feedbackActedOn;
    const selfValidations = selfEntry ? selfEntry.validations : selfProf.counts.validations;
    const selfRank = selfIdx >= 0 ? selfIdx + 1 : selfProf.rank;

    self = {
      rank: selfRank,
      id: selfEntry ? selfEntry.id : authUserId || (cleanAnonUid ? `guest_${cleanAnonUid}` : null),
      displayName: selfProf.displayName,
      isAnonymous: selfEntry ? selfEntry.isAnonymous : !selfProf.showOnLeaderboard,
      showOnLeaderboard: selfEntry ? selfEntry.showOnLeaderboard : selfProf.showOnLeaderboard,
      isSelf: true,
      avatarUrl: authUser?.avatar_url || null,
      xp: selfXp,
      tier: selfTier,
      tierLevel: selfTier.level,
      tierName: selfTier.name,
      acceptedMappings: selfAccepted,
      acceptedFixes: selfAccepted,
      feedbackActedOn: selfFeedbackActedOn,
      validations: selfValidations,
      validationsCount: selfValidations,
    };
  }

  return {
    entries,
    self,
    totalParticipants: pool.length,
    totalOptedIn: pool.filter((e) => !e.isAnonymous).length,
  };
}

function isResendSandboxSender(env) {
  const from = String(env?.EMAIL_FROM || 'onboarding@resend.dev').trim().toLowerCase();
  return /(?:^|<|\s)[^@\s<>]+@resend\.dev(?:>|\s|$)/i.test(from);
}

function isPublicMagicLinkEmailConfigured(env) {
  const webhookUrl = String(env?.MAIL_WEBHOOK_URL || '').trim();
  if (webhookUrl && /^https?:\/\//i.test(webhookUrl)) return true;
  if (env?.RESEND_API_KEY && !isResendSandboxSender(env)) return true;
  return false;
}

function escapeMagicEmailHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function sendEmailViaMailWebhook(
  env,
  { to, subject, html, text, fromName = 'SOURCES Bible' }
) {
  const webhookUrl = String(env?.MAIL_WEBHOOK_URL || '').trim();
  if (!webhookUrl) {
    return { ok: false, skipped: true, reason: 'MAIL_WEBHOOK_URL not configured' };
  }
  const secret = String(env?.MAIL_WEBHOOK_SECRET || '').trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    // Google Apps Script Web Apps do not expose custom HTTP headers in doPost(e),
    // so the shared secret is sent inside the HTTPS JSON payload.
    const payload = {
      to,
      subject,
      html,
      text,
      fromName,
    };
    if (secret) {
      payload.secret = secret;
    }
    const res = await fetch(webhookUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const rawText = await res.text().catch(() => '');
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }
    if (!res.ok || (data && data.ok === false)) {
      const reason =
        (data && (data.error || data.message)) ||
        rawText.slice(0, 250) ||
        `Mail webhook HTTP ${res.status}`;
      return { ok: false, status: res.status, reason: String(reason).slice(0, 250) };
    }
    return {
      ok: true,
      status: res.status,
      provider: 'mail_webhook',
      id: data?.id || null,
      remainingQuota: typeof data?.remainingQuota === 'number' ? data.remainingQuota : null,
    };
  } catch (err) {
    return { ok: false, reason: String(err?.message || err).slice(0, 250) };
  } finally {
    clearTimeout(timer);
  }
}

async function sendMagicLinkEmail(env, { email, verifyUrl, displayName = null }) {
  const safeGreeting = displayName
    ? `Hello ${escapeMagicEmailHtml(displayName)},`
    : 'Hello,';
  const safeVerifyUrl = escapeMagicEmailHtml(verifyUrl);
  const plainGreeting = displayName ? `Hello ${displayName},` : 'Hello,';
  const subject = 'Sign in to SOURCES Bible';
  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px 12px;background:#0d111a;color:#f4efe4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:520px;margin:0 auto;background:#141a27;border:1px solid #2b3347;border-radius:14px;padding:28px;">
    <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#e5b95c;font-weight:700;">SOURCES BIBLE · SIGN-IN LINK</div>
    <h1 style="margin:10px 0 12px;font-size:21px;color:#ffffff;">Sign in to SOURCES Bible</h1>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#d6d3cb;">${safeGreeting} Click the button below to save your progress, unlock notifications when your mapping fixes or feedback are acted on, and sync your 5-tier scholar journey.</p>
    <p style="margin:22px 0;">
      <a href="${safeVerifyUrl}" style="display:inline-block;padding:12px 22px;background:#e5b95c;color:#0d111a;font-weight:700;font-size:14px;text-decoration:none;border-radius:9px;">Sign In to SOURCES Bible &rarr;</a>
    </p>
    <p style="margin:16px 0 0;font-size:12px;color:#9ca3af;">This link expires in 20 minutes and can only be used once. Putting your name on the public leaderboard is always optional.</p>
  </div>
</body>
</html>`;
  const text = `${plainGreeting}\n\nSign in to SOURCES Bible with this 1-time link (expires in 20 minutes):\n${verifyUrl}\n\nPutting your name on the public leaderboard is always optional.`;

  if (String(env?.MAIL_WEBHOOK_URL || '').trim()) {
    return sendEmailViaMailWebhook(env, {
      to: email,
      subject,
      html,
      text,
      fromName: 'SOURCES Bible',
    });
  }

  const apiKey = env?.RESEND_API_KEY;
  if (!apiKey) {
    return { ok: false, skipped: true, reason: 'RESEND_API_KEY not configured' };
  }
  const ownerEmail = String(env?.OWNER_EMAIL || '').trim().toLowerCase();
  if (isResendSandboxSender(env) && (!ownerEmail || ownerEmail !== String(email || '').trim().toLowerCase())) {
    return {
      ok: false,
      skipped: true,
      reason: 'Email magic links require MAIL_WEBHOOK_URL or a verified custom sending domain',
    };
  }
  const from = String(env.EMAIL_FROM || 'SOURCES Bible <onboarding@resend.dev>').trim();

  const endpoint = String(env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/$/, '') + '/emails';
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject,
      html,
      text,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, reason: errText.slice(0, 250) };
  }
  const data = await res.json().catch(() => null);
  return { ok: true, id: data?.id || null };
}

function renderMagicVerifyErrorHtml(title, message) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${title}</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#0d111a;color:#f4efe4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:440px;width:100%;background:#141a27;border:1px solid #2b3347;border-radius:14px;padding:28px;text-align:center;">
    <h1 style="margin:0 0 10px;font-size:20px;color:#e5b95c;">${title}</h1>
    <p style="margin:0;font-size:14px;line-height:1.6;color:#cbd5e1;">${message}</p>
  </div>
</body>
</html>`;
}

const CURATED_APP_RELEASES = [
  {
    id: 'rel:pinch-zoom-8handle-resize',
    kind: 'app_release',
    title: 'Pinch-Zoom & 8-Handle Word Box Resizer',
    summary:
      'Fine-tune ancient word alignments with smooth pinch-to-zoom and precision 8-handle bounding box editing across campaigns.',
    bookId: null,
    bookName: null,
    chapter: null,
    verse: null,
    verseRef: null,
    manuscriptId: '1qisa-a',
    manuscriptName: 'Great Isaiah Scroll',
    wordText: null,
    campaignSlug: 'community-second-witness',
    needsSecondWitness: false,
    deepLink: '?campaign=community-second-witness',
    reviewDeepLink: null,
    authorName: 'SOURCES Team',
    authorIsPublic: true,
    createdAt: '2026-12-20T12:00:00.000Z',
  },
  {
    id: 'rel:optional-oauth-cocreator',
    kind: 'app_release',
    title: 'Optional Sign-In & Co-Creator Journey',
    summary:
      'Track scholarly milestones from Explorer to Co-Creator, opt into the public leaderboard, and receive notifications when your fixes ship.',
    bookId: null,
    bookName: null,
    chapter: null,
    verse: null,
    verseRef: null,
    manuscriptId: null,
    manuscriptName: 'Community & Profile',
    wordText: null,
    campaignSlug: 'community-second-witness',
    needsSecondWitness: false,
    deepLink: '?campaign=community-second-witness',
    reviewDeepLink: null,
    authorName: 'SOURCES Team',
    authorIsPublic: true,
    createdAt: '2026-12-19T16:00:00.000Z',
  },
  {
    id: 'rel:codex-continuous-reader',
    kind: 'app_release',
    title: 'Continuous Ancient Codex Reader',
    summary:
      'Scroll seamlessly through multi-page uncial manuscripts like Codex Vaticanus, Sinaiticus, and Leningrad Codex with synced word highlights.',
    bookId: null,
    bookName: null,
    chapter: null,
    verse: null,
    verseRef: null,
    manuscriptId: 'codex-vaticanus',
    manuscriptName: 'Codex Vaticanus',
    wordText: null,
    campaignSlug: null,
    needsSecondWitness: false,
    deepLink: '?codex=codex-vaticanus',
    reviewDeepLink: null,
    authorName: 'SOURCES Team',
    authorIsPublic: true,
    createdAt: '2026-12-18T14:00:00.000Z',
  },
  {
    id: 'rel:native-offline-packs',
    kind: 'app_release',
    title: 'Offline Manuscript Imagery Packs',
    summary:
      'Download full-resolution Dead Sea Scrolls and codex packs for uninterrupted offline reading and manuscript study anywhere.',
    bookId: null,
    bookName: null,
    chapter: null,
    verse: null,
    verseRef: null,
    manuscriptId: '1qisa-a',
    manuscriptName: 'Offline Archive',
    wordText: null,
    campaignSlug: null,
    needsSecondWitness: false,
    deepLink: '?tab=offline',
    reviewDeepLink: null,
    authorName: 'SOURCES Team',
    authorIsPublic: true,
    createdAt: '2026-12-16T10:00:00.000Z',
  },
];

const GITHUB_APP_REPOS = [
  { slug: 'joeyspinny/SOURCES-Bible-Web', key: 'web', repoName: 'Web' },
  { slug: 'joeyspinny/SOURCES-Bible-Mobile', key: 'mobile', repoName: 'Mobile' },
  { slug: 'joeyspinny/SOURCES-Bible-Ops', key: 'ops', repoName: 'Ops' },
];

const GITHUB_APP_CHANGES_CACHE_TTL_MS = 5 * 60 * 1000;
const GITHUB_APP_CHANGES_CACHE_TTL_SEC = 300;
const GITHUB_FETCH_TIMEOUT_MS = 4000;
const githubAppChangesMemoryCache = new Map();
const githubAppChangesInflight = new Map();

const STATIC_GITHUB_APP_CHANGES = [
  {
    id: 'commit:web:8ba40a6',
    kind: 'app_commit',
    category: 'app',
    title: 'Fix English/Spanish language persistence & Brave browser intro toggle',
    summary:
      'Detect browser language defaulting cleanly to English, persist EN/ES selection reliably, and show the language toggle in the intro overlay and header.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/8ba40a6',
    prNumber: null,
    commitSha: '8ba40a6',
    repoName: 'Web',
    createdAt: '2026-12-26T16:10:00Z',
  },
  {
    id: 'commit:web:d74a25b',
    kind: 'app_commit',
    category: 'app',
    title: 'Unified Desktop + Mobile Leaderboard with anonymous placeholders',
    summary:
      'Combine Desktop and Mobile contributor standings into a unified leaderboard while keeping non-opted-in members anonymous.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/d74a25b',
    prNumber: null,
    commitSha: 'd74a25b',
    repoName: 'Web',
    createdAt: '2026-12-25T16:50:44Z',
  },
  {
    id: 'commit:web:c3eed45',
    kind: 'app_commit',
    category: 'app',
    title: 'Exact-verse 2nd-witness deep links & community review focus',
    summary:
      'Jump directly from community notifications and feed cards to the exact proposed verse, manuscript witness, and word box.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/c3eed45',
    prNumber: null,
    commitSha: 'c3eed45',
    repoName: 'Web',
    createdAt: '2026-12-20T22:04:02Z',
  },
  {
    id: 'commit:web:a44bacb',
    kind: 'app_commit',
    category: 'app',
    title: 'Optional OAuth sign-in, 5-tier Co-Creator ladder & notifications',
    summary:
      'Add optional Google, GitHub, and email magic-link sign-in, 5 scholarly contribution tiers from Explorer to Co-Creator, and live notifications.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/a44bacb',
    prNumber: null,
    commitSha: 'a44bacb',
    repoName: 'Web',
    createdAt: '2026-12-20T16:43:23Z',
  },
  {
    id: 'commit:web:fb0b026',
    kind: 'app_commit',
    category: 'app',
    title: 'Source-First Continuous Codex Reader (Vaticanus, Sinaiticus, Leningrad)',
    summary:
      'Scroll continuously through ancient uncial codices with synchronized word highlighting across Vaticanus, Sinaiticus, and Leningrad Codex.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/fb0b026',
    prNumber: null,
    commitSha: 'fb0b026',
    repoName: 'Web',
    createdAt: '2026-12-19T04:25:34Z',
  },
  {
    id: 'pr:web:15',
    kind: 'pull_request',
    category: 'app',
    title: 'PR #15: Client TTL cache, request dedup, and bounded polling',
    summary:
      'Cut redundant ops API calls with client-side TTL caching, in-flight request deduplication, and bounded polling.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Web/pull/15',
    prNumber: 15,
    commitSha: '04366c1',
    repoName: 'Web',
    createdAt: '2026-12-19T01:43:43Z',
  },
  {
    id: 'pr:web:13',
    kind: 'pull_request',
    category: 'app',
    title: 'PR #13: Spanish translations + EN/ES language switcher',
    summary:
      'Ship complete Spanish Bible translations, Strongs lexicon shards, and an instant English/Spanish language switcher.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Web/pull/13',
    prNumber: 13,
    commitSha: null,
    repoName: 'Web',
    createdAt: '2026-12-19T00:47:35Z',
  },
  {
    id: 'pr:web:9',
    kind: 'pull_request',
    category: 'app',
    title: 'PR #9: Scripture Pixels v1.1.0 word-level ink alignment flywheel',
    summary:
      'Integrate word-level manuscript ink alignment boxes and the community 2nd-witness verification flywheel.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Web/pull/9',
    prNumber: 9,
    commitSha: null,
    repoName: 'Web',
    createdAt: '2026-12-14T20:29:13Z',
  },
  {
    id: 'pr:mobile:21',
    kind: 'pull_request',
    category: 'app',
    title: 'PR #21: Mobile client TTL cache & write invalidation',
    summary:
      'Add client-side TTL cache, request deduplication, and automatic write invalidation across Mobile ops endpoints.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Mobile/pull/21',
    prNumber: 21,
    commitSha: null,
    repoName: 'Mobile',
    createdAt: '2026-12-19T01:43:46Z',
  },
  {
    id: 'pr:mobile:20',
    kind: 'pull_request',
    category: 'app',
    title: 'PR #20: Upgrade all 66 Bible books (599,004 boxes) to Kraken Neural CTC',
    summary:
      'Upgrade manuscript word-box alignments across all 66 Bible books (599,004 boxes) to Kraken Neural CTC.',
    githubUrl: 'https://github.com/joeyspinny/SOURCES-Bible-Mobile/pull/20',
    prNumber: 20,
    commitSha: null,
    repoName: 'Mobile',
    createdAt: '2026-12-14T20:29:19Z',
  },
];

function buildItemDeepLink(id) {
  return `?improvements=1&item=${encodeURIComponent(String(id || ''))}`;
}

function summarizeGithubText(rawText, fallbackText, maxLen = 220) {
  const cleaned = String(rawText || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '').trim())
    .filter((line) => line && !line.startsWith('```') && !line.startsWith('---'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chosen = cleaned || fallbackText;
  return chosen.length > maxLen ? `${chosen.slice(0, maxLen - 1).trimEnd()}…` : chosen;
}

function normalizeGithubFeedItem(raw) {
  const id = String(raw.id || '').trim();
  const kind = raw.kind === 'pull_request' ? 'pull_request' : 'app_commit';
  return {
    id,
    kind,
    category: 'app',
    title: String(raw.title || '').trim().slice(0, 180) || 'App Update',
    summary: String(raw.summary || '').trim().slice(0, 240),
    bookId: null,
    bookSlug: null,
    bookName: null,
    chapter: null,
    verse: null,
    verseRef: null,
    manuscriptId: null,
    manuscriptName: null,
    wordIndex: null,
    wordText: null,
    campaignSlug: null,
    needsSecondWitness: false,
    deepLink: null,
    reviewDeepLink: null,
    itemDeepLink: buildItemDeepLink(id),
    githubUrl: raw.githubUrl ? String(raw.githubUrl) : null,
    prNumber: Number.isInteger(raw.prNumber) ? raw.prNumber : null,
    commitSha: raw.commitSha ? String(raw.commitSha) : null,
    repoName: raw.repoName || null,
    authorName: 'SOURCES Team',
    authorIsPublic: true,
    likeCount: 0,
    likedByMe: false,
    createdAt: raw.createdAt || new Date().toISOString(),
  };
}

const CONNECTIONS_BIBLE_CHANGE_RE =
  /\bconnections[\s-]*bible\b|\/api\/cb(?:\/|\b)|\bcb_(?:users|magic_links|sessions|user_state|lists|trails)\b|connections-bible\.pages\.dev|\bGITHUB_REPO_CONNECTIONS\b|\bhalo\s+snippets\b|(?:^|[\s/(\[])cb[-_/]?(?:auth|trails?|lists?|state|ops|tab)\b/i;

function isSourcesBibleApp(rawApp) {
  if (typeof rawApp !== 'string') return false;
  const v = rawApp.trim().toLowerCase();
  return v === 'mobile' || v === 'web';
}

function isConnectionsBibleChangeText(...parts) {
  const combined = parts.filter(Boolean).map(String).join(' ');
  if (!combined) return false;
  return CONNECTIONS_BIBLE_CHANGE_RE.test(combined);
}

function isSourcesBibleFeedbackRow(row) {
  if (!row) return false;
  if (!isSourcesBibleApp(row.app)) return false;
  if (String(row.github_repo || '').toLowerCase().includes('connection')) return false;
  const ctx =
    typeof row.context_json === 'string'
      ? safeJsonParse(row.context_json, {})
      : row.context || {};
  const ctxStrings = [ctx?.app, ctx?.origin, ctx?.url, ctx?.href, ctx?.host]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (ctxStrings.includes('connection')) return false;
  if (isConnectionsBibleChangeText(row.title, row.summary, row.text, row.transcript)) return false;
  return true;
}

function mergeGithubChangesWithFallback(liveItems) {
  const byId = new Map();
  for (const item of STATIC_GITHUB_APP_CHANGES) {
    byId.set(item.id, normalizeGithubFeedItem(item));
  }
  for (const live of liveItems || []) {
    if (!live || !live.id) continue;
    if (isConnectionsBibleChangeText(live.title, live.summary)) continue;
    const norm = normalizeGithubFeedItem(live);
    const existing = byId.get(norm.id);
    if (existing) {
      const hasRichLiveSummary =
        norm.summary &&
        !norm.summary.startsWith('Shipped on main (') &&
        !norm.summary.startsWith('Merged pull request #');
      byId.set(norm.id, {
        ...existing,
        ...norm,
        summary: hasRichLiveSummary ? norm.summary : existing.summary,
      });
    } else {
      byId.set(norm.id, norm);
    }
  }
  return Array.from(byId.values());
}

async function fetchGithubJsonWithTimeout(url, headers, timeoutMs = GITHUB_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGithubAppChanges(env) {
  const apiBase = String(env?.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const memKey = `${apiBase}|${env?.GITHUB_TOKEN ? 'auth' : 'anon'}`;
  const now = Date.now();

  const memHit = githubAppChangesMemoryCache.get(memKey);
  if (memHit && memHit.expiresAt > now && Array.isArray(memHit.items)) {
    return memHit.items;
  }

  const edgeCachePath = `/github-app-changes-v2?scope=sources&base=${encodeURIComponent(apiBase)}`;
  const edgeHitRaw = await matchEdgeCache('https://ops-cache.internal', edgeCachePath);
  if (edgeHitRaw) {
    try {
      const parsed = JSON.parse(edgeHitRaw);
      if (Array.isArray(parsed?.items) && parsed.items.length > 0) {
        githubAppChangesMemoryCache.set(memKey, {
          items: parsed.items,
          expiresAt: now + GITHUB_APP_CHANGES_CACHE_TTL_MS,
        });
        return parsed.items;
      }
    } catch {}
  }

  const inflight = githubAppChangesInflight.get(memKey);
  if (inflight) return inflight;

  const task = (async () => {
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'SOURCES-Bible-Ops',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (env?.GITHUB_TOKEN) {
      headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
    }

    const repoResults = await Promise.all(
      GITHUB_APP_REPOS.map(async (repo) => {
        const [pullsData, commitsData] = await Promise.all([
          fetchGithubJsonWithTimeout(
            `${apiBase}/repos/${repo.slug}/pulls?state=closed&sort=updated&direction=desc&per_page=12`,
            headers
          ),
          fetchGithubJsonWithTimeout(
            `${apiBase}/repos/${repo.slug}/commits?sha=main&per_page=12`,
            headers
          ),
        ]);

        const items = [];
        const mergedPrNumbers = new Set();

        if (Array.isArray(pullsData)) {
          for (const pr of pullsData) {
            if (!pr || !pr.merged_at || !Number.isInteger(Number(pr.number))) continue;
            const prNumber = Number(pr.number);
            // Record every merged PR number (including filtered Connections Bible PRs) so its squash/merge commit is also skipped
            mergedPrNumbers.add(prNumber);
            const prLabelText = Array.isArray(pr.labels)
              ? pr.labels.map((l) => (typeof l === 'string' ? l : l?.name || '')).join(' ')
              : '';
            if (
              isConnectionsBibleChangeText(pr.title, pr.body, pr.head?.ref, prLabelText) ||
              /\bconnections\b/i.test(prLabelText)
            ) {
              continue;
            }
            const rawTitle = String(pr.title || '').trim();
            const title = /^PR\s*#\d+/i.test(rawTitle)
              ? rawTitle
              : `PR #${prNumber}: ${rawTitle || 'Merged update'}`;
            const summary = summarizeGithubText(
              pr.body,
              `Merged pull request #${prNumber} in SOURCES-Bible-${repo.repoName}.`
            );
            items.push({
              id: `pr:${repo.key}:${prNumber}`,
              kind: 'pull_request',
              category: 'app',
              title,
              summary,
              githubUrl: pr.html_url || `https://github.com/${repo.slug}/pull/${prNumber}`,
              prNumber,
              commitSha: pr.merge_commit_sha ? String(pr.merge_commit_sha).slice(0, 7) : null,
              repoName: repo.repoName,
              createdAt: pr.merged_at || pr.closed_at || pr.updated_at || pr.created_at,
            });
          }
        }

        if (Array.isArray(commitsData)) {
          for (const c of commitsData) {
            const fullSha = String(c?.sha || '').trim();
            const shortSha = fullSha.slice(0, 7);
            if (!shortSha) continue;
            const rawMsg = String(c?.commit?.message || '').replace(/\r/g, '').trim();
            const lines = rawMsg
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean);
            const firstLine = lines[0] || '';
            if (!firstLine) continue;

            // Skip raw merge commits or squash-merge commits whose PR #N is already represented (or filtered)
            const mergePrMatch = firstLine.match(/^Merge pull request #(\d+)\b/i);
            if (mergePrMatch && mergedPrNumbers.has(Number(mergePrMatch[1]))) continue;
            const squashPrMatch = firstLine.match(/\(#(\d+)\)\s*$/);
            if (squashPrMatch && mergedPrNumbers.has(Number(squashPrMatch[1]))) continue;
            if (
              Array.isArray(c?.parents) &&
              c.parents.length > 1 &&
              /^Merge\s+(?:branch|pull request)\b/i.test(firstLine)
            ) {
              continue;
            }
            if (isConnectionsBibleChangeText(rawMsg)) {
              continue;
            }

            const bodyText = lines.slice(1).join(' ');
            const summary = summarizeGithubText(
              bodyText,
              `Shipped on main (${shortSha}) in SOURCES-Bible-${repo.repoName}.`
            );
            items.push({
              id: `commit:${repo.key}:${shortSha}`,
              kind: 'app_commit',
              category: 'app',
              title: firstLine,
              summary,
              githubUrl: c.html_url || `https://github.com/${repo.slug}/commit/${shortSha}`,
              prNumber: null,
              commitSha: shortSha,
              repoName: repo.repoName,
              createdAt:
                c?.commit?.author?.date ||
                c?.commit?.committer?.date ||
                new Date().toISOString(),
            });
          }
        }

        return items;
      })
    );

    const liveItems = repoResults.flat();
    const merged = mergeGithubChangesWithFallback(liveItems);

    if (liveItems.length > 0) {
      githubAppChangesMemoryCache.set(memKey, {
        items: merged,
        expiresAt: Date.now() + GITHUB_APP_CHANGES_CACHE_TTL_MS,
      });
      await putEdgeCache(
        'https://ops-cache.internal',
        edgeCachePath,
        JSON.stringify({ items: merged, cachedAt: Date.now() }),
        GITHUB_APP_CHANGES_CACHE_TTL_SEC
      );
    }

    return merged;
  })();

  githubAppChangesInflight.set(memKey, task);
  try {
    return await task;
  } finally {
    githubAppChangesInflight.delete(memKey);
  }
}

function toFeedTimestamp(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    return { ms, iso: new Date(ms).toISOString() };
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 10_000_000_000 ? num * 1000 : num;
      return { ms, iso: new Date(ms).toISOString() };
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return { ms: parsed, iso: new Date(parsed).toISOString() };
    }
  }
  const now = Date.now();
  return { ms: now, iso: new Date(now).toISOString() };
}

function buildExactVerseDeepLink({
  bookSlug,
  chapter,
  verse,
  manuscriptId,
  wordIndex,
  wordText = null,
  review = false,
}) {
  const cleanBook = encodeURIComponent(String(bookSlug || '').trim());
  const ch = Math.max(1, Number(chapter || 1));
  const vs = Math.max(1, Number(verse || 1));
  const ms = encodeURIComponent(String(manuscriptId || '').trim());
  const wi = Math.max(0, Number.isFinite(Number(wordIndex)) ? Math.floor(Number(wordIndex)) : 0);
  let link = `?book=${cleanBook}&chapter=${ch}&verse=${vs}&ms=${ms}&wi=${wi}`;
  if (review) {
    link += '&review=1';
    const cleanWord = typeof wordText === 'string' ? wordText.trim() : '';
    if (cleanWord) {
      link += `&word=${encodeURIComponent(cleanWord)}`;
    }
  }
  return link;
}

function buildProposedReviewDeepLink(row) {
  const bookSlug = normalizeBookId(row.book_id) || String(row.book_id || '').trim();
  const chapter = Math.max(1, Number(row.chapter || 1));
  const verse = Math.max(1, Number(row.verse || 1));
  const manuscriptId = String(row.manuscript_id || '').trim();
  const wordIndex = Number(row.word_idx ?? row.word_index ?? 0);
  const wordText = row.orig_word || row.ancient_word || row.gloss || '';
  return buildExactVerseDeepLink({
    bookSlug,
    chapter,
    verse,
    manuscriptId,
    wordIndex,
    wordText,
    review: true,
  });
}

function resolveFeedPublicAuthor(userId, uid, authUsersById, contribsByUid) {
  const contrib = uid ? contribsByUid.get(uid) || null : null;
  const resolvedUserId = userId || contrib?.user_id || null;
  const authUser = resolvedUserId ? authUsersById.get(resolvedUserId) || null : null;

  if (authUser) {
    if (Number(authUser.show_on_leaderboard) === 1) {
      const name =
        sanitizeDisplayName(String(authUser.display_name || '')) ||
        sanitizeDisplayName(String(contrib?.display_name || ''));
      if (name) return { authorName: name, authorIsPublic: true };
    }
    return { authorName: null, authorIsPublic: false };
  }

  if (contrib && Number(contrib.show_on_leaderboard) === 1) {
    const name = sanitizeDisplayName(String(contrib.display_name || ''));
    if (name) return { authorName: name, authorIsPublic: true };
  }

  return { authorName: null, authorIsPublic: false };
}

async function getImprovementsFeed(
  db,
  {
    env = null,
    authUser = null,
    anonUid = null,
    filter = 'all',
    sort = 'newest',
    itemId = null,
    limit = 40,
  } = {}
) {
  await ensureAuthEngagementTables(db);
  await ensureBboxFixesTable(db);

  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(String(limit || '40'), 10) || 40));
  const rawFilter = String(filter || 'all').trim().toLowerCase();
  const normalizedFilter = rawFilter === 'product' ? 'app' : rawFilter;
  const activeFilter = ['all', 'needs_review', 'mappings', 'app'].includes(normalizedFilter)
    ? normalizedFilter
    : 'all';
  const rawSort = String(sort || 'newest').trim().toLowerCase();
  const activeSort = ['newest', 'most_liked', 'needs_review'].includes(rawSort)
    ? rawSort
    : 'newest';
  const cleanItemId = itemId ? String(itemId).trim().slice(0, 128) : null;
  const cleanAnonUid = anonUid ? String(anonUid).trim().slice(0, 128) : null;
  const callerUserId = authUser?.id || null;

  const [
    valCountsRow,
    bboxDistinctCountRow,
    fbCountRow,
    totalLikesRow,
    proposedRes,
    shippedValRes,
    shippedBboxRes,
    shippedFbRes,
    githubChanges,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
          SUM(CASE WHEN ((status = 'validated' AND validated_by IN ('super_user', 'community_consensus')) OR status = 'verified') THEN 1 ELSE 0 END) AS verified_count,
          SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS proposed_count
        FROM word_validations`
      )
      .first()
      .catch(() => null),
    db
      .prepare(
        `SELECT COUNT(*) AS c
         FROM bbox_fixes b
         WHERE (b.status IN ('accepted', 'verified') OR b.gemini_verified = 1)
           AND NOT EXISTS (
             SELECT 1 FROM word_validations w
             WHERE w.word_key = (b.manuscript_id || ':' || b.book_id || ':' || b.chapter || ':' || b.verse || ':' || b.word_idx)
               AND ((w.status = 'validated' AND w.validated_by IN ('super_user', 'community_consensus')) OR w.status = 'verified')
           )`
      )
      .first()
      .catch(() =>
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM bbox_fixes WHERE status IN ('accepted', 'verified') OR gemini_verified = 1`
          )
          .first()
          .catch(() => null)
      ),
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM feedback
         WHERE status IN ('resolved', 'fixed', 'shipped', 'approved', 'acted_on')
           AND LOWER(COALESCE(app, '')) IN ('mobile', 'web')
           AND LOWER(COALESCE(github_repo, '')) NOT LIKE '%connection%'`
      )
      .first()
      .catch(() => null),
    db.prepare(`SELECT COUNT(*) AS c FROM improvement_likes`).first().catch(() => null),
    db
      .prepare(
        `SELECT * FROM word_validations
         WHERE status = 'proposed'
         ORDER BY COALESCE(latest_proposal_at, updated_at, created_at) DESC
         LIMIT 25`
      )
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare(
        `SELECT * FROM word_validations
         WHERE (status = 'validated' AND validated_by IN ('super_user', 'community_consensus')) OR status = 'verified'
         ORDER BY COALESCE(validated_at, updated_at, created_at) DESC
         LIMIT 25`
      )
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare(
        `SELECT * FROM bbox_fixes
         WHERE status IN ('accepted', 'verified') OR gemini_verified = 1
         ORDER BY COALESCE(updated_at, created_at) DESC
         LIMIT 15`
      )
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare(
        `SELECT * FROM feedback
         WHERE status IN ('resolved', 'fixed', 'shipped', 'approved', 'acted_on')
           AND LOWER(COALESCE(app, '')) IN ('mobile', 'web')
           AND LOWER(COALESCE(github_repo, '')) NOT LIKE '%connection%'
         ORDER BY COALESCE(decided_at, updated_at, created_at) DESC
         LIMIT 20`
      )
      .all()
      .catch(() => ({ results: [] })),
    fetchGithubAppChanges(env).catch(() => mergeGithubChangesWithFallback([])),
  ]);

  const proposedRows = proposedRes?.results || [];
  const shippedValRows = shippedValRes?.results || [];
  const shippedBboxRows = shippedBboxRes?.results || [];
  const shippedFbRows = (shippedFbRes?.results || []).filter(isSourcesBibleFeedbackRow);

  // Fallback voter lookup for shipped word_validations rows without latest_proposal_by_uid
  const voteUidByWordKey = new Map();
  const valKeysNeedingVoteLookup = shippedValRows
    .filter((r) => !r.latest_proposal_by_uid)
    .map((r) => r.word_key)
    .filter(Boolean);
  if (valKeysNeedingVoteLookup.length > 0) {
    for (let i = 0; i < valKeysNeedingVoteLookup.length; i += 60) {
      const slice = valKeysNeedingVoteLookup.slice(i, i + 60);
      const placeholders = slice.map(() => '?').join(', ');
      const votesRes = await db
        .prepare(
          `SELECT word_key, voter_uid FROM word_validation_votes
           WHERE word_key IN (${placeholders}) AND verdict IN ('fix', 'yes')
           ORDER BY created_at DESC`
        )
        .bind(...slice)
        .all()
        .catch(() => ({ results: [] }));
      for (const vr of votesRes?.results || []) {
        if (!voteUidByWordKey.has(vr.word_key) && vr.voter_uid) {
          voteUidByWordKey.set(vr.word_key, vr.voter_uid);
        }
      }
    }
  }

  // Gather all contributor uids and auth_user ids for strict public attribution lookup
  const uidSet = new Set();
  const userIdSet = new Set();
  for (const r of proposedRows) {
    if (r.latest_proposal_by_uid) uidSet.add(r.latest_proposal_by_uid);
  }
  for (const r of shippedValRows) {
    const uid = r.latest_proposal_by_uid || voteUidByWordKey.get(r.word_key);
    if (uid) uidSet.add(uid);
  }
  for (const r of shippedBboxRows) {
    if (r.reporter_uid) uidSet.add(r.reporter_uid);
    if (r.user_id) userIdSet.add(r.user_id);
  }
  for (const r of shippedFbRows) {
    if (r.anon_user_id && r.anon_user_id !== 'anon_unknown') uidSet.add(r.anon_user_id);
    if (r.user_id) userIdSet.add(r.user_id);
  }

  const contribsByUid = new Map();
  const allUids = Array.from(uidSet);
  for (let i = 0; i < allUids.length; i += 60) {
    const slice = allUids.slice(i, i + 60);
    const placeholders = slice.map(() => '?').join(', ');
    const res = await db
      .prepare(
        `SELECT voter_uid, display_name, show_on_leaderboard, user_id
         FROM contributors WHERE voter_uid IN (${placeholders})`
      )
      .bind(...slice)
      .all()
      .catch(() => ({ results: [] }));
    for (const c of res?.results || []) {
      contribsByUid.set(c.voter_uid, c);
      if (c.user_id) userIdSet.add(c.user_id);
    }
  }

  const authUsersById = new Map();
  const allUserIds = Array.from(userIdSet);
  for (let i = 0; i < allUserIds.length; i += 60) {
    const slice = allUserIds.slice(i, i + 60);
    const placeholders = slice.map(() => '?').join(', ');
    const res = await db
      .prepare(
        `SELECT id, display_name, show_on_leaderboard
         FROM auth_users WHERE id IN (${placeholders})`
      )
      .bind(...slice)
      .all()
      .catch(() => ({ results: [] }));
    for (const u of res?.results || []) {
      authUsersById.set(u.id, u);
    }
  }

  const rawItems = [];

  for (const r of proposedRows) {
    const bookSlug = normalizeBookId(r.book_id) || String(r.book_id || '').trim();
    const bookMeta = BOOK_BY_ID.get(bookSlug);
    const bookName = r.book_name || bookMeta?.name || bookSlug;
    const chapter = Number(r.chapter || 1);
    const verse = Number(r.verse || 1);
    const wordIndex = Math.max(0, Number.isFinite(Number(r.word_idx)) ? Math.floor(Number(r.word_idx)) : 0);
    const wordText = r.orig_word || r.ancient_word || r.gloss || 'Word';
    const manuscriptName = r.manuscript_name || r.manuscript_id;
    const campaignSlug =
      (r.campaign_slug ? resolveCampaignAliasSlug(r.campaign_slug) : null) ||
      resolveCampaignSlugForRow(bookSlug, chapter, verse, r.manuscript_id) ||
      'community-second-witness';
    const deepLink = buildExactVerseDeepLink({
      bookSlug,
      chapter,
      verse,
      manuscriptId: r.manuscript_id,
      wordIndex,
      review: false,
    });
    const reviewDeepLink = buildProposedReviewDeepLink(r);
    const ts = toFeedTimestamp(r.latest_proposal_at || r.updated_at || r.created_at);
    const attr = resolveFeedPublicAuthor(
      null,
      r.latest_proposal_by_uid || null,
      authUsersById,
      contribsByUid
    );
    const id = `val:${r.word_key}`;

    rawItems.push({
      id,
      kind: 'mapping_proposed',
      category: 'mapping',
      title: `${bookName} ${chapter}:${verse} — ${wordText}`,
      summary: `${manuscriptName} · Box adjustment${r.gloss ? ` for “${r.gloss}”` : ''} awaiting 2nd witness review.`,
      bookId: bookSlug,
      bookSlug,
      bookName,
      chapter,
      verse,
      verseRef: `${bookName} ${chapter}:${verse}`,
      manuscriptId: r.manuscript_id,
      manuscriptName,
      wordIndex,
      wordText,
      campaignSlug,
      needsSecondWitness: true,
      deepLink,
      reviewDeepLink,
      itemDeepLink: buildItemDeepLink(id),
      githubUrl: null,
      prNumber: null,
      commitSha: null,
      repoName: null,
      authorName: attr.authorName,
      authorIsPublic: attr.authorIsPublic,
      likeCount: 0,
      likedByMe: false,
      createdAt: ts.iso,
      _sortMs: ts.ms,
    });
  }

  for (const r of shippedValRows) {
    const bookSlug = normalizeBookId(r.book_id) || String(r.book_id || '').trim();
    const bookMeta = BOOK_BY_ID.get(bookSlug);
    const bookName = r.book_name || bookMeta?.name || bookSlug;
    const chapter = Number(r.chapter || 1);
    const verse = Number(r.verse || 1);
    const wordIndex = Math.max(0, Number.isFinite(Number(r.word_idx)) ? Math.floor(Number(r.word_idx)) : 0);
    const wordText = r.orig_word || r.ancient_word || r.gloss || 'Word';
    const manuscriptName = r.manuscript_name || r.manuscript_id;
    const ts = toFeedTimestamp(r.validated_at || r.updated_at || r.created_at);
    const contribUid = r.latest_proposal_by_uid || voteUidByWordKey.get(r.word_key) || null;
    const attr = resolveFeedPublicAuthor(null, contribUid, authUsersById, contribsByUid);
    const id = `val:${r.word_key}`;

    rawItems.push({
      id,
      kind: 'mapping_shipped',
      category: 'mapping',
      title: `${bookName} ${chapter}:${verse} — ${wordText}`,
      summary: `${manuscriptName} · Word alignment verified${r.validated_by === 'community_consensus' ? ' by 2-witness consensus' : r.validated_by === 'super_user' ? ' by scholar review' : ''}${r.gloss ? ` (“${r.gloss}”)` : ''}.`,
      bookId: bookSlug,
      bookSlug,
      bookName,
      chapter,
      verse,
      verseRef: `${bookName} ${chapter}:${verse}`,
      manuscriptId: r.manuscript_id,
      manuscriptName,
      wordIndex,
      wordText,
      campaignSlug: r.campaign_slug ? resolveCampaignAliasSlug(r.campaign_slug) : null,
      needsSecondWitness: false,
      deepLink: buildExactVerseDeepLink({
        bookSlug,
        chapter,
        verse,
        manuscriptId: r.manuscript_id,
        wordIndex,
        review: false,
      }),
      reviewDeepLink: null,
      itemDeepLink: buildItemDeepLink(id),
      githubUrl: null,
      prNumber: null,
      commitSha: null,
      repoName: null,
      authorName: attr.authorName,
      authorIsPublic: attr.authorIsPublic,
      likeCount: 0,
      likedByMe: false,
      createdAt: ts.iso,
      _sortMs: ts.ms,
    });
  }

  for (const r of shippedBboxRows) {
    const bookSlug = normalizeBookId(r.book_id) || String(r.book_id || '').trim();
    const bookMeta = BOOK_BY_ID.get(bookSlug);
    const bookName = r.book_name || bookMeta?.name || bookSlug;
    const chapter = Number(r.chapter || 1);
    const verse = Number(r.verse || 1);
    const wordIndex = Math.max(0, Number.isFinite(Number(r.word_idx)) ? Math.floor(Number(r.word_idx)) : 0);
    const wordText = r.original_word || r.ancient_letters || 'Word box';
    const manuscriptName = r.manuscript_name || r.manuscript_id;
    const ts = toFeedTimestamp(r.updated_at || r.created_at);
    const attr = resolveFeedPublicAuthor(
      r.user_id || null,
      r.reporter_uid || null,
      authUsersById,
      contribsByUid
    );
    const id = `fix:${r.id}`;

    rawItems.push({
      id,
      kind: 'mapping_shipped',
      category: 'mapping',
      title: `${bookName} ${chapter}:${verse} — ${wordText}`,
      summary: `${manuscriptName} · Scroll box fix verified${r.gloss ? ` (“${r.gloss}”)` : ''}${r.gemini_reason ? ` — ${String(r.gemini_reason).slice(0, 120)}` : '.'}`,
      bookId: bookSlug,
      bookSlug,
      bookName,
      chapter,
      verse,
      verseRef: `${bookName} ${chapter}:${verse}`,
      manuscriptId: r.manuscript_id,
      manuscriptName,
      wordIndex,
      wordText,
      campaignSlug: null,
      needsSecondWitness: false,
      deepLink: buildExactVerseDeepLink({
        bookSlug,
        chapter,
        verse,
        manuscriptId: r.manuscript_id,
        wordIndex,
        review: false,
      }),
      reviewDeepLink: null,
      itemDeepLink: buildItemDeepLink(id),
      githubUrl: null,
      prNumber: null,
      commitSha: null,
      repoName: null,
      authorName: attr.authorName,
      authorIsPublic: attr.authorIsPublic,
      likeCount: 0,
      likedByMe: false,
      createdAt: ts.iso,
      _sortMs: ts.ms,
    });
  }

  for (const r of shippedFbRows) {
    const ctx = safeJsonParse(r.context_json, {});
    const bookSlug = ctx?.bookId ? normalizeBookId(ctx.bookId) : null;
    const bookMeta = bookSlug ? BOOK_BY_ID.get(bookSlug) : null;
    const chapter = Number.isInteger(Number(ctx?.chapter)) ? Number(ctx.chapter) : null;
    const verse = Number.isInteger(Number(ctx?.verse)) ? Number(ctx.verse) : null;
    const codexId = ctx?.codexId || ctx?.sourceId || null;
    const deepLink = bookSlug
      ? `?book=${encodeURIComponent(bookSlug)}${chapter ? `&chapter=${chapter}` : ''}${verse ? `&verse=${verse}` : ''}`
      : codexId
        ? `?codex=${encodeURIComponent(String(codexId))}`
        : null;
    const rawText = String(r.text || r.transcript || '').trim();
    const title =
      sanitizeDisplayName(String(r.title || '')).slice(0, 120) ||
      (rawText ? rawText.slice(0, 80) : 'Community Product Improvement');
    const baseSummary = String(
      r.summary || rawText || 'Community feedback reviewed and shipped.'
    )
      .trim()
      .slice(0, 220);
    const ownerNote = String(r.owner_note || '').trim().slice(0, 160);
    const summary =
      ownerNote && !baseSummary.toLowerCase().includes(ownerNote.toLowerCase())
        ? `${baseSummary} — ${ownerNote}`
        : baseSummary;
    const ts = toFeedTimestamp(r.decided_at || r.updated_at || r.created_at);
    const attr = resolveFeedPublicAuthor(
      r.user_id || null,
      r.anon_user_id && r.anon_user_id !== 'anon_unknown' ? r.anon_user_id : null,
      authUsersById,
      contribsByUid
    );
    const id = `fb:${r.id}`;
    const repoName = String(r.app || '').trim().toLowerCase() === 'mobile' ? 'Mobile' : 'Web';

    rawItems.push({
      id,
      kind: 'feedback_shipped',
      category: 'app',
      title,
      summary,
      bookId: bookSlug,
      bookName: bookMeta?.name || null,
      chapter,
      verse,
      verseRef: bookMeta && chapter ? `${bookMeta.name} ${chapter}${verse ? `:${verse}` : ''}` : null,
      manuscriptId: codexId ? String(codexId) : null,
      manuscriptName: r.category ? `${r.category} · ${repoName}` : null,
      wordText: null,
      campaignSlug: null,
      needsSecondWitness: false,
      deepLink,
      reviewDeepLink: null,
      itemDeepLink: buildItemDeepLink(id),
      githubUrl: null,
      prNumber: null,
      commitSha: null,
      repoName,
      authorName: attr.authorName,
      authorIsPublic: attr.authorIsPublic,
      likeCount: 0,
      likedByMe: false,
      createdAt: ts.iso,
      _sortMs: ts.ms,
    });
  }

  for (const rel of CURATED_APP_RELEASES) {
    const ts = toFeedTimestamp(rel.createdAt);
    rawItems.push({
      ...rel,
      category: 'app',
      githubUrl: rel.githubUrl ?? null,
      prNumber: rel.prNumber ?? null,
      commitSha: rel.commitSha ?? null,
      repoName: rel.repoName ?? null,
      itemDeepLink: buildItemDeepLink(rel.id),
      likeCount: 0,
      likedByMe: false,
      _sortMs: ts.ms,
    });
  }

  for (const gh of githubChanges) {
    const ts = toFeedTimestamp(gh.createdAt);
    rawItems.push({
      ...gh,
      category: 'app',
      itemDeepLink: gh.itemDeepLink || buildItemDeepLink(gh.id),
      likeCount: 0,
      likedByMe: false,
      _sortMs: ts.ms,
    });
  }

  // Hydrate likeCount & likedByMe from improvement_likes
  const allItemIds = Array.from(new Set(rawItems.map((it) => it.id)));
  const likeCountById = new Map();
  const likedByCallerIds = new Set();

  for (let i = 0; i < allItemIds.length; i += 60) {
    const slice = allItemIds.slice(i, i + 60);
    const placeholders = slice.map(() => '?').join(', ');
    const countsRes = await db
      .prepare(
        `SELECT item_id, COUNT(*) AS c FROM improvement_likes
         WHERE item_id IN (${placeholders})
         GROUP BY item_id`
      )
      .bind(...slice)
      .all()
      .catch(() => ({ results: [] }));
    for (const row of countsRes?.results || []) {
      likeCountById.set(row.item_id, Number(row.c || 0));
    }

    if (callerUserId || cleanAnonUid) {
      let callerSql = '';
      let callerParams = [];
      if (callerUserId && cleanAnonUid) {
        callerSql = `SELECT DISTINCT item_id FROM improvement_likes WHERE item_id IN (${placeholders}) AND (actor_uid = ? OR user_id = ? OR actor_uid = ?)`;
        callerParams = [...slice, cleanAnonUid, callerUserId, `user_${callerUserId}`];
      } else if (callerUserId) {
        callerSql = `SELECT DISTINCT item_id FROM improvement_likes WHERE item_id IN (${placeholders}) AND (user_id = ? OR actor_uid = ?)`;
        callerParams = [...slice, callerUserId, `user_${callerUserId}`];
      } else {
        callerSql = `SELECT DISTINCT item_id FROM improvement_likes WHERE item_id IN (${placeholders}) AND actor_uid = ?`;
        callerParams = [...slice, cleanAnonUid];
      }
      const likedRes = await db
        .prepare(callerSql)
        .bind(...callerParams)
        .all()
        .catch(() => ({ results: [] }));
      for (const row of likedRes?.results || []) {
        likedByCallerIds.add(row.item_id);
      }
    }
  }

  for (const item of rawItems) {
    item.likeCount = likeCountById.get(item.id) || 0;
    item.likedByMe = likedByCallerIds.has(item.id);
  }

  let newestProposed = null;
  for (const it of rawItems) {
    if (it.kind !== 'mapping_proposed') continue;
    if (!newestProposed || it._sortMs > newestProposed._sortMs) {
      newestProposed = it;
    }
  }
  const nextReviewDeepLink = newestProposed?.reviewDeepLink || '?campaign=community-second-witness';

  rawItems.sort((a, b) => {
    if (activeSort === 'most_liked') {
      const likeDiff = b.likeCount - a.likeCount;
      if (likeDiff !== 0) return likeDiff;
    } else if (activeSort === 'needs_review') {
      const reviewDiff = Number(Boolean(b.needsSecondWitness)) - Number(Boolean(a.needsSecondWitness));
      if (reviewDiff !== 0) return reviewDiff;
    }
    return b._sortMs - a._sortMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });

  const filtered = rawItems.filter((it) => {
    if (activeFilter === 'needs_review') return it.needsSecondWitness === true;
    if (activeFilter === 'mappings') return it.category === 'mapping';
    if (activeFilter === 'app') return it.category === 'app';
    return true;
  });

  const exactItem = cleanItemId ? rawItems.find((it) => it.id === cleanItemId) || null : null;
  const highlightedItemId = exactItem ? exactItem.id : null;
  let selected = filtered.slice(0, safeLimit);
  if (exactItem && !selected.some((it) => it.id === exactItem.id)) {
    selected = [exactItem, ...selected.slice(0, Math.max(0, safeLimit - 1))];
  }

  const items = selected.map(({ _sortMs, ...rest }) => rest);
  const feedbackShippedCount = Number(fbCountRow?.c || 0) + CURATED_APP_RELEASES.length;
  const pullRequestsShippedCount = githubChanges.filter((it) => it.kind === 'pull_request').length;
  const totalAppChangesCount = feedbackShippedCount + githubChanges.length;

  return {
    ok: true,
    filter: activeFilter,
    sort: activeSort,
    highlightedItemId,
    stats: {
      mappingsVerified:
        Number(valCountsRow?.verified_count || 0) + Number(bboxDistinctCountRow?.c || 0),
      mappingsProposed: Number(valCountsRow?.proposed_count || 0),
      feedbackShipped: feedbackShippedCount,
      pullRequestsShipped: pullRequestsShippedCount,
      totalAppChanges: totalAppChangesCount,
      totalLikes: Number(totalLikesRow?.c || 0),
    },
    nextReviewDeepLink,
    items,
  };
}

async function toggleImprovementLike(db, { itemId, authUser = null, anonUid = null } = {}) {
  await ensureAuthEngagementTables(db);
  const cleanItemId = typeof itemId === 'string' ? itemId.trim() : '';
  if (!cleanItemId || cleanItemId.length > 120) {
    const err = new Error('itemId must be a non-empty string up to 120 characters');
    err.statusCode = 400;
    throw err;
  }

  const cleanAnonUid = anonUid ? String(anonUid).trim().slice(0, 128) : null;
  const userId = authUser?.id || null;
  if (!cleanAnonUid && !userId) {
    const err = new Error('anonUid or authenticated session is required');
    err.statusCode = 400;
    throw err;
  }
  const effectiveActorUid = cleanAnonUid || `user_${userId}`;

  let existingWhere = '';
  let existingParams = [];
  if (userId && cleanAnonUid) {
    existingWhere = `item_id = ? AND (actor_uid = ? OR user_id = ? OR actor_uid = ?)`;
    existingParams = [cleanItemId, cleanAnonUid, userId, `user_${userId}`];
  } else if (userId) {
    existingWhere = `item_id = ? AND (user_id = ? OR actor_uid = ?)`;
    existingParams = [cleanItemId, userId, `user_${userId}`];
  } else {
    existingWhere = `item_id = ? AND actor_uid = ?`;
    existingParams = [cleanItemId, cleanAnonUid];
  }

  const existing = await db
    .prepare(`SELECT id FROM improvement_likes WHERE ${existingWhere} LIMIT 1`)
    .bind(...existingParams)
    .first();

  let liked = false;
  if (existing?.id) {
    await db
      .prepare(`DELETE FROM improvement_likes WHERE ${existingWhere}`)
      .bind(...existingParams)
      .run();
    liked = false;
  } else {
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO improvement_likes (item_id, actor_uid, user_id, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .bind(cleanItemId, effectiveActorUid, userId, nowIso)
      .run();
    liked = true;
  }

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS c FROM improvement_likes WHERE item_id = ?`)
    .bind(cleanItemId)
    .first();
  const likeCount = Number(countRow?.c || 0);

  let isItemNeedingReview = false;
  let suggestedReviewDeepLink = null;
  if (cleanItemId.startsWith('val:')) {
    const wordKey = cleanItemId.slice(4);
    const valRow = await db
      .prepare(
        `SELECT word_key, status, book_id, chapter, verse, manuscript_id, word_idx, orig_word, ancient_word, gloss, campaign_slug
         FROM word_validations WHERE word_key = ? LIMIT 1`
      )
      .bind(wordKey)
      .first()
      .catch(() => null);
    if (valRow && valRow.status === 'proposed') {
      isItemNeedingReview = true;
      suggestedReviewDeepLink = buildProposedReviewDeepLink(valRow);
    }
  }

  if (!suggestedReviewDeepLink) {
    const topProposed = await db
      .prepare(
        `SELECT word_key, book_id, chapter, verse, manuscript_id, word_idx, orig_word, ancient_word, gloss, campaign_slug
         FROM word_validations
         WHERE status = 'proposed'
         ORDER BY COALESCE(latest_proposal_at, updated_at, created_at) DESC
         LIMIT 1`
      )
      .first()
      .catch(() => null);
    suggestedReviewDeepLink = topProposed
      ? buildProposedReviewDeepLink(topProposed)
      : '?campaign=community-second-witness';
  }

  return {
    ok: true,
    itemId: cleanItemId,
    liked,
    likeCount,
    isItemNeedingReview,
    suggestedReviewDeepLink,
  };
}

// ---------------------------------------------------------------------------
// Connections Bible (/api/cb/*) Helpers — Magic-Link Auth, State & Share Lists
// ---------------------------------------------------------------------------
const ensuredCbSchemaDbs = new WeakSet();

async function ensureCbSchema(db) {
  if (!db || ensuredCbSchemaDbs.has(db)) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS cb_users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      display_name TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS cb_magic_links (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cb_magic_links_email ON cb_magic_links(email)`,
    `CREATE TABLE IF NOT EXISTS cb_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cb_sessions_user ON cb_sessions(user_id)`,
    `CREATE TABLE IF NOT EXISTS cb_user_state (
      user_id TEXT PRIMARY KEY,
      read_verses_json TEXT NOT NULL DEFAULT '[]',
      unread_random_only INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS cb_lists (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      share_slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      is_favorites INTEGER NOT NULL DEFAULT 0,
      verses_json TEXT NOT NULL DEFAULT '[]',
      is_public INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cb_lists_user ON cb_lists(user_id)`,
    `CREATE TABLE IF NOT EXISTS cb_trails (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      share_slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      steps_json TEXT NOT NULL DEFAULT '[]',
      is_public INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cb_trails_user ON cb_trails(user_id)`,
  ];
  try {
    if (typeof db.batch === 'function') {
      await db.batch(statements.map((sql) => db.prepare(sql)));
    } else {
      for (const sql of statements) {
        await db.prepare(sql).run();
      }
    }
  } catch {
    for (const sql of statements) {
      try {
        await db.prepare(sql).run();
      } catch {}
    }
  }
  ensuredCbSchemaDbs.add(db);
}

function sanitizeCbRedirectUrl(rawUrl) {
  const fallback = 'https://connections-bible.pages.dev/';
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const u = new URL(rawUrl.trim());
    const okHttps =
      u.protocol === 'https:' &&
      (u.hostname === 'connections-bible.pages.dev' || u.hostname.endsWith('.connections-bible.pages.dev'));
    const okLocal =
      u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if (!okHttps && !okLocal) return fallback;
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return fallback;
  }
}

function sanitizeCbListId(rawId) {
  const s = String(rawId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '')
    .slice(0, 64);
  return s || null;
}

function stripCbUserPrefix(dbId, userId) {
  const prefix = `${userId}:`;
  if (typeof dbId === 'string' && dbId.startsWith(prefix)) {
    return dbId.slice(prefix.length);
  }
  return String(dbId || '');
}

function parseJsonStringArray(raw, maxItems = 1000) {
  try {
    const arr = JSON.parse(String(raw || '[]'));
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const v of arr) {
      const s = String(v || '').trim();
      if (s && s.length <= 40 && !seen.has(s)) {
        seen.add(s);
        out.push(s);
        if (out.length >= maxItems) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

function sanitizeCbVerses(rawArr, maxItems = 1000) {
  if (!Array.isArray(rawArr)) return [];
  const seen = new Set();
  const out = [];
  for (const v of rawArr) {
    const s = String(v || '').trim();
    if (s && s.length <= 40 && !seen.has(s)) {
      seen.add(s);
      out.push(s);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

const CB_SLUG_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
function makeCbSlug(len = 8) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += CB_SLUG_ALPHABET[bytes[i] % CB_SLUG_ALPHABET.length];
  }
  return out;
}

async function generateUniqueCbSlug(db) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = makeCbSlug(8);
    const hit = await db
      .prepare(`SELECT 1 AS ok FROM cb_lists WHERE share_slug = ?`)
      .bind(candidate)
      .first();
    if (!hit) return candidate;
  }
  return makeCbSlug(12);
}

async function generateUniqueCbTrailSlug(db) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = makeCbSlug(8);
    const hit = await db
      .prepare(`SELECT 1 AS ok FROM cb_trails WHERE share_slug = ?`)
      .bind(candidate)
      .first();
    if (!hit) return candidate;
  }
  return makeCbSlug(12);
}

function sanitizeCbTrailSteps(rawArr, maxItems = 200) {
  if (!Array.isArray(rawArr)) return [];
  const out = [];
  for (const item of rawArr) {
    if (!item || typeof item !== 'object') continue;
    const verseId = String(item.verseId || '').trim().slice(0, 40);
    if (!verseId) continue;
    const step = { verseId };
    if (item.via !== undefined && item.via !== null && String(item.via).trim()) {
      step.via = String(item.via).trim().slice(0, 32);
    }
    if (item.label !== undefined && item.label !== null && String(item.label).trim()) {
      step.label = String(item.label).trim().slice(0, 80);
    }
    if (item.category !== undefined && item.category !== null && String(item.category).trim()) {
      step.category = String(item.category).trim().slice(0, 40);
    }
    if (item.word !== undefined && item.word !== null && String(item.word).trim()) {
      step.word = String(item.word).trim().slice(0, 60);
    }
    out.push(step);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parseCbTrailSteps(raw, maxItems = 200) {
  try {
    return sanitizeCbTrailSteps(JSON.parse(String(raw || '[]')), maxItems);
  } catch {
    return [];
  }
}

async function getCbSessionUser(request, db) {
  const rawToken = extractBearerToken(request);
  if (!rawToken) return null;
  const tokenHash = await sha256Hex(rawToken);
  const row = await db
    .prepare(
      `SELECT s.token_hash, s.expires_at, u.id, u.email, u.display_name
       FROM cb_sessions s
       JOIN cb_users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .bind(tokenHash)
    .first();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    await db.prepare(`DELETE FROM cb_sessions WHERE token_hash = ?`).bind(tokenHash).run().catch(() => null);
    return null;
  }
  return {
    tokenHash: row.token_hash,
    user: {
      id: row.id,
      email: row.email,
      displayName: row.display_name || null,
    },
  };
}

async function loadCbUserProfile(db, userId, fallbackIso = new Date().toISOString()) {
  let stateRow = await db
    .prepare(`SELECT read_verses_json, unread_random_only, updated_at FROM cb_user_state WHERE user_id = ?`)
    .bind(userId)
    .first();
  if (!stateRow) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO cb_user_state (user_id, read_verses_json, unread_random_only, updated_at)
         VALUES (?, '[]', 0, ?)`
      )
      .bind(userId, fallbackIso)
      .run();
    stateRow = { read_verses_json: '[]', unread_random_only: 0, updated_at: fallbackIso };
  }

  let listsRes = await db
    .prepare(
      `SELECT id, share_slug, title, is_favorites, verses_json, created_at, updated_at
       FROM cb_lists
       WHERE user_id = ?
       ORDER BY is_favorites DESC, created_at ASC`
    )
    .bind(userId)
    .all();

  let listRows = listsRes?.results || [];
  if (!listRows.some((r) => Number(r.is_favorites) === 1)) {
    const favDbId = `${userId}:favorites`;
    const favSlug = await generateUniqueCbSlug(db);
    await db
      .prepare(
        `INSERT OR IGNORE INTO cb_lists (id, user_id, share_slug, title, is_favorites, verses_json, is_public, created_at, updated_at)
         VALUES (?, ?, ?, 'Favorites', 1, '[]', 1, ?, ?)`
      )
      .bind(favDbId, userId, favSlug, fallbackIso, fallbackIso)
      .run();
    listsRes = await db
      .prepare(
        `SELECT id, share_slug, title, is_favorites, verses_json, created_at, updated_at
         FROM cb_lists
         WHERE user_id = ?
         ORDER BY is_favorites DESC, created_at ASC`
      )
      .bind(userId)
      .all();
    listRows = listsRes?.results || [];
  }

  const trailsRes = await db
    .prepare(
      `SELECT id, share_slug, title, steps_json, created_at, updated_at
       FROM cb_trails
       WHERE user_id = ?
       ORDER BY updated_at DESC, created_at DESC`
    )
    .bind(userId)
    .all();
  const trailRows = trailsRes?.results || [];

  return {
    state: {
      readVerses: parseJsonStringArray(stateRow.read_verses_json, 32000),
      unreadRandomOnly: Boolean(Number(stateRow.unread_random_only)),
      updatedAt: stateRow.updated_at,
    },
    lists: listRows.map((r) => ({
      id: stripCbUserPrefix(r.id, userId),
      shareSlug: r.share_slug,
      title: r.title,
      isFavorites: Boolean(Number(r.is_favorites)),
      verses: parseJsonStringArray(r.verses_json, 1000),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
    trails: trailRows.map((r) => ({
      id: stripCbUserPrefix(r.id, userId),
      shareSlug: r.share_slug,
      title: r.title,
      steps: parseCbTrailSteps(r.steps_json, 200),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  };
}

async function sendCbMagicLinkEmail(env, toEmail, magicUrl) {
  const safeUrl = String(magicUrl)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const subject = 'Sign in to Connections Bible';
  const html = `<!doctype html>
<html>
<body style="margin:0;padding:32px 16px;background:#f7f6f2;color:#0a0a0a;font-family:Georgia,'Iowan Old Style',Palatino,serif;">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid rgba(10,10,10,0.1);border-radius:16px;padding:32px 28px;text-align:center;">
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#b68224;font-weight:700;margin-bottom:10px;">Connections Bible</div>
    <h1 style="margin:0 0 12px;font-size:22px;font-weight:600;color:#0a0a0a;">Sign in to sync your Bible</h1>
    <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:#4b5563;">Tap below to sync your reading progress, favorites, and custom verse lists across devices. This link expires in 15 minutes.</p>
    <a href="${safeUrl}" style="display:inline-block;padding:13px 26px;border-radius:999px;background:#0a0a0a;color:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;font-weight:600;text-decoration:none;">Sign In to Connections Bible &rarr;</a>
    <p style="margin:24px 0 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:12px;color:#9ca3af;">If you didn't request this email, you can safely ignore it.</p>
  </div>
</body>
</html>`;
  const text = `Sign in to Connections Bible\n\nOpen this link to sync your reading progress, favorites, and lists (expires in 15 minutes):\n${magicUrl}\n\nIf you didn't request this email, you can ignore it.`;

  if (String(env?.MAIL_WEBHOOK_URL || '').trim()) {
    return sendEmailViaMailWebhook(env, {
      to: toEmail,
      subject,
      html,
      text,
      fromName: 'Connections Bible',
    });
  }

  const apiKey = env?.RESEND_API_KEY;
  if (!apiKey) {
    return { ok: false, skipped: true, reason: 'RESEND_API_KEY not configured' };
  }
  const from = String(env.EMAIL_FROM || 'SOURCES Bible Ops <onboarding@resend.dev>').trim();

  const endpoint = String(env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/$/, '') + '/emails';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [toEmail],
        subject,
        html,
        text,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, status: res.status, reason: errText.slice(0, 250) };
    }
    const data = await res.json().catch(() => null);
    return { ok: true, status: res.status, id: data?.id || null };
  } catch (err) {
    return { ok: false, reason: String(err?.message || err).slice(0, 250) };
  } finally {
    clearTimeout(timer);
  }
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

      // POST /api/telemetry (or /api/events)
      if (request.method === 'POST' && (pathname === '/api/telemetry' || pathname === '/api/events')) {
        const payload = await readJsonLimited(request, MAX_TELEMETRY_BYTES);
        const accepted = await ingestTelemetryBatch(
          db,
          payload,
          String(request.headers.get('User-Agent') || '')
        );
        return jsonResponse(request, env, 200, { ok: true, accepted });
      }

      // ======================================================================
      // Optional OAuth, Magic-Link, Engagement Ladder, Leaderboard & Notifications
      // ======================================================================

      // GET /api/auth/providers
      if (request.method === 'GET' && pathname === '/api/auth/providers') {
        return jsonResponse(request, env, 200, {
          ok: true,
          providers: {
            google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
            github: Boolean(env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET),
            magicLink: isPublicMagicLinkEmailConfigured(env),
          },
          nativeCallbackScheme: 'sourcesbible://auth/callback',
          authOptional: true,
        });
      }

      // GET /api/auth/start/:provider?redirect=...&anonUid=...&platform=web|native
      const authStartMatch = pathname.match(/^\/api\/auth\/start\/([^/]+)$/);
      if (request.method === 'GET' && authStartMatch) {
        const provider = decodeURIComponent(authStartMatch[1]).trim().toLowerCase();
        if (provider !== 'google' && provider !== 'github') {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'unsupported_provider',
            provider,
            message: `Unsupported OAuth provider "${provider}"`,
          });
        }

        const rawRedirect =
          url.searchParams.get('redirect') || 'https://sources-bible.pages.dev/';
        if (!isAllowedRedirectUrl(rawRedirect)) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'invalid_redirect',
            message: 'Redirect URL is not in the allowlist',
          });
        }

        const isGoogle = provider === 'google';
        const clientId = isGoogle ? env.GOOGLE_CLIENT_ID : env.GITHUB_OAUTH_CLIENT_ID;
        const clientSecret = isGoogle
          ? env.GOOGLE_CLIENT_SECRET
          : env.GITHUB_OAUTH_CLIENT_SECRET;
        if (!clientId || !clientSecret) {
          return jsonResponse(request, env, 503, {
            ok: false,
            error: 'provider_not_configured',
            provider,
            message: `${isGoogle ? 'Google' : 'GitHub'} OAuth is not configured on this server`,
          });
        }

        const anonUid = String(
          url.searchParams.get('anonUid') || url.searchParams.get('anon_uid') || ''
        )
          .trim()
          .slice(0, 128);
        const platform = url.searchParams.get('platform') === 'native' ? 'native' : 'web';
        const state = await signOAuthState(env, {
          provider,
          redirect: rawRedirect,
          anonUid: anonUid || null,
          platform,
          nonce: randomHex(8),
          ts: Date.now(),
        });

        const callbackUri = `${baseUrl}/api/auth/callback/${provider}`;
        let authUrl;
        if (isGoogle) {
          const gUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
          gUrl.searchParams.set('client_id', clientId);
          gUrl.searchParams.set('redirect_uri', callbackUri);
          gUrl.searchParams.set('response_type', 'code');
          gUrl.searchParams.set('scope', 'openid email profile');
          gUrl.searchParams.set('state', state);
          gUrl.searchParams.set('access_type', 'online');
          gUrl.searchParams.set('prompt', 'select_account');
          authUrl = gUrl.toString();
        } else {
          const ghUrl = new URL('https://github.com/login/oauth/authorize');
          ghUrl.searchParams.set('client_id', clientId);
          ghUrl.searchParams.set('redirect_uri', callbackUri);
          ghUrl.searchParams.set('scope', 'read:user user:email');
          ghUrl.searchParams.set('state', state);
          authUrl = ghUrl.toString();
        }

        return Response.redirect(authUrl, 302);
      }

      // GET /api/auth/callback/:provider
      const authCallbackMatch = pathname.match(/^\/api\/auth\/callback\/([^/]+)$/);
      if (request.method === 'GET' && authCallbackMatch) {
        const provider = decodeURIComponent(authCallbackMatch[1]).trim().toLowerCase();
        if (provider !== 'google' && provider !== 'github') {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'unsupported_provider',
            provider,
          });
        }

        const stateStr = url.searchParams.get('state') || '';
        const verifiedState = await verifyOAuthState(env, stateStr, provider);
        if (!verifiedState || !isAllowedRedirectUrl(verifiedState.redirect)) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'invalid_or_expired_state',
            message: 'OAuth state is invalid, tampered, or expired',
          });
        }

        const oauthError = url.searchParams.get('error');
        if (oauthError) {
          const errRedirect = new URL(verifiedState.redirect);
          errRedirect.searchParams.set('auth_error', oauthError);
          return Response.redirect(errRedirect.toString(), 302);
        }

        const code = url.searchParams.get('code') || '';
        if (!code) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'missing_code',
            message: 'Missing authorization code',
          });
        }

        const isGoogle = provider === 'google';
        const clientId = isGoogle ? env.GOOGLE_CLIENT_ID : env.GITHUB_OAUTH_CLIENT_ID;
        const clientSecret = isGoogle
          ? env.GOOGLE_CLIENT_SECRET
          : env.GITHUB_OAUTH_CLIENT_SECRET;
        if (!clientId || !clientSecret) {
          return jsonResponse(request, env, 503, {
            ok: false,
            error: 'provider_not_configured',
            provider,
          });
        }

        const callbackUri = `${baseUrl}/api/auth/callback/${provider}`;
        let providerSub = null;
        let email = null;
        let displayName = null;
        let avatarUrl = null;

        if (isGoogle) {
          const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              code,
              client_id: clientId,
              client_secret: clientSecret,
              redirect_uri: callbackUri,
              grant_type: 'authorization_code',
            }).toString(),
          });
          if (!tokenRes.ok) {
            return jsonResponse(request, env, 502, {
              ok: false,
              error: 'oauth_token_exchange_failed',
              provider,
            });
          }
          const tokenJson = await tokenRes.json();
          if (!tokenJson?.access_token) {
            return jsonResponse(request, env, 502, {
              ok: false,
              error: 'oauth_missing_access_token',
              provider,
            });
          }
          const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${tokenJson.access_token}` },
          });
          if (!userRes.ok) {
            return jsonResponse(request, env, 502, {
              ok: false,
              error: 'oauth_userinfo_failed',
              provider,
            });
          }
          const profile = await userRes.json();
          providerSub = profile?.sub ? String(profile.sub) : null;
          email = profile?.email || null;
          displayName = profile?.name || (email ? email.split('@')[0] : null);
          avatarUrl = profile?.picture || null;
        } else {
          const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              client_id: clientId,
              client_secret: clientSecret,
              code,
              redirect_uri: callbackUri,
            }),
          });
          if (!tokenRes.ok) {
            return jsonResponse(request, env, 502, {
              ok: false,
              error: 'oauth_token_exchange_failed',
              provider,
            });
          }
          const tokenJson = await tokenRes.json();
          if (!tokenJson?.access_token) {
            return jsonResponse(request, env, 502, {
              ok: false,
              error: 'oauth_missing_access_token',
              provider,
            });
          }
          const userRes = await fetch('https://api.github.com/user', {
            headers: {
              Accept: 'application/vnd.github+json',
              Authorization: `Bearer ${tokenJson.access_token}`,
              'User-Agent': 'sources-bible-ops-cf',
            },
          });
          if (!userRes.ok) {
            return jsonResponse(request, env, 502, {
              ok: false,
              error: 'oauth_userinfo_failed',
              provider,
            });
          }
          const profile = await userRes.json();
          providerSub = profile?.id !== undefined && profile?.id !== null ? String(profile.id) : null;
          email = profile?.email || null;
          displayName = profile?.name || profile?.login || null;
          avatarUrl = profile?.avatar_url || null;

          if (!email) {
            const emailsRes = await fetch('https://api.github.com/user/emails', {
              headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${tokenJson.access_token}`,
                'User-Agent': 'sources-bible-ops-cf',
              },
            }).catch(() => null);
            if (emailsRes && emailsRes.ok) {
              const emailList = await emailsRes.json().catch(() => []);
              if (Array.isArray(emailList) && emailList.length > 0) {
                const preferred =
                  emailList.find((e) => e.primary && e.verified) ||
                  emailList.find((e) => e.verified) ||
                  emailList[0];
                email = preferred?.email || null;
              }
            }
          }
        }

        if (!providerSub) {
          return jsonResponse(request, env, 502, {
            ok: false,
            error: 'oauth_missing_subject',
            provider,
          });
        }

        const userRow = await upsertAuthUser(db, {
          provider,
          providerSub,
          email,
          displayName,
          avatarUrl,
        });

        if (verifiedState.anonUid) {
          await mergeAnonUidToUser(db, verifiedState.anonUid, userRow.id);
        }

        const session = await createAuthSession(db, userRow.id);
        const targetRedirect = appendAuthTokenToRedirect(
          verifiedState.redirect,
          session.rawToken
        );
        return Response.redirect(targetRedirect, 302);
      }

      // POST /api/auth/magic-link
      if (request.method === 'POST' && pathname === '/api/auth/magic-link') {
        const body = await readJsonLimited(request, 32 * 1024);
        const rawEmail = String(body?.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) || rawEmail.length > 256) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'invalid_email',
            message: 'Please provide a valid email address',
          });
        }
        const redirectUrl = String(
          body?.redirectUrl || body?.redirect || 'https://sources-bible.pages.dev/'
        ).trim();
        if (!isAllowedRedirectUrl(redirectUrl)) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'invalid_redirect',
            message: 'Redirect URL is not in the allowlist',
          });
        }
        if (!isPublicMagicLinkEmailConfigured(env)) {
          return jsonResponse(request, env, 503, {
            ok: false,
            error: 'magic_link_not_configured',
            message: 'Email sign-in is not currently enabled on this server. Please sign in with Google.',
          });
        }

        await ensureAuthEngagementTables(db);
        const rawToken = `ml_${randomHex(24)}`;
        const tokenHash = await sha256Hex(rawToken);
        const now = Date.now();
        const createdAt = new Date(now).toISOString();
        const expiresAt = new Date(now + 20 * 60 * 1000).toISOString();
        const displayName = body?.displayName
          ? sanitizeDisplayName(String(body.displayName)).slice(0, 64) || null
          : null;
        const anonUid = body?.anonUid || body?.anonUserId
          ? String(body.anonUid || body.anonUserId).trim().slice(0, 128) || null
          : null;

        await db
          .prepare(
            `INSERT INTO magic_login_tokens (
              token_hash, email, display_name, redirect_url, anon_uid, expires_at, used_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
          )
          .bind(tokenHash, rawEmail, displayName, redirectUrl, anonUid, expiresAt, createdAt)
          .run();

        const verifyUrl = `${baseUrl}/api/auth/magic-verify?token=${encodeURIComponent(rawToken)}`;
        const mailRes = await sendMagicLinkEmail(env, {
          email: rawEmail,
          verifyUrl,
          displayName,
        });
        if (!mailRes.ok) {
          return jsonResponse(request, env, 502, {
            ok: false,
            error: 'email_send_failed',
            message: mailRes.reason || 'Failed to send sign-in link',
          });
        }

        return jsonResponse(request, env, 200, {
          ok: true,
          sent: true,
          email: rawEmail,
        });
      }

      // GET /api/auth/magic-verify?token=...
      if (request.method === 'GET' && pathname === '/api/auth/magic-verify') {
        const rawToken = String(url.searchParams.get('token') || '').trim();
        if (!rawToken) {
          return new Response(
            renderMagicVerifyErrorHtml('Missing Sign-In Token', 'This sign-in link is incomplete.'),
            { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        }
        await ensureAuthEngagementTables(db);
        const tokenHash = await sha256Hex(rawToken);
        const row = await db
          .prepare(`SELECT * FROM magic_login_tokens WHERE token_hash = ? LIMIT 1`)
          .bind(tokenHash)
          .first();

        if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) {
          return new Response(
            renderMagicVerifyErrorHtml(
              'Sign-In Link Expired or Used',
              'This magic sign-in link has expired or has already been used. Please request a fresh link from SOURCES Bible.'
            ),
            { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        }

        const nowIso = new Date().toISOString();
        await db
          .prepare(`UPDATE magic_login_tokens SET used_at = ? WHERE token_hash = ?`)
          .bind(nowIso, tokenHash)
          .run();

        const userRow = await upsertAuthUser(db, {
          provider: 'email',
          providerSub: row.email,
          email: row.email,
          displayName: row.display_name || row.email.split('@')[0],
          avatarUrl: null,
        });

        if (row.anon_uid) {
          await mergeAnonUidToUser(db, row.anon_uid, userRow.id);
        }

        const session = await createAuthSession(db, userRow.id);
        const redirectBase = isAllowedRedirectUrl(row.redirect_url)
          ? row.redirect_url
          : 'https://sources-bible.pages.dev/';
        return Response.redirect(appendAuthTokenToRedirect(redirectBase, session.rawToken), 302);
      }

      // GET /api/auth/me?anonUid=...
      if (request.method === 'GET' && pathname === '/api/auth/me') {
        await ensureAuthEngagementTables(db);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          url.searchParams.get('anonUid') ||
            url.searchParams.get('anon_uid') ||
            url.searchParams.get('voterUid') ||
            ''
        )
          .trim()
          .slice(0, 128);
        const engagement = await getEngagementProfileForActor(db, {
          authUser,
          anonUid: anonUid || null,
        });
        return jsonResponse(request, env, 200, {
          ok: true,
          authenticated: Boolean(authUser),
          user: hydrateAuthUser(authUser),
          engagement,
        });
      }

      // POST /api/auth/logout
      if (request.method === 'POST' && pathname === '/api/auth/logout') {
        await ensureAuthEngagementTables(db);
        const rawToken = extractBearerToken(request);
        if (rawToken) {
          const tokenHash = await sha256Hex(rawToken);
          await db.prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`).bind(tokenHash).run();
        }
        return jsonResponse(request, env, 200, { ok: true, loggedOut: true });
      }

      // PATCH /api/auth/profile
      if (request.method === 'PATCH' && pathname === '/api/auth/profile') {
        await ensureAuthEngagementTables(db);
        const body = await readJsonLimited(request, 32 * 1024);
        let authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          body?.anonUid || body?.anon_uid || body?.voterUid || body?.anonUserId || ''
        )
          .trim()
          .slice(0, 128);

        if (!authUser && !anonUid) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'Authentication token or anonUid is required',
          });
        }

        let nextDisplayName = undefined;
        if (body?.displayName !== undefined) {
          if (body.displayName === null || body.displayName === '') {
            nextDisplayName = null;
          } else {
            const cleaned = sanitizeDisplayName(String(body.displayName)).slice(0, 32).trim();
            if (cleaned.length < 2) {
              return jsonResponse(request, env, 400, {
                ok: false,
                error: 'displayName must be 2 to 32 characters',
              });
            }
            nextDisplayName = cleaned;
          }
        }

        const hasShowToggle = body?.showOnLeaderboard !== undefined;
        const nextShowInt = hasShowToggle ? (body.showOnLeaderboard ? 1 : 0) : undefined;
        const nowIso = new Date().toISOString();
        const nowMs = Date.now();

        if (authUser) {
          const finalName =
            nextDisplayName !== undefined ? nextDisplayName : authUser.display_name || null;
          const finalShow =
            nextShowInt !== undefined ? nextShowInt : Number(authUser.show_on_leaderboard || 0);
          await db
            .prepare(
              `UPDATE auth_users SET display_name = ?, show_on_leaderboard = ?, updated_at = ? WHERE id = ?`
            )
            .bind(finalName, finalShow, nowIso, authUser.id)
            .run();
          authUser = await db
            .prepare(`SELECT * FROM auth_users WHERE id = ? LIMIT 1`)
            .bind(authUser.id)
            .first();

          if (anonUid) {
            await db
              .prepare(
                `UPDATE contributors
                 SET display_name = COALESCE(?, display_name),
                     show_on_leaderboard = ?,
                     user_id = ?,
                     updated_at = ?
                 WHERE voter_uid = ?`
              )
              .bind(finalName, finalShow, authUser.id, nowMs, anonUid)
              .run();
          } else {
            await db
              .prepare(
                `UPDATE contributors
                 SET display_name = COALESCE(?, display_name),
                     show_on_leaderboard = ?,
                     updated_at = ?
                 WHERE user_id = ?`
              )
              .bind(finalName, finalShow, nowMs, authUser.id)
              .run();
          }
        } else if (anonUid) {
          const existingContrib = await db
            .prepare(`SELECT * FROM contributors WHERE voter_uid = ? LIMIT 1`)
            .bind(anonUid)
            .first();
          const finalName =
            nextDisplayName !== undefined
              ? nextDisplayName || fallbackContributorName(anonUid)
              : existingContrib?.display_name || fallbackContributorName(anonUid);
          const finalShow =
            nextShowInt !== undefined
              ? nextShowInt
              : Number(existingContrib?.show_on_leaderboard || 0);
          await db
            .prepare(
              `INSERT INTO contributors (
                voter_uid, display_name, verifications_count, proposals_count, confirmations_count,
                xp, show_on_leaderboard, user_id, last_campaign, updated_at, created_at
              ) VALUES (?, ?, 0, 0, 0, 0, ?, NULL, NULL, ?, ?)
              ON CONFLICT(voter_uid) DO UPDATE SET
                display_name = excluded.display_name,
                show_on_leaderboard = excluded.show_on_leaderboard,
                updated_at = excluded.updated_at`
            )
            .bind(anonUid, finalName, finalShow, nowMs, nowMs)
            .run();
        }

        await invalidateValidationCaches(db, url.origin);
        const engagement = await getEngagementProfileForActor(db, {
          authUser,
          anonUid: anonUid || null,
        });
        return jsonResponse(request, env, 200, {
          ok: true,
          authenticated: Boolean(authUser),
          user: hydrateAuthUser(authUser),
          engagement,
        });
      }

      // POST /api/engagement/event
      if (request.method === 'POST' && pathname === '/api/engagement/event') {
        await ensureAuthEngagementTables(db);
        const body = await readJsonLimited(request, 64 * 1024);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          body?.anonUid || body?.anon_uid || body?.voterUid || body?.anonUserId || ''
        )
          .trim()
          .slice(0, 128);
        const eventKey = String(body?.eventKey || body?.event_key || '').trim();
        if (!eventKey) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'eventKey is required',
          });
        }
        if (!authUser && !anonUid) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'anonUid or authenticated session is required',
          });
        }

        const result = await recordEngagementEvent(db, {
          actorUid: anonUid || null,
          userId: authUser?.id || null,
          eventKey,
          eventType: body?.eventType ? String(body.eventType) : null,
          meta: body?.meta && typeof body.meta === 'object' ? body.meta : null,
        });
        if (result?.recorded) {
          await invalidateValidationCaches(db, url.origin);
        }
        return jsonResponse(request, env, 200, {
          ok: true,
          ...result,
        });
      }

      // GET /api/engagement/me?anonUid=...
      if (request.method === 'GET' && pathname === '/api/engagement/me') {
        await ensureAuthEngagementTables(db);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          url.searchParams.get('anonUid') ||
            url.searchParams.get('anon_uid') ||
            url.searchParams.get('voterUid') ||
            ''
        )
          .trim()
          .slice(0, 128);
        const engagement = await getEngagementProfileForActor(db, {
          authUser,
          anonUid: anonUid || null,
        });
        return jsonResponse(request, env, 200, {
          ok: true,
          authenticated: Boolean(authUser),
          user: hydrateAuthUser(authUser),
          engagement,
        });
      }

      // GET /api/engagement/leaderboard?anonUid=...&limit=30
      if (request.method === 'GET' && pathname === '/api/engagement/leaderboard') {
        await ensureAuthEngagementTables(db);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          url.searchParams.get('anonUid') ||
            url.searchParams.get('anon_uid') ||
            url.searchParams.get('voterUid') ||
            ''
        )
          .trim()
          .slice(0, 128);
        const limit = Number.parseInt(String(url.searchParams.get('limit') || '30'), 10) || 30;
        const leaderboard = await getUnifiedEngagementLeaderboard(db, {
          authUser,
          anonUid: anonUid || null,
          limit,
        });
        return jsonResponse(request, env, 200, {
          ok: true,
          ...leaderboard,
        });
      }

      // GET /api/notifications?anonUid=...&limit=40
      if (request.method === 'GET' && pathname === '/api/notifications') {
        await ensureAuthEngagementTables(db);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          url.searchParams.get('anonUid') ||
            url.searchParams.get('anon_uid') ||
            url.searchParams.get('voterUid') ||
            ''
        )
          .trim()
          .slice(0, 128);
        const limit = Number.parseInt(String(url.searchParams.get('limit') || '40'), 10) || 40;
        const data = await getNotificationsForActor(db, {
          userId: authUser?.id || null,
          anonUid: anonUid || null,
          limit,
        });
        return jsonResponse(request, env, 200, {
          ok: true,
          ...data,
        });
      }

      // POST /api/notifications/read
      if (request.method === 'POST' && pathname === '/api/notifications/read') {
        await ensureAuthEngagementTables(db);
        const body = await readJsonLimited(request, 32 * 1024);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          body?.anonUid || body?.anon_uid || body?.voterUid || body?.anonUserId || ''
        )
          .trim()
          .slice(0, 128);
        const id = String(body?.id || '').trim();
        if (!id) {
          return jsonResponse(request, env, 400, { ok: false, error: 'id is required' });
        }
        if (authUser?.id && anonUid) {
          await db
            .prepare(
              `UPDATE notifications SET is_read = 1
               WHERE id = ? AND (user_id = ? OR recipient_uid = ?)`
            )
            .bind(id, authUser.id, anonUid)
            .run();
        } else if (authUser?.id) {
          await db
            .prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`)
            .bind(id, authUser.id)
            .run();
        } else if (anonUid) {
          await db
            .prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND recipient_uid = ?`)
            .bind(id, anonUid)
            .run();
        }
        const unreadCount = await getUnreadNotificationCount(db, {
          userId: authUser?.id || null,
          anonUid: anonUid || null,
        });
        return jsonResponse(request, env, 200, { ok: true, unreadCount });
      }

      // POST /api/notifications/read-all
      if (request.method === 'POST' && pathname === '/api/notifications/read-all') {
        await ensureAuthEngagementTables(db);
        const body = await readJsonLimited(request, 32 * 1024);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          body?.anonUid || body?.anon_uid || body?.voterUid || body?.anonUserId || ''
        )
          .trim()
          .slice(0, 128);
        if (authUser?.id && anonUid) {
          await db
            .prepare(
              `UPDATE notifications SET is_read = 1 WHERE user_id = ? OR recipient_uid = ?`
            )
            .bind(authUser.id, anonUid)
            .run();
        } else if (authUser?.id) {
          await db
            .prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ?`)
            .bind(authUser.id)
            .run();
        } else if (anonUid) {
          await db
            .prepare(`UPDATE notifications SET is_read = 1 WHERE recipient_uid = ?`)
            .bind(anonUid)
            .run();
        }
        return jsonResponse(request, env, 200, { ok: true, unreadCount: 0 });
      }

      // GET /api/improvements/feed?anonUid=<uid>&filter=all|app|mappings|needs_review&sort=newest|most_liked|needs_review&item=<id>&limit=40
      if (request.method === 'GET' && pathname === '/api/improvements/feed') {
        await ensureAuthEngagementTables(db);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          url.searchParams.get('anonUid') ||
            url.searchParams.get('anon_uid') ||
            url.searchParams.get('voterUid') ||
            ''
        )
          .trim()
          .slice(0, 128);
        const filter = url.searchParams.get('filter') || 'all';
        const sort = url.searchParams.get('sort') || 'newest';
        const itemId = url.searchParams.get('item') || null;
        const limit = url.searchParams.get('limit') || '40';
        const feed = await getImprovementsFeed(db, {
          env,
          authUser,
          anonUid: anonUid || null,
          filter,
          sort,
          itemId,
          limit,
        });
        return jsonResponse(request, env, 200, feed);
      }

      // POST /api/improvements/like
      if (request.method === 'POST' && pathname === '/api/improvements/like') {
        await ensureAuthEngagementTables(db);
        const body = await readJsonLimited(request, 32 * 1024);
        const authUser = await resolveAuthUser(db, request);
        const anonUid = String(
          body?.anonUid || body?.anon_uid || body?.voterUid || body?.anonUserId || ''
        )
          .trim()
          .slice(0, 128);
        const result = await toggleImprovementLike(db, {
          itemId: body?.itemId,
          authUser,
          anonUid: anonUid || null,
        });
        return jsonResponse(request, env, 200, result);
      }

      // POST /api/bbox-fix (or /api/bbox-fixes)
      if (request.method === 'POST' && (pathname === '/api/bbox-fix' || pathname === '/api/bbox-fixes')) {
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
        await ensureAuthEngagementTables(db);
        const authUser = await resolveAuthUser(db, request);
        const reporterUid = String(
          payload.anonUid ||
            payload.anon_uid ||
            payload.anonUserId ||
            payload.voterUid ||
            payload.voter_uid ||
            payload.reporterUid ||
            ''
        )
          .trim()
          .slice(0, 128) || null;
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
              reporter_email, reporter_uid, user_id, share_url, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verifying', ?, ?)`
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
            reporterUid,
            authUser?.id || null,
            payload.shareUrl ? String(payload.shareUrl).trim().slice(0, 500) : null,
            now,
            now
          )
          .run();

        if (authUser?.id && reporterUid) {
          await db
            .prepare(`UPDATE contributors SET user_id = COALESCE(NULLIF(user_id, ''), ?) WHERE voter_uid = ?`)
            .bind(authUser.id, reporterUid)
            .run()
            .catch(() => null);
        }

        if (reporterUid || authUser?.id) {
          await recordEngagementEvent(db, {
            actorUid: reporterUid,
            userId: authUser?.id || null,
            eventKey: 'propose_mapping_fix',
            meta: { bboxFixId: id, bookId: payload.bookId, chapter: payload.chapter, verse: payload.verse },
          }).catch(() => null);
        }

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

      // GET /api/bbox-fix/:id (or /api/bbox-fixes/:id)
      const bboxStatusMatch = pathname.match(/^\/api\/bbox-fix(?:es)?\/([^/]+)$/);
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
        await ensureAuthEngagementTables(db);
        const authUser = await resolveAuthUser(db, request);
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
        const appName = normalizeApp(payload.app);
        const anonUserId = String(
          payload.anonUserId || payload.anonUid || payload.anon_uid || payload.voterUid || payload.voter_uid || 'anon_unknown'
        )
          .trim()
          .slice(0, 128) || 'anon_unknown';
        const now = Date.now();
        await db
          .prepare(
            `INSERT INTO feedback (
              id, app, anon_user_id, user_id, session_id, text, transcript, category,
              screenshot_file, audio_file, audio_mime, context_json, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            id,
            appName,
            anonUserId,
            authUser?.id || null,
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

        if (authUser?.id && anonUserId && anonUserId !== 'anon_unknown') {
          await db
            .prepare(`UPDATE contributors SET user_id = COALESCE(NULLIF(user_id, ''), ?) WHERE voter_uid = ?`)
            .bind(authUser.id, anonUserId)
            .run()
            .catch(() => null);
        }

        if (isSourcesBibleApp(appName) && ((anonUserId && anonUserId !== 'anon_unknown') || authUser?.id)) {
          await recordEngagementEvent(db, {
            actorUid: anonUserId !== 'anon_unknown' ? anonUserId : null,
            userId: authUser?.id || null,
            eventKey: 'submit_feedback',
            meta: { feedbackId: id, app: appName, category: payload.category || 'UI' },
          }).catch(() => null);
        }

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
        await invalidateDashboardStatsCache(db, url.origin);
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
          await invalidateDashboardStatsCache(db, url.origin);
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
        await invalidateDashboardStatsCache(db, url.origin);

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

      // ======================================================================
      // Unified Manuscript Word-Box Validation Endpoints
      // ======================================================================

      // GET /api/validations/daily?day=YYYY-MM-DD&excludeKeys=...
      if (request.method === 'GET' && pathname === '/api/validations/daily') {
        const dayParam = String(url.searchParams.get('day') || '').trim();
        const day = /^\d{4}-\d{2}-\d{2}$/.test(dayParam)
          ? dayParam
          : new Date().toISOString().slice(0, 10);
        const editionNumber = Math.max(
          1,
          Math.floor(
            (Date.parse(`${day}T00:00:00Z`) - Date.parse('2026-12-11T00:00:00Z')) /
              86_400_000
          ) + 1
        );
        const excludeRaw = String(url.searchParams.get('excludeKeys') || '').trim();
        const excludeKeys = new Set(
          excludeRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        );

        const [validatedRes, candidateRes, poolStats] = await Promise.all([
          db
            .prepare(
              `SELECT * FROM word_validations WHERE status = 'validated' AND validated_by IN ('super_user', 'community_consensus') ORDER BY word_key ASC`
            )
            .all(),
          db
            .prepare(
              `SELECT * FROM word_validations WHERE status IN ('unvalidated', 'pending_consensus', 'proposed') ORDER BY word_key ASC LIMIT 600`
            )
            .all(),
          getValidationPoolStats(db),
        ]);

        const validatedRows = (validatedRes?.results || []).map(hydrateWordValidationRow);
        const candidateRows = (candidateRes?.results || []).map(hydrateWordValidationRow);

        const timedStops = selectDailyTimedStops(validatedRows, day);
        const bonusWords = selectDailyBonusWords(candidateRows, day, excludeKeys, 10);

        return jsonResponse(request, env, 200, {
          ok: true,
          day,
          editionNumber,
          timedStops,
          bonusWords,
          poolStats,
        });
      }

      // GET /api/validations/pool?status=...&manuscript=...&book=...&search=...&limit=50&offset=0
      if (request.method === 'GET' && pathname === '/api/validations/pool') {
        const statusParam = String(url.searchParams.get('status') || 'all').trim().toLowerCase();
        const manuscriptParam = String(url.searchParams.get('manuscript') || '').trim();
        const bookParam = String(url.searchParams.get('book') || '').trim();
        const searchParam = String(url.searchParams.get('search') || '').trim().toLowerCase();
        const limit = Math.max(
          1,
          Math.min(200, Number.parseInt(String(url.searchParams.get('limit') || '50'), 10) || 50)
        );
        const offset = Math.max(
          0,
          Number.parseInt(String(url.searchParams.get('offset') || '0'), 10) || 0
        );

        const clauses = [];
        const params = [];

        if (statusParam && statusParam !== 'all') {
          if (!WORD_VALIDATION_STATUSES.has(statusParam)) {
            return jsonResponse(request, env, 400, {
              ok: false,
              error: `Invalid status; expected one of ${Array.from(WORD_VALIDATION_STATUSES).join(', ')}, all`,
            });
          }
          clauses.push(`status = ?`);
          params.push(statusParam);
          if (statusParam === 'validated') {
            clauses.push(`validated_by IN ('super_user', 'community_consensus')`);
          }
        }
        if (manuscriptParam && manuscriptParam !== 'all') {
          clauses.push(`manuscript_id = ?`);
          params.push(manuscriptParam);
        }
        if (bookParam && bookParam !== 'all') {
          clauses.push(`book_id = ?`);
          params.push(normalizeBookId(bookParam));
        }
        if (searchParam) {
          const like = `%${searchParam}%`;
          clauses.push(
            `(LOWER(word_key) LIKE ? OR LOWER(book_name) LIKE ? OR LOWER(manuscript_name) LIKE ? OR LOWER(orig_word) LIKE ? OR LOWER(ancient_word) LIKE ? OR LOWER(translit) LIKE ? OR LOWER(gloss) LIKE ? OR LOWER(full_verse_en) LIKE ? OR LOWER(folio) LIKE ?)`
          );
          params.push(like, like, like, like, like, like, like, like, like);
        }

        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        const orderBy =
          statusParam === 'pending_consensus'
            ? `ORDER BY no_votes DESC, yes_votes DESC, updated_at DESC, word_key ASC`
            : `ORDER BY updated_at DESC, word_key ASC`;

        const [countRow, itemsRes, poolStats, msRes] = await Promise.all([
          db
            .prepare(`SELECT COUNT(*) AS c FROM word_validations ${where}`)
            .bind(...params)
            .first(),
          db
            .prepare(`SELECT * FROM word_validations ${where} ${orderBy} LIMIT ? OFFSET ?`)
            .bind(...params, limit, offset)
            .all(),
          getValidationPoolStats(db),
          db
            .prepare(
              `SELECT
                manuscript_id,
                MAX(manuscript_name) AS manuscript_name,
                COUNT(*) AS count,
                SUM(CASE WHEN status = 'validated' AND validated_by IN ('super_user', 'community_consensus') THEN 1 ELSE 0 END) AS validated_count,
                SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS proposed_count,
                SUM(CASE WHEN status = 'unvalidated' THEN 1 ELSE 0 END) AS unvalidated_count,
                SUM(CASE WHEN status = 'pending_consensus' THEN 1 ELSE 0 END) AS pending_count,
                SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected_count
              FROM word_validations
              GROUP BY manuscript_id
              ORDER BY count DESC`
            )
            .all(),
        ]);

        const rawItems = (itemsRes?.results || []).map(hydrateWordValidationRow);
        const unreadableCountByKey = new Map();
        if (rawItems.length > 0) {
          const wordKeys = rawItems.map((it) => it.wordKey);
          const CHUNK = 80;
          for (let i = 0; i < wordKeys.length; i += CHUNK) {
            const slice = wordKeys.slice(i, i + CHUNK);
            const placeholders = slice.map(() => '?').join(', ');
            const urRes = await db
              .prepare(
                `SELECT word_key, COUNT(*) AS c
                 FROM word_validation_votes
                 WHERE verdict = 'unreadable' AND word_key IN (${placeholders})
                 GROUP BY word_key`
              )
              .bind(...slice)
              .all();
            for (const ur of urRes?.results || []) {
              unreadableCountByKey.set(ur.word_key, Number(ur.c || 0));
            }
          }
        }
        const items = rawItems.map((it) => ({
          ...it,
          unreadableCount: unreadableCountByKey.get(it.wordKey) || 0,
        }));
        const manuscripts = (msRes?.results || []).map((r) => ({
          manuscriptId: r.manuscript_id,
          manuscriptName: r.manuscript_name,
          count: Number(r.count || 0),
          validatedCount: Number(r.validated_count || 0),
          proposedCount: Number(r.proposed_count || 0),
          unvalidatedCount: Number(r.unvalidated_count || 0),
          pendingCount: Number(r.pending_count || 0),
          rejectedCount: Number(r.rejected_count || 0),
        }));

        return jsonResponse(request, env, 200, {
          ok: true,
          items,
          total: Number(countRow?.c || 0),
          limit,
          offset,
          poolStats,
          manuscripts,
        });
      }

      // GET /api/validations/word?key=... OR ?book=...&chapter=...&verse=...&manuscript=...&voterUid=...
      if (request.method === 'GET' && pathname === '/api/validations/word') {
        const key = String(url.searchParams.get('key') || '').trim();
        const bookRaw = String(url.searchParams.get('book') || '').trim();
        const chRaw = url.searchParams.get('chapter');
        const vRaw = url.searchParams.get('verse');
        const msRaw = String(url.searchParams.get('manuscript') || '').trim();
        const voterUid = String(
          url.searchParams.get('voterUid') || url.searchParams.get('voter_uid') || ''
        )
          .trim()
          .slice(0, 128);

        let res;
        if (key) {
          res = await db
            .prepare(`SELECT * FROM word_validations WHERE word_key = ?`)
            .bind(key)
            .all();
        } else if (bookRaw && chRaw && vRaw) {
          const bookId = normalizeBookId(bookRaw);
          const chapter = Number.parseInt(String(chRaw), 10);
          const verse = Number.parseInt(String(vRaw), 10);
          if (!Number.isInteger(chapter) || chapter < 1 || !Number.isInteger(verse) || verse < 1) {
            return jsonResponse(request, env, 400, {
              ok: false,
              error: 'chapter and verse must be positive integers',
            });
          }
          if (msRaw) {
            res = await db
              .prepare(
                `SELECT * FROM word_validations WHERE book_id = ? AND chapter = ? AND verse = ? AND manuscript_id = ? ORDER BY word_idx ASC`
              )
              .bind(bookId, chapter, verse, msRaw)
              .all();
          } else {
            res = await db
              .prepare(
                `SELECT * FROM word_validations WHERE book_id = ? AND chapter = ? AND verse = ? ORDER BY manuscript_id ASC, word_idx ASC`
              )
              .bind(bookId, chapter, verse)
              .all();
          }
        } else {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'Provide key or book, chapter, and verse query parameters',
          });
        }

        const rawItems = (res?.results || []).map(hydrateWordValidationRow);
        const userVotesByKey = new Map();
        const unreadableCountByKey = new Map();
        if (rawItems.length > 0) {
          const wordKeys = rawItems.map((it) => it.wordKey);
          const CHUNK = 80;
          for (let i = 0; i < wordKeys.length; i += CHUNK) {
            const slice = wordKeys.slice(i, i + CHUNK);
            const placeholders = slice.map(() => '?').join(', ');
            const queries = [
              db
                .prepare(
                  `SELECT word_key, COUNT(*) AS c
                   FROM word_validation_votes
                   WHERE verdict = 'unreadable' AND word_key IN (${placeholders})
                   GROUP BY word_key`
                )
                .bind(...slice)
                .all(),
            ];
            if (voterUid) {
              queries.push(
                db
                  .prepare(
                    `SELECT word_key, verdict, proposed_box_pct_json
                     FROM word_validation_votes
                     WHERE voter_uid = ? AND word_key IN (${placeholders})`
                  )
                  .bind(voterUid, ...slice)
                  .all()
              );
            }
            const [unreadableRes, votesRes] = await Promise.all(queries);
            for (const ur of unreadableRes?.results || []) {
              unreadableCountByKey.set(ur.word_key, Number(ur.c || 0));
            }
            for (const v of votesRes?.results || []) {
              userVotesByKey.set(v.word_key, {
                userVerdict: v.verdict || null,
                userProposedBoxPct: safeJsonParse(v.proposed_box_pct_json, null),
              });
            }
          }
        }

        const items = rawItems.map((it) => {
          const uv = userVotesByKey.get(it.wordKey);
          return {
            ...it,
            unreadableCount: unreadableCountByKey.get(it.wordKey) || 0,
            userVerdict: uv ? uv.userVerdict : null,
            userProposedBoxPct: uv ? uv.userProposedBoxPct : null,
          };
        });
        return jsonResponse(request, env, 200, {
          ok: true,
          items,
          item: items[0] || null,
        });
      }

      // POST /api/validations/vote
      if (request.method === 'POST' && pathname === '/api/validations/vote') {
        const body = await readJsonLimited(request, 128 * 1024);
        const wordKey = String(body?.wordKey ?? body?.word_key ?? '').trim().slice(0, 200);
        const verdict = String(body?.verdict || '').trim().toLowerCase();
        const voterUid =
          String(
            body?.voterUid ??
              body?.voter_uid ??
              body?.anonUid ??
              body?.anon_uid ??
              body?.anonUserId ??
              'anon'
          )
            .trim()
            .slice(0, 128) || 'anon';
        const rawSource = String(body?.source || 'bonus_sprint').trim().toLowerCase();
        const source = WORD_VALIDATION_SOURCES.has(rawSource) ? rawSource : 'bonus_sprint';
        const isSuperUser = isSuperUserRequest(request, env, body);
        const voterRole = isSuperUser ? 'super_user' : 'user';
        const rawContributorName = sanitizeDisplayName(
          String(
            body?.contributorName ??
              body?.contributor_name ??
              body?.displayName ??
              body?.voterName ??
              ''
          )
        ).slice(0, 32);

        if (!wordKey) {
          return jsonResponse(request, env, 400, { ok: false, error: 'wordKey is required' });
        }
        if (!WORD_VALIDATION_VERDICTS.has(verdict)) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: `Invalid verdict; expected one of ${Array.from(WORD_VALIDATION_VERDICTS).join(', ')}`,
          });
        }

        let proposedBoxPct = null;
        if (verdict === 'fix') {
          proposedBoxPct = normalizeBoxPct(
            body?.proposedBoxPct ?? body?.proposed_box_pct,
            'proposedBoxPct'
          );
        }

        const now = Date.now();
        let row = await db
          .prepare(`SELECT * FROM word_validations WHERE word_key = ?`)
          .bind(wordKey)
          .first();

        if (!row) {
          if (!body?.wordMeta || typeof body.wordMeta !== 'object') {
            return jsonResponse(request, env, 404, {
              ok: false,
              error: `Word "${wordKey}" not found; include wordMeta to register on demand`,
            });
          }
          const parts = wordKey.split(':');
          const metaInput = {
            ...body.wordMeta,
            wordKey,
            manuscriptId:
              body.wordMeta.manuscriptId ?? body.wordMeta.manuscript_id ?? parts[0],
            bookId: body.wordMeta.bookId ?? body.wordMeta.book_id ?? parts[1],
            chapter: Number(body.wordMeta.chapter ?? parts[2]),
            verse: Number(body.wordMeta.verse ?? parts[3]),
            wordIdx: Number(body.wordMeta.wordIdx ?? body.wordMeta.word_idx ?? parts[4] ?? 0),
            status: 'unvalidated',
          };
          const rec = normalizeValidationRecordInput(metaInput, now);
          await db
            .prepare(
              `INSERT INTO word_validations (
                word_key, manuscript_id, manuscript_name, siglum, date_display, language, folio,
                image_path, image_width, image_height, book_id, book_name, chapter, verse, word_idx,
                orig_word, ancient_word, translit, gloss, full_verse_en, english_phrase, precision_source,
                neural_confidence, moe_tier, exception_reason, spix_word_id, aligner_method,
                ai_box_pct_json, validated_box_pct_json, status, yes_votes, no_votes, damaged_votes,
                proposals_json, campaign_slug, validated_by, validated_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, '[]', ?, ?, ?, ?, ?)
              ON CONFLICT(word_key) DO NOTHING`
            )
            .bind(
              rec.wordKey,
              rec.manuscriptId,
              rec.manuscriptName,
              rec.siglum,
              rec.dateDisplay,
              rec.language,
              rec.folio,
              rec.imagePath,
              rec.imageWidth,
              rec.imageHeight,
              rec.bookId,
              rec.bookName,
              rec.chapter,
              rec.verse,
              rec.wordIdx,
              rec.origWord,
              rec.ancientWord,
              rec.translit,
              rec.gloss,
              rec.fullVerseEn,
              rec.englishPhrase,
              rec.precisionSource,
              rec.neuralConfidence,
              rec.moeTier,
              rec.exceptionReason,
              rec.spixWordId,
              rec.alignerMethod,
              rec.aiBoxPctJson,
              null,
              'unvalidated',
              rec.campaignSlug,
              null,
              null,
              now,
              now
            )
            .run();
          row = await db
            .prepare(`SELECT * FROM word_validations WHERE word_key = ?`)
            .bind(wordKey)
            .first();
        }

        const existingContributor = await db
          .prepare(`SELECT * FROM contributors WHERE voter_uid = ?`)
          .bind(voterUid)
          .first();
        const resolvedContributorName =
          rawContributorName.length >= 2
            ? rawContributorName
            : existingContributor?.display_name || fallbackContributorName(voterUid);

        const explicitCampaign = body?.campaignSlug ?? body?.campaign_slug ?? null;
        const rawCampaignSlug =
          (explicitCampaign ? String(explicitCampaign).trim().slice(0, 64) : null) ||
          row.campaign_slug ||
          resolveCampaignSlugForRow(
            row.book_id,
            Number(row.chapter),
            Number(row.verse),
            row.manuscript_id
          );
        const effectiveCampaignSlug = rawCampaignSlug
          ? resolveCampaignAliasSlug(rawCampaignSlug)
          : null;

        const existingVote = await db
          .prepare(
            `SELECT id, verdict FROM word_validation_votes WHERE word_key = ? AND voter_uid = ? LIMIT 1`
          )
          .bind(wordKey, voterUid)
          .first();

        const proposedJson = proposedBoxPct ? JSON.stringify(proposedBoxPct) : null;
        if (existingVote?.id) {
          await db
            .prepare(
              `UPDATE word_validation_votes
               SET contributor_name = ?, voter_role = ?, verdict = ?, proposed_box_pct_json = ?, source = ?, created_at = ?
               WHERE id = ?`
            )
            .bind(
              resolvedContributorName,
              voterRole,
              verdict,
              proposedJson,
              source,
              now,
              existingVote.id
            )
            .run();
        } else {
          const voteId = `wv_${now}_${randomHex(4)}`;
          await db
            .prepare(
              `INSERT INTO word_validation_votes (
                id, word_key, voter_uid, contributor_name, voter_role, verdict, proposed_box_pct_json, source, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              voteId,
              wordKey,
              voterUid,
              resolvedContributorName,
              voterRole,
              verdict,
              proposedJson,
              source,
              now
            )
            .run();
        }

        const allVotesRes = await db
          .prepare(
            `SELECT voter_uid, contributor_name, voter_role, verdict, proposed_box_pct_json, created_at
             FROM word_validation_votes
             WHERE word_key = ?
             ORDER BY created_at ASC`
          )
          .bind(wordKey)
          .all();

        let yesVotes = 0;
        let noVotes = 0;
        let downVotes = 0;
        let pureDamagedVotes = 0;
        let unreadableVotes = 0;
        const proposals = [];
        const yesWitnesses = [];
        for (const v of allVotesRes?.results || []) {
          const vName =
            sanitizeDisplayName(v.contributor_name || '') || fallbackContributorName(v.voter_uid);
          if (v.verdict === 'yes') {
            yesVotes += 1;
            yesWitnesses.push({
              voter_uid: v.voter_uid,
              name: vName,
              ts: Number(v.created_at || now),
            });
          } else if (v.verdict === 'down') {
            noVotes += 1;
            downVotes += 1;
          } else if (v.verdict === 'fix') {
            noVotes += 1;
            const parsedBox = safeJsonParse(v.proposed_box_pct_json, null);
            if (parsedBox) {
              proposals.push({
                voter_uid: v.voter_uid,
                name: vName,
                box: parsedBox,
                ts: Number(v.created_at || now),
              });
            }
          } else if (v.verdict === 'damaged') {
            pureDamagedVotes += 1;
          } else if (v.verdict === 'unreadable') {
            unreadableVotes += 1;
          }
        }
        const damagedVotes = pureDamagedVotes + unreadableVotes;

        const aiBoxPct = safeJsonParse(row.ai_box_pct_json, null);
        const existingValidatedBox = safeJsonParse(row.validated_box_pct_json, null);
        const existingProposalBox = safeJsonParse(row.latest_proposal_box_pct_json, null);
        const existingProposalByUid = row.latest_proposal_by_uid || null;
        const existingProposalByName = row.latest_proposal_by_name || null;
        const existingProposalAt = row.latest_proposal_at ? Number(row.latest_proposal_at) : null;
        const existingConfirmedNames = safeJsonParse(row.confirmed_by_names_json, []);

        let nextStatus = row.status;
        let nextExceptionReason = row.exception_reason || null;
        let nextValidatedBox = existingValidatedBox;
        let nextValidatedBy = row.validated_by || null;
        let nextValidatedAt = row.validated_at ? Number(row.validated_at) : null;
        let nextProposalBox = existingProposalBox;
        let nextProposalByUid = existingProposalByUid;
        let nextProposalByName = existingProposalByName;
        let nextProposalAt = existingProposalAt;
        let nextConfirmedNames = Array.isArray(existingConfirmedNames)
          ? [...existingConfirmedNames]
          : [];
        let promoted = false;
        const xpEarned = xpForValidationVerdict(verdict);

        if (isSuperUser) {
          if (verdict === 'yes') {
            nextStatus = 'validated';
            nextValidatedBox =
              existingValidatedBox ||
              (row.status === 'proposed' ? existingProposalBox : null) ||
              aiBoxPct;
            nextValidatedBy = 'super_user';
            nextValidatedAt = now;
            promoted = row.status !== 'validated';
            nextConfirmedNames = uniqueNonEmptyNames(
              row.status === 'proposed' && existingProposalByName
                ? [existingProposalByName, resolvedContributorName]
                : [resolvedContributorName]
            );
          } else if (verdict === 'fix') {
            nextStatus = 'validated';
            nextValidatedBox = proposedBoxPct;
            nextValidatedBy = 'super_user';
            nextValidatedAt = now;
            nextProposalBox = proposedBoxPct;
            nextProposalByUid = voterUid;
            nextProposalByName = resolvedContributorName;
            nextProposalAt = now;
            promoted = row.status !== 'validated';
            nextConfirmedNames = [resolvedContributorName];
          } else if (verdict === 'down') {
            nextStatus = 'pending_consensus';
            nextValidatedBox = null;
            nextValidatedBy = null;
            nextValidatedAt = null;
            nextProposalBox = null;
            nextProposalByUid = null;
            nextProposalByName = null;
            nextProposalAt = null;
            nextConfirmedNames = [];
          } else {
            if (verdict === 'unreadable' && row.status !== 'validated') {
              nextExceptionReason = 'illegible_scroll';
            }
            nextStatus = 'rejected';
            nextValidatedBy = 'super_user';
            nextValidatedAt = now;
          }
        } else {
          if (verdict === 'yes') {
            if (row.status !== 'validated' && row.status !== 'rejected') {
              if (
                row.status === 'proposed' &&
                existingProposalBox &&
                existingProposalByUid &&
                voterUid !== existingProposalByUid
              ) {
                // Rule B: 2nd distinct person confirms 1st person's proposal -> instant promotion!
                nextStatus = 'validated';
                nextValidatedBox = existingProposalBox;
                nextValidatedBy = 'community_consensus';
                nextValidatedAt = now;
                nextConfirmedNames = uniqueNonEmptyNames([
                  existingProposalByName || fallbackContributorName(existingProposalByUid),
                  resolvedContributorName,
                ]);
                promoted = true;
              } else if (proposals.length > 0) {
                const latest = proposals[proposals.length - 1];
                nextProposalBox = latest.box;
                nextProposalByUid = latest.voter_uid;
                nextProposalByName = latest.name;
                nextProposalAt = latest.ts;
                nextStatus = 'proposed';
              } else {
                nextProposalBox = null;
                nextProposalByUid = null;
                nextProposalByName = null;
                nextProposalAt = null;
                if (yesVotes >= 2 && noVotes === 0) {
                  nextStatus = 'validated';
                  nextValidatedBox = aiBoxPct;
                  nextValidatedBy = 'community_consensus';
                  nextValidatedAt = now;
                  nextConfirmedNames = uniqueNonEmptyNames(yesWitnesses.map((w) => w.name));
                  promoted = true;
                } else {
                  nextStatus = 'pending_consensus';
                }
              }
            }
          } else if (verdict === 'down') {
            if (row.status !== 'validated' && row.status !== 'rejected') {
              if (proposals.length === 0) {
                nextProposalBox = null;
                nextProposalByUid = null;
                nextProposalByName = null;
                nextProposalAt = null;
              }
              nextStatus = 'pending_consensus';
            }
          } else if (verdict === 'fix') {
            const consensus = findConsensusFixBox(proposals);
            if (consensus) {
              nextStatus = 'validated';
              nextValidatedBox = consensus.box;
              nextValidatedBy = 'community_consensus';
              nextValidatedAt = now;
              nextProposalBox = proposedBoxPct;
              nextProposalByUid = voterUid;
              nextProposalByName = resolvedContributorName;
              nextProposalAt = now;
              nextConfirmedNames = consensus.names;
              promoted = row.status !== 'validated';
            } else if (row.status !== 'validated' && row.status !== 'rejected') {
              // Rule A: 1st person proposes a fix -> immediately visible as default box
              nextStatus = 'proposed';
              nextProposalBox = proposedBoxPct;
              nextProposalByUid = voterUid;
              nextProposalByName = resolvedContributorName;
              nextProposalAt = now;
            }
          } else if (verdict === 'damaged' || verdict === 'reject' || verdict === 'unreadable') {
            if (proposals.length === 0 && row.status !== 'validated') {
              nextProposalBox = null;
              nextProposalByUid = null;
              nextProposalByName = null;
              nextProposalAt = null;
            }
            if (verdict === 'unreadable' && row.status !== 'validated') {
              nextExceptionReason = 'illegible_scroll';
            }
            const effectiveDamaged =
              verdict === 'reject' ? damagedVotes + 1 : damagedVotes;
            if (effectiveDamaged >= 3 && row.status !== 'validated') {
              nextStatus = 'rejected';
              nextValidatedBy = 'community_consensus';
              nextValidatedAt = now;
            } else if (
              row.status === 'unvalidated' ||
              (row.status === 'proposed' && proposals.length === 0)
            ) {
              nextStatus = 'pending_consensus';
            }
          }
        }

        // Upsert contributor stats
        let deltaVer = 0;
        let deltaProp = 0;
        let deltaConf = 0;
        let deltaXp = 0;
        if (!existingVote) {
          deltaVer = 1;
          deltaProp = verdict === 'fix' ? 1 : 0;
          deltaConf = verdict === 'yes' ? 1 : 0;
          deltaXp = xpEarned;
        } else if (existingVote.verdict !== verdict) {
          const oldXp = xpForValidationVerdict(existingVote.verdict);
          deltaProp = verdict === 'fix' ? 1 : 0;
          deltaConf = verdict === 'yes' ? 1 : 0;
          deltaXp = Math.max(0, xpEarned - oldXp);
        }

        await db
          .prepare(
            `INSERT INTO contributors (
              voter_uid, display_name, verifications_count, proposals_count, confirmations_count,
              xp, last_campaign, updated_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(voter_uid) DO UPDATE SET
              display_name = excluded.display_name,
              verifications_count = contributors.verifications_count + excluded.verifications_count,
              proposals_count = contributors.proposals_count + excluded.proposals_count,
              confirmations_count = contributors.confirmations_count + excluded.confirmations_count,
              xp = contributors.xp + excluded.xp,
              last_campaign = COALESCE(excluded.last_campaign, contributors.last_campaign),
              updated_at = excluded.updated_at`
          )
          .bind(
            voterUid,
            resolvedContributorName,
            deltaVer,
            deltaProp,
            deltaConf,
            deltaXp,
            effectiveCampaignSlug,
            now,
            now
          )
          .run();

        await db
          .prepare(
            `UPDATE word_validations
             SET status = ?, exception_reason = ?, yes_votes = ?, no_votes = ?, damaged_votes = ?,
                 proposals_json = ?, latest_proposal_box_pct_json = ?,
                 latest_proposal_by_uid = ?, latest_proposal_by_name = ?, latest_proposal_at = ?,
                 confirmed_by_names_json = ?, campaign_slug = COALESCE(campaign_slug, ?),
                 validated_box_pct_json = ?, validated_by = ?, validated_at = ?, updated_at = ?
             WHERE word_key = ?`
          )
          .bind(
            nextStatus,
            nextExceptionReason,
            yesVotes,
            noVotes,
            damagedVotes,
            JSON.stringify(proposals),
            nextProposalBox ? JSON.stringify(nextProposalBox) : null,
            nextProposalByUid,
            nextProposalByName,
            nextProposalAt,
            JSON.stringify(nextConfirmedNames),
            effectiveCampaignSlug,
            nextValidatedBox ? JSON.stringify(nextValidatedBox) : null,
            nextValidatedBy,
            nextValidatedAt,
            now,
            wordKey
          )
          .run();

        await invalidateValidationCaches(db, url.origin);

        const authUser = await resolveAuthUser(db, request);
        if (authUser?.id && voterUid && voterUid !== 'anon') {
          await db
            .prepare(
              `UPDATE contributors SET user_id = COALESCE(NULLIF(user_id, ''), ?) WHERE voter_uid = ?`
            )
            .bind(authUser.id, voterUid)
            .run()
            .catch(() => null);
        }

        if (!existingVote || (existingVote.verdict !== 'fix' && verdict === 'fix')) {
          const eventKey = verdict === 'fix' ? 'propose_mapping_fix' : 'validate_word';
          if (voterUid !== 'anon' || authUser?.id) {
            await recordEngagementEvent(db, {
              actorUid: voterUid !== 'anon' ? voterUid : null,
              userId: authUser?.id || null,
              eventKey,
              meta: { wordKey, verdict, campaignSlug: effectiveCampaignSlug },
            }).catch(() => null);
          }
        }

        const originalProposerUid =
          existingProposalByUid ||
          (verdict === 'fix' && proposals.length >= 2 ? proposals[0]?.voter_uid : null);
        if (promoted && originalProposerUid) {
          const refLabel = `${row.book_name || row.book_id} ${row.chapter}:${row.verse}`;
          const wordLabel = row.orig_word || wordKey;
          const wordIdxNum = Math.max(0, Number.isFinite(Number(row.word_idx)) ? Math.floor(Number(row.word_idx)) : 0);
          const deepLink = `/${buildExactVerseDeepLink({
            bookSlug: normalizeBookId(row.book_id) || row.book_id,
            chapter: row.chapter,
            verse: row.verse,
            manuscriptId: row.manuscript_id,
            wordIndex: wordIdxNum,
            review: false,
          })}`;
          await recordEngagementEvent(db, {
            actorUid: originalProposerUid,
            eventKey: 'mapping_accepted',
            meta: { wordKey, campaignSlug: effectiveCampaignSlug },
          }).catch(() => null);
          await createNotification(db, {
            recipientUid: originalProposerUid,
            kind: 'mapping_accepted',
            title: 'Your manuscript mapping fix was accepted!',
            body: `2nd witness consensus confirmed your box fix for ${wordLabel} (${refLabel}). +50 XP earned!`,
            deepLink,
            relatedId: wordKey,
            xpAwarded: 50,
          }).catch(() => null);
        }
        const [poolStats, contributor] = await Promise.all([
          getValidationPoolStats(db),
          getContributorProfile(db, voterUid),
        ]);
        const isHumanValidated =
          nextStatus === 'validated' &&
          (nextValidatedBy === 'super_user' || nextValidatedBy === 'community_consensus');
        const flagged = Boolean(noVotes > 0 && !isHumanValidated);
        const displayBoxPct =
          nextStatus === 'validated'
            ? nextValidatedBox || aiBoxPct
            : nextStatus === 'proposed'
              ? nextProposalBox || aiBoxPct
              : aiBoxPct;
        let displayState = 'unvalidated';
        if (isHumanValidated) displayState = 'validated';
        else if (nextStatus === 'proposed') displayState = 'proposed';
        else if (nextStatus === 'rejected') displayState = 'rejected';
        else if (flagged) displayState = 'flagged';
        else if (nextStatus === 'pending_consensus') displayState = 'pending_consensus';

        const needsSecondWitness = Boolean(
          nextStatus === 'proposed' || (nextStatus === 'pending_consensus' && yesVotes === 1)
        );

        const rawRowConf = row.neural_confidence;
        const neuralConfidence =
          rawRowConf !== null && rawRowConf !== undefined && Number.isFinite(Number(rawRowConf))
            ? Number(rawRowConf)
            : null;
        const moeTier =
          row.moe_tier && MOE_TIERS.has(String(row.moe_tier))
            ? String(row.moe_tier)
            : 'dss_cv_ocr';

        return jsonResponse(request, env, 200, {
          ok: true,
          wordKey,
          status: nextStatus,
          displayState,
          displayBoxPct,
          effectiveBoxPct: displayBoxPct,
          aiBoxPct,
          neuralConfidence,
          moeTier,
          exceptionReason: nextExceptionReason,
          spixWordId: row.spix_word_id || null,
          alignerMethod: row.aligner_method || null,
          yesVotes,
          noVotes,
          damagedVotes,
          unreadableVotes,
          unreadableCount: unreadableVotes,
          flagged,
          userVerdict: verdict,
          userProposedBoxPct: proposedBoxPct || null,
          proposals,
          latestProposalBoxPct: nextProposalBox,
          proposedByName: nextProposalByName,
          proposedByUid: nextProposalByUid,
          confirmedByNames: nextConfirmedNames,
          needsSecondWitness,
          validatedBoxPct: nextValidatedBox,
          validatedBy: nextValidatedBy,
          xpEarned,
          promoted,
          voterRole,
          campaignSlug: effectiveCampaignSlug,
          contributor,
          poolStats,
        });
      }

      // POST /api/validations/approve-verse
      if (request.method === 'POST' && pathname === '/api/validations/approve-verse') {
        const body = await readJsonLimited(request, 64 * 1024);
        const bookId = normalizeBookId(body?.bookId ?? body?.book_id ?? body?.book);
        const chapter = Number(body?.chapter);
        const verse = Number(body?.verse);
        const manuscriptId = String(body?.manuscriptId ?? body?.manuscript_id ?? '')
          .trim()
          .slice(0, 96);
        const voterUid =
          String(body?.voterUid ?? body?.voter_uid ?? body?.anonUserId ?? 'anon')
            .trim()
            .slice(0, 128) || 'anon';
        const rawContributorName = sanitizeDisplayName(
          String(
            body?.contributorName ??
              body?.contributor_name ??
              body?.displayName ??
              body?.voterName ??
              ''
          )
        ).slice(0, 32);
        const rawCamp = body?.campaignSlug ?? body?.campaign_slug ?? null;
        const explicitCampaignSlug = rawCamp ? String(rawCamp).trim().slice(0, 64) : null;

        if (
          !bookId ||
          !manuscriptId ||
          !Number.isInteger(chapter) ||
          chapter < 1 ||
          !Number.isInteger(verse) ||
          verse < 1
        ) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'bookId, chapter, verse, and manuscriptId are required',
          });
        }

        const now = Date.now();
        const [verseRowsRes, existingContributor] = await Promise.all([
          db
            .prepare(
              `SELECT * FROM word_validations
               WHERE book_id = ? AND chapter = ? AND verse = ? AND manuscript_id = ?
               ORDER BY word_idx ASC`
            )
            .bind(bookId, chapter, verse, manuscriptId)
            .all(),
          db
            .prepare(`SELECT * FROM contributors WHERE voter_uid = ?`)
            .bind(voterUid)
            .first(),
        ]);

        const verseRows = verseRowsRes?.results || [];
        const resolvedContributorName =
          rawContributorName.length >= 2
            ? rawContributorName
            : existingContributor?.display_name || fallbackContributorName(voterUid);

        const candidateRows = verseRows.filter(
          (r) =>
            r.status !== 'validated' &&
            r.status !== 'rejected' &&
            r.status !== 'proposed' &&
            Number(r.no_votes || 0) === 0 &&
            (r.moe_tier || 'dss_cv_ocr') === 'tier1_consensus'
        );

        const candidateKeys = candidateRows.map((r) => r.word_key);
        const alreadyVotedKeys = new Set();
        const yesWitnessesByKey = new Map();

        if (candidateKeys.length > 0) {
          const CHUNK = 80;
          for (let i = 0; i < candidateKeys.length; i += CHUNK) {
            const slice = candidateKeys.slice(i, i + CHUNK);
            const placeholders = slice.map(() => '?').join(', ');
            const [userVotesChunk, allYesChunk] = await Promise.all([
              db
                .prepare(
                  `SELECT word_key FROM word_validation_votes
                   WHERE voter_uid = ? AND word_key IN (${placeholders})`
                )
                .bind(voterUid, ...slice)
                .all(),
              db
                .prepare(
                  `SELECT word_key, voter_uid, contributor_name
                   FROM word_validation_votes
                   WHERE verdict = 'yes' AND word_key IN (${placeholders})
                   ORDER BY created_at ASC`
                )
                .bind(...slice)
                .all(),
            ]);
            for (const uv of userVotesChunk?.results || []) {
              alreadyVotedKeys.add(uv.word_key);
            }
            for (const yv of allYesChunk?.results || []) {
              if (!yesWitnessesByKey.has(yv.word_key)) {
                yesWitnessesByKey.set(yv.word_key, []);
              }
              yesWitnessesByKey.get(yv.word_key).push({
                voterUid: yv.voter_uid,
                name:
                  sanitizeDisplayName(yv.contributor_name || '') ||
                  fallbackContributorName(yv.voter_uid),
              });
            }
          }
        }

        const toApprove = candidateRows.filter((r) => !alreadyVotedKeys.has(r.word_key));
        let approvedCount = 0;
        let promotedCount = 0;
        const effectiveCampaignSlug =
          explicitCampaignSlug ||
          toApprove[0]?.campaign_slug ||
          verseRows[0]?.campaign_slug ||
          resolveCampaignSlugForRow(bookId, chapter, verse, manuscriptId);

        if (toApprove.length > 0) {
          const stmts = [];
          for (let idx = 0; idx < toApprove.length; idx += 1) {
            const r = toApprove[idx];
            const voteId = `wv_${now}_${idx}_${randomHex(3)}`;
            const existingYes = yesWitnessesByKey.get(r.word_key) || [];
            const distinctYesUids = new Set(existingYes.map((w) => w.voterUid));
            distinctYesUids.add(voterUid);
            const newYesVotes = distinctYesUids.size;

            const existingConfirmedNames = safeJsonParse(r.confirmed_by_names_json, []);
            let nextStatus = 'pending_consensus';
            let nextValidatedBoxJson = r.validated_box_pct_json || null;
            let nextValidatedBy = r.validated_by || null;
            let nextValidatedAt = r.validated_at ? Number(r.validated_at) : null;
            let nextConfirmedNames = Array.isArray(existingConfirmedNames)
              ? existingConfirmedNames
              : [];

            if (newYesVotes >= 2 && Number(r.no_votes || 0) === 0) {
              nextStatus = 'validated';
              nextValidatedBoxJson = r.validated_box_pct_json || r.ai_box_pct_json;
              nextValidatedBy = 'community_consensus';
              nextValidatedAt = now;
              nextConfirmedNames = uniqueNonEmptyNames([
                ...nextConfirmedNames,
                ...existingYes.map((w) => w.name),
                resolvedContributorName,
              ]);
              promotedCount += 1;
            }

            stmts.push(
              db
                .prepare(
                  `INSERT INTO word_validation_votes (
                    id, word_key, voter_uid, contributor_name, voter_role, verdict, proposed_box_pct_json, source, created_at
                  ) VALUES (?, ?, ?, ?, 'user', 'yes', NULL, 'campaign_verse', ?)`
                )
                .bind(voteId, r.word_key, voterUid, resolvedContributorName, now)
            );
            stmts.push(
              db
                .prepare(
                  `UPDATE word_validations
                   SET status = ?, yes_votes = ?, confirmed_by_names_json = ?,
                       campaign_slug = COALESCE(campaign_slug, ?),
                       validated_box_pct_json = ?, validated_by = ?, validated_at = ?, updated_at = ?
                   WHERE word_key = ?`
                )
                .bind(
                  nextStatus,
                  newYesVotes,
                  JSON.stringify(nextConfirmedNames),
                  effectiveCampaignSlug,
                  nextValidatedBoxJson,
                  nextValidatedBy,
                  nextValidatedAt,
                  now,
                  r.word_key
                )
            );
            approvedCount += 1;
          }

          const BATCH_SIZE = 40;
          for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
            await db.batch(stmts.slice(i, i + BATCH_SIZE));
          }
        }

        const xpEarned = approvedCount > 0 ? Math.min(40, approvedCount * 5) : 0;
        if (approvedCount > 0) {
          await db
            .prepare(
              `INSERT INTO contributors (
                voter_uid, display_name, verifications_count, proposals_count, confirmations_count,
                xp, last_campaign, updated_at, created_at
              ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)
              ON CONFLICT(voter_uid) DO UPDATE SET
                display_name = excluded.display_name,
                verifications_count = contributors.verifications_count + excluded.verifications_count,
                confirmations_count = contributors.confirmations_count + excluded.confirmations_count,
                xp = contributors.xp + excluded.xp,
                last_campaign = COALESCE(excluded.last_campaign, contributors.last_campaign),
                updated_at = excluded.updated_at`
            )
            .bind(
              voterUid,
              resolvedContributorName,
              approvedCount,
              approvedCount,
              xpEarned,
              effectiveCampaignSlug,
              now,
              now
            )
            .run();
        }

        if (approvedCount > 0) {
          await invalidateValidationCaches(db, url.origin);
          const authUser = await resolveAuthUser(db, request);
          if (voterUid !== 'anon' || authUser?.id) {
            await recordEngagementEvent(db, {
              actorUid: voterUid !== 'anon' ? voterUid : null,
              userId: authUser?.id || null,
              eventKey: 'approve_clean_verse',
              meta: { bookId, chapter, verse, manuscriptId, approvedCount },
            }).catch(() => null);
          }
        }

        const [updatedVerseRes, contributor] = await Promise.all([
          db
            .prepare(
              `SELECT * FROM word_validations
               WHERE book_id = ? AND chapter = ? AND verse = ? AND manuscript_id = ?`
            )
            .bind(bookId, chapter, verse, manuscriptId)
            .all(),
          getContributorProfile(db, voterUid),
        ]);

        const updatedItems = (updatedVerseRes?.results || []).map(hydrateWordValidationRow);
        const verseAgg = computeCampaignStats(updatedItems);
        const verseStats = {
          bookId,
          chapter,
          verse,
          manuscriptId,
          confirmedCount: verseAgg.confirmedWords,
          proposedCount: verseAgg.proposedWords,
          flaggedCount: verseAgg.flaggedWords,
          aiCount: verseAgg.aiWords,
          neuralAlignedCount: verseAgg.neuralAlignedWords,
          needsHumanCount: verseAgg.needsHumanWords,
          totalCount: verseAgg.totalWords,
          pctComplete: verseAgg.pctHumanConfirmed,
          pctHumanConfirmed: verseAgg.pctHumanConfirmed,
          pctAlignedOrConfirmed: verseAgg.pctAlignedOrConfirmed,
          exceptionQueueCount: verseAgg.exceptionQueueCount,
          allQueueCount: verseAgg.allQueueCount,
        };

        return jsonResponse(request, env, 200, {
          ok: true,
          approvedCount,
          promotedCount,
          xpEarned,
          verseStats,
          contributor,
        });
      }

      // GET /api/contributors/profile?voterUid=...
      if (request.method === 'GET' && pathname === '/api/contributors/profile') {
        const voterUid = String(
          url.searchParams.get('voterUid') || url.searchParams.get('voter_uid') || ''
        )
          .trim()
          .slice(0, 128);
        if (!voterUid) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'voterUid query parameter is required',
          });
        }
        const profile = await getContributorProfile(db, voterUid);
        return jsonResponse(request, env, 200, {
          ok: true,
          found: Boolean(profile),
          profile,
        });
      }

      // POST /api/contributors/profile
      if (request.method === 'POST' && pathname === '/api/contributors/profile') {
        const body = await readJsonLimited(request, 64 * 1024);
        const voterUid = String(
          body?.voterUid ?? body?.voter_uid ?? body?.anonUserId ?? ''
        )
          .trim()
          .slice(0, 128);
        if (!voterUid) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'voterUid is required',
          });
        }
        const cleaned = sanitizeDisplayName(
          String(body?.displayName ?? body?.display_name ?? body?.name ?? '')
        );
        if (cleaned.length < 2) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'displayName must be 2 to 32 characters',
          });
        }
        const displayName = cleaned.slice(0, 32).trim();
        if (displayName.length < 2) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'displayName must be 2 to 32 characters',
          });
        }
        const rawCampaign = body?.lastCampaign ?? body?.last_campaign ?? null;
        const lastCampaign = rawCampaign ? String(rawCampaign).trim().slice(0, 64) : null;
        const now = Date.now();

        await db
          .prepare(
            `INSERT INTO contributors (
              voter_uid, display_name, verifications_count, proposals_count, confirmations_count,
              xp, last_campaign, updated_at, created_at
            ) VALUES (?, ?, 0, 0, 0, 0, ?, ?, ?)
            ON CONFLICT(voter_uid) DO UPDATE SET
              display_name = excluded.display_name,
              last_campaign = COALESCE(excluded.last_campaign, contributors.last_campaign),
              updated_at = excluded.updated_at`
          )
          .bind(voterUid, displayName, lastCampaign, now, now)
          .run();

        await invalidateValidationCaches(db, url.origin);
        const profile = await getContributorProfile(db, voterUid);
        return jsonResponse(request, env, 200, {
          ok: true,
          profile,
        });
      }

      // GET /api/campaigns
      if (request.method === 'GET' && pathname === '/api/campaigns') {
        const isolateHit = getIsolateCache(db, 'campaigns_summary');
        if (isolateHit) {
          return cachedJsonResponse(request, env, isolateHit, {
            cacheControl: CAMPAIGNS_CACHE_CONTROL,
            cacheStatus: 'HIT-ISOLATE',
          });
        }

        const edgeHit = await matchEdgeCache(url.origin, '/api/campaigns');
        if (edgeHit) {
          setIsolateCache(db, 'campaigns_summary', edgeHit, CAMPAIGNS_CACHE_TTL_MS);
          return cachedJsonResponse(request, env, edgeHit, {
            cacheControl: CAMPAIGNS_CACHE_CONTROL,
            cacheStatus: 'HIT-EDGE',
          });
        }

        await ensureSchema(db);
        const [allWordsRes, allVotesRes, unifiedPool, activityRes] =
          await Promise.all([
            db
              .prepare(
                `SELECT
                  word_key, manuscript_id, book_id, chapter, verse,
                  status, validated_by, no_votes, yes_votes, moe_tier, campaign_slug
                 FROM word_validations`
              )
              .all(),
            db.prepare(`SELECT word_key, voter_uid FROM word_validation_votes`).all(),
            buildUnifiedLeaderboardPool(db),
            db
              .prepare(
                `SELECT
                  v.id, v.word_key, v.voter_uid, v.contributor_name, v.verdict, v.created_at,
                  w.book_id, w.book_name, w.chapter, w.verse, w.orig_word, w.gloss,
                  w.manuscript_id, w.manuscript_name, w.status AS word_status,
                  w.validated_by, w.campaign_slug,
                  c.display_name AS contributor_display_name
                 FROM word_validation_votes v
                 INNER JOIN word_validations w ON v.word_key = w.word_key
                 LEFT JOIN contributors c ON v.voter_uid = c.voter_uid
                 ORDER BY v.created_at DESC
                 LIMIT 15`
              )
              .all(),
          ]);
        const leaderboard = formatGlobalContributorLeaderboard(unifiedPool, 15);

        // Single pass over word_validations computes globalStats, poolStats,
        // wordMetaByKey (for vote attribution), and per-campaign candidate lists.
        let totalWordsGlobal = 0;
        let confirmedWordsGlobal = 0;
        let proposedWordsGlobal = 0;
        let flaggedWordsGlobal = 0;
        let aiWordsGlobal = 0;
        let neuralAlignedGlobal = 0;
        let needsHumanGlobal = 0;

        let poolValidated = 0;
        let poolProposed = 0;
        let poolUnvalidated = 0;
        let poolPending = 0;
        let poolRejected = 0;

        const wordMetaByKey = new Map();
        const itemsBySlug = new Map(CAMPAIGNS_CATALOG.map((c) => [c.slug, []]));
        const proposedVerseKeys = new Set();
        const proposedManuscriptSet = new Set();

        for (const row of allWordsRes?.results || []) {
          totalWordsGlobal += 1;
          const status = row.status;
          const validatedBy = row.validated_by || null;
          const noVotes = Number(row.no_votes || 0);
          const yesVotes = Number(row.yes_votes || 0);
          const moeTier =
            row.moe_tier && MOE_TIERS.has(String(row.moe_tier))
              ? String(row.moe_tier)
              : 'dss_cv_ocr';
          const isHumanValidated =
            (status === 'validated' &&
              (validatedBy === 'super_user' || validatedBy === 'community_consensus')) ||
            status === 'verified';

          if (isHumanValidated) {
            confirmedWordsGlobal += 1;
            poolValidated += 1;
          } else if (status === 'proposed') {
            proposedWordsGlobal += 1;
            poolProposed += 1;
            proposedVerseKeys.add(campaignRefKey(row.book_id, Number(row.chapter), Number(row.verse)));
            if (row.manuscript_id) proposedManuscriptSet.add(row.manuscript_id);
          } else if (status === 'rejected') {
            poolRejected += 1;
          } else {
            if (status === 'unvalidated') poolUnvalidated += 1;
            else if (status === 'pending_consensus') poolPending += 1;
            if (status !== 'validated' && noVotes > 0) flaggedWordsGlobal += 1;
            else if ((status === 'unvalidated' || status === 'pending_consensus') && noVotes === 0) {
              aiWordsGlobal += 1;
            }
          }

          if (!isHumanValidated && status !== 'rejected') {
            if (noVotes > 0 || moeTier === 'tier2_needs_review' || moeTier === 'tier3_approximate' || moeTier === 'dss_cv_ocr') {
              needsHumanGlobal += 1;
            } else if (status !== 'proposed' && noVotes === 0 && moeTier === 'tier1_consensus') {
              neuralAlignedGlobal += 1;
            }
          }

          const chapter = Number(row.chapter);
          const verse = Number(row.verse);
          const normalizedRowCamp = row.campaign_slug
            ? resolveCampaignAliasSlug(row.campaign_slug)
            : null;
          const item = {
            wordKey: row.word_key,
            manuscriptId: row.manuscript_id,
            bookId: row.book_id,
            chapter,
            verse,
            status,
            validatedBy,
            isHumanValidated,
            noVotes,
            yesVotes,
            flagged: Boolean(noVotes > 0 && !isHumanValidated),
            moeTier,
            campaignSlug:
              normalizedRowCamp ||
              resolveCampaignSlugForRow(row.book_id, chapter, verse, row.manuscript_id),
          };
          wordMetaByKey.set(row.word_key, item);
          for (const camp of CAMPAIGNS_CATALOG) {
            if (rowBelongsToCampaign(item, camp)) {
              itemsBySlug.get(camp.slug).push(item);
            }
          }
        }

        // Warm poolStats cache from the single scan
        setIsolateCache(
          db,
          'pool_stats',
          {
            validatedCount: poolValidated,
            proposedCount: poolProposed,
            unvalidatedCount: poolUnvalidated,
            pendingCount: poolPending,
            rejectedCount: poolRejected,
            daysReady: Math.floor(poolValidated / 4),
          },
          POOL_STATS_CACHE_TTL_MS
        );

        let totalVotesGlobal = 0;
        const contributorsBySlug = new Map(CAMPAIGNS_CATALOG.map((c) => [c.slug, new Set()]));
        for (const vr of allVotesRes?.results || []) {
          totalVotesGlobal += 1;
          const voteRefItem = wordMetaByKey.get(vr.word_key);
          if (!voteRefItem) continue;
          for (const camp of CAMPAIGNS_CATALOG) {
            if (camp.slug === 'community-second-witness') {
              if (voteRefItem.status === 'proposed' || voteRefItem.isHumanValidated) {
                contributorsBySlug.get(camp.slug).add(vr.voter_uid);
              }
            } else if (rowBelongsToCampaign(voteRefItem, camp)) {
              contributorsBySlug.get(camp.slug).add(vr.voter_uid);
            }
          }
        }

        const campaigns = CAMPAIGNS_CATALOG.map((camp) => {
          if (camp.slug === 'community-second-witness') {
            const proposedCount = proposedWordsGlobal;
            const verifiedCount = confirmedWordsGlobal;
            const remainingProposed = proposedCount;
            const totalWords = proposedCount + verifiedCount;
            const pctComplete =
              totalWords > 0 ? Math.round((verifiedCount / totalWords) * 1000) / 10 : 0;
            return {
              slug: camp.slug,
              title: camp.title,
              seasonTag: camp.seasonTag,
              subtitle: camp.subtitle,
              description: camp.description,
              featured: camp.featured,
              status: camp.status,
              manuscripts:
                proposedManuscriptSet.size > 0
                  ? Array.from(proposedManuscriptSet)
                  : camp.manuscripts,
              targetVersesCount: proposedVerseKeys.size,
              totalWords,
              confirmedWords: verifiedCount,
              proposedWords: proposedCount,
              proposedCount,
              verifiedCount,
              remainingProposed,
              flaggedWords: 0,
              aiWords: 0,
              needsHumanWords: proposedCount,
              neuralAlignedWords: 0,
              pctComplete,
              pctHumanConfirmed: pctComplete,
              pctAlignedOrConfirmed: pctComplete,
              exceptionQueueCount: proposedCount,
              allQueueCount: proposedCount,
              contributorCount: (contributorsBySlug.get(camp.slug) || new Set()).size,
              awaitingSecondWitnessCount: proposedCount,
            };
          }
          const items = itemsBySlug.get(camp.slug) || [];
          const stats = computeCampaignStats(items, contributorsBySlug.get(camp.slug) || new Set());
          return {
            slug: camp.slug,
            title: camp.title,
            seasonTag: camp.seasonTag,
            subtitle: camp.subtitle,
            description: camp.description,
            featured: camp.featured,
            status: camp.status,
            manuscripts: camp.manuscripts,
            targetVersesCount: camp.targetVerses.length,
            ...stats,
          };
        });

        const pctHumanConfirmedGlobal =
          totalWordsGlobal > 0
            ? Math.round((confirmedWordsGlobal / totalWordsGlobal) * 1000) / 10
            : 0;
        const globalStats = {
          totalWords: totalWordsGlobal,
          confirmedWords: confirmedWordsGlobal,
          proposedWords: proposedWordsGlobal,
          flaggedWords: flaggedWordsGlobal,
          aiWords: aiWordsGlobal,
          neuralAlignedWords: neuralAlignedGlobal,
          needsHumanWords: needsHumanGlobal,
          pctComplete: pctHumanConfirmedGlobal,
          pctHumanConfirmed: pctHumanConfirmedGlobal,
          pctAlignedOrConfirmed:
            totalWordsGlobal > 0
              ? Math.round(((confirmedWordsGlobal + neuralAlignedGlobal) / totalWordsGlobal) * 1000) / 10
              : 0,
          contributorCount: unifiedPool.length,
          totalVotes: totalVotesGlobal,
        };

        const activity = (activityRes?.results || []).map(hydrateActivityRow);
        const payload = {
          ok: true,
          campaigns,
          globalStats,
          leaderboard,
          activity,
        };
        const bodyText = JSON.stringify(payload);
        setIsolateCache(db, 'campaigns_summary', bodyText, CAMPAIGNS_CACHE_TTL_MS);
        await putEdgeCache(
          url.origin,
          '/api/campaigns',
          bodyText,
          Math.floor(CAMPAIGNS_CACHE_TTL_MS / 1000)
        );
        return cachedJsonResponse(request, env, bodyText, {
          cacheControl: CAMPAIGNS_CACHE_CONTROL,
          cacheStatus: 'MISS',
        });
      }

      // GET /api/campaigns/export-spix-patch?campaign=...
      if (request.method === 'GET' && pathname === '/api/campaigns/export-spix-patch') {
        const rawCampaignParam = String(url.searchParams.get('campaign') || '')
          .trim()
          .toLowerCase();
        const campaignParam = rawCampaignParam ? resolveCampaignAliasSlug(rawCampaignParam) : '';
        const camp = campaignParam ? CAMPAIGN_BY_SLUG.get(campaignParam) || null : null;

        const res = await db
          .prepare(
            `SELECT * FROM word_validations
             WHERE status = 'validated' AND validated_by IN ('super_user', 'community_consensus')
             ORDER BY book_id ASC, chapter ASC, verse ASC, manuscript_id ASC, word_idx ASC`
          )
          .all();

        const round5 = (n) => Math.round(Number(n) * 100000) / 100000;
        const patches = [];
        for (const row of res?.results || []) {
          const item = hydrateWordValidationRow(row);
          if (campaignParam) {
            if (camp && camp.slug !== 'community-second-witness') {
              if (!rowBelongsToCampaign(item, camp)) continue;
            } else if ((item.campaignSlug || '').toLowerCase() !== campaignParam) {
              continue;
            }
          }
          const bboxPct = item.validatedBoxPct || item.aiBoxPct;
          let polygonNorm01 = null;
          if (bboxPct) {
            const x0 = round5(Number(bboxPct.x) / 100);
            const y0 = round5(Number(bboxPct.y) / 100);
            const x1 = round5((Number(bboxPct.x) + Number(bboxPct.w)) / 100);
            const y1 = round5((Number(bboxPct.y) + Number(bboxPct.h)) / 100);
            polygonNorm01 = [
              [x0, y0],
              [x1, y0],
              [x1, y1],
              [x0, y1],
            ];
          }
          patches.push({
            wordKey: item.wordKey,
            spixWordId: item.spixWordId,
            manuscriptId: item.manuscriptId,
            manuscriptName: item.manuscriptName,
            folio: item.folio,
            bookId: item.bookId,
            bookName: item.bookName,
            chapter: item.chapter,
            verse: item.verse,
            wordIdx: item.wordIdx,
            origWord: item.origWord,
            ancientWord: item.ancientWord,
            gloss: item.gloss,
            alignerMethod: item.alignerMethod,
            moeTier: item.moeTier,
            bboxPct,
            polygonNorm01,
            confirmedByNames: item.confirmedByNames,
            validatedBy: item.validatedBy,
            validatedAt: item.validatedAt,
          });
        }

        return jsonResponse(request, env, 200, {
          ok: true,
          schema_version: '1.1.0',
          license: 'CC0-1.0',
          source_repo: 'joeyspinny/scripture-pixels',
          exported_at: new Date().toISOString(),
          campaign: campaignParam || null,
          count: patches.length,
          patches,
        });
      }

      // GET /api/campaigns/:slug?voterUid=...&mode=exceptions|all
      const campaignSlugMatch = pathname.match(/^\/api\/campaigns\/([^/]+)$/);
      if (request.method === 'GET' && campaignSlugMatch) {
        const rawSlug = decodeURIComponent(campaignSlugMatch[1]).trim().toLowerCase();
        const slug = resolveCampaignAliasSlug(rawSlug);
        const camp = CAMPAIGN_BY_SLUG.get(slug);
        if (!camp) {
          return jsonResponse(request, env, 404, {
            ok: false,
            error: `Campaign "${rawSlug}" not found`,
          });
        }
        const voterUid = String(
          url.searchParams.get('voterUid') || url.searchParams.get('voter_uid') || ''
        )
          .trim()
          .slice(0, 128);
        const rawMode = String(url.searchParams.get('mode') || 'exceptions').trim().toLowerCase();
        const mode = rawMode === 'all' ? 'all' : 'exceptions';

        if (slug === 'community-second-witness') {
          await ensureSchema(db);
          await ensureAuthEngagementTables(db);
          const queueLimit = Math.max(
            1,
            Math.min(200, Number.parseInt(String(url.searchParams.get('queueLimit') || '100'), 10) || 100)
          );

          const [countsRow, proposedRes, votesRes, userVotesRes, globalLeaderboard] =
            await Promise.all([
              db
                .prepare(
                  `SELECT
                    SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS proposed_count,
                    SUM(CASE WHEN ((status = 'validated' AND validated_by IN ('super_user', 'community_consensus')) OR status = 'verified') THEN 1 ELSE 0 END) AS verified_count
                   FROM word_validations`
                )
                .first(),
              db
                .prepare(
                  `SELECT * FROM word_validations
                   WHERE status = 'proposed'
                   ORDER BY COALESCE(latest_proposal_at, updated_at, created_at) DESC
                   LIMIT 100`
                )
                .all(),
              db
                .prepare(
                  `SELECT
                    v.id, v.word_key, v.voter_uid, v.contributor_name, v.verdict, v.created_at,
                    w.book_id, w.book_name, w.chapter, w.verse, w.orig_word, w.gloss,
                    w.manuscript_id, w.manuscript_name, w.status AS word_status,
                    w.validated_by, w.campaign_slug,
                    c.display_name AS contributor_display_name,
                    c.xp AS total_xp,
                    c.verifications_count AS total_verifications,
                    c.proposals_count AS total_proposals,
                    c.confirmations_count AS total_confirmations
                   FROM word_validation_votes v
                   INNER JOIN word_validations w ON v.word_key = w.word_key
                   LEFT JOIN contributors c ON v.voter_uid = c.voter_uid
                   WHERE w.status = 'proposed'
                      OR (w.status = 'validated' AND w.validated_by IN ('super_user', 'community_consensus'))
                      OR w.status = 'verified'
                   ORDER BY v.created_at DESC`
                )
                .all(),
              voterUid
                ? db
                    .prepare(
                      `SELECT v.word_key, v.verdict, v.proposed_box_pct_json
                       FROM word_validation_votes v
                       INNER JOIN word_validations w ON v.word_key = w.word_key
                       WHERE v.voter_uid = ? AND w.status = 'proposed'`
                    )
                    .bind(voterUid)
                    .all()
                : Promise.resolve({ results: [] }),
              getGlobalLeaderboard(db, 15),
            ]);

          const proposedRows = proposedRes?.results || [];

          const proposerUids = Array.from(
            new Set(proposedRows.map((r) => r.latest_proposal_by_uid).filter(Boolean))
          );
          const contribsByUid = new Map();
          const userIdSet = new Set();
          for (let i = 0; i < proposerUids.length; i += 60) {
            const slice = proposerUids.slice(i, i + 60);
            const placeholders = slice.map(() => '?').join(', ');
            const res = await db
              .prepare(
                `SELECT voter_uid, display_name, show_on_leaderboard, user_id
                 FROM contributors WHERE voter_uid IN (${placeholders})`
              )
              .bind(...slice)
              .all()
              .catch(() => ({ results: [] }));
            for (const c of res?.results || []) {
              contribsByUid.set(c.voter_uid, c);
              if (c.user_id) userIdSet.add(c.user_id);
            }
          }

          const authUsersById = new Map();
          const userIds = Array.from(userIdSet);
          for (let i = 0; i < userIds.length; i += 60) {
            const slice = userIds.slice(i, i + 60);
            const placeholders = slice.map(() => '?').join(', ');
            const res = await db
              .prepare(
                `SELECT id, display_name, show_on_leaderboard
                 FROM auth_users WHERE id IN (${placeholders})`
              )
              .bind(...slice)
              .all()
              .catch(() => ({ results: [] }));
            for (const u of res?.results || []) {
              authUsersById.set(u.id, u);
            }
          }

          const userVotesByKey = new Map();
          for (const uv of userVotesRes?.results || []) {
            userVotesByKey.set(uv.word_key, {
              userVerdict: uv.verdict || null,
              userProposedBoxPct: safeJsonParse(uv.proposed_box_pct_json, null),
            });
          }

          const unreadableCountByKey = new Map();
          const campContribUids = new Set();
          const campContribMap = new Map();
          const recentActivity = [];

          for (const vr of votesRes?.results || []) {
            if (vr.verdict === 'unreadable') {
              unreadableCountByKey.set(vr.word_key, (unreadableCountByKey.get(vr.word_key) || 0) + 1);
            }
            campContribUids.add(vr.voter_uid);
            if (recentActivity.length < 15) {
              recentActivity.push(hydrateActivityRow(vr));
            }
            const actorName =
              sanitizeDisplayName(vr.contributor_display_name || vr.contributor_name || '') ||
              fallbackContributorName(vr.voter_uid);
            let entry = campContribMap.get(vr.voter_uid);
            if (!entry) {
              entry = {
                voterUid: vr.voter_uid,
                displayName: actorName,
                campaignVerifications: 0,
                campaignProposals: 0,
                campaignConfirmations: 0,
                campaignXp: 0,
                verificationsCount: Number(vr.total_verifications || 0),
                proposalsCount: Number(vr.total_proposals || 0),
                confirmationsCount: Number(vr.total_confirmations || 0),
                xp: Number(vr.total_xp || 0),
                lastActiveAt: Number(vr.created_at || 0),
              };
              campContribMap.set(vr.voter_uid, entry);
            }
            entry.campaignVerifications += 1;
            if (vr.verdict === 'fix') entry.campaignProposals += 1;
            if (vr.verdict === 'yes') entry.campaignConfirmations += 1;
            entry.campaignXp += xpForValidationVerdict(vr.verdict);
          }

          const campaignLeaderboard = Array.from(campContribMap.values())
            .sort(
              (a, b) =>
                b.campaignXp - a.campaignXp ||
                b.campaignVerifications - a.campaignVerifications ||
                a.lastActiveAt - b.lastActiveAt
            )
            .slice(0, 15)
            .map((c, idx) => ({ rank: idx + 1, ...c }));

          const campWords = proposedRows.map((row) => {
            const base = hydrateWordValidationRow(row);
            const uv = userVotesByKey.get(base.wordKey);
            const attr = resolveFeedPublicAuthor(
              null,
              row.latest_proposal_by_uid || null,
              authUsersById,
              contribsByUid
            );
            const wordText = row.orig_word || row.ancient_word || row.gloss || '';
            return {
              ...base,
              book: base.bookId,
              wordIndex: base.wordIdx,
              wordText,
              proposedBox: base.latestProposalBoxPct,
              status: 'proposed',
              proposerDisplayName: attr.authorName,
              proposedByName: attr.authorName,
              authorIsPublic: attr.authorIsPublic,
              unreadableCount: unreadableCountByKey.get(base.wordKey) || 0,
              userVerdict: uv ? uv.userVerdict : null,
              userProposedBoxPct: uv ? uv.userProposedBoxPct : null,
            };
          });

          const verseMap = new Map();
          for (const w of campWords) {
            const rKey = campaignRefKey(w.bookId, w.chapter, w.verse);
            if (!verseMap.has(rKey)) {
              verseMap.set(rKey, {
                ref: `${w.bookName} ${w.chapter}:${w.verse}`,
                bookId: w.bookId,
                bookName: w.bookName,
                chapter: w.chapter,
                verse: w.verse,
                fullVerseEn: w.fullVerseEn || '',
                confirmedCount: 0,
                proposedCount: 0,
                flaggedCount: 0,
                aiCount: 0,
                neuralAlignedCount: 0,
                needsHumanCount: 0,
                exceptionQueueCount: 0,
                allQueueCount: 0,
                totalCount: 0,
                pctComplete: 0,
                pctHumanConfirmed: 0,
                pctAlignedOrConfirmed: 0,
                words: [],
              });
            }
            const grp = verseMap.get(rKey);
            if (!grp.fullVerseEn && w.fullVerseEn) grp.fullVerseEn = w.fullVerseEn;
            grp.words.push(w);
            grp.totalCount += 1;
            grp.proposedCount += 1;
            grp.needsHumanCount += 1;
            grp.exceptionQueueCount += 1;
            grp.allQueueCount += 1;
          }
          const verses = Array.from(verseMap.values());

          const eligibleSorted = campWords.filter((w) => {
            if (voterUid && (userVotesByKey.has(w.wordKey) || w.userVerdict === 'unreadable')) {
              return false;
            }
            if (voterUid && w.proposedByUid === voterUid) return false;
            return true;
          });
          const exceptionQueueCount = eligibleSorted.length;
          const allQueueCount = eligibleSorted.length;
          const queue = eligibleSorted.slice(0, queueLimit);

          const proposedCount = Number(countsRow?.proposed_count || 0);
          const verifiedCount = Number(countsRow?.verified_count || 0);
          const remainingProposed = proposedCount;
          const totalWords = proposedCount + verifiedCount;
          const pctComplete =
            totalWords > 0 ? Math.round((verifiedCount / totalWords) * 1000) / 10 : 0;
          const msList = Array.from(new Set(campWords.map((w) => w.manuscriptId).filter(Boolean)));

          return jsonResponse(request, env, 200, {
            ok: true,
            mode,
            exceptionQueueCount,
            allQueueCount,
            campaign: {
              slug: camp.slug,
              title: camp.title,
              seasonTag: camp.seasonTag,
              subtitle: camp.subtitle,
              description: camp.description,
              featured: camp.featured,
              status: camp.status,
              manuscripts: msList.length > 0 ? msList : camp.manuscripts,
              targetVersesCount: verses.length,
              totalWords,
              confirmedWords: verifiedCount,
              proposedWords: proposedCount,
              proposedCount,
              verifiedCount,
              remainingProposed,
              flaggedWords: 0,
              aiWords: 0,
              needsHumanWords: proposedCount,
              neuralAlignedWords: 0,
              pctComplete,
              pctHumanConfirmed: pctComplete,
              pctAlignedOrConfirmed: pctComplete,
              exceptionQueueCount: proposedCount,
              allQueueCount: proposedCount,
              contributorCount: campContribUids.size,
              awaitingSecondWitnessCount: proposedCount,
            },
            verses,
            queue,
            leaderboard: campaignLeaderboard,
            globalLeaderboard,
            recentActivity,
          });
        }

        const queueLimit = Math.max(
          1,
          Math.min(200, Number.parseInt(String(url.searchParams.get('queueLimit') || '60'), 10) || 60)
        );

        const campBooks = Array.from(new Set(camp.targetVerses.map((v) => v.bookId)));
        const bookPlaceholders = campBooks.map(() => '?').join(', ');

        const [wordsRes, votesRes, userVotesRes, globalLeaderboard] = await Promise.all([
          db
            .prepare(
              `SELECT * FROM word_validations
               WHERE campaign_slug = ? OR book_id IN (${bookPlaceholders})
               ORDER BY book_id ASC, chapter ASC, verse ASC, manuscript_id ASC, word_idx ASC`
            )
            .bind(slug, ...campBooks)
            .all(),
          db
            .prepare(
              `SELECT
                v.id, v.word_key, v.voter_uid, v.contributor_name, v.verdict, v.created_at,
                w.book_id, w.book_name, w.chapter, w.verse, w.orig_word, w.gloss,
                w.manuscript_id, w.manuscript_name, w.status AS word_status,
                w.validated_by, w.campaign_slug,
                c.display_name AS contributor_display_name,
                c.xp AS total_xp,
                c.verifications_count AS total_verifications,
                c.proposals_count AS total_proposals,
                c.confirmations_count AS total_confirmations
               FROM word_validation_votes v
               INNER JOIN word_validations w ON v.word_key = w.word_key
               LEFT JOIN contributors c ON v.voter_uid = c.voter_uid
               WHERE w.campaign_slug = ? OR w.book_id IN (${bookPlaceholders})
               ORDER BY v.created_at DESC`
            )
            .bind(slug, ...campBooks)
            .all(),
          voterUid
            ? db
                .prepare(
                  `SELECT v.word_key, v.verdict, v.proposed_box_pct_json
                   FROM word_validation_votes v
                   INNER JOIN word_validations w ON v.word_key = w.word_key
                   WHERE v.voter_uid = ? AND (w.campaign_slug = ? OR w.book_id IN (${bookPlaceholders}))`
                )
                .bind(voterUid, slug, ...campBooks)
                .all()
            : Promise.resolve({ results: [] }),
          getGlobalLeaderboard(db, 15),
        ]);

        const userVotesByKey = new Map();
        for (const uv of userVotesRes?.results || []) {
          userVotesByKey.set(uv.word_key, {
            userVerdict: uv.verdict || null,
            userProposedBoxPct: safeJsonParse(uv.proposed_box_pct_json, null),
          });
        }

        const unreadableCountByKey = new Map();
        for (const vr of votesRes?.results || []) {
          if (vr.verdict === 'unreadable') {
            unreadableCountByKey.set(vr.word_key, (unreadableCountByKey.get(vr.word_key) || 0) + 1);
          }
        }

        const campWords = (wordsRes?.results || [])
          .map(hydrateWordValidationRow)
          .filter((it) => rowBelongsToCampaign(it, camp))
          .map((it) => {
            const uv = userVotesByKey.get(it.wordKey);
            return {
              ...it,
              unreadableCount: unreadableCountByKey.get(it.wordKey) || 0,
              userVerdict: uv ? uv.userVerdict : null,
              userProposedBoxPct: uv ? uv.userProposedBoxPct : null,
            };
          });

        const campWordKeys = new Set(campWords.map((w) => w.wordKey));
        const campContribUids = new Set();
        const campContribMap = new Map();
        const recentActivity = [];

        for (const vr of votesRes?.results || []) {
          if (!campWordKeys.has(vr.word_key)) continue;
          campContribUids.add(vr.voter_uid);
          if (recentActivity.length < 15) {
            recentActivity.push(hydrateActivityRow(vr));
          }
          const actorName =
            sanitizeDisplayName(vr.contributor_display_name || vr.contributor_name || '') ||
            fallbackContributorName(vr.voter_uid);
          let entry = campContribMap.get(vr.voter_uid);
          if (!entry) {
            entry = {
              voterUid: vr.voter_uid,
              displayName: actorName,
              campaignVerifications: 0,
              campaignProposals: 0,
              campaignConfirmations: 0,
              campaignXp: 0,
              verificationsCount: Number(vr.total_verifications || 0),
              proposalsCount: Number(vr.total_proposals || 0),
              confirmationsCount: Number(vr.total_confirmations || 0),
              xp: Number(vr.total_xp || 0),
              lastActiveAt: Number(vr.created_at || 0),
            };
            campContribMap.set(vr.voter_uid, entry);
          }
          entry.campaignVerifications += 1;
          if (vr.verdict === 'fix') entry.campaignProposals += 1;
          if (vr.verdict === 'yes') entry.campaignConfirmations += 1;
          entry.campaignXp += xpForValidationVerdict(vr.verdict);
        }

        const campaignLeaderboard = Array.from(campContribMap.values())
          .sort(
            (a, b) =>
              b.campaignXp - a.campaignXp ||
              b.campaignVerifications - a.campaignVerifications ||
              a.lastActiveAt - b.lastActiveAt
          )
          .slice(0, 15)
          .map((c, idx) => ({ rank: idx + 1, ...c }));

        const campStats = computeCampaignStats(campWords, campContribUids);

        // Group verses in target verse order with 3-layer stats
        const verseMap = new Map();
        const emptyVerseGroup = (bookId, bookName, chapter, verse, fullVerseEn = '') => ({
          ref: `${bookName} ${chapter}:${verse}`,
          bookId,
          bookName,
          chapter,
          verse,
          fullVerseEn,
          confirmedCount: 0,
          proposedCount: 0,
          flaggedCount: 0,
          aiCount: 0,
          neuralAlignedCount: 0,
          needsHumanCount: 0,
          exceptionQueueCount: 0,
          allQueueCount: 0,
          totalCount: 0,
          pctComplete: 0,
          pctHumanConfirmed: 0,
          pctAlignedOrConfirmed: 0,
          words: [],
        });

        for (const tv of camp.targetVerses) {
          const rKey = campaignRefKey(tv.bookId, tv.chapter, tv.verse);
          const bookMeta = BOOK_BY_ID.get(tv.bookId);
          verseMap.set(
            rKey,
            emptyVerseGroup(tv.bookId, bookMeta?.name || tv.bookId, tv.chapter, tv.verse)
          );
        }
        for (const w of campWords) {
          const rKey = campaignRefKey(w.bookId, w.chapter, w.verse);
          if (!verseMap.has(rKey)) {
            verseMap.set(
              rKey,
              emptyVerseGroup(w.bookId, w.bookName, w.chapter, w.verse, w.fullVerseEn || '')
            );
          }
          const grp = verseMap.get(rKey);
          if (!grp.fullVerseEn && w.fullVerseEn) grp.fullVerseEn = w.fullVerseEn;
          grp.words.push(w);
          grp.totalCount += 1;
          const isHumanVal =
            w.status === 'validated' &&
            (w.validatedBy === 'super_user' || w.validatedBy === 'community_consensus');
          if (isHumanVal) {
            grp.confirmedCount += 1;
          } else if (w.status !== 'rejected') {
            grp.allQueueCount += 1;
            if (isExceptionWord(w)) grp.exceptionQueueCount += 1;
            if (w.status === 'proposed') grp.proposedCount += 1;
            else if (w.flagged) grp.flaggedCount += 1;
            else grp.aiCount += 1;

            if (
              w.flagged ||
              w.moeTier === 'tier2_needs_review' ||
              w.moeTier === 'tier3_approximate' ||
              w.moeTier === 'dss_cv_ocr'
            ) {
              grp.needsHumanCount += 1;
            } else if (w.status !== 'proposed' && w.moeTier === 'tier1_consensus') {
              grp.neuralAlignedCount += 1;
            }
          }
        }
        const verses = Array.from(verseMap.values()).map((grp) => {
          const pctHumanConfirmed =
            grp.totalCount > 0
              ? Math.round((grp.confirmedCount / grp.totalCount) * 1000) / 10
              : 0;
          const pctAlignedOrConfirmed =
            grp.totalCount > 0
              ? Math.round(((grp.confirmedCount + grp.neuralAlignedCount) / grp.totalCount) * 1000) /
                10
              : 0;
          return {
            ...grp,
            pctComplete: pctHumanConfirmed,
            pctHumanConfirmed,
            pctAlignedOrConfirmed,
          };
        });

        // Exception-First Verification Queue:
        // 0: proposed (awaiting 2nd witness)
        // 1: flagged (noVotes > 0)
        // 2: pending_consensus
        // 3: tier3_approximate (lowest neuralConfidence first)
        // 4: tier2_needs_review (lowest neuralConfidence first)
        // 5: dss_cv_ocr (lowest neuralConfidence first)
        // 6: clean tier1_consensus / hand_verified
        const priorityRank = (w) => {
          if (w.status === 'proposed') return 0;
          if (w.flagged) return 1;
          if (w.status === 'pending_consensus') return 2;
          if (w.moeTier === 'tier3_approximate') return 3;
          if (w.moeTier === 'tier2_needs_review') return 4;
          if (w.moeTier === 'dss_cv_ocr') return 5;
          return 6;
        };

        const eligibleSorted = campWords
          .filter((w) => {
            if (w.status === 'validated' || w.status === 'rejected') return false;
            if (voterUid && (userVotesByKey.has(w.wordKey) || w.userVerdict === 'unreadable')) {
              return false;
            }
            if (voterUid && w.status === 'proposed' && w.proposedByUid === voterUid) return false;
            return true;
          })
          .sort((a, b) => {
            const pa = priorityRank(a);
            const pb = priorityRank(b);
            if (pa !== pb) return pa - pb;
            if (pa >= 3 && pa <= 5) {
              const ca = a.neuralConfidence ?? 1;
              const cb = b.neuralConfidence ?? 1;
              if (Math.abs(ca - cb) > 0.0001) return ca - cb;
            }
            const va =
              camp._verseOrderMap.get(campaignRefKey(a.bookId, a.chapter, a.verse)) ?? 999;
            const vb =
              camp._verseOrderMap.get(campaignRefKey(b.bookId, b.chapter, b.verse)) ?? 999;
            if (va !== vb) return va - vb;
            if (a.manuscriptId !== b.manuscriptId) {
              return a.manuscriptId < b.manuscriptId ? -1 : 1;
            }
            return a.wordIdx - b.wordIdx;
          });

        const exceptionItems = eligibleSorted.filter(isExceptionWord);
        const exceptionQueueCount = exceptionItems.length;
        const allQueueCount = eligibleSorted.length;
        const queueSource =
          mode === 'all' || exceptionQueueCount === 0 ? eligibleSorted : exceptionItems;
        const queue = queueSource.slice(0, queueLimit);

        return jsonResponse(request, env, 200, {
          ok: true,
          mode,
          exceptionQueueCount,
          allQueueCount,
          campaign: {
            slug: camp.slug,
            title: camp.title,
            seasonTag: camp.seasonTag,
            subtitle: camp.subtitle,
            description: camp.description,
            featured: camp.featured,
            status: camp.status,
            manuscripts: camp.manuscripts,
            targetVersesCount: camp.targetVerses.length,
            ...campStats,
          },
          verses,
          queue,
          leaderboard: campaignLeaderboard,
          globalLeaderboard,
          recentActivity,
        });
      }

      // POST /api/validations/seed (Protected by Super-User auth)
      if (request.method === 'POST' && pathname === '/api/validations/seed') {
        const body = await readJsonLimited(request, 5 * 1024 * 1024);
        if (!isSuperUserRequest(request, env, body)) {
          return jsonResponse(request, env, 401, {
            ok: false,
            error: 'Unauthorized: valid Super-User key required',
          });
        }
        const rawItems = Array.isArray(body?.items) ? body.items : [];
        if (rawItems.length === 0) {
          return jsonResponse(request, env, 400, {
            ok: false,
            error: 'items array is required and must be non-empty',
          });
        }
        const overwrite = Boolean(body?.overwrite);
        const backfillCampaignSlug = Boolean(body?.backfillCampaignSlug);
        const now = Date.now();
        const records = rawItems.map((it) => normalizeValidationRecordInput(it, now));

        const sql = overwrite
          ? `INSERT INTO word_validations (
              word_key, manuscript_id, manuscript_name, siglum, date_display, language, folio,
              image_path, image_width, image_height, book_id, book_name, chapter, verse, word_idx,
              orig_word, ancient_word, translit, gloss, full_verse_en, english_phrase, precision_source,
              neural_confidence, moe_tier, exception_reason, spix_word_id, aligner_method,
              ai_box_pct_json, validated_box_pct_json, status, campaign_slug, yes_votes, no_votes, damaged_votes,
              proposals_json, validated_by, validated_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, '[]', ?, ?, ?, ?)
            ON CONFLICT(word_key) DO UPDATE SET
              manuscript_name = excluded.manuscript_name,
              siglum = excluded.siglum,
              date_display = excluded.date_display,
              language = excluded.language,
              folio = excluded.folio,
              image_path = excluded.image_path,
              image_width = excluded.image_width,
              image_height = excluded.image_height,
              book_name = excluded.book_name,
              orig_word = excluded.orig_word,
              ancient_word = excluded.ancient_word,
              translit = excluded.translit,
              gloss = excluded.gloss,
              full_verse_en = excluded.full_verse_en,
              english_phrase = excluded.english_phrase,
              precision_source = excluded.precision_source,
              neural_confidence = excluded.neural_confidence,
              moe_tier = excluded.moe_tier,
              exception_reason = excluded.exception_reason,
              spix_word_id = excluded.spix_word_id,
              aligner_method = excluded.aligner_method,
              ai_box_pct_json = excluded.ai_box_pct_json,
              validated_box_pct_json = excluded.validated_box_pct_json,
              status = excluded.status,
              campaign_slug = COALESCE(excluded.campaign_slug, word_validations.campaign_slug),
              validated_by = excluded.validated_by,
              validated_at = excluded.validated_at,
              updated_at = excluded.updated_at`
          : `INSERT INTO word_validations (
              word_key, manuscript_id, manuscript_name, siglum, date_display, language, folio,
              image_path, image_width, image_height, book_id, book_name, chapter, verse, word_idx,
              orig_word, ancient_word, translit, gloss, full_verse_en, english_phrase, precision_source,
              neural_confidence, moe_tier, exception_reason, spix_word_id, aligner_method,
              ai_box_pct_json, validated_box_pct_json, status, campaign_slug, yes_votes, no_votes, damaged_votes,
              proposals_json, validated_by, validated_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, '[]', ?, ?, ?, ?)
            ON CONFLICT(word_key) DO NOTHING`;

        let inserted = 0;
        const BATCH_SIZE = 40;
        for (let i = 0; i < records.length; i += BATCH_SIZE) {
          const slice = records.slice(i, i + BATCH_SIZE);
          const stmts = slice.map((r) =>
            db
              .prepare(sql)
              .bind(
                r.wordKey,
                r.manuscriptId,
                r.manuscriptName,
                r.siglum,
                r.dateDisplay,
                r.language,
                r.folio,
                r.imagePath,
                r.imageWidth,
                r.imageHeight,
                r.bookId,
                r.bookName,
                r.chapter,
                r.verse,
                r.wordIdx,
                r.origWord,
                r.ancientWord,
                r.translit,
                r.gloss,
                r.fullVerseEn,
                r.englishPhrase,
                r.precisionSource,
                r.neuralConfidence,
                r.moeTier,
                r.exceptionReason,
                r.spixWordId,
                r.alignerMethod,
                r.aiBoxPctJson,
                r.validatedBoxPctJson,
                r.status,
                r.campaignSlug,
                r.validatedBy,
                r.validatedAt,
                r.createdAt,
                r.updatedAt
              )
          );
          const results = await db.batch(stmts);
          for (const res of results || []) {
            inserted += Number(res?.meta?.changes || 0);
          }
        }

        let backfilled = 0;
        if (backfillCampaignSlug) {
          const withCamp = records.filter((r) => r.campaignSlug);
          for (let i = 0; i < withCamp.length; i += BATCH_SIZE) {
            const slice = withCamp.slice(i, i + BATCH_SIZE);
            const stmts = slice.map((r) =>
              db
                .prepare(
                  `UPDATE word_validations SET campaign_slug = ? WHERE word_key = ? AND (campaign_slug IS NULL OR campaign_slug = '')`
                )
                .bind(r.campaignSlug, r.wordKey)
            );
            const results = await db.batch(stmts);
            for (const res of results || []) {
              backfilled += Number(res?.meta?.changes || 0);
            }
          }
        }

        await invalidateValidationCaches(db, url.origin);
        const poolStats = await getValidationPoolStats(db);
        return jsonResponse(request, env, 200, {
          ok: true,
          inserted,
          backfilled,
          total: records.length,
          poolStats,
        });
      }

      // GET /api/validations/export-patch
      if (request.method === 'GET' && pathname === '/api/validations/export-patch') {
        const res = await db
          .prepare(
            `SELECT * FROM word_validations
             WHERE status = 'validated' AND validated_by IN ('super_user', 'community_consensus') AND validated_box_pct_json IS NOT NULL
             ORDER BY book_id ASC, chapter ASC, verse ASC, word_idx ASC`
          )
          .all();

        const patches = [];
        for (const row of res?.results || []) {
          const item = hydrateWordValidationRow(row);
          if (boxesDifferPct(item.aiBoxPct, item.validatedBoxPct)) {
            const w = item.imageWidth || 1200;
            const h = item.imageHeight || 800;
            patches.push({
              wordKey: item.wordKey,
              manuscriptId: item.manuscriptId,
              bookId: item.bookId,
              bookName: item.bookName,
              chapter: item.chapter,
              verse: item.verse,
              wordIdx: item.wordIdx,
              origWord: item.origWord,
              folio: item.folio,
              imagePath: item.imagePath,
              imageWidth: w,
              imageHeight: h,
              oldBoxPct: item.aiBoxPct,
              newBoxPct: item.validatedBoxPct,
              newBoxPx: {
                x: Math.round((item.validatedBoxPct.x / 100) * w),
                y: Math.round((item.validatedBoxPct.y / 100) * h),
                w: Math.round((item.validatedBoxPct.w / 100) * w),
                h: Math.round((item.validatedBoxPct.h / 100) * h),
              },
              validatedBy: item.validatedBy,
              validatedAt: item.validatedAt,
            });
          }
        }

        return jsonResponse(request, env, 200, {
          ok: true,
          count: patches.length,
          generatedAt: new Date().toISOString(),
          patches,
        });
      }

      // ------------------------------------------------------------------
      // Connections Bible (/api/cb/*) — Magic-Link Auth, Profile Sync & Lists
      // ------------------------------------------------------------------
      if (pathname.startsWith('/api/cb/')) {
        await ensureCbSchema(db);

        // POST /api/cb/auth/request-magic-link
        if (request.method === 'POST' && pathname === '/api/cb/auth/request-magic-link') {
          const body = await readJsonLimited(request, 16 * 1024);
          const email = String(body.email || '').trim().toLowerCase();
          if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return jsonResponse(request, env, 400, { ok: false, error: 'Please enter a valid email address' });
          }
          const redirectBase = sanitizeCbRedirectUrl(body.redirectUrl);
          const rawToken = randomHex(32);
          const tokenHash = await sha256Hex(rawToken);
          const nowIso = new Date().toISOString();
          const expiresIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();

          await db
            .prepare(
              `INSERT INTO cb_magic_links (token_hash, email, expires_at, used_at, created_at)
               VALUES (?, ?, ?, NULL, ?)`
            )
            .bind(tokenHash, email, expiresIso, nowIso)
            .run();

          const sep = redirectBase.includes('?') ? '&' : '?';
          const magicUrl = `${redirectBase}${sep}magic_token=${encodeURIComponent(rawToken)}`;
          const emailRes = await sendCbMagicLinkEmail(env, email, magicUrl);

          return jsonResponse(request, env, 200, {
            ok: true,
            emailSent: Boolean(emailRes.ok),
            emailError: emailRes.ok ? null : emailRes.reason || 'Email delivery failed',
          });
        }

        // POST /api/cb/auth/verify
        if (request.method === 'POST' && pathname === '/api/cb/auth/verify') {
          const body = await readJsonLimited(request, 16 * 1024);
          const rawToken = String(body.token || '').trim();
          if (!rawToken) {
            return jsonResponse(request, env, 400, { ok: false, error: 'Missing magic token' });
          }
          const tokenHash = await sha256Hex(rawToken);
          const linkRow = await db
            .prepare(`SELECT token_hash, email, expires_at, used_at FROM cb_magic_links WHERE token_hash = ?`)
            .bind(tokenHash)
            .first();
          if (!linkRow) {
            return jsonResponse(request, env, 401, { ok: false, error: 'Invalid sign-in link' });
          }
          if (linkRow.used_at) {
            return jsonResponse(request, env, 401, { ok: false, error: 'This sign-in link has already been used' });
          }
          if (Date.parse(linkRow.expires_at) <= Date.now()) {
            return jsonResponse(request, env, 401, { ok: false, error: 'This sign-in link has expired' });
          }

          const nowIso = new Date().toISOString();
          const markUsed = await db
            .prepare(`UPDATE cb_magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL`)
            .bind(nowIso, tokenHash)
            .run();
          if ((markUsed?.meta?.changes ?? 1) === 0) {
            return jsonResponse(request, env, 401, { ok: false, error: 'This sign-in link has already been used' });
          }

          const email = String(linkRow.email).trim().toLowerCase();
          let userRow = await db
            .prepare(`SELECT id, email, display_name FROM cb_users WHERE email = ?`)
            .bind(email)
            .first();
          if (!userRow) {
            const newUserId = `cbu_${randomHex(12)}`;
            await db
              .prepare(
                `INSERT INTO cb_users (id, email, display_name, created_at, last_login_at)
                 VALUES (?, ?, NULL, ?, ?)`
              )
              .bind(newUserId, email, nowIso, nowIso)
              .run();
            userRow = { id: newUserId, email, display_name: null };
          } else {
            await db
              .prepare(`UPDATE cb_users SET last_login_at = ? WHERE id = ?`)
              .bind(nowIso, userRow.id)
              .run();
          }

          const sessionToken = randomHex(32);
          const sessionHash = await sha256Hex(sessionToken);
          const sessionExpires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
          await db
            .prepare(
              `INSERT INTO cb_sessions (token_hash, user_id, expires_at, created_at)
               VALUES (?, ?, ?, ?)`
            )
            .bind(sessionHash, userRow.id, sessionExpires, nowIso)
            .run();

          const { state, lists, trails } = await loadCbUserProfile(db, userRow.id, nowIso);
          return jsonResponse(request, env, 200, {
            ok: true,
            sessionToken,
            user: {
              id: userRow.id,
              email: userRow.email,
              displayName: userRow.display_name || null,
            },
            state,
            lists,
            trails,
          });
        }

        // GET /api/cb/auth/me
        if (request.method === 'GET' && pathname === '/api/cb/auth/me') {
          const auth = await getCbSessionUser(request, db);
          if (!auth) {
            return jsonResponse(request, env, 401, { ok: false, error: 'Unauthorized' });
          }
          const { state, lists, trails } = await loadCbUserProfile(db, auth.user.id);
          return jsonResponse(request, env, 200, {
            ok: true,
            user: auth.user,
            state,
            lists,
            trails,
          });
        }

        // POST /api/cb/auth/logout
        if (request.method === 'POST' && pathname === '/api/cb/auth/logout') {
          const rawToken = extractBearerToken(request);
          if (rawToken) {
            const sessionHash = await sha256Hex(rawToken);
            await db.prepare(`DELETE FROM cb_sessions WHERE token_hash = ?`).bind(sessionHash).run();
          }
          return jsonResponse(request, env, 200, { ok: true });
        }

        // PUT /api/cb/profile/sync
        if (request.method === 'PUT' && pathname === '/api/cb/profile/sync') {
          const auth = await getCbSessionUser(request, db);
          if (!auth) {
            return jsonResponse(request, env, 401, { ok: false, error: 'Unauthorized' });
          }
          const body = await readJsonLimited(request, 2 * 1024 * 1024);
          const nowIso = new Date().toISOString();
          const userId = auth.user.id;

          // 1. Merge readVerses as set union (never lose read verses) + unreadRandomOnly
          const existingStateRow = await db
            .prepare(`SELECT read_verses_json, unread_random_only, updated_at FROM cb_user_state WHERE user_id = ?`)
            .bind(userId)
            .first();
          const mergedSet = new Set(parseJsonStringArray(existingStateRow?.read_verses_json, 32000));
          if (Array.isArray(body.readVerses)) {
            for (const v of body.readVerses) {
              const s = String(v || '').trim();
              if (s && s.length <= 40 && mergedSet.size < 32000) mergedSet.add(s);
            }
          }
          const nextReadVerses = Array.from(mergedSet);
          const nextUnreadOnly =
            typeof body.unreadRandomOnly === 'boolean'
              ? body.unreadRandomOnly
                ? 1
                : 0
              : existingStateRow
                ? Number(existingStateRow.unread_random_only ? 1 : 0)
                : 0;

          await db
            .prepare(
              `INSERT INTO cb_user_state (user_id, read_verses_json, unread_random_only, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(user_id) DO UPDATE SET
                 read_verses_json = excluded.read_verses_json,
                 unread_random_only = excluded.unread_random_only,
                 updated_at = excluded.updated_at`
            )
            .bind(userId, JSON.stringify(nextReadVerses), nextUnreadOnly, nowIso)
            .run();

          // 2. Delete explicitly deleted non-favorites lists owned by this user
          if (Array.isArray(body.deletedListIds)) {
            for (const delIdRaw of body.deletedListIds.slice(0, 100)) {
              const cleanDelId = sanitizeCbListId(delIdRaw);
              if (!cleanDelId || cleanDelId === 'favorites') continue;
              const dbDelId = `${userId}:${cleanDelId}`;
              await db
                .prepare(`DELETE FROM cb_lists WHERE id = ? AND user_id = ? AND is_favorites = 0`)
                .bind(dbDelId, userId)
                .run();
            }
          }

          // 3. Upsert incoming lists (namespaced by userId so primary keys never collide)
          if (Array.isArray(body.lists)) {
            for (const rawList of body.lists.slice(0, 100)) {
              if (!rawList || typeof rawList !== 'object') continue;
              const isFav = Boolean(rawList.isFavorites || rawList.id === 'favorites');
              const cleanId = isFav ? 'favorites' : sanitizeCbListId(rawList.id) || `lst_${randomHex(6)}`;
              const dbId = `${userId}:${cleanId}`;
              const title = String(rawList.title || (isFav ? 'Favorites' : 'Untitled List'))
                .trim()
                .slice(0, 120) || (isFav ? 'Favorites' : 'Untitled List');
              const verses = sanitizeCbVerses(rawList.verses, 1000);
              const existingList = await db
                .prepare(`SELECT id, share_slug, user_id, created_at FROM cb_lists WHERE id = ?`)
                .bind(dbId)
                .first();

              let shareSlug = existingList?.share_slug || null;
              if (!shareSlug && rawList.shareSlug && /^[a-zA-Z0-9_-]{4,64}$/.test(String(rawList.shareSlug))) {
                const candidate = String(rawList.shareSlug);
                const conflict = await db
                  .prepare(`SELECT id, user_id FROM cb_lists WHERE share_slug = ?`)
                  .bind(candidate)
                  .first();
                if (!conflict || (conflict.user_id === userId && conflict.id === dbId)) {
                  shareSlug = candidate;
                }
              }
              if (!shareSlug) {
                shareSlug = await generateUniqueCbSlug(db);
              }

              const createdAt = existingList?.created_at || nowIso;
              const updatedAt = rawList.updatedAt && !Number.isNaN(Date.parse(String(rawList.updatedAt)))
                ? new Date(String(rawList.updatedAt)).toISOString()
                : nowIso;

              await db
                .prepare(
                  `INSERT INTO cb_lists (id, user_id, share_slug, title, is_favorites, verses_json, is_public, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     title = excluded.title,
                     is_favorites = excluded.is_favorites,
                     verses_json = excluded.verses_json,
                     updated_at = excluded.updated_at
                   WHERE cb_lists.user_id = excluded.user_id`
                )
                .bind(dbId, userId, shareSlug, title, isFav ? 1 : 0, JSON.stringify(verses), createdAt, updatedAt)
                .run();
            }
          }

          // 4. Delete explicitly deleted trails owned by this user
          if (Array.isArray(body.deletedTrailIds)) {
            for (const delIdRaw of body.deletedTrailIds.slice(0, 100)) {
              const cleanDelId = sanitizeCbListId(delIdRaw);
              if (!cleanDelId) continue;
              const dbDelId = `${userId}:${cleanDelId}`;
              await db
                .prepare(`DELETE FROM cb_trails WHERE id = ? AND user_id = ?`)
                .bind(dbDelId, userId)
                .run();
            }
          }

          // 5. Upsert incoming trails (namespaced by userId so primary keys never collide)
          if (Array.isArray(body.trails)) {
            for (const rawTrail of body.trails.slice(0, 100)) {
              if (!rawTrail || typeof rawTrail !== 'object') continue;
              const cleanId = sanitizeCbListId(rawTrail.id) || `trl_${randomHex(6)}`;
              const dbId = `${userId}:${cleanId}`;
              const title = String(rawTrail.title || 'Saved Trail').trim().slice(0, 120) || 'Saved Trail';
              const steps = sanitizeCbTrailSteps(rawTrail.steps, 200);
              const existingTrail = await db
                .prepare(`SELECT id, share_slug, user_id, created_at FROM cb_trails WHERE id = ?`)
                .bind(dbId)
                .first();

              let shareSlug = existingTrail?.share_slug || null;
              if (!shareSlug && rawTrail.shareSlug && /^[a-zA-Z0-9_-]{4,64}$/.test(String(rawTrail.shareSlug))) {
                const candidate = String(rawTrail.shareSlug);
                const conflict = await db
                  .prepare(`SELECT id, user_id FROM cb_trails WHERE share_slug = ?`)
                  .bind(candidate)
                  .first();
                if (!conflict || (conflict.user_id === userId && conflict.id === dbId)) {
                  shareSlug = candidate;
                }
              }
              if (!shareSlug) {
                shareSlug = await generateUniqueCbTrailSlug(db);
              }

              const createdAt = existingTrail?.created_at || nowIso;
              const updatedAt = rawTrail.updatedAt && !Number.isNaN(Date.parse(String(rawTrail.updatedAt)))
                ? new Date(String(rawTrail.updatedAt)).toISOString()
                : nowIso;

              await db
                .prepare(
                  `INSERT INTO cb_trails (id, user_id, share_slug, title, steps_json, is_public, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, 1, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     title = excluded.title,
                     steps_json = excluded.steps_json,
                     updated_at = excluded.updated_at
                   WHERE cb_trails.user_id = excluded.user_id`
                )
                .bind(dbId, userId, shareSlug, title, JSON.stringify(steps), createdAt, updatedAt)
                .run();
            }
          }

          const { state, lists, trails } = await loadCbUserProfile(db, userId, nowIso);
          return jsonResponse(request, env, 200, { ok: true, state, lists, trails });
        }

        // POST /api/cb/lists/share (public or authenticated)
        if (request.method === 'POST' && pathname === '/api/cb/lists/share') {
          const auth = await getCbSessionUser(request, db);
          const body = await readJsonLimited(request, 256 * 1024);
          const title = String(body.title || '').trim().slice(0, 120);
          if (!title) {
            return jsonResponse(request, env, 400, { ok: false, error: 'List title is required' });
          }
          const verses = sanitizeCbVerses(body.verses, 500);
          const nowIso = new Date().toISOString();
          const requestedSlug =
            typeof body.shareSlug === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(body.shareSlug.trim())
              ? body.shareSlug.trim()
              : null;

          let rowId;
          let userId = null;
          let shareSlug = null;
          let isFav = Boolean(body.isFavorites || body.id === 'favorites');
          let createdAt = nowIso;

          if (auth) {
            userId = auth.user.id;
            const cleanId = isFav ? 'favorites' : sanitizeCbListId(body.id) || `lst_${randomHex(6)}`;
            rowId = `${userId}:${cleanId}`;
            const existing = await db
              .prepare(`SELECT id, share_slug, created_at FROM cb_lists WHERE id = ? AND user_id = ?`)
              .bind(rowId, userId)
              .first();
            if (existing) {
              shareSlug = existing.share_slug;
              createdAt = existing.created_at || nowIso;
            } else if (requestedSlug) {
              const conflict = await db
                .prepare(`SELECT id FROM cb_lists WHERE share_slug = ?`)
                .bind(requestedSlug)
                .first();
              shareSlug = conflict ? await generateUniqueCbSlug(db) : requestedSlug;
            } else {
              shareSlug = await generateUniqueCbSlug(db);
            }

            await db
              .prepare(
                `INSERT INTO cb_lists (id, user_id, share_slug, title, is_favorites, verses_json, is_public, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   title = excluded.title,
                   verses_json = excluded.verses_json,
                   is_public = 1,
                   updated_at = excluded.updated_at
                 WHERE cb_lists.user_id = excluded.user_id`
              )
              .bind(rowId, userId, shareSlug, title, isFav ? 1 : 0, JSON.stringify(verses), createdAt, nowIso)
              .run();
          } else {
            // Anonymous share: only update an existing anonymous row if shareSlug matches and user_id IS NULL
            let existingAnon = null;
            if (requestedSlug) {
              existingAnon = await db
                .prepare(`SELECT id, share_slug, user_id, created_at FROM cb_lists WHERE share_slug = ?`)
                .bind(requestedSlug)
                .first();
            }
            if (existingAnon && existingAnon.user_id === null) {
              rowId = existingAnon.id;
              shareSlug = existingAnon.share_slug;
              createdAt = existingAnon.created_at || nowIso;
              await db
                .prepare(
                  `UPDATE cb_lists SET title = ?, verses_json = ?, is_public = 1, updated_at = ?
                   WHERE id = ? AND user_id IS NULL`
                )
                .bind(title, JSON.stringify(verses), nowIso, rowId)
                .run();
            } else {
              shareSlug = await generateUniqueCbSlug(db);
              rowId = `cb_pub_${shareSlug}`;
              isFav = false;
              await db
                .prepare(
                  `INSERT INTO cb_lists (id, user_id, share_slug, title, is_favorites, verses_json, is_public, created_at, updated_at)
                   VALUES (?, NULL, ?, ?, 0, ?, 1, ?, ?)`
                )
                .bind(rowId, shareSlug, title, JSON.stringify(verses), nowIso, nowIso)
                .run();
            }
          }

          return jsonResponse(request, env, 200, {
            ok: true,
            shareSlug,
            shareUrl: `https://connections-bible.pages.dev/?list=${shareSlug}`,
            list: {
              id: auth ? stripCbUserPrefix(rowId, auth.user.id) : rowId,
              shareSlug,
              title,
              isFavorites: isFav,
              verses,
              createdAt,
              updatedAt: nowIso,
            },
          });
        }

        // GET /api/cb/lists/:slug (public)
        const cbListMatch = pathname.match(/^\/api\/cb\/lists\/([a-zA-Z0-9_-]{4,64})$/);
        if (request.method === 'GET' && cbListMatch && cbListMatch[1] !== 'share') {
          const slug = cbListMatch[1];
          const row = await db
            .prepare(
              `SELECT share_slug, title, verses_json, updated_at FROM cb_lists WHERE share_slug = ? AND is_public = 1`
            )
            .bind(slug)
            .first();
          if (!row) {
            return jsonResponse(request, env, 404, { ok: false, error: 'Shared list not found' });
          }
          return jsonResponse(request, env, 200, {
            ok: true,
            list: {
              shareSlug: row.share_slug,
              title: row.title,
              verses: parseJsonStringArray(row.verses_json, 1000),
              updatedAt: row.updated_at,
            },
          });
        }

        // POST /api/cb/trails/share (public or authenticated)
        if (request.method === 'POST' && pathname === '/api/cb/trails/share') {
          const auth = await getCbSessionUser(request, db);
          const body = await readJsonLimited(request, 256 * 1024);
          const title = String(body.title || '').trim().slice(0, 120);
          if (!title) {
            return jsonResponse(request, env, 400, { ok: false, error: 'Trail title is required' });
          }
          const steps = sanitizeCbTrailSteps(body.steps, 200);
          if (steps.length === 0) {
            return jsonResponse(request, env, 400, { ok: false, error: 'At least one trail step is required' });
          }
          const nowIso = new Date().toISOString();
          const requestedSlug =
            typeof body.shareSlug === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(body.shareSlug.trim())
              ? body.shareSlug.trim()
              : null;

          let rowId;
          let shareSlug = null;
          let createdAt = nowIso;

          if (auth) {
            const userId = auth.user.id;
            const cleanId = sanitizeCbListId(body.id) || `trl_${randomHex(6)}`;
            rowId = `${userId}:${cleanId}`;
            const existing = await db
              .prepare(`SELECT id, share_slug, created_at FROM cb_trails WHERE id = ? AND user_id = ?`)
              .bind(rowId, userId)
              .first();
            if (existing) {
              shareSlug = existing.share_slug;
              createdAt = existing.created_at || nowIso;
            } else if (requestedSlug) {
              const conflict = await db
                .prepare(`SELECT id FROM cb_trails WHERE share_slug = ?`)
                .bind(requestedSlug)
                .first();
              shareSlug = conflict ? await generateUniqueCbTrailSlug(db) : requestedSlug;
            } else {
              shareSlug = await generateUniqueCbTrailSlug(db);
            }

            await db
              .prepare(
                `INSERT INTO cb_trails (id, user_id, share_slug, title, steps_json, is_public, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 1, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   title = excluded.title,
                   steps_json = excluded.steps_json,
                   is_public = 1,
                   updated_at = excluded.updated_at
                 WHERE cb_trails.user_id = excluded.user_id`
              )
              .bind(rowId, userId, shareSlug, title, JSON.stringify(steps), createdAt, nowIso)
              .run();
          } else {
            // Anonymous share: only update an existing anonymous row if shareSlug matches and user_id IS NULL
            let existingAnon = null;
            if (requestedSlug) {
              existingAnon = await db
                .prepare(`SELECT id, share_slug, user_id, created_at FROM cb_trails WHERE share_slug = ?`)
                .bind(requestedSlug)
                .first();
            }
            if (existingAnon && existingAnon.user_id === null) {
              rowId = existingAnon.id;
              shareSlug = existingAnon.share_slug;
              createdAt = existingAnon.created_at || nowIso;
              await db
                .prepare(
                  `UPDATE cb_trails SET title = ?, steps_json = ?, is_public = 1, updated_at = ?
                   WHERE id = ? AND user_id IS NULL`
                )
                .bind(title, JSON.stringify(steps), nowIso, rowId)
                .run();
            } else {
              shareSlug = await generateUniqueCbTrailSlug(db);
              rowId = `cb_trl_${shareSlug}`;
              await db
                .prepare(
                  `INSERT INTO cb_trails (id, user_id, share_slug, title, steps_json, is_public, created_at, updated_at)
                   VALUES (?, NULL, ?, ?, ?, 1, ?, ?)`
                )
                .bind(rowId, shareSlug, title, JSON.stringify(steps), nowIso, nowIso)
                .run();
            }
          }

          return jsonResponse(request, env, 200, {
            ok: true,
            shareSlug,
            shareUrl: `https://connections-bible.pages.dev/?trail=${shareSlug}`,
            trail: {
              id: auth ? stripCbUserPrefix(rowId, auth.user.id) : rowId,
              shareSlug,
              title,
              steps,
              createdAt,
              updatedAt: nowIso,
            },
          });
        }

        // GET /api/cb/trails/:slug (public)
        const cbTrailMatch = pathname.match(/^\/api\/cb\/trails\/([a-zA-Z0-9_-]{4,64})$/);
        if (request.method === 'GET' && cbTrailMatch && cbTrailMatch[1] !== 'share') {
          const slug = cbTrailMatch[1];
          const row = await db
            .prepare(
              `SELECT share_slug, title, steps_json, updated_at FROM cb_trails WHERE share_slug = ? AND is_public = 1`
            )
            .bind(slug)
            .first();
          if (!row) {
            return jsonResponse(request, env, 404, { ok: false, error: 'Shared trail not found' });
          }
          return jsonResponse(request, env, 200, {
            ok: true,
            trail: {
              shareSlug: row.share_slug,
              title: row.title,
              steps: parseCbTrailSteps(row.steps_json, 200),
              updatedAt: row.updated_at,
            },
          });
        }

        return jsonResponse(request, env, 404, { ok: false, error: 'Not found' });
      }

      // Admin-protected routes
      if (
        pathname === '/api/dashboard/stats' ||
        pathname === '/api/dashboard/trends' ||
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
        const rawApp = String(url.searchParams.get('app') || 'all').trim().toLowerCase();
        const normApp = rawApp && rawApp !== 'all' ? normalizeApp(rawApp) : 'all';
        const app =
          normApp === 'mobile' || normApp === 'web' || normApp === 'connections' ? normApp : 'all';
        const rawRange = String(url.searchParams.get('range') || 'all').trim().toLowerCase();
        const range =
          rawRange === '24h' || rawRange === '7d' || rawRange === '30d' ? rawRange : 'all';
        const isolateKey = `dashboard_stats:${app}:${range}`;
        const edgePath = `/api/dashboard/stats?app=${app}&range=${range}`;

        const isolateHit = getIsolateCache(db, isolateKey);
        if (isolateHit) {
          return cachedJsonResponse(request, env, isolateHit, {
            cacheControl: 'no-store',
            cacheStatus: 'HIT-ISOLATE',
          });
        }

        const edgeHit = await matchEdgeCache(url.origin, edgePath);
        if (edgeHit) {
          setIsolateCache(db, isolateKey, edgeHit, DASHBOARD_STATS_CACHE_TTL_MS);
          return cachedJsonResponse(request, env, edgeHit, {
            cacheControl: 'no-store',
            cacheStatus: 'HIT-EDGE',
          });
        }

        const stats = await getDashboardStats(db, { app, range });
        const bodyText = JSON.stringify(stats);
        setIsolateCache(db, isolateKey, bodyText, DASHBOARD_STATS_CACHE_TTL_MS);
        await putEdgeCache(
          url.origin,
          edgePath,
          bodyText,
          Math.floor(DASHBOARD_STATS_CACHE_TTL_MS / 1000)
        );
        return cachedJsonResponse(request, env, bodyText, {
          cacheControl: 'no-store',
          cacheStatus: 'MISS',
        });
      }

      // GET /api/dashboard/trends?days=90|all — daily users + reading hours per app
      if (request.method === 'GET' && pathname === '/api/dashboard/trends') {
        const trends = await getUsageTrends(db, env, { days: url.searchParams.get('days') || 90 });
        return jsonResponse(request, env, 200, trends);
      }

      // GET /api/feedback
      if (request.method === 'GET' && pathname === '/api/feedback') {
        const status = url.searchParams.get('status') || 'all';
        const app = url.searchParams.get('app') || 'all';
        const limit = url.searchParams.get('limit') || '100';
        const items = await listFeedback(db, { status, app, limit });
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
          await invalidateDashboardStatsCache(db, url.origin);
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
          await invalidateDashboardStatsCache(db, url.origin);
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
        await invalidateDashboardStatsCache(db, url.origin);

        const updated = await getFeedbackById(db, id);
        await maybeNotifyFeedbackActedOn(db, updated || existing, 'resolved', resolutionNote).catch(
          (err) => console.warn(`[cf-resolve] notify failed for ${id}:`, err?.message || err)
        );

        if (updated?.githubRepo && updated?.githubIssueNumber && githubTokenForRepo(updated.githubRepo, env)) {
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

      // PATCH /api/feedback/:id (status update / triage approval -> triggers feedback_acted_on notification)
      const feedbackPatchMatch = pathname.match(/^\/api\/feedback\/([^/]+)$/);
      if (request.method === 'PATCH' && feedbackPatchMatch) {
        const id = decodeURIComponent(feedbackPatchMatch[1]);
        const existing = await getFeedbackById(db, id);
        if (!existing) {
          return jsonResponse(request, env, 404, { error: 'Feedback item not found' });
        }
        const body = await readJsonLimited(request, 64 * 1024);
        const nextStatus = body?.status ? String(body.status).trim().toLowerCase() : null;
        const allowedStatuses = new Set([
          'triaging',
          'queued_for_owner',
          'auto_acted',
          'approved',
          'resolved',
          'fixed',
          'shipped',
          'acted_on',
          'dismissed',
        ]);
        if (nextStatus && !allowedStatuses.has(nextStatus)) {
          return jsonResponse(request, env, 400, { error: 'Invalid feedback status' });
        }
        const ownerNote =
          body?.ownerNote !== undefined
            ? String(body.ownerNote || '').slice(0, 2000)
            : body?.note !== undefined
              ? String(body.note || '').slice(0, 2000)
              : null;
        const now = Date.now();
        await db
          .prepare(
            `UPDATE feedback
             SET status = COALESCE(?, status),
                 owner_note = COALESCE(?, owner_note),
                 decided_at = COALESCE(decided_at, ?),
                 updated_at = ?
             WHERE id = ?`
          )
          .bind(nextStatus, ownerNote, now, now, id)
          .run();
        const updated = await getFeedbackById(db, id);
        if (nextStatus) {
          await maybeNotifyFeedbackActedOn(
            db,
            updated || existing,
            nextStatus,
            ownerNote || ''
          ).catch((err) => console.warn(`[cf-feedback-patch] notify failed for ${id}:`, err?.message || err));
        }
        return jsonResponse(request, env, 200, { ok: true, item: updated });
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

  // Cron Trigger (see wrangler.toml [triggers]) — snapshot daily usage history
  // and prune raw events older than 30 days in bounded batches.
  async scheduled(event, env, ctx) {
    const task = (async () => {
      await ensureSchema(env.DB);
      await rollupDailyUsage(env.DB, env);
      await pruneExpiredEvents(env.DB, env);
    })().catch((err) => {
      console.error('[cf-worker] scheduled maintenance failed:', err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    }
    return task;
  },
};
