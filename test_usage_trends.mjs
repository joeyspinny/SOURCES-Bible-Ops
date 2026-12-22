import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import worker from './cloudflare/worker.mjs';
import { dayKey } from './usageTrends.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAY = 86_400_000;
const TZ = -480;

function createMockD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, 'cloudflare', 'schema.sql'), 'utf8'));
  const make = (sql, bound = []) => ({
    _sql: sql,
    bind: (...a) => make(sql, a),
    first: async () => sqlite.prepare(sql).get(...bound) || null,
    all: async () => ({ success: true, results: sqlite.prepare(sql).all(...bound) }),
    run: async () => {
      const i = sqlite.prepare(sql).run(...bound);
      return { success: true, meta: { changes: i.changes } };
    },
  });
  return {
    sqlite,
    prepare: (sql) => make(sql),
    async batch(stmts) {
      const out = [];
      for (const st of stmts) out.push(/^\s*SELECT/i.test(st._sql) ? await st.all() : await st.run());
      return out;
    },
  };
}

async function run() {
  const db = createMockD1();
  const env = { DB: db, ADMIN_SECRET: 'sekret', USAGE_TZ_OFFSET_MINUTES: String(TZ) };
  const ctx = { waitUntil: (p) => p };
  const call = (p, init = {}) => worker.fetch(new Request(`https://ops.test${p}`, init), env, ctx);

  const now = Date.now();
  const send = (app, user, ts, durationMs) =>
    call('/api/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app,
        anonUserId: user,
        sessionId: `s_${user}_${ts}`,
        events: [{ type: 'page_view', screen: 'landing', durationMs, ts }],
      }),
    });

  // 2 days ago: 2 mobile users (30 min each), 1 web user (1h)
  await send('mobile', 'u1', now - 2 * DAY, 1_800_000);
  await send('mobile', 'u2', now - 2 * DAY, 1_800_000);
  await send('web', 'u3', now - 2 * DAY, 3_600_000);
  // today: u1 on mobile + web (returning), new web user u4, new connections user u5
  await send('mobile', 'u1', now, 600_000);
  await send('web', 'u1', now, 600_000);
  await send('web', 'u4', now, 1_200_000);
  await send('connections', 'u5', now, 900_000);

  assert.equal((await call('/api/dashboard/trends')).status, 401, 'trends must be admin-gated');

  const res = await call('/api/dashboard/trends?days=7', { headers: { Authorization: 'Bearer sekret' } });
  assert.equal(res.status, 200);
  const t = await res.json();
  assert.equal(t.days.length, 7);
  assert.equal(t.tzOffsetMinutes, TZ);
  const today = dayKey(now, TZ);
  const past = dayKey(now - 2 * DAY, TZ);
  const at = (app, day) => t.series[app].find((d) => d.day === day);

  assert.equal(at('mobile', past).users, 2);
  assert.equal(at('mobile', past).hours, 1);
  assert.equal(at('web', past).users, 1);
  assert.equal(at('web', past).hours, 1);
  assert.equal(at('all', past).users, 3);
  assert.equal(at('mobile', today).users, 1);
  assert.equal(at('mobile', today).newUsers, 0, 'u1 is a returning mobile user');
  assert.equal(at('web', today).users, 2);
  assert.equal(at('web', today).newUsers, 2, 'u1 + u4 are new to web');
  assert.equal(at('connections', today).users, 1);
  assert.equal(at('connections', today).newUsers, 1);
  assert.equal(at('connections', today).hours, 0.25);
  assert.equal(at('all', today).users, 3, 'u1 counted once across apps + u4 + u5');
  assert.equal(at('all', today).newUsers, 2, 'u4 and u5 are new overall');
  assert.equal(at('all', dayKey(now - DAY, TZ)).users, 0, 'gaps are zero-filled');

  // Snapshot durability: prune old raw events, run the cron, history survives.
  db.sqlite.prepare('DELETE FROM events WHERE ts < ?').run(now - DAY);
  await worker.scheduled({ cron: '7 * * * *' }, env, ctx);
  const row = db.sqlite
    .prepare(`SELECT users, time_ms FROM daily_usage WHERE day = ? AND app = 'mobile'`)
    .get(past);
  assert.equal(row.users, 2, 'old daily snapshot preserved after raw events pruned');
  assert.equal(row.time_ms, 3_600_000);

  const all = await (await call('/api/dashboard/trends?days=all', { headers: { Authorization: 'Bearer sekret' } })).json();
  assert.equal(all.days[0], past, "'all' window starts at first recorded day");

  console.log('ALL USAGE TREND TESTS PASSED');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
