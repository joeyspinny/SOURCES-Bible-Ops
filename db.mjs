import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {
  APP_SCREENS,
  BIBLE_BOOKS,
  GUIDED_JOURNEY_STEPS,
  SUPPORTING_CODICES,
} from './catalog.mjs';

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
} from './usageTrends.mjs';
const BOOK_BY_ID = new Map(BIBLE_BOOKS.map((b) => [b.id, b]));
const BOOK_BY_NAME = new Map(BIBLE_BOOKS.map((b) => [b.name.toLowerCase(), b]));
const SCREEN_BY_ID = new Map(APP_SCREENS.map((s) => [s.id, s]));
const CODEX_BY_ID = new Map(SUPPORTING_CODICES.map((c) => [c.id, c]));
const JOURNEY_BY_ID = new Map(GUIDED_JOURNEY_STEPS.map((j) => [j.id, j]));

export function normalizeBookId(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (BOOK_BY_ID.has(trimmed)) return trimmed;
  if (BOOK_BY_NAME.has(trimmed)) return BOOK_BY_NAME.get(trimmed).id;
  const slug = trimmed.replace(/\s+/g, '-');
  if (BOOK_BY_ID.has(slug)) return slug;
  return trimmed;
}

export function normalizeApp(raw) {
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

export function normalizeScreen(raw) {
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

export const BOX_FLAG_STATUSES = new Set([
  'pending',
  'batched',
  'verified',
  'applied',
  'rejected',
]);

export function normalizeBoxPct(raw, label = 'box') {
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
    const err = new Error(`${label} coordinates must be normalized percentages within 0..100 (w>0, h>0)`);
    err.statusCode = 400;
    throw err;
  }
  if (x + w > 100.05 || y + h > 100.05) {
    const err = new Error(`${label} exceeds 100% folio bounds (x+w=${(x + w).toFixed(2)}, y+h=${(y + h).toFixed(2)})`);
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

export function createDatabase(dataDir) {
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const dbPath = path.join(dataDir, 'ops.sqlite');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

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
  `);

  const upsertUserStmt = db.prepare(`
    INSERT INTO users (anon_user_id, first_app, last_app, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(anon_user_id) DO UPDATE SET
      last_app = excluded.last_app,
      last_seen = MAX(users.last_seen, excluded.last_seen),
      first_seen = MIN(users.first_seen, excluded.first_seen)
  `);

  const upsertSessionStmt = db.prepare(`
    INSERT INTO sessions (session_id, anon_user_id, app, viewport_w, viewport_h, user_agent, started_at, last_active_at, total_dwell_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      app = excluded.app,
      viewport_w = COALESCE(excluded.viewport_w, sessions.viewport_w),
      viewport_h = COALESCE(excluded.viewport_h, sessions.viewport_h),
      last_active_at = MAX(sessions.last_active_at, excluded.last_active_at),
      started_at = MIN(sessions.started_at, excluded.started_at),
      total_dwell_ms = sessions.total_dwell_ms + excluded.total_dwell_ms
  `);

  const insertEventStmt = db.prepare(`
    INSERT INTO events (
      app, anon_user_id, session_id, type, screen, nx, ny, duration_ms,
      book_id, chapter, verse, source_id, journey_step, label, ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertFeedbackStmt = db.prepare(`
    INSERT INTO feedback (
      id, app, anon_user_id, session_id, text, transcript, category,
      screenshot_file, audio_file, audio_mime, context_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const updateFeedbackTriageStmt = db.prepare(`
    UPDATE feedback SET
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
    WHERE id = ?
  `);

  const updateFeedbackDecisionStmt = db.prepare(`
    UPDATE feedback SET
      status = ?,
      owner_note = ?,
      github_repo = COALESCE(?, github_repo),
      github_issue_number = COALESCE(?, github_issue_number),
      github_issue_url = COALESCE(?, github_issue_url),
      github_dispatch_sent = MAX(github_dispatch_sent, ?),
      decided_at = ?,
      updated_at = ?
    WHERE id = ?
  `);

  const getFeedbackByIdStmt = db.prepare(`SELECT * FROM feedback WHERE id = ?`);

  const insertBoxFlagStmt = db.prepare(`
    INSERT INTO box_flags (
      id, manuscript_id, book, chapter, verse, word_index, word_text, folio_image,
      old_box_json, proposed_box_json, affected_count, note, app, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const getBoxFlagByIdStmt = db.prepare(`SELECT * FROM box_flags WHERE id = ?`);

  const updateBoxFlagStmt = db.prepare(`
    UPDATE box_flags SET
      status = COALESCE(?, status),
      note = COALESCE(?, note),
      affected_count = COALESCE(?, affected_count),
      updated_at = ?
    WHERE id = ?
  `);

  function ingestTelemetryBatch(payload, userAgent = '') {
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

    if (rawEvents.length === 0) {
      db.exec('BEGIN IMMEDIATE');
      try {
        upsertUserStmt.run(anonUserId, app, app, now, now);
        upsertSessionStmt.run(sessionId, anonUserId, app, vw, vh, userAgent.slice(0, 256), now, now, 0);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return 0;
    }

    let minTs = now;
    let maxTs = now;
    let batchDwellMs = 0;
    const normalized = [];

    for (const ev of rawEvents) {
      if (!ev || typeof ev !== 'object') continue;
      const ts = typeof ev.ts === 'number' && Number.isFinite(ev.ts) && ev.ts > 1_000_000_000_000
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
      const sourceId = typeof ev.sourceId === 'string' && ev.sourceId.trim()
        ? ev.sourceId.trim().slice(0, 96)
        : null;
      const journeyStep = parseJourneyStep(ev);
      const label = typeof ev.label === 'string' && ev.label.trim()
        ? ev.label.trim().slice(0, 160)
        : null;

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

    db.exec('BEGIN IMMEDIATE');
    try {
      upsertUserStmt.run(anonUserId, app, app, minTs, maxTs);
      upsertSessionStmt.run(
        sessionId,
        anonUserId,
        app,
        vw,
        vh,
        userAgent.slice(0, 256),
        minTs,
        maxTs,
        batchDwellMs
      );
      for (const row of normalized) {
        insertEventStmt.run(...row);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return normalized.length;
  }

  function getHealthStats() {
    const users = db.prepare(`SELECT COUNT(*) AS c FROM users`).get().c;
    const sessions = db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get().c;
    const events = db.prepare(`SELECT COUNT(*) AS c FROM events`).get().c;
    const feedbackPending = db
      .prepare(`SELECT COUNT(*) AS c FROM feedback WHERE status IN ('queued_for_owner', 'triaging')`)
      .get().c;
    const feedbackAutoActed = db
      .prepare(`SELECT COUNT(*) AS c FROM feedback WHERE status = 'auto_acted'`)
      .get().c;
    const boxFlagsPending = db
      .prepare(`SELECT COUNT(*) AS c FROM box_flags WHERE status = 'pending'`)
      .get().c;
    return { users, sessions, events, feedbackPending, feedbackAutoActed, boxFlagsPending };
  }

  function getDashboardStats({ app = 'all', range = 'all' } = {}) {
    const now = Date.now();
    const rawApp = typeof app === 'string' ? app.trim().toLowerCase() : 'all';
    const normApp = rawApp && rawApp !== 'all' ? normalizeApp(rawApp) : 'all';
    const appFilter =
      normApp === 'mobile' || normApp === 'web' || normApp === 'connections' ? normApp : null;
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

    // Overview KPIs
    const uniqueUsersAllTime = db
      .prepare(
        appFilter
          ? `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE app = ?`
          : `SELECT COUNT(*) AS c FROM users`
      )
      .get(...(appFilter ? [appFilter] : [])).c;

    const uniqueUsers24h = db
      .prepare(
        appFilter
          ? `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE app = ? AND ts >= ?`
          : `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE ts >= ?`
      )
      .get(...(appFilter ? [appFilter, now - 86_400_000] : [now - 86_400_000])).c;

    const uniqueUsers7d = db
      .prepare(
        appFilter
          ? `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE app = ? AND ts >= ?`
          : `SELECT COUNT(DISTINCT anon_user_id) AS c FROM events WHERE ts >= ?`
      )
      .get(...(appFilter ? [appFilter, now - 7 * 86_400_000] : [now - 7 * 86_400_000])).c;

    const sessAgg = db
      .prepare(
        `SELECT COUNT(*) AS totalSessions, COALESCE(SUM(total_dwell_ms), 0) AS totalDwellMs, COALESCE(AVG(total_dwell_ms), 0) AS avgDwellMs FROM sessions ${sessWhere}`
      )
      .get(...sessParams);

    const evAgg = db
      .prepare(
        `SELECT COUNT(*) AS totalEvents, SUM(CASE WHEN type = 'click' THEN 1 ELSE 0 END) AS totalClicks, COALESCE(SUM(duration_ms), 0) AS eventDwellMs FROM events ${evWhere}`
      )
      .get(...params);

    const totalTimeReadMs = Math.max(sessAgg.totalDwellMs || 0, evAgg.eventDwellMs || 0);

    // App split (always computed across range filter without app filter so comparison is visible)
    const splitWhere = sinceTs > 0 ? `WHERE ts >= ?` : '';
    const splitParams = sinceTs > 0 ? [sinceTs] : [];
    const splitRows = db
      .prepare(
        `SELECT app, COUNT(DISTINCT anon_user_id) AS users, COUNT(DISTINCT session_id) AS sessions, COUNT(*) AS events, COALESCE(SUM(duration_ms), 0) AS timeMs FROM events ${splitWhere} GROUP BY app`
      )
      .all(...splitParams);

    const appSplit = {
      mobile: { users: 0, sessions: 0, events: 0, timeMs: 0 },
      web: { users: 0, sessions: 0, events: 0, timeMs: 0 },
      connections: { users: 0, sessions: 0, events: 0, timeMs: 0 },
    };
    for (const r of splitRows) {
      if (r.app === 'mobile' || r.app === 'web' || r.app === 'connections') {
        appSplit[r.app] = {
          users: r.users || 0,
          sessions: r.sessions || 0,
          events: r.events || 0,
          timeMs: r.timeMs || 0,
        };
      }
    }

    // Feedback summary
    const fbCounts = db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status IN ('queued_for_owner', 'triaging') THEN 1 ELSE 0 END) AS pendingOwner,
          SUM(CASE WHEN status = 'auto_acted' THEN 1 ELSE 0 END) AS autoActed,
          SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
          SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed
        FROM feedback ${appFilter ? 'WHERE app = ?' : ''}`
      )
      .get(...(appFilter ? [appFilter] : []));

    // 66-Book Scroll Heatmap
    const bookRows = db
      .prepare(
        `SELECT
          book_id AS bookId,
          SUM(CASE WHEN type = 'click' THEN 1 ELSE 0 END) AS clicks,
          SUM(CASE WHEN type IN ('scroll_open', 'verse_open', 'verse_view') THEN 1 ELSE 0 END) AS opens,
          COALESCE(SUM(duration_ms), 0) AS timeSpentMs,
          COUNT(DISTINCT anon_user_id) AS uniqueUsers
        FROM events
        ${evWhere ? `${evWhere} AND book_id IS NOT NULL` : 'WHERE book_id IS NOT NULL'}
        GROUP BY book_id`
      )
      .all(...params);

    const bookStatMap = new Map(bookRows.map((r) => [r.bookId, r]));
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

    // App Areas / Parts Heatmap
    const areaRows = db
      .prepare(
        `SELECT
          screen,
          SUM(CASE WHEN type = 'click' THEN 1 ELSE 0 END) AS clicks,
          SUM(CASE WHEN type IN ('page_view', 'scroll_open', 'verse_open', 'verse_view', 'codex_open', 'journey_step') THEN 1 ELSE 0 END) AS views,
          COALESCE(SUM(duration_ms), 0) AS timeSpentMs,
          COUNT(DISTINCT anon_user_id) AS uniqueUsers
        FROM events
        ${evWhere}
        GROUP BY screen`
      )
      .all(...params);

    const areaMap = new Map(areaRows.map((r) => [r.screen, r]));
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

    // Spatial Click Heatmap Points per screen (24x44 quantized grid)
    const clickPointRows = db
      .prepare(
        `SELECT screen, nx, ny, label
         FROM events
         ${evWhere ? `${evWhere} AND` : 'WHERE'} type = 'click' AND nx IS NOT NULL AND ny IS NOT NULL`
      )
      .all(...params);

    const spatialHeatmaps = {};
    for (const s of APP_SCREENS) {
      spatialHeatmaps[s.id] = { totalClicks: 0, buckets: [] };
    }
    const screenBuckets = new Map();
    for (const pt of clickPointRows) {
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

    // Supporting Codices & Lexicons
    const codexRows = db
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
      .all(...params);

    const codexMap = new Map(codexRows.map((r) => [r.sourceId, r]));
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

    // Guided Journey 10-Step Funnel
    const journeyRows = db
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
      .all(...params);

    const journeyMap = new Map(journeyRows.map((r) => [r.step, r]));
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

    // Recent Activity
    const recentActivity = db
      .prepare(
        `SELECT id, app, anon_user_id AS anonUserId, type, screen, book_id AS bookId, chapter, verse, source_id AS sourceId, journey_step AS journeyStep, duration_ms AS durationMs, label, ts
         FROM events ${evWhere}
         ORDER BY ts DESC, id DESC
         LIMIT 20`
      )
      .all(...params);

    return {
      generatedAt: now,
      filters: { app, range },
      overview: {
        uniqueUsersAllTime,
        uniqueUsers24h,
        uniqueUsers7d,
        totalSessions: sessAgg.totalSessions || 0,
        avgSessionMs: Math.round(sessAgg.avgDwellMs || 0),
        totalTimeReadMs,
        totalEvents: evAgg.totalEvents || 0,
        totalClicks: evAgg.totalClicks || 0,
        appSplit,
        feedback: {
          total: fbCounts.total || 0,
          pendingOwner: fbCounts.pendingOwner || 0,
          autoActed: fbCounts.autoActed || 0,
          approved: fbCounts.approved || 0,
          dismissed: fbCounts.dismissed || 0,
        },
      },
      booksHeatmap,
      areasHeatmap,
      spatialHeatmaps,
      topCodices,
      journeyFunnel,
      recentActivity,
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

  function insertFeedback(item) {
    const now = Date.now();
    insertFeedbackStmt.run(
      item.id,
      normalizeApp(item.app),
      String(item.anonUserId || 'anon_unknown').slice(0, 128),
      String(item.sessionId || '').slice(0, 128),
      String(item.text || ''),
      String(item.transcript || ''),
      String(item.category || 'UI').slice(0, 32),
      item.screenshotFile || null,
      item.audioFile || null,
      item.audioMimeType || null,
      JSON.stringify(item.context || {}),
      'triaging',
      now,
      now
    );
    return getFeedbackById(item.id);
  }

  function updateFeedbackTriage(id, update) {
    const now = Date.now();
    updateFeedbackTriageStmt.run(
      update.transcript || '',
      JSON.stringify(update.triage || {}),
      update.decision || 'NEEDS_OWNER_DECISION',
      typeof update.confidence === 'number' ? update.confidence : 0.5,
      update.riskLevel || 'medium',
      update.title || 'Feedback Item',
      update.summary || '',
      update.reasoning || '',
      JSON.stringify(update.suggestedFiles || []),
      update.actionPlan || '',
      update.status || 'queued_for_owner',
      update.githubRepo || null,
      update.githubIssueNumber || null,
      update.githubIssueUrl || null,
      update.githubDispatchSent ? 1 : 0,
      now,
      id
    );
    return getFeedbackById(id);
  }

  function decideFeedback(id, { status, ownerNote = null, githubRepo = null, githubIssueNumber = null, githubIssueUrl = null, githubDispatchSent = false }) {
    const now = Date.now();
    updateFeedbackDecisionStmt.run(
      status,
      ownerNote,
      githubRepo,
      githubIssueNumber,
      githubIssueUrl,
      githubDispatchSent ? 1 : 0,
      now,
      now,
      id
    );
    return getFeedbackById(id);
  }

  function getFeedbackById(id) {
    return hydrateFeedbackRow(getFeedbackByIdStmt.get(id));
  }

  function listFeedback({ status = 'all', app = 'all', limit = 100 } = {}) {
    const lim = Math.max(1, Math.min(250, Number(limit) || 100));
    const rawApp = typeof app === 'string' ? app.trim().toLowerCase() : 'all';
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
    const rows = db
      .prepare(`SELECT * FROM feedback ${whereSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, lim);
    return rows.map(hydrateFeedbackRow);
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

  function insertBoxFlag(flag) {
    const now = Date.now();
    insertBoxFlagStmt.run(
      flag.id,
      flag.manuscriptId,
      flag.book,
      flag.chapter,
      flag.verse,
      flag.wordIndex,
      flag.wordText || '',
      flag.folioImage || '',
      JSON.stringify(flag.oldBoxPct),
      JSON.stringify(flag.proposedBoxPct),
      flag.affectedCount ?? 0,
      flag.note || '',
      normalizeApp(flag.app || 'web'),
      'pending',
      now,
      now
    );
    return getBoxFlagById(flag.id);
  }

  function getBoxFlagById(id) {
    return hydrateBoxFlagRow(getBoxFlagByIdStmt.get(id));
  }

  function listBoxFlags({ status = 'all', manuscriptId = null, limit = 100 } = {}) {
    const lim = Math.max(1, Math.min(500, Number.parseInt(String(limit), 10) || 100));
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
    const rows = db
      .prepare(`SELECT * FROM box_flags ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, lim);
    return rows.map(hydrateBoxFlagRow);
  }

  function updateBoxFlag(id, { status = null, note = null, affectedCount = null } = {}) {
    const now = Date.now();
    updateBoxFlagStmt.run(status, note, affectedCount, now, id);
    return getBoxFlagById(id);
  }

  function hasRecentBoxFlag(sinceTs, excludeId = null) {
    const row = excludeId
      ? db
          .prepare(`SELECT COUNT(*) AS c FROM box_flags WHERE created_at >= ? AND id != ?`)
          .get(sinceTs, excludeId)
      : db.prepare(`SELECT COUNT(*) AS c FROM box_flags WHERE created_at >= ?`).get(sinceTs);
    return (row?.c || 0) > 0;
  }

  // ---- Daily usage history (persisted per-day snapshots for trend charts) ----
  db.exec(DAILY_USAGE_SCHEMA_SQL);
  const usageTzOffsetMinutes = parseTzOffsetMinutes(process.env.USAGE_TZ_OFFSET_MINUTES);
  let lastDailyRollupAt = 0;

  function rollupDailyUsage({ full = false, now = Date.now() } = {}) {
    let sinceTs = 0;
    if (!full && (db.prepare(COUNT_DAILY_USAGE_SQL).get()?.c || 0) > 0) {
      const today = dayKey(now, usageTzOffsetMinutes);
      sinceTs = dayStartTs(today, usageTzOffsetMinutes) - (ROLLUP_LOOKBACK_DAYS - 1) * DAY_MS;
    }
    db.prepare(ROLLUP_SQL).run(...rollupParams({ tzOffsetMinutes: usageTzOffsetMinutes, sinceTs, now }));
    lastDailyRollupAt = now;
    return { sinceTs, tzOffsetMinutes: usageTzOffsetMinutes };
  }

  function getUsageTrends({ days = 90 } = {}) {
    const now = Date.now();
    if (now - lastDailyRollupAt > 60_000) rollupDailyUsage({ now });
    const window = parseTrendDays(days);
    const startDay =
      window === 'all'
        ? '0000-00-00'
        : dayKey(
            dayStartTs(dayKey(now, usageTzOffsetMinutes), usageTzOffsetMinutes) - (window - 1) * DAY_MS,
            usageTzOffsetMinutes
          );
    const rows = db.prepare(SELECT_DAILY_USAGE_SQL).all(startDay);
    return buildTrendSeries(rows, { days: window, tzOffsetMinutes: usageTzOffsetMinutes, now });
  }

  return {
    db,
    uploadsDir,
    ingestTelemetryBatch,
    getHealthStats,
    getDashboardStats,
    rollupDailyUsage,
    getUsageTrends,
    insertFeedback,
    updateFeedbackTriage,
    decideFeedback,
    getFeedbackById,
    listFeedback,
    insertBoxFlag,
    getBoxFlagById,
    listBoxFlags,
    updateBoxFlag,
    hasRecentBoxFlag,
  };
}
