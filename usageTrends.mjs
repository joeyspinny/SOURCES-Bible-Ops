// SOURCES Bible — Daily usage history (users + reading hours per app per day).
//
// Raw `events` rows are the source of truth; `daily_usage` is a persisted
// per-day snapshot so trends survive any future pruning of raw telemetry and
// can be charted cheaply. Rollups are idempotent: re-running for a day simply
// overwrites that day's row with freshly computed numbers.
//
// Shared by cloudflare/worker.mjs (D1, async) and db.mjs (node:sqlite, sync).

export const DAY_MS = 86_400_000;

/** Default bucketing offset: US Pacific Standard Time (UTC-8). Override with USAGE_TZ_OFFSET_MINUTES. */
export const DEFAULT_TZ_OFFSET_MINUTES = -480;

/** Days re-computed on every incremental rollup (covers late-arriving beacons). */
export const ROLLUP_LOOKBACK_DAYS = 3;

export const DAILY_USAGE_SCHEMA_SQL = `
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
)`;

export function parseTzOffsetMinutes(raw) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (Number.isFinite(n) && n >= -14 * 60 && n <= 14 * 60) return n;
  return DEFAULT_TZ_OFFSET_MINUTES;
}

/** YYYY-MM-DD for a timestamp, shifted into the reporting time zone. */
export function dayKey(ts, tzOffsetMinutes) {
  return new Date(ts + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

/** UTC ms timestamp of local midnight for a YYYY-MM-DD key. */
export function dayStartTs(day, tzOffsetMinutes) {
  return Date.parse(`${day}T00:00:00Z`) - tzOffsetMinutes * 60_000;
}

/**
 * Upsert per-(day, app) rows plus an 'all' row (distinct users across both apps)
 * for every day with events at or after `sinceTs`.
 */
export const ROLLUP_SQL = `
INSERT OR REPLACE INTO daily_usage (day, app, users, new_users, sessions, events, time_ms, updated_at)
SELECT e.day, e.app, e.users, COALESCE(n.new_users, 0), e.sessions, e.events, e.time_ms, ?3
FROM (
  SELECT date((ts + ?1) / 1000, 'unixepoch') AS day, app,
         COUNT(DISTINCT anon_user_id) AS users,
         COUNT(DISTINCT session_id) AS sessions,
         COUNT(*) AS events,
         COALESCE(SUM(duration_ms), 0) AS time_ms
  FROM events WHERE ts >= ?2
  GROUP BY day, app
) e
LEFT JOIN (
  SELECT date((first_ts + ?1) / 1000, 'unixepoch') AS day, app, COUNT(*) AS new_users
  FROM (
    SELECT ev.app, ev.anon_user_id, MIN(ev.ts) AS first_ts
    FROM events ev
    LEFT JOIN users u ON u.anon_user_id = ev.anon_user_id
    WHERE ev.ts >= ?2
      AND (
        (u.first_app = ev.app AND u.first_seen >= ?2)
        OR (
          (u.anon_user_id IS NULL OR u.first_app != ev.app)
          AND NOT EXISTS (
            SELECT 1 FROM events p
            WHERE p.app = ev.app AND p.anon_user_id = ev.anon_user_id AND p.ts < ?2
          )
        )
      )
    GROUP BY +ev.app, ev.anon_user_id
  )
  GROUP BY day, app
) n ON n.day = e.day AND n.app = e.app
UNION ALL
SELECT e.day, 'all', e.users, COALESCE(n.new_users, 0), e.sessions, e.events, e.time_ms, ?3
FROM (
  SELECT date((ts + ?1) / 1000, 'unixepoch') AS day,
         COUNT(DISTINCT anon_user_id) AS users,
         COUNT(DISTINCT session_id) AS sessions,
         COUNT(*) AS events,
         COALESCE(SUM(duration_ms), 0) AS time_ms
  FROM events WHERE ts >= ?2
  GROUP BY day
) e
LEFT JOIN (
  SELECT date((first_seen + ?1) / 1000, 'unixepoch') AS day, COUNT(*) AS new_users
  FROM users
  WHERE first_seen >= ?2
  GROUP BY day
) n ON n.day = e.day
`;

/** Bind params for ROLLUP_SQL (numbered ?1..?3). */
export function rollupParams({ tzOffsetMinutes, sinceTs, now }) {
  return [tzOffsetMinutes * 60_000, sinceTs, now];
}

export const COUNT_DAILY_USAGE_SQL = `SELECT COUNT(*) AS c FROM daily_usage`;

export const SELECT_DAILY_USAGE_SQL = `
SELECT day, app, users, new_users AS newUsers, sessions, events, time_ms AS timeMs
FROM daily_usage
WHERE day >= ?
ORDER BY day ASC`;

/** Clamp the requested window: 'all' or a day count (1..730). */
export function parseTrendDays(raw) {
  if (raw === 'all') return 'all';
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (Number.isFinite(n) && n > 0) return Math.min(730, n);
  return 90;
}

/**
 * Turn daily_usage rows into zero-filled, chart-ready series.
 * @param {Array} rows rows from SELECT_DAILY_USAGE_SQL
 */
export function buildTrendSeries(rows, { days, tzOffsetMinutes, now = Date.now() }) {
  const today = dayKey(now, tzOffsetMinutes);
  let startDay;
  if (days === 'all') {
    startDay = rows.length ? rows[0].day : today;
  } else {
    startDay = dayKey(dayStartTs(today, tzOffsetMinutes) - (days - 1) * DAY_MS, tzOffsetMinutes);
  }

  const byKey = new Map(rows.map((r) => [`${r.day}|${r.app}`, r]));
  const dayList = [];
  for (
    let t = Date.parse(`${startDay}T00:00:00Z`), end = Date.parse(`${today}T00:00:00Z`);
    t <= end;
    t += DAY_MS
  ) {
    dayList.push(new Date(t).toISOString().slice(0, 10));
  }

  const series = {};
  const totals = {};
  for (const app of ['all', 'mobile', 'web', 'connections']) {
    series[app] = dayList.map((day) => {
      const r = byKey.get(`${day}|${app}`);
      const timeMs = r?.timeMs || 0;
      return {
        day,
        users: r?.users || 0,
        newUsers: r?.newUsers || 0,
        sessions: r?.sessions || 0,
        events: r?.events || 0,
        timeMs,
        hours: Math.round((timeMs / 3_600_000) * 100) / 100,
      };
    });
    totals[app] = series[app].reduce(
      (acc, d) => {
        acc.newUsers += d.newUsers;
        acc.sessions += d.sessions;
        acc.timeMs += d.timeMs;
        acc.peakUsers = Math.max(acc.peakUsers, d.users);
        return acc;
      },
      { newUsers: 0, sessions: 0, timeMs: 0, peakUsers: 0 }
    );
  }

  return {
    generatedAt: new Date(now).toISOString(),
    tzOffsetMinutes,
    days: dayList,
    series,
    totals,
  };
}
