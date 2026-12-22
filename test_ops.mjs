import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from './server.mjs';

// Minimal valid 1x1 PNG (68 bytes)
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// Minimal valid WAV header + silent sample (46 bytes)
const TINY_WAV_DATA_URL =
  'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQIAAAAAAA==';

function startMockGitHubServer() {
  const requests = [];
  let nextIssueNumber = 101;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {}
      requests.push({ method: req.method, url: req.url, body });

      if (req.method === 'POST' && /\/issues$/.test(req.url)) {
        const num = nextIssueNumber++;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            number: num,
            html_url: `https://github.com/example/repo/issues/${num}`,
          })
        );
        return;
      }
      if (req.method === 'POST' && /\/dispatches$/.test(req.url)) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unknown mock endpoint' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function runTests() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ops-test-'));
  const mockGh = await startMockGitHubServer();

  process.env.GITHUB_API_BASE = mockGh.url;
  process.env.GITHUB_TOKEN = 'test_gh_token_123';
  delete process.env.GEMINI_API_KEY;
  delete process.env.ADMIN_SECRET;

  const app = createAppServer({ dataDir: tempDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    console.log(`Test server booted on ${baseUrl} (dataDir=${tempDir})`);

    // 1. CORS preflight check
    const preflight = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://joeyspinny.github.io',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

    // 2. Dashboard HTML check
    const dashRes = await fetch(`${baseUrl}/dashboard`);
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.match(dashHtml, /SOURCES BIBLE \/\/ OPS COMMAND/);
    assert.match(dashHtml, /66-Book Bible Scroll Heatmap/);

    // 3. Telemetry ingestion across mobile + web users (including sendBeacon text/plain!)
    const now = Date.now();
    const t1 = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: 'mobile',
        anonUserId: 'user_alpha',
        sessionId: 'sess_alpha_1',
        viewport: { w: 393, h: 851 },
        events: [
          { type: 'page_view', screen: 'landing', durationMs: 4200, ts: now - 30000 },
          { type: 'click', screen: 'landing', nx: 0.5, ny: 0.45, label: 'Enter Constellation', ts: now - 29000 },
          { type: 'click', screen: 'landing', nx: 0.51, ny: 0.44, label: 'Enter Constellation', ts: now - 28500 },
          { type: 'scroll_open', screen: 'scroll', bookId: 'genesis', durationMs: 12000, ts: now - 25000 },
          { type: 'verse_open', screen: 'provenance', bookId: 'genesis', chapter: 1, verse: 1, durationMs: 8500, ts: now - 20000 },
          { type: 'codex_open', screen: 'codex', sourceId: 'dead-sea-scrolls', durationMs: 15000, ts: now - 15000 },
          { type: 'journey_step', screen: 'journey', journeyStep: 1, durationMs: 5000, ts: now - 10000 },
          { type: 'journey_step', screen: 'journey', journeyStep: 2, durationMs: 7000, ts: now - 8000 },
        ],
      }),
    });
    assert.equal(t1.status, 200);
    assert.equal((await t1.json()).accepted, 8);

    // Second user (mobile) via text/plain sendBeacon style
    const t2 = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({
        app: 'mobile',
        anonUserId: 'user_beta',
        sessionId: 'sess_beta_1',
        viewport: { w: 412, h: 915 },
        events: [
          { type: 'scroll_open', screen: 'scroll', bookId: 'isaiah', durationMs: 22000, ts: now - 5000 },
          { type: 'click', screen: 'scroll', nx: 0.25, ny: 0.72, bookId: 'isaiah', label: 'Great Isaiah Scroll Callout', ts: now - 4000 },
          { type: 'codex_open', screen: 'codex', sourceId: 'codex-sinaiticus', durationMs: 9000, ts: now - 3000 },
        ],
      }),
    });
    assert.equal(t2.status, 200);
    assert.equal((await t2.json()).accepted, 3);

    // Third user (web)
    const t3 = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: 'web',
        anonUserId: 'user_gamma',
        sessionId: 'sess_gamma_1',
        viewport: { w: 1440, h: 900 },
        events: [
          { type: 'scroll_open', screen: 'scroll', bookId: 'john', durationMs: 18000, ts: now - 2000 },
          { type: 'scroll_open', screen: 'scroll', bookId: 'revelation', durationMs: 6000, ts: now - 1500 },
          { type: 'codex_open', screen: 'codex', sourceId: 'na28', durationMs: 4500, ts: now - 1000 },
        ],
      }),
    });
    assert.equal(t3.status, 200);
    assert.equal((await t3.json()).accepted, 3);

    // 4. Submit Feedback #1: clear NO_BRAINER typo/clipping with PNG + WAV audio
    const fb1Res = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: 'mobile',
        anonUserId: 'user_alpha',
        sessionId: 'sess_alpha_1',
        category: 'UI',
        text: 'Typo in header label and text is clipped on mobile',
        transcript: 'There is a spelling typo and the title is clipped at the top right.',
        screenshotDataUrl: TINY_PNG_DATA_URL,
        audioDataUrl: TINY_WAV_DATA_URL,
        audioMimeType: 'audio/wav',
        context: {
          stage: 'provenance',
          bookId: 'genesis',
          chapter: 1,
          verse: 1,
          sourceId: 'dead-sea-scrolls',
        },
      }),
    });
    assert.equal(fb1Res.status, 201);
    const fb1Json = await fb1Res.json();
    assert.equal(fb1Json.ok, true);
    assert.equal(fb1Json.item.decision, 'NO_BRAINER');
    assert.equal(fb1Json.item.status, 'auto_acted');
    assert.equal(fb1Json.item.githubDispatchSent, true);
    assert.equal(fb1Json.item.githubIssueNumber, 101);
    assert.ok(fb1Json.item.screenshotUrl.startsWith('/uploads/'));
    assert.ok(fb1Json.item.audioUrl.startsWith('/uploads/'));

    // Verify uploaded PNG & WAV audio are served properly (plus Range check)
    const imgGet = await fetch(`${baseUrl}${fb1Json.item.screenshotUrl}`);
    assert.equal(imgGet.status, 200);
    assert.equal(imgGet.headers.get('content-type'), 'image/png');
    assert.ok((await imgGet.arrayBuffer()).byteLength > 20);

    const audGet = await fetch(`${baseUrl}${fb1Json.item.audioUrl}`, {
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(audGet.status, 206);
    assert.equal(audGet.headers.get('content-type'), 'audio/wav');

    // 5. Submit Feedback #2: subjective design change -> NEEDS_OWNER_DECISION
    const fb2Res = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: 'web',
        anonUserId: 'user_gamma',
        sessionId: 'sess_gamma_1',
        category: 'Idea',
        text: 'Maybe we should redesign the color palette and reorganize the navigation layout',
        screenshotDataUrl: TINY_PNG_DATA_URL,
        context: {
          stage: 'landing',
        },
      }),
    });
    assert.equal(fb2Res.status, 201);
    const fb2Json = await fb2Res.json();
    assert.equal(fb2Json.item.decision, 'NEEDS_OWNER_DECISION');
    assert.equal(fb2Json.item.status, 'queued_for_owner');
    assert.equal(fb2Json.item.githubDispatchSent, false);
    assert.equal(fb2Json.item.githubIssueNumber, 102);

    // 6. Submit Feedback #3: another subjective item to test Dismiss
    const fb3Res = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: 'mobile',
        anonUserId: 'user_beta',
        sessionId: 'sess_beta_1',
        category: 'Idea',
        text: 'Add a subscription pricing wall before reading Psalms',
        context: { stage: 'scroll', bookId: 'psalms' },
      }),
    });
    assert.equal(fb3Res.status, 201);
    const fb3Json = await fb3Res.json();
    assert.equal(fb3Json.item.status, 'queued_for_owner');

    // 7. Verify /api/dashboard/stats accuracy
    const statsRes = await fetch(`${baseUrl}/api/dashboard/stats`);
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();

    assert.equal(stats.overview.uniqueUsersAllTime, 3);
    assert.equal(stats.overview.totalSessions, 3);
    assert.equal(stats.overview.appSplit.mobile.users, 2);
    assert.equal(stats.overview.appSplit.web.users, 1);
    assert.equal(stats.overview.feedback.autoActed, 1);
    assert.equal(stats.overview.feedback.pendingOwner, 2);

    assert.equal(stats.booksHeatmap.length, 66);
    const gen = stats.booksHeatmap.find((b) => b.id === 'genesis');
    assert.equal(gen.opens, 2);
    assert.equal(gen.timeSpentMs, 20500);
    assert.equal(gen.uniqueUsers, 1);

    const isa = stats.booksHeatmap.find((b) => b.id === 'isaiah');
    assert.equal(isa.opens, 1);
    assert.equal(isa.clicks, 2); // 1 raw click + 1 scroll_open
    assert.equal(isa.timeSpentMs, 22000);

    const landingArea = stats.areasHeatmap.find((a) => a.screen === 'landing');
    assert.equal(landingArea.clicks, 2);
    assert.equal(landingArea.timeSpentMs, 4200);

    assert.equal(stats.spatialHeatmaps.landing.totalClicks, 2);
    assert.ok(stats.spatialHeatmaps.landing.buckets.length >= 1);
    assert.equal(stats.spatialHeatmaps.landing.buckets[0].topLabel, 'Enter Constellation');

    const dss = stats.topCodices.find((c) => c.id === 'dead-sea-scrolls');
    assert.equal(dss.opens, 1);
    assert.equal(dss.timeSpentMs, 15000);

    assert.equal(stats.journeyFunnel.length, 10);
    assert.equal(stats.journeyFunnel[0].views, 1);
    assert.equal(stats.journeyFunnel[1].timeSpentMs, 7000);

    // 8. Owner Decision: Approve fb2 & Dismiss fb3
    const approveRes = await fetch(`${baseUrl}/api/feedback/${fb2Json.item.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve', note: 'Proceed with subtle gold refinement' }),
    });
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    assert.equal(approveJson.item.status, 'approved');
    assert.equal(approveJson.item.githubDispatchSent, true);

    const dismissRes = await fetch(`${baseUrl}/api/feedback/${fb3Json.item.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dismiss', note: 'SOURCES Bible stays free' }),
    });
    assert.equal(dismissRes.status, 200);
    const dismissJson = await dismissRes.json();
    assert.equal(dismissJson.item.status, 'dismissed');

    // Verify mock GitHub received issues + dispatches
    const issueCalls = mockGh.requests.filter((r) => /\/issues$/.test(r.url));
    const dispatchCalls = mockGh.requests.filter((r) => /\/dispatches$/.test(r.url));
    assert.equal(issueCalls.length, 3);
    assert.equal(dispatchCalls.length, 2);
    assert.equal(dispatchCalls[0].body.event_type, 'feedback-no-brainer');
    assert.equal(dispatchCalls[1].body.event_type, 'feedback-no-brainer');

    // 9. Verify ADMIN_SECRET enforcement
    process.env.ADMIN_SECRET = 'super_secret_ops';
    const unauth = await fetch(`${baseUrl}/api/dashboard/stats`);
    assert.equal(unauth.status, 401);
    const authOk = await fetch(`${baseUrl}/api/dashboard/stats`, {
      headers: { Authorization: 'Bearer super_secret_ops' },
    });
    assert.equal(authOk.status, 200);

    // 10. Pixel-Box Flagging API (/api/box-flags)
    const boxCors = await fetch(`${baseUrl}/api/box-flags/bf_test`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://joeyspinny.github.io', 'Access-Control-Request-Method': 'PATCH' },
    });
    assert.equal(boxCors.status, 204);
    assert.ok(boxCors.headers.get('access-control-allow-methods').includes('PATCH'));

    // Invalid out-of-range box should return 400
    const badBoxRes = await fetch(`${baseUrl}/api/box-flags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manuscriptId: '1qisa-a',
        book: 'isaiah',
        chapter: 53,
        verse: 11,
        wordIndex: 3,
        oldBoxPct: { x: 42.03, y: 61.5, w: 5.35, h: 2.31 },
        proposedBoxPct: { x: 105, y: 61.0, w: 5.5, h: 2.5 },
      }),
    });
    assert.equal(badBoxRes.status, 400);

    // Valid box flag submission (public, no admin auth needed)
    const boxPostRes = await fetch(`${baseUrl}/api/box-flags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manuscriptId: '1qisa-a',
        book: 'isaiah',
        chapter: 53,
        verse: 11,
        wordIndex: 3,
        wordText: 'אוֹר',
        folioImage: '/images/dss/1qisa-a/col_44.jpg',
        oldBoxPct: { x: 42.03, y: 61.5, w: 5.35, h: 2.31 },
        proposedBoxPct: { x: 41.3, y: 60.9, w: 5.8, h: 2.6 },
        affectedCount: 18,
        note: 'Shifted slightly down-right',
        app: 'web',
      }),
    });
    assert.equal(boxPostRes.status, 201);
    const boxPostJson = await boxPostRes.json();
    assert.equal(boxPostJson.ok, true);
    assert.equal(boxPostJson.status, 'pending');
    assert.ok(boxPostJson.id.startsWith('bf_'));

    // GET /api/box-flags requires ADMIN_SECRET when set
    const unauthBoxes = await fetch(`${baseUrl}/api/box-flags?status=pending`);
    assert.equal(unauthBoxes.status, 401);
    const listBoxesRes = await fetch(`${baseUrl}/api/box-flags?status=pending`, {
      headers: { Authorization: 'Bearer super_secret_ops' },
    });
    assert.equal(listBoxesRes.status, 200);
    const listBoxesJson = await listBoxesRes.json();
    assert.equal(listBoxesJson.items.length, 1);
    assert.equal(listBoxesJson.items[0].wordText, 'אוֹר');

    // PATCH /api/box-flags/:id requires ADMIN_SECRET and updates status
    const unauthPatch = await fetch(`${baseUrl}/api/box-flags/${boxPostJson.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'verified' }),
    });
    assert.equal(unauthPatch.status, 401);

    const patchBoxRes = await fetch(`${baseUrl}/api/box-flags/${boxPostJson.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super_secret_ops',
      },
      body: JSON.stringify({ status: 'verified', affectedCount: 22 }),
    });
    assert.equal(patchBoxRes.status, 200);
    const patchBoxJson = await patchBoxRes.json();
    assert.equal(patchBoxJson.item.status, 'verified');
    assert.equal(patchBoxJson.item.affectedCount, 22);

    delete process.env.ADMIN_SECRET;

    // 11. Connections Bible tab: /api/events, stats?app=connections, feedback + ?app=connections, repo routing
    assert.match(dashHtml, /data-app="connections"/);
    const evConnRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: 'connections',
        anonUserId: 'user_conn_1',
        sessionId: 'sess_conn_1',
        viewport: { w: 375, h: 667 },
        events: [
          { type: 'verse_view', screen: 'landing', bookId: 'romans', durationMs: 6000, ts: now - 500 },
          { type: 'click', screen: 'landing', nx: 0.48, ny: 0.52, bookId: 'romans', label: 'word_hop', ts: now - 400 },
        ],
      }),
    });
    assert.equal(evConnRes.status, 200);
    assert.equal((await evConnRes.json()).accepted, 2);

    const connStatsRes = await fetch(`${baseUrl}/api/dashboard/stats?app=connections`);
    assert.equal(connStatsRes.status, 200);
    const connStats = await connStatsRes.json();
    assert.equal(connStats.overview.totalEvents, 2);
    assert.equal(connStats.overview.appSplit.connections.events, 2);
    assert.equal(connStats.booksHeatmap.find((b) => b.id === 'romans')?.opens, 1);

    const connFbRes = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: 'connections-bible',
        anonUserId: 'user_conn_1',
        sessionId: 'sess_conn_1',
        category: 'Idea / UX',
        text: 'Would be cool to add a dark mode toggle for evening reading',
        context: { stage: 'landing', bookId: 'romans', chapter: 8, verse: 32 },
      }),
    });
    assert.equal(connFbRes.status, 201);
    const connFbJson = await connFbRes.json();
    assert.equal(connFbJson.item.app, 'connections');
    assert.equal(connFbJson.item.githubRepo, 'joeyspinny/connections-bible');

    const connFbListRes = await fetch(`${baseUrl}/api/feedback?status=all&app=connections`);
    assert.equal(connFbListRes.status, 200);
    const connFbList = await connFbListRes.json();
    assert.equal(connFbList.items.length, 1);
    assert.equal(connFbList.items[0].app, 'connections');

    // 12. Health endpoint final check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.users, 4);
    assert.equal(health.sessions, 4);
    assert.equal(health.events, 16);
    assert.equal(health.feedbackPending, 1);
    assert.equal(health.feedbackAutoActed, 1);
    assert.equal(health.boxFlagsPending, 0);

    console.log('ALL OPS TESTS PASSED:', JSON.stringify(health));
  } finally {
    await app.waitForPendingTriages();
    await app.close();
    await mockGh.close();
    delete process.env.GITHUB_API_BASE;
    delete process.env.GITHUB_TOKEN;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
