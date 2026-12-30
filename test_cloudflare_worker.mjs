import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import worker from './cloudflare/worker.mjs';
import { ROLLUP_SQL, dayKey } from './usageTrends.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Minimal in-memory Cloudflare D1 adapter backed by Node 22's native SQLite
 * so we execute cloudflare/schema.sql and cloudflare/worker.mjs verbatim.
 */
function createMockD1() {
  const sqlite = new DatabaseSync(':memory:');
  const schemaSql = fs.readFileSync(path.join(__dirname, 'cloudflare', 'schema.sql'), 'utf8');
  sqlite.exec(schemaSql);

  function makePrepared(sql, bound = []) {
    return {
      bind(...args) {
        return makePrepared(sql, args);
      },
      async first(colName) {
        const row = sqlite.prepare(sql).get(...bound);
        if (!row) return null;
        if (colName) return row[colName];
        return row;
      },
      async all() {
        const results = sqlite.prepare(sql).all(...bound);
        return { success: true, results };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...bound);
        return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
      },
      _sql: sql,
      _bound: bound,
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return makePrepared(sql);
    },
    async batch(stmts) {
      sqlite.exec('BEGIN IMMEDIATE');
      const out = [];
      try {
        for (const st of stmts) {
          const isSelect = /^\s*SELECT\b/i.test(st._sql);
          if (isSelect) {
            out.push(await st.all());
          } else {
            out.push(await st.run());
          }
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

async function runTests() {
  const db = createMockD1();
  const baseUrl = 'https://sources-bible-ops.test.workers.dev';
  const env = {
    DB: db,
    ALLOWED_ORIGINS: '*',
    ADMIN_SECRET: 'super-secret-owner-key',
    GEMINI_API_KEY: 'test-gemini-key',
    GEMINI_MODEL: 'gemini-2.5-flash',
    GITHUB_TOKEN: 'test-github-token',
    GITHUB_REPO_MOBILE: 'joeyspinny/SOURCES-Bible-Mobile',
    GITHUB_REPO_WEB: 'joeyspinny/SOURCES-Bible-Web',
    GITHUB_REPO_CONNECTIONS: 'joeyspinny/connections-bible',
    RESEND_API_KEY: 're_test_key_123',
    OWNER_EMAIL: 'owner@example.com',
    EMAIL_FROM: 'SOURCES Bible Ops <onboarding@resend.dev>',
  };

  const sentEmails = [];
  const sentWebhookEmails = [];
  const githubCalls = [];
  const geminiCalls = [];
  let nextGeminiDecision = 'NEEDS_OWNER_DECISION';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const bodyText = init.body ? String(init.body) : '';
    let parsedBody = null;
    if (bodyText) {
      try {
        parsedBody = JSON.parse(bodyText);
      } catch {
        parsedBody = null;
      }
    }

    if (url.includes('script.google.com/macros/')) {
      if (parsedBody?.secret !== 'test-mail-webhook-secret') {
        return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      sentWebhookEmails.push({ url, body: parsedBody });
      return new Response(JSON.stringify({ ok: true, sent: true, remainingQuota: 99 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(bodyText);
      const code = form.get('code');
      if (code === 'bad_code') {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          access_token: `g_access_${code || '1'}`,
          token_type: 'Bearer',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('www.googleapis.com/oauth2/v3/userinfo')) {
      return new Response(
        JSON.stringify({
          sub: 'google_sub_1001',
          email: 'miriam@example.com',
          name: 'Miriam S.',
          picture: 'https://example.com/miriam.png',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('github.com/login/oauth/access_token')) {
      return new Response(
        JSON.stringify({
          access_token: `gh_access_${parsedBody?.code || '1'}`,
          token_type: 'bearer',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://api.github.com/user') {
      return new Response(
        JSON.stringify({
          id: 778899,
          login: 'david-scribe',
          name: 'David Scribe',
          avatar_url: 'https://avatars.githubusercontent.com/u/778899',
          email: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === 'https://api.github.com/user/emails') {
      return new Response(
        JSON.stringify([
          { email: 'secondary@example.com', primary: false, verified: true },
          { email: 'david@example.com', primary: true, verified: true },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('generativelanguage.googleapis.com')) {
      geminiCalls.push({ url, body: parsedBody });
      const verdict =
        nextGeminiDecision === 'BBOX_VERIFY'
          ? {
              verified: true,
              confidence: 0.96,
              reason: 'Solid gold box cleanly encloses the ancient ink letters.',
            }
          : nextGeminiDecision === 'HALLUCINATED_WEB'
            ? {
                decision: 'NO_BRAINER',
                confidence: 0.93,
                title: 'Fix typo in Profile Next Steps checklist',
                summary: 'Typo in Next Steps milestone label.',
                transcript: '',
                reasoning: 'Unambiguous label typo fix in profile drawer.',
                riskLevel: 'low',
                suggestedFiles: [
                  'src/components/FakeHallucinatedModal.tsx',
                  'src/components/CosmicBibleScene.tsx',
                  'src/components/EngagementProfileDrawer.tsx',
                ],
                actionPlan: 'Fix label typo in EngagementProfileDrawer.tsx.',
              }
            : nextGeminiDecision === 'HALLUCINATED_ALL_FAKE'
              ? {
                  decision: 'NO_BRAINER',
                  confidence: 0.92,
                  title: 'Fix broken label in Web scroll reader',
                  summary: 'Broken label in VerseScrollFlowInspector.',
                  transcript: '',
                  reasoning: 'Clear UI label defect.',
                  riskLevel: 'low',
                  suggestedFiles: [
                    'src/components/DoesNotExist.tsx',
                    'src/components/FloatingScrollReader.tsx',
                  ],
                  actionPlan: 'Update scroll inspector label.',
                }
              : nextGeminiDecision === 'NO_BRAINER'
            ? {
                decision: 'NO_BRAINER',
                confidence: 0.94,
                title: 'Fix typo on Isaiah 53 header',
                summary: 'Misspelled scroll subtitle on Isaiah 53.',
                transcript: 'There is a typo in the Isaiah header',
                reasoning: 'Unambiguous spelling fix with zero behavioral risk.',
                riskLevel: 'low',
                suggestedFiles: ['src/components/FloatingScrollReader.tsx'],
                actionPlan: 'Correct spelling in FloatingScrollReader.tsx and rebuild.',
              }
            : {
                decision: 'NEEDS_OWNER_DECISION',
                confidence: 0.88,
                title: 'Consider parchment palette tweak',
                summary: 'User suggests making the scroll background warmer gold.',
                transcript: 'Maybe make the scroll background a bit warmer gold',
                reasoning: 'Subjective visual design preference requiring owner sign-off.',
                riskLevel: 'medium',
                suggestedFiles: ['src/styles/scrollReader.css'],
                actionPlan: 'Review screenshot and decide whether to adjust CSS palette.',
              };
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('api.github.com')) {
      githubCalls.push({ method: init.method || 'POST', url, body: parsedBody });
      if (url.includes('mock-ratelimit.api.github.com')) {
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/pulls')) {
        if (url.includes('SOURCES-Bible-Web')) {
          return new Response(
            JSON.stringify([
              {
                number: 15,
                title: 'perf: add client TTL cache, request dedup, and bounded polling for ops API',
                body: 'Live PR #15 summary from GitHub.',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Web/pull/15',
                merged_at: '2026-12-19T01:43:43Z',
                merge_commit_sha: '04366c1abcdef123456',
              },
              {
                number: 14,
                title: 'Closed unmerged draft PR',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Web/pull/14',
                merged_at: null,
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('SOURCES-Bible-Mobile')) {
          return new Response(
            JSON.stringify([
              {
                number: 21,
                title: 'perf: add client TTL cache, request dedup, and write invalidation for ops API',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Mobile/pull/21',
                merged_at: '2026-12-19T01:43:46Z',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('SOURCES-Bible-Ops')) {
          return new Response(
            JSON.stringify([
              {
                number: 7,
                title: 'feat: Connections Bible saved trails & shareable trail links (/api/cb/trails/*)',
                body: 'Adds saved trails for connections-bible.pages.dev.',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Ops/pull/7',
                merged_at: '2026-12-27T18:00:00Z',
              },
              {
                number: 6,
                title: 'feat: Connections Bible magic-link auth, profile sync & shareable lists (/api/cb/*)',
                body: 'Connections Bible auth endpoints.',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Ops/pull/6',
                merged_at: '2026-12-27T17:00:00Z',
              },
              {
                number: 4,
                title: 'feat: Connections Bible ops tab, token routing, triage map, dispatch payload & branded emails',
                body: 'Adds Connections Bible routing.',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Ops/pull/4',
                merged_at: '2026-12-26T22:00:00Z',
              },
              {
                number: 3,
                title: 'perf: eliminate remaining D1 scans in getHealthStats and getUsageTrends',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Ops/pull/3',
                merged_at: '2026-12-19T06:08:27Z',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/commits')) {
        if (url.includes('SOURCES-Bible-Web')) {
          return new Response(
            JSON.stringify([
              {
                sha: '8ba40a611223344556677889900aabbccddeeff0',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/8ba40a6',
                commit: {
                  message:
                    'Fix English/Spanish language persistence & Brave browser intro toggle\n\nEnsure English defaults cleanly and Brave browser toggle stays visible.',
                  author: { date: '2026-12-26T16:10:00Z' },
                },
              },
              {
                sha: 'deadbeef00001111222233334444555566667777',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/deadbee',
                parents: [{ sha: '111' }, { sha: '222' }],
                commit: {
                  message: 'Merge pull request #15 from joeyspinny/perf-cache',
                  author: { date: '2026-12-19T01:43:44Z' },
                },
              },
              {
                sha: '04366c1abcdef1234567890abcdef12345678901',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/04366c1',
                commit: {
                  message: 'perf: add client-side ops cache, request deduplication (#15)',
                  author: { date: '2026-12-19T01:43:42Z' },
                },
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('SOURCES-Bible-Ops')) {
          return new Response(
            JSON.stringify([
              {
                sha: 'cb11111222233334444555566667777888899990',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Ops/commit/cb11111',
                commit: {
                  message: 'fix: trim trail slug edge case (#7)',
                  author: { date: '2026-12-27T18:00:01Z' },
                },
              },
              {
                sha: 'cb22222333344445555666677778888999900001',
                html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Ops/commit/cb22222',
                commit: {
                  message: 'feat: Connections Bible Halo Snippets sync in /api/cb/state',
                  author: { date: '2026-12-27T18:05:00Z' },
                },
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/issues')) {
        return new Response(
          JSON.stringify({
            number: 42,
            html_url: 'https://github.com/joeyspinny/SOURCES-Bible-Mobile/issues/42',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (/\/issues\/\d+\/labels$/.test(url)) {
        return new Response(
          JSON.stringify((parsedBody?.labels || []).map((name) => ({ name }))),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (/\/issues\/\d+\/comments$/.test(url)) {
        return new Response(JSON.stringify({ id: 9001 }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (/\/issues\/\d+$/.test(url) && (init.method || 'GET').toUpperCase() === 'PATCH') {
        return new Response(JSON.stringify({ number: 42, state: 'closed' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/dispatches')) {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/contents/')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (url.includes('api.resend.com/emails')) {
      sentEmails.push({ url, auth: init.headers?.Authorization, body: parsedBody });
      return new Response(JSON.stringify({ id: `email_${sentEmails.length}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return originalFetch(input, init);
  };

  const waitUntilPromises = [];
  const ctx = {
    waitUntil(p) {
      waitUntilPromises.push(p);
    },
  };

  async function call(pathname, { method = 'GET', headers = {}, body = undefined } = {}) {
    const req = new Request(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    return worker.fetch(req, env, ctx);
  }

  try {
    // 1. Health & Dashboard
    const healthRes = await call('/health');
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.runtime, 'cloudflare-workers-d1');
    assert.equal(health.geminiConfigured, true);
    assert.equal(health.githubConfigured, true);
    assert.equal(health.emailConfigured, true);

    const dashRes = await call('/dashboard');
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.ok(dashHtml.includes('SOURCES'), 'dashboard HTML should render');
    assert.ok(dashHtml.includes('Email: Active'), 'dashboard HTML should include email status indicator');

    // 2. Telemetry & Admin Auth
    const telRes = await call('/api/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'TestPhone/1.0' },
      body: {
        app: 'mobile',
        anonUserId: 'u_cf_1',
        sessionId: 's_cf_1',
        viewport: { w: 390, h: 844 },
        events: [
          { type: 'scroll_open', screen: 'scroll', bookId: 'isaiah', chapter: 53, durationMs: 12000 },
          { type: 'click', screen: 'scroll', bookId: 'isaiah', nx: 0.45, ny: 0.62, label: 'verse-11' },
          { type: 'codex_open', screen: 'codex', sourceId: 'dead-sea-scrolls', durationMs: 5000 },
          { type: 'journey_step', screen: 'journey', journeyStep: 3, durationMs: 3000 },
        ],
      },
    });
    assert.equal(telRes.status, 200);
    const telJson = await telRes.json();
    assert.equal(telJson.accepted, 4);

    // Unauthenticated stats should fail 401
    const unauthStats = await call('/api/dashboard/stats');
    assert.equal(unauthStats.status, 401);

    // Authenticated stats should return full heatmap data
    const statsRes = await call('/api/dashboard/stats?app=mobile&range=24h', {
      headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
    });
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.equal(stats.overview.uniqueUsersAllTime, 1);
    assert.equal(stats.overview.totalClicks, 1);
    const isaiah = stats.booksHeatmap.find((b) => b.id === 'isaiah');
    assert.ok(isaiah && isaiah.opens === 1 && isaiah.rawClicks === 1 && isaiah.timeSpentMs === 12000);
    assert.equal(stats.spatialHeatmaps.scroll.totalClicks, 1);

    // 3. Feedback with >600 KB base64 screenshot (multi-chunk D1 storage!) + voice clip
    // Build a 450 KB binary buffer so base64 length is 600,000 chars (> MEDIA_B64_CHUNK_CHARS = 560,000 -> 2 chunks!)
    const bigPngBytes = new Uint8Array(450_000);
    for (let i = 0; i < bigPngBytes.length; i++) bigPngBytes[i] = i % 251;
    const bigPngB64 = Buffer.from(bigPngBytes).toString('base64');
    const audioBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const audioB64 = Buffer.from(audioBytes).toString('base64');

    nextGeminiDecision = 'NEEDS_OWNER_DECISION';
    const fbRes = await call('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        app: 'mobile',
        anonUserId: 'u_cf_1',
        sessionId: 's_cf_1',
        category: 'Design',
        text: 'Maybe make the scroll background warmer gold',
        screenshotDataUrl: `data:image/png;base64,${bigPngB64}`,
        audioDataUrl: `data:audio/webm;base64,${audioB64}`,
        audioMimeType: 'audio/webm',
        context: { stage: 'scroll', bookId: 'isaiah', chapter: 53, verse: 11 },
      },
    });
    assert.equal(fbRes.status, 201);
    const fbJson = await fbRes.json();
    await Promise.allSettled(waitUntilPromises);

    assert.equal(fbJson.ok, true);
    assert.equal(fbJson.triaged, true);
    assert.equal(fbJson.item.status, 'queued_for_owner');
    assert.equal(fbJson.item.decision, 'NEEDS_OWNER_DECISION');
    assert.ok(fbJson.item.screenshotUrl.startsWith('/uploads/'));
    assert.ok(fbJson.item.audioUrl.startsWith('/uploads/'));

    // Verify chunk count in D1 is 2 for the large screenshot
    const metaRow = db.sqlite
      .prepare(`SELECT chunk_count, byte_length FROM media_files WHERE filename = ?`)
      .get(fbJson.item.screenshotUrl.replace('/uploads/', ''));
    assert.equal(metaRow.chunk_count, 2);
    assert.equal(metaRow.byte_length, 450_000);

    // Verify GET /uploads/:file reassembles exact bytes
    const imgRes = await call(fbJson.item.screenshotUrl);
    assert.equal(imgRes.status, 200);
    const fetchedImgBytes = new Uint8Array(await imgRes.arrayBuffer());
    assert.equal(fetchedImgBytes.length, bigPngBytes.length);
    assert.equal(fetchedImgBytes[0], bigPngBytes[0]);
    assert.equal(fetchedImgBytes[449_999], bigPngBytes[449_999]);

    // Verify HTTP Range request on audio upload
    const rangeRes = await call(fbJson.item.audioUrl, { headers: { Range: 'bytes=0-3' } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 0-3/16');
    const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
    assert.deepEqual(Array.from(rangeBytes), [0x1a, 0x45, 0xdf, 0xa3]);

    // Verify Gemini received screenshot + audio inlineData
    assert.equal(geminiCalls.length, 1);
    assert.equal(geminiCalls[0].body.contents[0].parts.length, 3);

    // Verify Resend email alert was sent with screenshot attachment & 1-click approve link
    assert.equal(sentEmails.length, 1);
    const email1 = sentEmails[0];
    assert.equal(email1.auth, 'Bearer re_test_key_123');
    assert.deepEqual(email1.body.to, ['owner@example.com']);
    assert.ok(email1.body.subject.startsWith('[NEEDS DECISION]'));
    assert.equal(email1.body.attachments.length, 1);
    assert.equal(email1.body.attachments[0].content.length, bigPngB64.length);
    assert.ok(email1.body.html.includes('Approve &amp; Act'));
    assert.ok(email1.body.html.includes('Dismiss'));

    // Extract signed approve URL from plain text email body
    const approveMatch = email1.body.text.match(/Approve & Act: (https:\/\/\S+)/);
    assert.ok(approveMatch, 'email text should contain signed Approve & Act link');
    const approvePath = approveMatch[1].replace(baseUrl, '');

    // Tampered signature must fail 403
    const badRes = await call(`${approvePath.slice(0, -4)}0000`);
    assert.equal(badRes.status, 403);

    // Valid signed link approves & dispatches to GitHub
    const githubCountBefore = githubCalls.length;
    const okApproveRes = await call(approvePath);
    assert.equal(okApproveRes.status, 200);
    const okApproveHtml = await okApproveRes.text();
    assert.ok(okApproveHtml.includes('Approved &amp; Dispatched'));
    assert.ok(githubCalls.length > githubCountBefore, 'email approval should trigger GitHub dispatch');

    // Verify DB status updated to approved
    const fbListRes = await call('/api/feedback?status=approved', {
      headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
    });
    const fbList = await fbListRes.json();
    assert.equal(fbList.items.length, 1);
    assert.equal(fbList.items[0].id, fbJson.item.id);
    assert.equal(fbList.items[0].ownerNote, 'Approved via email');

    // 4. NO_BRAINER auto-act feedback + email alert
    nextGeminiDecision = 'NO_BRAINER';
    const nbRes = await call('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        app: 'mobile',
        anonUserId: 'u_cf_2',
        sessionId: 's_cf_2',
        category: 'Bug',
        text: 'There is a typo in the Isaiah 53 header',
        context: { stage: 'scroll', bookId: 'isaiah', chapter: 53 },
      },
    });
    assert.equal(nbRes.status, 201);
    const nbJson = await nbRes.json();
    await Promise.allSettled(waitUntilPromises);

    assert.equal(nbJson.item.status, 'auto_acted');
    assert.equal(nbJson.item.githubDispatchSent, true);
    assert.equal(sentEmails.length, 2);
    assert.ok(sentEmails[1].body.subject.startsWith('[AUTO-ACTED · NO-BRAINER]'));
    assert.ok(!sentEmails[1].body.html.includes('Approve &amp; Act'), 'auto-acted email omits approve button');

    // 5. Resolve item via POST /api/feedback/:id/resolve -> updates status to 'resolved', closes GH issue, sends Fixed & Live email
    const unauthResolve = await call(`/api/feedback/${nbJson.item.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { resolutionNote: 'Unauthorized attempt' },
    });
    assert.equal(unauthResolve.status, 401);

    const resolveRes = await call(`/api/feedback/${nbJson.item.id}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.ADMIN_SECRET}`,
      },
      body: {
        resolutionNote: 'Fixed Isaiah 53 header typo in FloatingScrollReader.tsx and rebuilt bundle.',
        liveUrl: 'https://joeyspinny.github.io/SOURCES-Bible-Mobile/',
        commitSha: 'abc1234',
      },
    });
    assert.equal(resolveRes.status, 200);
    const resolveJson = await resolveRes.json();
    assert.equal(resolveJson.ok, true);
    assert.equal(resolveJson.item.status, 'resolved');
    assert.equal(
      resolveJson.item.ownerNote,
      'Fixed Isaiah 53 header typo in FloatingScrollReader.tsx and rebuilt bundle.'
    );
    assert.equal(resolveJson.emailAlert.ok, true);

    assert.equal(sentEmails.length, 3);
    const fixedEmail = sentEmails[2];
    assert.ok(fixedEmail.body.subject.startsWith('[FIXED & LIVE!]'));
    assert.ok(fixedEmail.body.html.includes('FIXED &amp; LIVE!'));
    assert.ok(fixedEmail.body.html.includes('Fixed Isaiah 53 header typo in FloatingScrollReader.tsx'));
    assert.ok(fixedEmail.body.html.includes('https://joeyspinny.github.io/SOURCES-Bible-Mobile/'));
    assert.ok(fixedEmail.body.html.includes('abc1234'));
    assert.ok(fixedEmail.body.text.includes('FIXED & LIVE!'));

    const patchCloseCall = githubCalls.find(
      (c) => c.method === 'PATCH' && /\/issues\/42$/.test(c.url)
    );
    assert.ok(patchCloseCall, 'resolve should close linked GitHub issue when token is configured');
    assert.equal(patchCloseCall.body.state, 'closed');

    // Verify listFeedback(status=resolved) and getDashboardStats overview.feedback.resolved
    const resolvedListRes = await call('/api/feedback?status=resolved', {
      headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
    });
    assert.equal(resolvedListRes.status, 200);
    const resolvedList = await resolvedListRes.json();
    assert.equal(resolvedList.items.length, 1);
    assert.equal(resolvedList.items[0].id, nbJson.item.id);

    const finalStatsRes = await call('/api/dashboard/stats', {
      headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
    });
    const finalStats = await finalStatsRes.json();
    assert.equal(finalStats.overview.feedback.resolved, 1);
    assert.ok(dashHtml.includes('data-status="resolved"'), 'dashboard HTML should include Resolved filter pill');

    // 6. Pixel-Box Flagging API in Cloudflare Worker + D1
    const boxBadRes = await call('/api/box-flags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        manuscriptId: '1qisa-a',
        book: 'isaiah',
        chapter: 53,
        verse: 11,
        wordIndex: 3,
        oldBoxPct: { x: 42.03, y: 61.5, w: 5.35, h: 2.31 },
        proposedBoxPct: { x: 98, y: 61.5, w: 5.0, h: 2.31 },
      },
    });
    assert.equal(boxBadRes.status, 400);

    const boxPostRes = await call('/api/box-flags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        manuscriptId: '1qisa-a',
        book: 'isaiah',
        chapter: 53,
        verse: 11,
        wordIndex: 3,
        wordText: 'אוֹר',
        folioImage: '/images/dss/1qisa-a/col_44.jpg',
        oldBoxPct: { x: 42.03, y: 61.5, w: 5.35, h: 2.31 },
        proposedBoxPct: { x: 41.3, y: 60.9, w: 5.8, h: 2.6 },
        affectedCount: 16,
        note: 'Box shifted down-right',
        app: 'web',
      },
    });
    assert.equal(boxPostRes.status, 201);
    const boxPostJson = await boxPostRes.json();
    assert.equal(boxPostJson.ok, true);
    assert.equal(boxPostJson.status, 'pending');

    const unauthBoxGet = await call('/api/box-flags?status=pending');
    assert.equal(unauthBoxGet.status, 401);

    const boxGetRes = await call('/api/box-flags?status=pending', {
      headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
    });
    assert.equal(boxGetRes.status, 200);
    const boxGetJson = await boxGetRes.json();
    assert.equal(boxGetJson.items.length, 1);
    assert.equal(boxGetJson.items[0].id, boxPostJson.id);

    const boxPatchRes = await call(`/api/box-flags/${boxPostJson.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.ADMIN_SECRET}`,
      },
      body: { status: 'applied', affectedCount: 24 },
    });
    assert.equal(boxPatchRes.status, 200);
    const boxPatchJson = await boxPatchRes.json();
    assert.equal(boxPatchJson.item.status, 'applied');
    assert.equal(boxPatchJson.item.affectedCount, 24);

    // 7. Interactive Bounding-Box Fix API (/api/bbox-fix + /api/bbox-fix/:id)
    const bboxBadRes = await call('/api/bbox-fix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {},
    });
    assert.equal(bboxBadRes.status, 400);

    const bboxPostRes = await call('/api/bbox-fix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        bookId: '1-timothy',
        bookName: '1 Timothy',
        chapter: 3,
        verse: 16,
        manuscriptId: 'codex-sinaiticus',
        manuscriptName: 'Codex Sinaiticus',
        folio: 'folio_294v.jpg',
        column: 1,
        wordIdx: 0,
        ancientLetters: 'ΟΣ',
        originalWord: 'ὅς',
        gloss: 'who',
        oldBoxPct: { x: 75, y: 21.94, w: 1.8, h: 1.13 },
        newBoxPct: { x: 74.5, y: 21.5, w: 2.1, h: 1.3 },
        oldBoxPx: { x: 750, y: 219, w: 18, h: 11 },
        newBoxPx: { x: 745, y: 215, w: 21, h: 13 },
      },
    });
    assert.equal(bboxPostRes.status, 202);
    const bboxPostJson = await bboxPostRes.json();
    assert.equal(bboxPostJson.ok, true);
    assert.ok(bboxPostJson.item.id.startsWith('bbox_'));

    const bboxGetRes = await call(`/api/bbox-fix/${bboxPostJson.item.id}`);
    assert.equal(bboxGetRes.status, 200);
    const bboxGetJson = await bboxGetRes.json();
    assert.equal(bboxGetJson.ok, true);
    assert.equal(bboxGetJson.item.id, bboxPostJson.item.id);

    // 8. Daily Run Variation Votes (/api/game-votes + Resend email)
    const voteCorsRes = await call('/api/game-votes', { method: 'OPTIONS' });
    assert.equal(voteCorsRes.status, 204);
    assert.equal(voteCorsRes.headers.get('Access-Control-Allow-Origin'), '*');

    const voteBadRes = await call('/api/game-votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { choice: 'invalid-mode' },
    });
    assert.equal(voteBadRes.status, 400);

    const emailsBeforeDryRun = sentEmails.length;
    const voteDryRes = await call('/api/game-votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { choice: 'hybrid-journey', dryRun: true },
    });
    assert.equal(voteDryRes.status, 200);
    const voteDryJson = await voteDryRes.json();
    assert.equal(voteDryJson.ok, true);
    assert.equal(voteDryJson.dryRun, true);
    assert.equal(voteDryJson.emailConfigured, true);
    assert.equal(sentEmails.length, emailsBeforeDryRun, 'dryRun must not send email');

    const voteEmptyGet = await call('/api/game-votes');
    assert.equal(voteEmptyGet.status, 200);
    const voteEmptyJson = await voteEmptyGet.json();
    assert.equal(voteEmptyJson.total, 0);

    const vote1Res = await call('/api/game-votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'QA-Browser/1.0' },
      body: {
        voterUid: 'tester_joey',
        voterName: 'Joey',
        choice: 'hybrid-journey',
        comment: 'Scroll flight into 2-word graft felt awesome!',
        modesCompleted: ['scroll-seek', 'hybrid-journey', 'community-witness'],
        metrics: {
          'scroll-seek': { score: 820, timeSec: 44 },
          'hybrid-journey': { score: 940, timeSec: 38 },
          'community-witness': { consensusPoints: 250, timeSec: 41 },
        },
        pageUrl: 'https://joeyspinny.github.io/SOURCES-Bible-Mobile/',
      },
    });
    assert.equal(vote1Res.status, 200);
    const vote1Json = await vote1Res.json();
    assert.equal(vote1Json.ok, true);
    assert.equal(vote1Json.choice, 'hybrid-journey');
    assert.equal(vote1Json.total, 1);
    assert.equal(vote1Json.counts['hybrid-journey'], 1);
    assert.equal(vote1Json.emailSent, true);
    assert.equal(sentEmails.length, emailsBeforeDryRun + 1);

    const voteEmail = sentEmails[sentEmails.length - 1];
    assert.equal(
      voteEmail.body.subject,
      '[SOURCES Bible Vote] 2. Hybrid Journey — Joey (Total: 1)'
    );
    assert.deepEqual(voteEmail.body.to, ['owner@example.com']);
    assert.ok(voteEmail.body.html.includes('2. Hybrid Journey'));
    assert.ok(voteEmail.body.html.includes('Scroll flight into 2-word graft felt awesome!'));
    assert.ok(voteEmail.body.text.includes('Total Votes: 1'));

    // Same voter_uid updates existing vote rather than inflating count, and still emails
    const vote1UpdateRes = await call('/api/game-votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        voterUid: 'tester_joey',
        voterName: 'Joey',
        choice: 'community-witness',
        comment: 'Actually Community Witness is my favorite!',
      },
    });
    assert.equal(vote1UpdateRes.status, 200);
    const vote1UpdateJson = await vote1UpdateRes.json();
    assert.equal(vote1UpdateJson.updated, true);
    assert.equal(vote1UpdateJson.voteId, vote1Json.voteId);
    assert.equal(vote1UpdateJson.total, 1);
    assert.equal(vote1UpdateJson.counts['hybrid-journey'], 0);
    assert.equal(vote1UpdateJson.counts['community-witness'], 1);
    assert.equal(vote1UpdateJson.emailSent, true);

    // Different voter adds a second vote
    const vote2Res = await call('/api/game-votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        voterUid: 'tester_sarah',
        voterName: 'Sarah',
        choice: 'scroll-seek',
      },
    });
    assert.equal(vote2Res.status, 200);
    const vote2Json = await vote2Res.json();
    assert.equal(vote2Json.total, 2);
    assert.equal(vote2Json.counts['scroll-seek'], 1);
    assert.equal(vote2Json.counts['community-witness'], 1);

    const voteGetRes = await call('/api/game-votes');
    assert.equal(voteGetRes.status, 200);
    assert.equal(voteGetRes.headers.get('Access-Control-Allow-Origin'), '*');
    const voteGetJson = await voteGetRes.json();
    assert.equal(voteGetJson.ok, true);
    assert.equal(voteGetJson.total, 2);
    assert.equal(voteGetJson.recent.length, 2);

    // 9. Community Witness Consensus (/api/witness-consensus)
    const witnessCorsRes = await call('/api/witness-consensus', { method: 'OPTIONS' });
    assert.equal(witnessCorsRes.status, 204);
    assert.equal(witnessCorsRes.headers.get('Access-Control-Allow-Origin'), '*');

    const witnessSeedGetRes = await call('/api/witness-consensus?itemId=witness-4q7-raqia');
    assert.equal(witnessSeedGetRes.status, 200);
    const witnessSeedGetJson = await witnessSeedGetRes.json();
    assert.equal(witnessSeedGetJson.ok, true);
    assert.equal(witnessSeedGetJson.itemId, 'witness-4q7-raqia');
    assert.equal(witnessSeedGetJson.totalWitnesses, 2);
    assert.equal(witnessSeedGetJson.priorBoxes.length, 2);

    const witnessMatchRes = await call('/api/witness-consensus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        itemId: 'witness-4q7-raqia',
        voterUid: 'player_1',
        status: 'placed',
        box: { x: 42.8, y: 44.2, w: 13.8, h: 6.9 },
      },
    });
    assert.equal(witnessMatchRes.status, 200);
    const witnessMatchJson = await witnessMatchRes.json();
    assert.equal(witnessMatchJson.ok, true);
    assert.equal(witnessMatchJson.consensusReached, true);
    assert.equal(witnessMatchJson.agreedCount, 3);
    assert.equal(witnessMatchJson.totalWitnesses, 3);
    assert.equal(witnessMatchJson.consensusPoints, 150);
    assert.equal(witnessMatchJson.priorBoxes.length, 2);

    // Unseeded custom item tests pure multi-player IoU agreement
    const wCustom1 = await call('/api/witness-consensus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        itemId: 'witness-custom-1',
        voterUid: 'p1',
        status: 'placed',
        box: { x: 20, y: 30, w: 12, h: 6 },
      },
    });
    const wCustom1Json = await wCustom1.json();
    assert.equal(wCustom1Json.consensusReached, false);
    assert.equal(wCustom1Json.agreedCount, 1);
    assert.equal(wCustom1Json.totalWitnesses, 1);

    const wCustom2 = await call('/api/witness-consensus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        itemId: 'witness-custom-1',
        voterUid: 'p2',
        status: 'placed',
        box: { x: 21, y: 30.5, w: 12, h: 6 },
      },
    });
    const wCustom2Json = await wCustom2.json();
    assert.equal(wCustom2Json.consensusReached, true);
    assert.equal(wCustom2Json.agreedCount, 2);
    assert.equal(wCustom2Json.totalWitnesses, 2);
    assert.equal(wCustom2Json.consensusPoints, 100);

    const wCustom3Far = await call('/api/witness-consensus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        itemId: 'witness-custom-1',
        voterUid: 'p3',
        status: 'placed',
        box: { x: 75, y: 80, w: 10, h: 5 },
      },
    });
    const wCustom3FarJson = await wCustom3Far.json();
    assert.equal(wCustom3FarJson.consensusReached, false);
    assert.equal(wCustom3FarJson.agreedCount, 1);
    assert.equal(wCustom3FarJson.totalWitnesses, 3);

    // 10. Unified Manuscript Word-Box Validation Pool & Consensus (/api/validations/*)
    const valCorsRes = await call('/api/validations/vote', { method: 'OPTIONS' });
    assert.equal(valCorsRes.status, 204);
    assert.ok(
      (valCorsRes.headers.get('Access-Control-Allow-Headers') || '').includes('X-Superuser-Key'),
      'CORS must allow X-Superuser-Key header'
    );

    const sampleValidated = [];
    const manuscriptsList = [
      { id: '1qisa-a', name: 'Great Isaiah Scroll', lang: 'Hebrew', img: '/images/dss/1qisa-a/col_44.jpg', book: 'isaiah', ch: 53 },
      { id: 'codex-vaticanus', name: 'Codex Vaticanus', lang: 'Greek', img: '/images/vaticanus/p_1349.jpg', book: 'john', ch: 1 },
      { id: 'leningrad-codex', name: 'Leningrad Codex', lang: 'Hebrew', img: '/images/leningrad/folio_001v.jpg', book: 'genesis', ch: 1 },
      { id: 'codex-sinaiticus', name: 'Codex Sinaiticus', lang: 'Greek', img: '/images/sinaiticus/folio_248r.jpg', book: 'john', ch: 3 },
    ];
    for (let i = 0; i < 8; i += 1) {
      const m = manuscriptsList[i % 4];
      sampleValidated.push({
        wordKey: `${m.id}:${m.book}:${m.ch}:${i + 1}:0`,
        manuscriptId: m.id,
        manuscriptName: m.name,
        language: m.lang,
        imagePath: m.img,
        bookId: m.book,
        chapter: m.ch,
        verse: i + 1,
        wordIdx: 0,
        origWord: `word_${i}`,
        gloss: `gloss_${i}`,
        fullVerseEn: `Full verse ${i}`,
        aiBoxPct: { x: 10 + i, y: 20 + i, w: 6, h: 2.5 },
        status: 'validated',
        validatedBy: i % 2 === 0 ? 'super_user' : 'community_consensus',
      });
    }
    const sampleUnvalidated = [];
    for (let i = 0; i < 12; i += 1) {
      const m = manuscriptsList[i % 4];
      sampleUnvalidated.push({
        wordKey: `${m.id}:${m.book}:${m.ch}:${50 + i}:1`,
        manuscriptId: m.id,
        manuscriptName: m.name,
        language: m.lang,
        imagePath: m.img,
        bookId: m.book,
        chapter: m.ch,
        verse: 50 + i,
        wordIdx: 1,
        origWord: `ai_word_${i}`,
        gloss: `ai_gloss_${i}`,
        fullVerseEn: `AI verse ${i}`,
        aiBoxPct: { x: 25 + (i % 5), y: 35 + i, w: 7, h: 2.4 },
        status: 'unvalidated',
      });
    }

    // Attempting to seed status='validated' with initial_verified_seed must downgrade to unvalidated
    const rejectedAiSeedItem = {
      wordKey: '1qisa-a:isaiah:40:31:6',
      manuscriptId: '1qisa-a',
      manuscriptName: 'Great Isaiah Scroll',
      language: 'Hebrew',
      imagePath: '/images/dss/1qisa-a/col_33.jpg',
      bookId: 'isaiah',
      chapter: 40,
      verse: 31,
      wordIdx: 6,
      origWord: 'כנשרים',
      gloss: 'like eagles',
      fullVerseEn: 'They will soar on wings like eagles',
      aiBoxPct: { x: 20, y: 30, w: 8, h: 3 },
      status: 'validated',
      validatedBy: 'initial_verified_seed',
    };

    // Unauthenticated seed must fail 401
    const unauthSeed = await call('/api/validations/seed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { items: sampleValidated },
    });
    assert.equal(unauthSeed.status, 401);

    // Super-User seed succeeds
    const seedRes = await call('/api/validations/seed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
      body: { items: [...sampleValidated, ...sampleUnvalidated, rejectedAiSeedItem] },
    });
    assert.equal(seedRes.status, 200);
    const seedJson = await seedRes.json();
    assert.equal(seedJson.ok, true);
    assert.equal(seedJson.inserted, 21);
    assert.equal(seedJson.poolStats.validatedCount, 8);
    assert.equal(seedJson.poolStats.unvalidatedCount, 13);
    assert.equal(seedJson.poolStats.daysReady, 2);

    // Legacy row forced into DB with status='validated' & validated_by='initial_verified_seed' must be ignored everywhere
    db.sqlite
      .prepare(`UPDATE word_validations SET status = 'validated', validated_by = 'initial_verified_seed', validated_box_pct_json = ai_box_pct_json WHERE word_key = ?`)
      .run(rejectedAiSeedItem.wordKey);

    const legacyPoolRes = await call('/api/validations/pool?status=validated&limit=50');
    const legacyPoolJson = await legacyPoolRes.json();
    assert.equal(legacyPoolJson.total, 8, 'Pool status=validated must exclude initial_verified_seed rows');
    assert.equal(legacyPoolJson.poolStats.validatedCount, 8);
    assert.equal(legacyPoolJson.poolStats.daysReady, 2);
    assert.ok(
      legacyPoolJson.items.every(
        (it) => it.validatedBy === 'super_user' || it.validatedBy === 'community_consensus'
      )
    );

    // Clean up legacy row back to unvalidated so rest of test counts remain exact
    db.sqlite
      .prepare(`UPDATE word_validations SET status = 'unvalidated', validated_by = NULL, validated_box_pct_json = NULL WHERE word_key = ?`)
      .run(rejectedAiSeedItem.wordKey);

    // Re-seeding without overwrite inserts 0
    const seedDupRes = await call('/api/validations/seed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
      body: { items: sampleValidated },
    });
    const seedDupJson = await seedDupRes.json();
    assert.equal(seedDupJson.inserted, 0);

    // GET /api/validations/daily: deterministic + strictly human-validated + distinct across adjacent days
    const day1aRes = await call('/api/validations/daily?day=2026-12-11');
    assert.equal(day1aRes.status, 200);
    const day1a = await day1aRes.json();
    assert.equal(day1a.ok, true);
    assert.equal(day1a.day, '2026-12-11');
    assert.equal(day1a.editionNumber, 1);
    assert.equal(day1a.timedStops.length, 4);
    assert.equal(day1a.bonusWords.length, 10);
    assert.ok(day1a.timedStops.every((s) => s.status === 'validated'));
    assert.ok(
      day1a.timedStops.every(
        (s) => s.validatedBy === 'super_user' || s.validatedBy === 'community_consensus'
      )
    );
    assert.ok(day1a.bonusWords.every((b) => b.status === 'unvalidated' || b.status === 'pending_consensus'));

    const day1bRes = await call('/api/validations/daily?day=2026-12-11');
    const day1b = await day1bRes.json();
    assert.deepEqual(
      day1a.timedStops.map((s) => s.wordKey),
      day1b.timedStops.map((s) => s.wordKey),
      'Same day must return identical deterministic stops'
    );

    const day2Res = await call('/api/validations/daily?day=2026-12-12');
    const day2 = await day2Res.json();
    assert.equal(day2.editionNumber, 2);
    assert.equal(day2.timedStops.length, 4);
    assert.ok(day2.timedStops.every((s) => s.status === 'validated'));
    assert.ok(
      day2.timedStops.every(
        (s) => s.validatedBy === 'super_user' || s.validatedBy === 'community_consensus'
      )
    );
    const day1Keys = new Set(day1a.timedStops.map((s) => s.wordKey));
    const day2Overlap = day2.timedStops.filter((s) => day1Keys.has(s.wordKey));
    assert.equal(day2Overlap.length, 0, 'Adjacent days with >=8 validated words must not overlap');

    // GET /api/validations/pool filtering & search
    const poolRes = await call('/api/validations/pool?status=unvalidated&manuscript=1qisa-a&limit=10');
    assert.equal(poolRes.status, 200);
    const poolJson = await poolRes.json();
    assert.equal(poolJson.ok, true);
    assert.equal(poolJson.total, 4);
    assert.equal(poolJson.items.length, 4);
    assert.ok(poolJson.manuscripts.length === 4);

    // GET /api/validations/word
    const wordByRef = await call('/api/validations/word?book=isaiah&chapter=53&verse=1');
    assert.equal(wordByRef.status, 200);
    const wordByRefJson = await wordByRef.json();
    assert.equal(wordByRefJson.items.length, 1);
    assert.equal(wordByRefJson.item.wordKey, '1qisa-a:isaiah:53:1:0');

    // Regular user consensus: 2 Yes votes (no Fix votes) -> auto-promotes to validated
    const uKey0 = sampleUnvalidated[0].wordKey;
    const vYes1 = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKey0, verdict: 'yes', voterUid: 'user_a', source: 'bonus_sprint' },
    });
    const vYes1Json = await vYes1.json();
    assert.equal(vYes1Json.status, 'pending_consensus');
    assert.equal(vYes1Json.yesVotes, 1);
    assert.equal(vYes1Json.xpEarned, 15);
    assert.equal(vYes1Json.promoted, false);

    // Deduplicate same voter_uid
    const vYes1Dup = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKey0, verdict: 'yes', voterUid: 'user_a', source: 'bonus_sprint' },
    });
    const vYes1DupJson = await vYes1Dup.json();
    assert.equal(vYes1DupJson.yesVotes, 1);
    assert.equal(vYes1DupJson.status, 'pending_consensus');

    // Second distinct voter Yes -> auto-promotes
    const vYes2 = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKey0, verdict: 'yes', voterUid: 'user_b', source: 'bonus_sprint' },
    });
    const vYes2Json = await vYes2.json();
    assert.equal(vYes2Json.status, 'validated');
    assert.equal(vYes2Json.yesVotes, 2);
    assert.equal(vYes2Json.promoted, true);
    assert.equal(vYes2Json.validatedBy, 'community_consensus');

    // Regular user consensus: 2 Fix votes with IoU >= 0.42 -> averages & auto-promotes
    const uKey1 = sampleUnvalidated[1].wordKey;
    const vFix1 = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        wordKey: uKey1,
        verdict: 'fix',
        proposedBoxPct: { x: 40, y: 30, w: 10, h: 4 },
        voterUid: 'user_a',
        source: 'bonus_sprint',
      },
    });
    const vFix1Json = await vFix1.json();
    assert.equal(vFix1Json.status, 'proposed');
    assert.equal(vFix1Json.displayState, 'proposed');
    assert.deepEqual(vFix1Json.displayBoxPct, { x: 40, y: 30, w: 10, h: 4 });
    assert.equal(vFix1Json.noVotes, 1);
    assert.equal(vFix1Json.xpEarned, 25);

    const vFix2 = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        wordKey: uKey1,
        verdict: 'fix',
        proposedBoxPct: { x: 41, y: 30.2, w: 10, h: 4 },
        voterUid: 'user_b',
        source: 'bonus_sprint',
      },
    });
    const vFix2Json = await vFix2.json();
    assert.equal(vFix2Json.status, 'validated');
    assert.equal(vFix2Json.promoted, true);
    assert.equal(vFix2Json.validatedBy, 'community_consensus');
    assert.equal(vFix2Json.validatedBoxPct.x, 40.5);
    assert.equal(vFix2Json.validatedBoxPct.y, 30.1);

    // 3 Damaged votes -> rejected
    const uKey2 = sampleUnvalidated[2].wordKey;
    await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKey2, verdict: 'damaged', voterUid: 'u1', source: 'bonus_sprint' },
    });
    await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKey2, verdict: 'damaged', voterUid: 'u2', source: 'bonus_sprint' },
    });
    const vDmg3 = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKey2, verdict: 'damaged', voterUid: 'u3', source: 'bonus_sprint' },
    });
    const vDmg3Json = await vDmg3.json();
    assert.equal(vDmg3Json.status, 'rejected');
    assert.equal(vDmg3Json.xpEarned, 10);

    // Super-User instant Fix promotion + Export Patch
    const uKey3 = sampleUnvalidated[3].wordKey;
    const suFix = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
      body: {
        wordKey: uKey3,
        verdict: 'fix',
        proposedBoxPct: { x: 52.5, y: 44.5, w: 8.2, h: 2.6 },
        voterUid: 'joey',
        source: 'superuser_studio',
      },
    });
    const suFixJson = await suFix.json();
    assert.equal(suFixJson.status, 'validated');
    assert.equal(suFixJson.validatedBy, 'super_user');
    assert.equal(suFixJson.voterRole, 'super_user');
    assert.equal(suFixJson.validatedBoxPct.x, 52.5);

    const patchRes = await call('/api/validations/export-patch');
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.ok, true);
    assert.equal(patchJson.count, 2, 'Should export the 2 human-corrected boxes (uKey1 & uKey3)');

    // On-demand wordMeta auto-UPSERT from mobile_viewer
    const onDemandKey = 'codex-vaticanus:romans:8:28:4';
    const onDemandVote = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        wordKey: onDemandKey,
        verdict: 'yes',
        voterUid: 'mobile_user_1',
        source: 'mobile_viewer',
        wordMeta: {
          manuscriptName: 'Codex Vaticanus',
          language: 'Greek',
          imagePath: '/images/vaticanus/p_1452.jpg',
          origWord: 'θεὸν',
          gloss: 'God',
          aiBoxPct: { x: 31.2, y: 42.5, w: 3.1, h: 1.3 },
        },
      },
    });
    assert.equal(onDemandVote.status, 200);
    const onDemandJson = await onDemandVote.json();
    assert.equal(onDemandJson.status, 'pending_consensus');
    assert.equal(onDemandJson.xpEarned, 15);
    const onDemandLookup = await call(`/api/validations/word?key=${encodeURIComponent(onDemandKey)}`);
    const onDemandLookupJson = await onDemandLookup.json();
    assert.equal(onDemandLookupJson.item.origWord, 'θεὸν');
    assert.equal(onDemandLookupJson.item.flagged, false);
    assert.equal(onDemandLookupJson.item.userVerdict, null);
    assert.equal(onDemandLookupJson.item.userProposedBoxPct, null);

    // 10b. Explicit 'down' verdict, toggling ('yes' <-> 'down' <-> 'fix'), & GET /api/validations/word?voterUid=...
    const uKeyDown = sampleUnvalidated[4].wordKey;
    const downRes = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKeyDown, verdict: 'down', voterUid: 'thumb_user_1', source: 'web_viewer' },
    });
    assert.equal(downRes.status, 200);
    const downJson = await downRes.json();
    assert.equal(downJson.status, 'pending_consensus');
    assert.equal(downJson.yesVotes, 0);
    assert.equal(downJson.noVotes, 1);
    assert.equal(downJson.flagged, true);
    assert.equal(downJson.userVerdict, 'down');
    assert.equal(downJson.userProposedBoxPct, null);
    assert.equal(downJson.xpEarned, 10);
    assert.equal(downJson.promoted, false);

    // Lookup with matching voterUid vs another voterUid
    const downLookup1 = await (
      await call(`/api/validations/word?key=${encodeURIComponent(uKeyDown)}&voterUid=thumb_user_1`)
    ).json();
    assert.equal(downLookup1.item.flagged, true);
    assert.equal(downLookup1.item.userVerdict, 'down');
    assert.equal(downLookup1.item.userProposedBoxPct, null);

    const downLookupOther = await (
      await call(`/api/validations/word?key=${encodeURIComponent(uKeyDown)}&voterUid=other_user`)
    ).json();
    assert.equal(downLookupOther.item.flagged, true);
    assert.equal(downLookupOther.item.userVerdict, null);
    assert.equal(downLookupOther.item.userProposedBoxPct, null);

    // Toggle 'down' -> 'fix' for same voter_uid
    const toggleFixRes = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        wordKey: uKeyDown,
        verdict: 'fix',
        proposedBoxPct: { x: 33.5, y: 41.2, w: 7.4, h: 2.8 },
        voterUid: 'thumb_user_1',
        source: 'mobile_viewer',
      },
    });
    assert.equal(toggleFixRes.status, 200);
    const toggleFixJson = await toggleFixRes.json();
    assert.equal(toggleFixJson.status, 'proposed');
    assert.equal(toggleFixJson.displayState, 'proposed');
    assert.equal(toggleFixJson.yesVotes, 0);
    assert.equal(toggleFixJson.noVotes, 1);
    assert.equal(toggleFixJson.flagged, true);
    assert.equal(toggleFixJson.userVerdict, 'fix');
    assert.deepEqual(toggleFixJson.userProposedBoxPct, { x: 33.5, y: 41.2, w: 7.4, h: 2.8 });
    assert.equal(toggleFixJson.xpEarned, 25);

    const fixLookup = await (
      await call(
        `/api/validations/word?book=${sampleUnvalidated[4].bookId}&chapter=${sampleUnvalidated[4].chapter}&verse=${sampleUnvalidated[4].verse}&voterUid=thumb_user_1`
      )
    ).json();
    assert.equal(fixLookup.items.length, 1);
    assert.equal(fixLookup.items[0].flagged, true);
    assert.equal(fixLookup.items[0].userVerdict, 'fix');
    assert.deepEqual(fixLookup.items[0].userProposedBoxPct, { x: 33.5, y: 41.2, w: 7.4, h: 2.8 });

    // Toggle 'fix' -> 'yes' clears noVotes/proposals and unflags
    const toggleYesRes = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKeyDown, verdict: 'yes', voterUid: 'thumb_user_1', source: 'web_viewer' },
    });
    assert.equal(toggleYesRes.status, 200);
    const toggleYesJson = await toggleYesRes.json();
    assert.equal(toggleYesJson.status, 'pending_consensus');
    assert.equal(toggleYesJson.yesVotes, 1);
    assert.equal(toggleYesJson.noVotes, 0);
    assert.equal(toggleYesJson.flagged, false);
    assert.equal(toggleYesJson.userVerdict, 'yes');
    assert.equal(toggleYesJson.userProposedBoxPct, null);
    assert.equal(toggleYesJson.proposals.length, 0);
    assert.equal(toggleYesJson.xpEarned, 15);

    // Toggle 'yes' -> 'down' again, then verify second user 'yes' cannot auto-promote while flagged
    await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: uKeyDown, verdict: 'down', voterUid: 'thumb_user_1', source: 'web_viewer' },
    });
    const secondYesBlocked = await (
      await call('/api/validations/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { wordKey: uKeyDown, verdict: 'yes', voterUid: 'thumb_user_2', source: 'web_viewer' },
      })
    ).json();
    assert.equal(secondYesBlocked.status, 'pending_consensus');
    assert.equal(secondYesBlocked.yesVotes, 1);
    assert.equal(secondYesBlocked.noVotes, 1);
    assert.equal(secondYesBlocked.flagged, true);

    // Regular user 'down' on a super_user validated row keeps status='validated' while recording vote
    const suValidatedKey = sampleValidated[0].wordKey;
    const downOnSuRes = await call('/api/validations/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { wordKey: suValidatedKey, verdict: 'down', voterUid: 'thumb_user_1', source: 'mobile_viewer' },
    });
    assert.equal(downOnSuRes.status, 200);
    const downOnSuJson = await downOnSuRes.json();
    assert.equal(downOnSuJson.status, 'validated');
    assert.equal(downOnSuJson.validatedBy, 'super_user');
    assert.equal(downOnSuJson.noVotes, 1);
    assert.equal(downOnSuJson.flagged, false);
    assert.equal(downOnSuJson.userVerdict, 'down');
    assert.equal(downOnSuJson.xpEarned, 10);

    const suLookup = await (
      await call(`/api/validations/word?key=${encodeURIComponent(suValidatedKey)}&voterUid=thumb_user_1`)
    ).json();
    assert.equal(suLookup.item.status, 'validated');
    assert.equal(suLookup.item.flagged, false);
    assert.equal(suLookup.item.userVerdict, 'down');
    assert.equal(suLookup.item.noVotes, 1);

    // 11. Human-only gating edge cases: 0 words, <4 words, and 12 single-manuscript words
    const db2 = createMockD1();
    const env2 = { ...env, DB: db2 };
    const call2 = (pathname, opts = {}) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env2,
        ctx
      );

    try {
      // Seed 6 unvalidated + 1 forced legacy initial_verified_seed row, 0 human-validated
      await call2('/api/validations/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
        body: { items: sampleUnvalidated.slice(0, 6) },
      });
      db2.sqlite
        .prepare(`UPDATE word_validations SET status = 'validated', validated_by = 'initial_verified_seed' WHERE word_key = ?`)
        .run(sampleUnvalidated[0].wordKey);

      const zeroHumanRes = await call2('/api/validations/daily?day=2026-12-11');
      const zeroHuman = await zeroHumanRes.json();
      assert.equal(zeroHuman.timedStops.length, 0, '0 human-validated words must return 0 timedStops');
      assert.equal(zeroHuman.poolStats.validatedCount, 0);
      assert.equal(zeroHuman.poolStats.daysReady, 0);

      // Promote 2 words as super_user -> daily returns strictly 2 stops (never pulls unvalidated)
      for (const k of [sampleUnvalidated[1].wordKey, sampleUnvalidated[2].wordKey]) {
        await call2('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
          body: { wordKey: k, verdict: 'yes', voterUid: 'joey', source: 'superuser_studio' },
        });
      }
      const twoHumanRes = await call2('/api/validations/daily?day=2026-12-11');
      const twoHuman = await twoHumanRes.json();
      assert.equal(twoHuman.timedStops.length, 2, '<4 human-validated words returns only those 2 words');
      assert.equal(twoHuman.poolStats.validatedCount, 2);
      assert.equal(twoHuman.poolStats.daysReady, 0);
      assert.ok(twoHuman.timedStops.every((s) => s.validatedBy === 'super_user'));

      // Reset and seed 12 super_user words in codex-sinaiticus across 4 books (mirroring live D1)
      db2.sqlite.exec(`DELETE FROM word_validations; DELETE FROM word_validation_votes;`);
      const sinaiticus12 = [
        { book: 'john', ch: 1, v: 1, idx: 1 },
        { book: 'john', ch: 1, v: 14, idx: 0 },
        { book: 'john', ch: 1, v: 24, idx: 0 },
        { book: 'john', ch: 3, v: 1, idx: 2 },
        { book: 'john', ch: 20, v: 1, idx: 2 },
        { book: 'john', ch: 20, v: 8, idx: 1 },
        { book: 'acts', ch: 1, v: 1, idx: 0 },
        { book: 'acts', ch: 1, v: 7, idx: 13 },
        { book: 'acts', ch: 2, v: 1, idx: 0 },
        { book: 'galatians', ch: 5, v: 1, idx: 3 },
        { book: 'galatians', ch: 5, v: 6, idx: 9 },
        { book: 'ephesians', ch: 6, v: 5, idx: 12 },
      ].map((x, i) => ({
        wordKey: `codex-sinaiticus:${x.book}:${x.ch}:${x.v}:${x.idx}`,
        manuscriptId: 'codex-sinaiticus',
        manuscriptName: 'Codex Sinaiticus',
        language: 'Greek',
        imagePath: '/images/sinaiticus/folio_248r.jpg',
        bookId: x.book,
        chapter: x.ch,
        verse: x.v,
        wordIdx: x.idx,
        origWord: `w_${i}`,
        gloss: `g_${i}`,
        fullVerseEn: `verse ${i}`,
        aiBoxPct: { x: 10 + i, y: 20, w: 5, h: 2 },
        status: 'validated',
        validatedBy: 'super_user',
      }));
      const s12Res = await call2('/api/validations/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
        body: { items: sinaiticus12 },
      });
      const s12Json = await s12Res.json();
      assert.equal(s12Json.poolStats.validatedCount, 12);
      assert.equal(s12Json.poolStats.daysReady, 3);

      const d1 = await (await call2('/api/validations/daily?day=2026-12-11')).json();
      const d2 = await (await call2('/api/validations/daily?day=2026-12-12')).json();
      const d3 = await (await call2('/api/validations/daily?day=2026-12-13')).json();
      assert.equal(d1.timedStops.length, 4);
      assert.equal(d2.timedStops.length, 4);
      assert.equal(d3.timedStops.length, 4);
      const allKeys = new Set([
        ...d1.timedStops.map((s) => s.wordKey),
        ...d2.timedStops.map((s) => s.wordKey),
        ...d3.timedStops.map((s) => s.wordKey),
      ]);
      assert.equal(allKeys.size, 12, '3 days with 12 validated words must cover all 12 distinct words');
      assert.ok(new Set(d1.timedStops.map((s) => s.bookId)).size >= 2, 'Day 1 should diversify books');
    } finally {
      db2.sqlite.close();
    }

    // 12. Civic Campaigns, 1st-Person Proposal Default Visibility, 2nd-Witness Instant Promotion & Leaderboard
    const db3 = createMockD1();
    const env3 = { ...env, DB: db3 };
    const call3 = (pathname, opts = {}) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env3,
        ctx
      );

    try {
      // Seed real campaign words across all 4 campaigns
      const campaignSeedItems = [
        {
          wordKey: '1qisa-a:isaiah:9:6:0',
          manuscriptId: '1qisa-a',
          manuscriptName: 'Great Isaiah Scroll',
          language: 'Hebrew',
          imagePath: '/images/dss/1qisa-a/col_08.jpg',
          bookId: 'isaiah',
          chapter: 9,
          verse: 6,
          wordIdx: 0,
          origWord: 'כי',
          gloss: 'For',
          fullVerseEn: 'For unto us a child is born',
          aiBoxPct: { x: 60, y: 20, w: 4, h: 2 },
        },
        {
          wordKey: '1qisa-a:isaiah:9:6:1',
          manuscriptId: '1qisa-a',
          manuscriptName: 'Great Isaiah Scroll',
          language: 'Hebrew',
          imagePath: '/images/dss/1qisa-a/col_08.jpg',
          bookId: 'isaiah',
          chapter: 9,
          verse: 6,
          wordIdx: 1,
          origWord: 'ילד',
          gloss: 'a child',
          fullVerseEn: 'For unto us a child is born',
          aiBoxPct: { x: 52, y: 20, w: 5, h: 2 },
        },
        {
          wordKey: 'codex-vaticanus:john:1:1:4',
          manuscriptId: 'codex-vaticanus',
          manuscriptName: 'Codex Vaticanus',
          language: 'Greek',
          imagePath: '/images/vaticanus/p_1349.jpg',
          bookId: 'john',
          chapter: 1,
          verse: 1,
          wordIdx: 4,
          origWord: 'λόγος',
          gloss: 'Word',
          fullVerseEn: 'In the beginning was the Word',
          aiBoxPct: { x: 30, y: 40, w: 6, h: 2 },
        },
        {
          wordKey: '4qgen-g:genesis:1:1:0',
          manuscriptId: '4qgen-g',
          manuscriptName: '4QGenesis-g',
          language: 'Hebrew',
          imagePath: '/images/manuscripts/4qgen-g.jpg',
          bookId: 'genesis',
          chapter: 1,
          verse: 1,
          wordIdx: 0,
          origWord: 'בראשית',
          gloss: 'In the beginning',
          fullVerseEn: 'In the beginning God created the heavens and the earth.',
          aiBoxPct: { x: 15, y: 18, w: 12, h: 5 },
        },
        {
          wordKey: 'leningrad-codex:psalms:23:1:3',
          manuscriptId: 'leningrad-codex',
          manuscriptName: 'Leningrad Codex',
          language: 'Hebrew',
          imagePath: '/images/leningrad/folio_372r.jpg',
          bookId: 'psalms',
          chapter: 23,
          verse: 1,
          wordIdx: 3,
          origWord: 'רֹעִי',
          gloss: 'my shepherd',
          fullVerseEn: 'The LORD is my shepherd; I shall not want.',
          aiBoxPct: { x: 44, y: 31, w: 6, h: 2.2 },
        },
        {
          wordKey: 'codex-sinaiticus:matthew:5:3:0',
          manuscriptId: 'codex-sinaiticus',
          manuscriptName: 'Codex Sinaiticus',
          language: 'Greek',
          imagePath: '/images/sinaiticus/folio_202r.jpg',
          bookId: 'matthew',
          chapter: 5,
          verse: 3,
          wordIdx: 0,
          origWord: 'μακάριοι',
          gloss: 'Blessed',
          fullVerseEn: 'Blessed are the poor in spirit',
          aiBoxPct: { x: 22, y: 26, w: 8, h: 2 },
        },
      ];

      const cSeedRes = await call3('/api/validations/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
        body: { items: campaignSeedItems },
      });
      assert.equal(cSeedRes.status, 200);

      // 12a. Zero-auth Contributor Profile validation & upsert
      const badProfRes = await call3('/api/contributors/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { voterUid: 'u_hannah', displayName: 'A' },
      });
      assert.equal(badProfRes.status, 400);

      const hannahProfRes = await call3('/api/contributors/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { voterUid: 'u_hannah', displayName: '  Hannah <script>M.  ' },
      });
      assert.equal(hannahProfRes.status, 200);
      const hannahProf = await hannahProfRes.json();
      assert.equal(hannahProf.ok, true);
      assert.equal(hannahProf.profile.displayName, 'Hannah scriptM.');
      assert.equal(hannahProf.profile.xp, 0);
      assert.equal(hannahProf.profile.rank, 1);

      // Clean name update
      await call3('/api/contributors/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { voterUid: 'u_hannah', displayName: 'Hannah M.' },
      });

      // 12b. Rule A: 1st Person Proposes a Fix -> immediately visible as displayBoxPct & displayState='proposed'
      const proposalBox = { x: 51.2, y: 19.4, w: 6.4, h: 2.5 };
      const propVoteRes = await call3('/api/validations/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          wordKey: '1qisa-a:isaiah:9:6:1',
          verdict: 'fix',
          proposedBoxPct: proposalBox,
          voterUid: 'u_hannah',
          contributorName: 'Hannah M.',
          source: 'campaign',
        },
      });
      assert.equal(propVoteRes.status, 200);
      const propVoteJson = await propVoteRes.json();
      assert.equal(propVoteJson.status, 'proposed');
      assert.equal(propVoteJson.displayState, 'proposed');
      assert.deepEqual(propVoteJson.displayBoxPct, proposalBox);
      assert.equal(propVoteJson.proposedByName, 'Hannah M.');
      assert.equal(propVoteJson.proposedByUid, 'u_hannah');
      assert.equal(propVoteJson.needsSecondWitness, true);
      assert.equal(propVoteJson.contributor.proposalsCount, 1);
      assert.equal(propVoteJson.contributor.verificationsCount, 1);
      assert.equal(propVoteJson.contributor.xp, 25);

      // Next reader querying GET /api/validations/word sees proposed box by default!
      const wordReaderRes = await call3('/api/validations/word?book=isaiah&chapter=9&verse=6&voterUid=u_joey');
      assert.equal(wordReaderRes.status, 200);
      const wordReaderJson = await wordReaderRes.json();
      const childWord = wordReaderJson.items.find((w) => w.wordKey === '1qisa-a:isaiah:9:6:1');
      assert.ok(childWord);
      assert.equal(childWord.status, 'proposed');
      assert.equal(childWord.displayState, 'proposed');
      assert.deepEqual(childWord.displayBoxPct, proposalBox);
      assert.deepEqual(childWord.effectiveBoxPct, proposalBox);
      assert.equal(childWord.proposedByName, 'Hannah M.');
      assert.equal(childWord.proposedByUid, 'u_hannah');
      assert.equal(childWord.needsSecondWitness, true);

      // Next reader (Joey S.) sees proposed word FIRST in GET /api/campaigns/community-second-witness (and legacy advent-nativity alias!)
      const campDetailBefore = await (
        await call3('/api/campaigns/community-second-witness?voterUid=u_joey')
      ).json();
      assert.equal(campDetailBefore.ok, true);
      assert.equal(campDetailBefore.campaign.slug, 'community-second-witness');
      assert.equal(campDetailBefore.campaign.proposedCount, 1);
      assert.equal(campDetailBefore.campaign.verifiedCount, 0);
      assert.equal(campDetailBefore.campaign.remainingProposed, 1);
      assert.equal(campDetailBefore.campaign.proposedWords, 1);
      assert.equal(campDetailBefore.campaign.confirmedWords, 0);
      assert.equal(campDetailBefore.queue.length, 1);
      assert.equal(
        campDetailBefore.queue[0].wordKey,
        '1qisa-a:isaiah:9:6:1',
        'Proposed word awaiting 2nd witness must be returned in community-second-witness queue'
      );

      const legacyAliasRes = await (
        await call3('/api/campaigns/advent-nativity?voterUid=u_joey')
      ).json();
      assert.equal(legacyAliasRes.ok, true);
      assert.equal(legacyAliasRes.campaign.slug, 'community-second-witness');
      assert.equal(legacyAliasRes.queue.length, 1);

      // Proposer herself (Hannah) does NOT get her own proposed word back in her queue
      const campDetailHannah = await (
        await call3('/api/campaigns/community-second-witness?voterUid=u_hannah')
      ).json();
      assert.ok(
        campDetailHannah.queue.every((q) => q.wordKey !== '1qisa-a:isaiah:9:6:1'),
        'Proposer must not see her own proposal in her verification queue'
      );

      // 12c. Rule B: 2nd distinct person (Joey S.) clicks 'yes' on proposal -> INSTANT PROMOTION!
      const confirmPropRes = await call3('/api/validations/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          wordKey: '1qisa-a:isaiah:9:6:1',
          verdict: 'yes',
          voterUid: 'u_joey',
          contributorName: 'Joey S.',
          source: 'campaign',
        },
      });
      assert.equal(confirmPropRes.status, 200);
      const confirmPropJson = await confirmPropRes.json();
      assert.equal(confirmPropJson.status, 'validated');
      assert.equal(confirmPropJson.displayState, 'validated');
      assert.equal(confirmPropJson.promoted, true);
      assert.equal(confirmPropJson.validatedBy, 'community_consensus');
      assert.deepEqual(confirmPropJson.validatedBoxPct, proposalBox);
      assert.deepEqual(confirmPropJson.displayBoxPct, proposalBox);
      assert.deepEqual(confirmPropJson.confirmedByNames, ['Hannah M.', 'Joey S.']);
      assert.equal(confirmPropJson.needsSecondWitness, false);
      assert.equal(confirmPropJson.flagged, false);
      assert.equal(confirmPropJson.contributor.confirmationsCount, 1);
      assert.equal(confirmPropJson.contributor.xp, 15);

      // 12d. Rule B: AI box confirmation (1st yes -> pending_consensus, 2nd yes -> validated with both names)
      const aiYes1 = await (
        await call3('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            wordKey: 'codex-vaticanus:john:1:1:4',
            verdict: 'yes',
            voterUid: 'u_hannah',
            source: 'campaign',
          },
        })
      ).json();
      assert.equal(aiYes1.status, 'pending_consensus');
      assert.equal(aiYes1.needsSecondWitness, true);
      assert.equal(aiYes1.promoted, false);

      const aiYes2 = await (
        await call3('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            wordKey: 'codex-vaticanus:john:1:1:4',
            verdict: 'yes',
            voterUid: 'u_joey',
            source: 'campaign',
          },
        })
      ).json();
      assert.equal(aiYes2.status, 'validated');
      assert.equal(aiYes2.promoted, true);
      assert.equal(aiYes2.validatedBy, 'community_consensus');
      assert.deepEqual(aiYes2.confirmedByNames, ['Hannah M.', 'Joey S.']);
      assert.equal(aiYes2.needsSecondWitness, false);

      // 12e. GET /api/campaigns returns all 4 campaigns (with community-second-witness featured #1 and no advent-nativity), leaderboard, and activity
      const campsRes = await call3('/api/campaigns');
      assert.equal(campsRes.status, 200);
      const campsJson = await campsRes.json();
      assert.equal(campsJson.ok, true);
      assert.equal(campsJson.campaigns.length, 4);
      assert.equal(campsJson.campaigns.some((c) => c.slug === 'advent-nativity'), false);
      const csw = campsJson.campaigns[0];
      assert.equal(csw.slug, 'community-second-witness');
      assert.equal(csw.featured, true);
      assert.equal(csw.proposedCount, 0);
      assert.equal(csw.verifiedCount, 2);
      assert.equal(csw.remainingProposed, 0);
      assert.equal(csw.confirmedWords, 2);
      assert.equal(csw.contributorCount, 2);
      assert.equal(campsJson.leaderboard.length, 2);
      assert.equal(campsJson.leaderboard[0].isAnonymous, true);
      assert.ok(campsJson.leaderboard[0].displayName.startsWith('Anonymous '));
      assert.ok(!campsJson.leaderboard[0].displayName.includes('Hannah'));
      assert.equal(campsJson.leaderboard[0].xp, 95);
      assert.equal(campsJson.leaderboard[1].isAnonymous, true);
      assert.ok(campsJson.leaderboard[1].displayName.startsWith('Anonymous '));
      assert.ok(!campsJson.leaderboard[1].displayName.includes('Joey'));
      assert.equal(campsJson.leaderboard[1].xp, 30);

      // Opt Hannah in via PATCH /api/auth/profile -> real displayName now appears while Joey stays anonymous
      await call3('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: { anonUid: 'u_hannah', displayName: 'Hannah M.', showOnLeaderboard: true },
      });
      const campsOptedRes = await call3('/api/campaigns');
      const campsOptedJson = await campsOptedRes.json();
      assert.equal(campsOptedJson.leaderboard[0].displayName, 'Hannah M.');
      assert.equal(campsOptedJson.leaderboard[0].isAnonymous, false);
      assert.equal(campsOptedJson.leaderboard[1].isAnonymous, true);
      assert.ok(campsOptedJson.leaderboard[1].displayName.startsWith('Anonymous '));
      assert.equal(campsJson.activity.length, 4);
      assert.ok(campsJson.activity.some((a) => a.message.includes('Hannah M.')));
      assert.ok(campsJson.activity.some((a) => a.message.includes('Joey S.')));

      // Unknown campaign returns 404
      const missingCamp = await call3('/api/campaigns/nonexistent-campaign');
      assert.equal(missingCamp.status, 404);
    } finally {
      db3.sqlite.close();
    }

    // 13. scripture-pixels v1.1.0 + Kraken CTC: 3-Layer Stats, Exception-First Queue, 1-Tap Approve-Verse & .spix.json Patch Export
    const db4 = createMockD1();
    const env4 = { ...env, DB: db4 };
    const call4 = (pathname, opts = {}) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env4,
        ctx
      );

    try {
      const spixSeedItems = [
        // Jonah 1:1 -> 2 clean tier1_consensus + 1 tier2_needs_review + 1 tier3_approximate
        {
          wordKey: 'leningrad-codex:jonah:1:1:0',
          manuscriptId: 'leningrad-codex',
          manuscriptName: 'Leningrad Codex (B19A)',
          language: 'Hebrew',
          folio: '312v',
          imagePath: '/images/leningrad/folio_312v.jpg',
          bookId: 'jonah',
          chapter: 1,
          verse: 1,
          wordIdx: 0,
          origWord: 'וַֽיְהִי֙',
          ancientWord: 'ויהי',
          gloss: 'And it came',
          fullVerseEn: 'Now the word of the LORD came to Jonah the son of Amittai, saying,',
          precisionSource: 'kraken-ctc-verified',
          neuralConfidence: 0.982,
          moeTier: 'tier1_consensus',
          exceptionReason: null,
          spixWordId: 'len_jon_0001',
          alignerMethod: 'kraken_ctc_wfst_v1',
          aiBoxPct: { x: 82.61, y: 36.68, w: 3.86, h: 2.83 },
        },
        {
          wordKey: 'leningrad-codex:jonah:1:1:1',
          manuscriptId: 'leningrad-codex',
          manuscriptName: 'Leningrad Codex (B19A)',
          language: 'Hebrew',
          folio: '312v',
          imagePath: '/images/leningrad/folio_312v.jpg',
          bookId: 'jonah',
          chapter: 1,
          verse: 1,
          wordIdx: 1,
          origWord: 'דְּבַר',
          ancientWord: 'דבר',
          gloss: 'the word of',
          fullVerseEn: 'Now the word of the LORD came to Jonah the son of Amittai, saying,',
          precisionSource: 'kraken-ctc-verified',
          neuralConfidence: 0.961,
          moeTier: 'tier1_consensus',
          exceptionReason: null,
          spixWordId: 'len_jon_0002',
          alignerMethod: 'kraken_ctc_wfst_v1',
          aiBoxPct: { x: 77.1, y: 36.68, w: 4.2, h: 2.83 },
        },
        {
          wordKey: 'leningrad-codex:jonah:1:1:2',
          manuscriptId: 'leningrad-codex',
          manuscriptName: 'Leningrad Codex (B19A)',
          language: 'Hebrew',
          folio: '312v',
          imagePath: '/images/leningrad/folio_312v.jpg',
          bookId: 'jonah',
          chapter: 1,
          verse: 1,
          wordIdx: 2,
          origWord: 'יְהוָה',
          ancientWord: 'יהוה',
          gloss: 'Yahweh',
          fullVerseEn: 'Now the word of the LORD came to Jonah the son of Amittai, saying,',
          precisionSource: 'kraken-ctc-verified',
          neuralConfidence: 0.79,
          moeTier: 'tier2_needs_review',
          exceptionReason: 'Low neural confidence (0.79)',
          spixWordId: 'len_jon_0003',
          alignerMethod: 'kraken_ctc_wfst_v1',
          aiBoxPct: { x: 71.5, y: 36.68, w: 4.5, h: 2.83 },
        },
        {
          wordKey: 'leningrad-codex:jonah:1:12:3',
          manuscriptId: 'leningrad-codex',
          manuscriptName: 'Leningrad Codex (B19A)',
          language: 'Hebrew',
          folio: '312v',
          imagePath: '/images/leningrad/folio_312v.jpg',
          bookId: 'jonah',
          chapter: 1,
          verse: 12,
          wordIdx: 3,
          origWord: 'וְיִשְׁתֹּ֥ק',
          ancientWord: 'וישתק',
          gloss: 'and will be calm',
          fullVerseEn: 'Pick me up and hurl me into the sea; then the sea will quiet down for you.',
          precisionSource: 'kraken-ctc-verified',
          neuralConfidence: 0.774,
          moeTier: 'tier3_approximate',
          exceptionReason: 'Unclear ink · orthographic check (0.77)',
          spixWordId: 'len_jon_0188',
          alignerMethod: 'kraken_ctc_wfst_v1',
          aiBoxPct: { x: 40.0, y: 50.0, w: 5.0, h: 3.0 },
        },
        // 1 John 1:7 -> 1 tier2 line-split + 1 nomen sacrum tier2 + 1 clean tier1
        {
          wordKey: 'codex-vaticanus:1-john:1:7:0',
          manuscriptId: 'codex-vaticanus',
          manuscriptName: 'Codex Vaticanus (Vat.gr.1209)',
          language: 'Greek',
          folio: 'p.1437',
          imagePath: '/images/vaticanus/p_1437.jpg',
          bookId: '1-john',
          chapter: 1,
          verse: 7,
          wordIdx: 0,
          origWord: 'περιπατῶμεν',
          ancientWord: 'ΠΕΡΙΠΑΤΩΜΕΝ',
          gloss: 'we walk',
          precisionSource: 'kraken-ctc-verified',
          neuralConfidence: 0.741,
          moeTier: 'tier2_needs_review',
          exceptionReason: 'Line-split across column',
          spixWordId: 'vat_1jn_0123',
          alignerMethod: 'kraken_ctc_wfst_v1',
          aiBoxPct: { x: 20.0, y: 25.0, w: 6.0, h: 2.0 },
        },
        {
          wordKey: 'codex-vaticanus:1-john:1:7:1',
          manuscriptId: 'codex-vaticanus',
          manuscriptName: 'Codex Vaticanus (Vat.gr.1209)',
          language: 'Greek',
          folio: 'p.1437',
          imagePath: '/images/vaticanus/p_1437.jpg',
          bookId: '1-john',
          chapter: 1,
          verse: 7,
          wordIdx: 1,
          origWord: 'Ἰησοῦ',
          ancientWord: 'ΙΝ',
          gloss: 'Jesus',
          precisionSource: 'kraken-ctc-verified',
          neuralConfidence: 0.64,
          moeTier: 'tier2_needs_review',
          exceptionReason: 'Nomen Sacrum (ΙΝ)',
          spixWordId: 'vat_1jn_0124',
          alignerMethod: 'kraken_ctc_wfst_v1',
          aiBoxPct: { x: 28.0, y: 25.0, w: 3.5, h: 2.0 },
        },
        // Isaiah 9:6 on 1qisa-a (shared between advent-nativity & dss-isaiah)
        {
          wordKey: '1qisa-a:isaiah:9:6:0',
          manuscriptId: '1qisa-a',
          manuscriptName: 'Great Isaiah Scroll (1QIsaᵃ)',
          language: 'Hebrew',
          folio: 'Col. VIII',
          imagePath: '/images/dss/1qisa-a/col_08.jpg',
          bookId: 'isaiah',
          chapter: 9,
          verse: 6,
          wordIdx: 0,
          origWord: 'כִּי',
          ancientWord: 'כי',
          gloss: 'For',
          precisionSource: 'cv-ocr',
          neuralConfidence: null,
          moeTier: 'dss_cv_ocr',
          exceptionReason: 'Dead Sea Scroll OCR',
          spixWordId: null,
          alignerMethod: null,
          aiBoxPct: { x: 60.0, y: 20.0, w: 4.0, h: 2.0 },
        },
      ];

      const seed4 = await (
        await call4('/api/validations/seed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
          body: { items: spixSeedItems },
        })
      ).json();
      assert.equal(seed4.ok, true);
      assert.equal(seed4.inserted, 7);

      // 13a. Verify 5 spix/Kraken fields returned across /api/validations/word, /pool, /daily
      const word4 = await (
        await call4('/api/validations/word?key=leningrad-codex:jonah:1:1:0')
      ).json();
      assert.equal(word4.item.neuralConfidence, 0.982);
      assert.equal(word4.item.moeTier, 'tier1_consensus');
      assert.equal(word4.item.exceptionReason, null);
      assert.equal(word4.item.spixWordId, 'len_jon_0001');
      assert.equal(word4.item.alignerMethod, 'kraken_ctc_wfst_v1');

      const pool4 = await (await call4('/api/validations/pool?book=1-john')).json();
      assert.equal(pool4.items.length, 2);
      const vatWord = pool4.items.find((w) => w.spixWordId === 'vat_1jn_0123');
      assert.ok(vatWord);
      assert.equal(vatWord.exceptionReason, 'Line-split across column');
      assert.equal(vatWord.moeTier, 'tier2_needs_review');

      const daily4 = await (await call4('/api/validations/daily?day=2026-12-14')).json();
      assert.ok(daily4.bonusWords.length > 0);
      assert.ok('moeTier' in daily4.bonusWords[0]);
      assert.ok('spixWordId' in daily4.bonusWords[0]);
      assert.ok('alignerMethod' in daily4.bonusWords[0]);

      // 13b. Exception-first queue (mode=exceptions vs mode=all) & 3-layer stats on finish-jonah
      const jonEx = await (
        await call4('/api/campaigns/finish-jonah?voterUid=u_scholar_1&mode=exceptions')
      ).json();
      assert.equal(jonEx.ok, true);
      assert.equal(jonEx.mode, 'exceptions');
      assert.equal(jonEx.exceptionQueueCount, 2);
      assert.equal(jonEx.allQueueCount, 4);
      assert.equal(jonEx.queue.length, 2, 'mode=exceptions returns only the 2 exceptions while exceptions remain');
      // tier3_approximate (0.774) must come BEFORE tier2_needs_review (0.79)
      assert.equal(jonEx.queue[0].moeTier, 'tier3_approximate');
      assert.equal(jonEx.queue[0].spixWordId, 'len_jon_0188');
      assert.equal(jonEx.queue[1].moeTier, 'tier2_needs_review');
      assert.equal(jonEx.queue[1].spixWordId, 'len_jon_0003');

      assert.equal(jonEx.campaign.totalWords, 4);
      assert.equal(jonEx.campaign.confirmedWords, 0);
      assert.equal(jonEx.campaign.neuralAlignedWords, 2);
      assert.equal(jonEx.campaign.needsHumanWords, 2);
      assert.equal(jonEx.campaign.pctHumanConfirmed, 0);
      assert.equal(jonEx.campaign.pctAlignedOrConfirmed, 50);

      // Check per-verse 3-layer stats on Jonah 1:1
      const jon11 = jonEx.verses.find((v) => v.chapter === 1 && v.verse === 1);
      assert.ok(jon11);
      assert.equal(jon11.totalCount, 3);
      assert.equal(jon11.confirmedCount, 0);
      assert.equal(jon11.neuralAlignedCount, 2);
      assert.equal(jon11.needsHumanCount, 1);

      const jonAll = await (
        await call4('/api/campaigns/finish-jonah?voterUid=u_scholar_1&mode=all')
      ).json();
      assert.equal(jonAll.mode, 'all');
      assert.equal(jonAll.queue.length, 4, 'mode=all appends clean tier1_consensus words after exceptions');
      assert.equal(jonAll.queue[2].moeTier, 'tier1_consensus');

      // 13c. 1-Tap Clean-Verse Batch Approval (POST /api/validations/approve-verse)
      const approve1 = await (
        await call4('/api/validations/approve-verse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            bookId: 'jonah',
            chapter: 1,
            verse: 1,
            manuscriptId: 'leningrad-codex',
            voterUid: 'u_scholar_1',
            contributorName: 'Dr. Elena',
            campaignSlug: 'finish-jonah',
          },
        })
      ).json();
      assert.equal(approve1.ok, true);
      assert.equal(approve1.approvedCount, 2, 'Only the 2 clean tier1_consensus words are approved');
      assert.equal(approve1.promotedCount, 0);
      assert.equal(approve1.xpEarned, 10);
      assert.equal(approve1.contributor.displayName, 'Dr. Elena');
      assert.equal(approve1.contributor.xp, 10);

      // Repeat call by same voter approves 0
      const approveRepeat = await (
        await call4('/api/validations/approve-verse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            bookId: 'jonah',
            chapter: 1,
            verse: 1,
            manuscriptId: 'leningrad-codex',
            voterUid: 'u_scholar_1',
          },
        })
      ).json();
      assert.equal(approveRepeat.approvedCount, 0);
      assert.equal(approveRepeat.xpEarned, 0);

      // 2nd distinct witness approves same verse -> promotes both tier1 words to community_consensus!
      const approve2 = await (
        await call4('/api/validations/approve-verse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            bookId: 'jonah',
            chapter: 1,
            verse: 1,
            manuscriptId: 'leningrad-codex',
            voterUid: 'u_scholar_2',
            contributorName: 'Prof. Marcus',
            campaignSlug: 'finish-jonah',
          },
        })
      ).json();
      assert.equal(approve2.ok, true);
      assert.equal(approve2.approvedCount, 2);
      assert.equal(approve2.promotedCount, 2);
      assert.equal(approve2.xpEarned, 10);
      assert.equal(approve2.verseStats.confirmedCount, 2);
      assert.equal(approve2.verseStats.neuralAlignedCount, 0);
      assert.equal(approve2.verseStats.needsHumanCount, 1);

      // Vote on an exception word and verify vote response includes all 5 spix fields
      const voteEx = await (
        await call4('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            wordKey: 'leningrad-codex:jonah:1:12:3',
            verdict: 'yes',
            voterUid: 'u_scholar_1',
            contributorName: 'Dr. Elena',
            source: 'campaign_hub',
          },
        })
      ).json();
      assert.equal(voteEx.ok, true);
      assert.equal(voteEx.neuralConfidence, 0.774);
      assert.equal(voteEx.moeTier, 'tier3_approximate');
      assert.equal(voteEx.exceptionReason, 'Unclear ink · orthographic check (0.77)');
      assert.equal(voteEx.spixWordId, 'len_jon_0188');
      assert.equal(voteEx.alignerMethod, 'kraken_ctc_wfst_v1');

      // 13d. GET /api/campaigns returns all 4 new slugs and dss-isaiah shares 1qisa-a:isaiah:9:6:0
      const list4 = await (await call4('/api/campaigns')).json();
      assert.deepEqual(
        list4.campaigns.map((c) => c.slug),
        ['community-second-witness', 'finish-jonah', 'finish-1john', 'dss-isaiah']
      );
      const dss4 = list4.campaigns.find((c) => c.slug === 'dss-isaiah');
      assert.equal(dss4.totalWords, 1);
      assert.equal(dss4.needsHumanWords, 1);

      // 13e. Open-Science .spix.json v1.1.0 Patch Export
      const exportAll = await (await call4('/api/campaigns/export-spix-patch')).json();
      assert.equal(exportAll.ok, true);
      assert.equal(exportAll.schema_version, '1.1.0');
      assert.equal(exportAll.license, 'CC0-1.0');
      assert.equal(exportAll.source_repo, 'joeyspinny/scripture-pixels');
      assert.equal(exportAll.count, 2);
      assert.equal(exportAll.patches[0].spixWordId, 'len_jon_0001');
      assert.equal(exportAll.patches[0].alignerMethod, 'kraken_ctc_wfst_v1');
      assert.equal(exportAll.patches[0].moeTier, 'tier1_consensus');
      assert.equal(exportAll.patches[0].polygonNorm01.length, 4);
      assert.deepEqual(exportAll.patches[0].confirmedByNames, ['Dr. Elena', 'Prof. Marcus']);

      const export1Jn = await (
        await call4('/api/campaigns/export-spix-patch?campaign=finish-1john')
      ).json();
      assert.equal(export1Jn.ok, true);
      assert.equal(export1Jn.count, 0);
    } finally {
      db4.sqlite.close();
    }

    // 14. "Scroll too hard to read" (verdict: 'unreadable') across vote, word, pool, and campaign queue/verses
    const db5 = createMockD1();
    const env5 = { ...env, DB: db5 };
    const call5 = (pathname, opts = {}) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env5,
        ctx
      );

    try {
      const unreadableSeed = [
        {
          wordKey: '1qisa-a:isaiah:9:6:0',
          manuscriptId: '1qisa-a',
          manuscriptName: 'Great Isaiah Scroll (1QIsaᵃ)',
          language: 'Hebrew',
          folio: 'Col. VIII',
          imagePath: '/images/dss/1qisa-a/col_08.jpg',
          bookId: 'isaiah',
          chapter: 9,
          verse: 6,
          wordIdx: 0,
          origWord: 'כִּי',
          gloss: 'For',
          fullVerseEn: 'For unto us a child is born',
          moeTier: 'dss_cv_ocr',
          aiBoxPct: { x: 60.0, y: 20.0, w: 4.0, h: 2.0 },
          status: 'unvalidated',
        },
        {
          wordKey: '1qisa-a:isaiah:9:6:1',
          manuscriptId: '1qisa-a',
          manuscriptName: 'Great Isaiah Scroll (1QIsaᵃ)',
          language: 'Hebrew',
          folio: 'Col. VIII',
          imagePath: '/images/dss/1qisa-a/col_08.jpg',
          bookId: 'isaiah',
          chapter: 9,
          verse: 6,
          wordIdx: 1,
          origWord: 'יֶלֶד',
          gloss: 'a child',
          fullVerseEn: 'For unto us a child is born',
          moeTier: 'dss_cv_ocr',
          aiBoxPct: { x: 54.0, y: 20.0, w: 4.5, h: 2.0 },
          status: 'unvalidated',
        },
        {
          wordKey: '1qisa-a:isaiah:9:6:2',
          manuscriptId: '1qisa-a',
          manuscriptName: 'Great Isaiah Scroll (1QIsaᵃ)',
          language: 'Hebrew',
          folio: 'Col. VIII',
          imagePath: '/images/dss/1qisa-a/col_08.jpg',
          bookId: 'isaiah',
          chapter: 9,
          verse: 6,
          wordIdx: 2,
          origWord: 'יֻלַּד',
          gloss: 'is born',
          fullVerseEn: 'For unto us a child is born',
          moeTier: 'tier1_consensus',
          aiBoxPct: { x: 48.0, y: 20.0, w: 4.2, h: 2.0 },
          status: 'validated',
          validatedBy: 'super_user',
        },
      ];

      const seed5 = await (
        await call5('/api/validations/seed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
          body: { items: unreadableSeed },
        })
      ).json();
      assert.equal(seed5.ok, true);
      assert.equal(seed5.inserted, 3);

      // 1st 'unreadable' vote sets pending_consensus, exceptionReason='illegible_scroll', 10 XP, damagedVotes=1, unreadableVotes=1
      const ur1Res = await call5('/api/validations/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          wordKey: '1qisa-a:isaiah:9:6:0',
          verdict: 'unreadable',
          voterUid: 'u_scroll_1',
          contributorName: 'Scribe Alpha',
          source: 'campaign_queue',
        },
      });
      assert.equal(ur1Res.status, 200);
      const ur1 = await ur1Res.json();
      assert.equal(ur1.ok, true);
      assert.equal(ur1.status, 'pending_consensus');
      assert.equal(ur1.displayState, 'pending_consensus');
      assert.equal(ur1.exceptionReason, 'illegible_scroll');
      assert.equal(ur1.damagedVotes, 1);
      assert.equal(ur1.unreadableVotes, 1);
      assert.equal(ur1.unreadableCount, 1);
      assert.equal(ur1.userVerdict, 'unreadable');
      assert.equal(ur1.xpEarned, 10);
      assert.equal(ur1.contributor.xp, 10);

      // Stored in word_validation_votes and word_validations.damaged_votes + exception_reason
      const voteRow5 = db5.sqlite
        .prepare(`SELECT verdict FROM word_validation_votes WHERE word_key = ? AND voter_uid = ?`)
        .get('1qisa-a:isaiah:9:6:0', 'u_scroll_1');
      assert.equal(voteRow5.verdict, 'unreadable');
      const wordRow5 = db5.sqlite
        .prepare(`SELECT status, damaged_votes, exception_reason FROM word_validations WHERE word_key = ?`)
        .get('1qisa-a:isaiah:9:6:0');
      assert.equal(wordRow5.status, 'pending_consensus');
      assert.equal(wordRow5.damaged_votes, 1);
      assert.equal(wordRow5.exception_reason, 'illegible_scroll');

      // GET /api/validations/word and /pool hydrate unreadableCount & exceptionReason
      const wordLookup5 = await (
        await call5('/api/validations/word?key=1qisa-a:isaiah:9:6:0&voterUid=u_scroll_1')
      ).json();
      assert.equal(wordLookup5.item.unreadableCount, 1);
      assert.equal(wordLookup5.item.damagedVotes, 1);
      assert.equal(wordLookup5.item.exceptionReason, 'illegible_scroll');
      assert.equal(wordLookup5.item.userVerdict, 'unreadable');

      const poolLookup5 = await (
        await call5('/api/validations/pool?status=pending_consensus')
      ).json();
      assert.equal(poolLookup5.items.length, 1);
      assert.equal(poolLookup5.items[0].unreadableCount, 1);
      assert.equal(poolLookup5.items[0].exceptionReason, 'illegible_scroll');

      // GET /api/campaigns/dss-isaiah?voterUid=u_scroll_1 excludes the word u_scroll_1 voted 'unreadable' on from queue,
      // while keeping ALL words of Isaiah 9:6 in verses[]
      const campU1Ex = await (
        await call5('/api/campaigns/dss-isaiah?voterUid=u_scroll_1&mode=exceptions')
      ).json();
      assert.equal(campU1Ex.ok, true);
      assert.ok(
        campU1Ex.queue.every((q) => q.wordKey !== '1qisa-a:isaiah:9:6:0'),
        'Word voted unreadable by voterUid must be excluded from their active queue (mode=exceptions)'
      );
      assert.equal(campU1Ex.queue.length, 1);
      assert.equal(campU1Ex.queue[0].wordKey, '1qisa-a:isaiah:9:6:1');

      const campU1All = await (
        await call5('/api/campaigns/dss-isaiah?voterUid=u_scroll_1&mode=all')
      ).json();
      assert.ok(
        campU1All.queue.every((q) => q.wordKey !== '1qisa-a:isaiah:9:6:0'),
        'Word voted unreadable by voterUid must be excluded from their active queue (mode=all)'
      );

      const isa96U1 = campU1Ex.verses.find((v) => v.chapter === 9 && v.verse === 6);
      assert.ok(isa96U1);
      assert.equal(isa96U1.words.length, 3, 'verses must still return ALL words of the verse');
      const w0InVerse = isa96U1.words.find((w) => w.wordIdx === 0);
      assert.equal(w0InVerse.userVerdict, 'unreadable');
      assert.equal(w0InVerse.unreadableCount, 1);
      assert.equal(w0InVerse.exceptionReason, 'illegible_scroll');
      assert.equal(w0InVerse.origWord, 'כִּי');
      assert.equal(w0InVerse.gloss, 'For');
      assert.equal(w0InVerse.manuscriptId, '1qisa-a');
      assert.equal(w0InVerse.folio, 'Col. VIII');
      assert.ok(w0InVerse.displayBoxPct);

      // A second voter who hasn't voted yet sees it prioritized in queue with illegible_scroll metadata
      const campU2Ex = await (
        await call5('/api/campaigns/dss-isaiah?voterUid=u_scroll_2&mode=exceptions')
      ).json();
      assert.equal(campU2Ex.queue[0].wordKey, '1qisa-a:isaiah:9:6:0');
      assert.equal(campU2Ex.queue[0].exceptionReason, 'illegible_scroll');
      assert.equal(campU2Ex.queue[0].unreadableCount, 1);

      // Activity feed records readable message
      assert.ok(
        campU2Ex.recentActivity.some((a) => a.message.includes('too hard to read')),
        'Activity feed should format unreadable vote cleanly'
      );

      // Combined damaged + unreadable votes >= 3 rejects the word with community_consensus
      const dmg2 = await (
        await call5('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            wordKey: '1qisa-a:isaiah:9:6:0',
            verdict: 'damaged',
            voterUid: 'u_scroll_2',
            source: 'campaign_queue',
          },
        })
      ).json();
      assert.equal(dmg2.status, 'pending_consensus');
      assert.equal(dmg2.damagedVotes, 2);
      assert.equal(dmg2.unreadableVotes, 1);

      const ur3 = await (
        await call5('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            wordKey: '1qisa-a:isaiah:9:6:0',
            verdict: 'unreadable',
            voterUid: 'u_scroll_3',
            source: 'campaign_queue',
          },
        })
      ).json();
      assert.equal(ur3.status, 'rejected');
      assert.equal(ur3.displayState, 'rejected');
      assert.equal(ur3.validatedBy, 'community_consensus');
      assert.equal(ur3.exceptionReason, 'illegible_scroll');
      assert.equal(ur3.damagedVotes, 3);
      assert.equal(ur3.unreadableVotes, 2);
      assert.equal(ur3.xpEarned, 10);

      // Once rejected, a 4th user doesn't see it in queue, yet verses[] still includes all 3 words
      const campU4Ex = await (
        await call5('/api/campaigns/dss-isaiah?voterUid=u_scroll_4&mode=exceptions')
      ).json();
      assert.ok(campU4Ex.queue.every((q) => q.wordKey !== '1qisa-a:isaiah:9:6:0'));
      const isa96U4 = campU4Ex.verses.find((v) => v.chapter === 9 && v.verse === 6);
      assert.equal(isa96U4.words.length, 3);
      assert.equal(isa96U4.words[0].status, 'rejected');

      // Already-validated word keeps status='validated' and original exceptionReason=null when voted 'unreadable'
      const urOnValidated = await (
        await call5('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            wordKey: '1qisa-a:isaiah:9:6:2',
            verdict: 'unreadable',
            voterUid: 'u_scroll_1',
            source: 'campaign_verse',
          },
        })
      ).json();
      assert.equal(urOnValidated.status, 'validated');
      assert.equal(urOnValidated.validatedBy, 'super_user');
      assert.equal(urOnValidated.exceptionReason, null);
      assert.equal(urOnValidated.unreadableVotes, 1);
      assert.equal(urOnValidated.damagedVotes, 1);
      assert.equal(urOnValidated.xpEarned, 10);
    } finally {
      db5.sqlite.close();
    }

    // 15. Caching (in-isolate TTL + Cloudflare caches.default + write invalidation) & single-scan GET /api/campaigns + getValidationPoolStats()
    const db6 = createMockD1();
    const wrapDbWithCounter = (innerDb) => {
      const queries = [];
      const wrapStmt = (stmt) => ({
        ...stmt,
        bind(...args) {
          return wrapStmt(stmt.bind(...args));
        },
        async first(colName) {
          queries.push(stmt._sql);
          return stmt.first(colName);
        },
        async all() {
          queries.push(stmt._sql);
          return stmt.all();
        },
        async run() {
          queries.push(stmt._sql);
          return stmt.run();
        },
      });
      return {
        sqlite: innerDb.sqlite,
        queries,
        resetQueries() {
          queries.length = 0;
        },
        prepare(sql) {
          return wrapStmt(innerDb.prepare(sql));
        },
        async batch(stmts) {
          for (const st of stmts) queries.push(st._sql);
          return innerDb.batch(stmts);
        },
      };
    };

    const createMockEdgeCache = () => {
      const store = new Map();
      return {
        store,
        async match(req) {
          const key = typeof req === 'string' ? req : req.url;
          const entry = store.get(key);
          return entry ? entry.clone() : undefined;
        },
        async put(req, res) {
          const key = typeof req === 'string' ? req : req.url;
          store.set(key, res.clone());
        },
        async delete(req) {
          const key = typeof req === 'string' ? req : req.url;
          return store.delete(key);
        },
      };
    };

    const originalCaches = globalThis.caches;
    const mockEdgeCache = createMockEdgeCache();
    globalThis.caches = { default: mockEdgeCache };

    try {
      const db6IsolateA = wrapDbWithCounter(db6);
      const db6IsolateB = wrapDbWithCounter(db6); // Shares underlying sqlite, empty isolate cache -> exercises caches.default
      const env6A = { ...env, DB: db6IsolateA };
      const env6B = { ...env, DB: db6IsolateB };
      const call6A = (pathname, opts = {}) =>
        worker.fetch(
          new Request(`${baseUrl}${pathname}`, {
            method: opts.method || 'GET',
            headers: opts.headers || {},
            body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          }),
          env6A,
          ctx
        );
      const call6B = (pathname, opts = {}) =>
        worker.fetch(
          new Request(`${baseUrl}${pathname}`, {
            method: opts.method || 'GET',
            headers: opts.headers || {},
            body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          }),
          env6B,
          ctx
        );

      const seedRes6 = await call6A('/api/validations/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
        body: {
          items: [
            {
              wordKey: 'leningrad-codex:jonah:1:1:0',
              manuscriptId: 'leningrad-codex',
              manuscriptName: 'Leningrad Codex',
              language: 'Hebrew',
              imagePath: '/images/leningrad/jonah_1.jpg',
              bookId: 'jonah',
              chapter: 1,
              verse: 1,
              wordIdx: 0,
              origWord: 'וַיְהִי',
              gloss: 'Now it came to pass',
              moeTier: 'tier1_consensus',
              aiBoxPct: { x: 10, y: 10, w: 5, h: 3 },
            },
            {
              wordKey: 'leningrad-codex:jonah:1:1:1',
              manuscriptId: 'leningrad-codex',
              manuscriptName: 'Leningrad Codex',
              language: 'Hebrew',
              imagePath: '/images/leningrad/jonah_1.jpg',
              bookId: 'jonah',
              chapter: 1,
              verse: 1,
              wordIdx: 1,
              origWord: 'דְּבַר',
              gloss: 'the word of',
              moeTier: 'tier1_consensus',
              aiBoxPct: { x: 16, y: 10, w: 5, h: 3 },
            },
          ],
        },
      });
      assert.equal(seedRes6.status, 200);

      // 15a. First GET /api/campaigns -> MISS, single scan of word_validations, public max-age=30 SWR=60
      db6IsolateA.resetQueries();
      const campMiss = await call6A('/api/campaigns');
      assert.equal(campMiss.status, 200);
      assert.equal(campMiss.headers.get('X-Cache'), 'MISS');
      assert.equal(
        campMiss.headers.get('Cache-Control'),
        'public, max-age=30, stale-while-revalidate=60'
      );
      const wordValScans = db6IsolateA.queries.filter(
        (q) => /\bFROM\s+word_validations\b/i.test(q) && !/\bINNER\s+JOIN\b/i.test(q)
      );
      assert.equal(
        wordValScans.length,
        1,
        'GET /api/campaigns must scan word_validations only once (single pass)'
      );
      const campMissJson = await campMiss.json();
      assert.equal(campMissJson.globalStats.totalWords, 2);
      assert.equal(campMissJson.globalStats.confirmedWords, 0);

      // 15b. Repeat GET /api/campaigns on same isolate -> HIT-ISOLATE with 0 D1 queries
      db6IsolateA.resetQueries();
      const campIsoHit = await call6A('/api/campaigns');
      assert.equal(campIsoHit.status, 200);
      assert.equal(campIsoHit.headers.get('X-Cache'), 'HIT-ISOLATE');
      assert.equal(db6IsolateA.queries.length, 0, 'Isolate cache hit must execute 0 D1 queries');

      // 15c. Cold second isolate -> HIT-EDGE from caches.default with 0 D1 queries
      db6IsolateB.resetQueries();
      const campEdgeHit = await call6B('/api/campaigns');
      assert.equal(campEdgeHit.status, 200);
      assert.equal(campEdgeHit.headers.get('X-Cache'), 'HIT-EDGE');
      assert.equal(db6IsolateB.queries.length, 0, 'Edge cache hit must execute 0 D1 queries');

      // 15d. getValidationPoolStats() warmed from campaigns & cached for 60s on /api/validations/pool
      db6IsolateA.resetQueries();
      const poolRes1 = await call6A('/api/validations/pool?book=jonah');
      assert.equal(poolRes1.status, 200);
      const poolStatsQueryCount = db6IsolateA.queries.filter(
        (q) => /SUM\(CASE WHEN status = 'validated'/i.test(q) && !/GROUP BY manuscript_id/i.test(q)
      ).length;
      assert.equal(
        poolStatsQueryCount,
        0,
        'getValidationPoolStats() should serve from 60s isolate cache without re-scanning word_validations'
      );

      // 15e. Write invalidation: vote invalidates both isolate & caches.default and poolStats
      const vote6 = await call6A('/api/validations/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
        body: {
          wordKey: 'leningrad-codex:jonah:1:1:0',
          verdict: 'yes',
          voterUid: 'u_cache_1',
          contributorName: 'Scribe Cache',
        },
      });
      assert.equal(vote6.status, 200);
      const vote6Json = await vote6.json();
      assert.equal(vote6Json.poolStats.validatedCount, 1, 'poolStats cache invalidated on vote');
      assert.equal(
        mockEdgeCache.store.has(`${baseUrl}/__cache/api/campaigns`),
        false,
        'caches.default entry for /api/campaigns must be deleted on vote'
      );

      db6IsolateA.resetQueries();
      const campAfterVote = await call6A('/api/campaigns');
      assert.equal(campAfterVote.headers.get('X-Cache'), 'MISS');
      const campAfterVoteJson = await campAfterVote.json();
      assert.equal(campAfterVoteJson.globalStats.confirmedWords, 1);
      assert.equal(campAfterVoteJson.globalStats.totalVotes, 1);

      // Contributor profile update also invalidates /api/campaigns cache (and stays anonymous until opted in)
      await call6A('/api/contributors/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { voterUid: 'u_cache_1', displayName: 'Renamed Scribe' },
      });
      const campAfterProfile = await call6A('/api/campaigns');
      assert.equal(campAfterProfile.headers.get('X-Cache'), 'MISS');
      const campAfterProfileJson = await campAfterProfile.json();
      assert.equal(campAfterProfileJson.leaderboard[0].isAnonymous, true);
      assert.ok(campAfterProfileJson.leaderboard[0].displayName.startsWith('Anonymous '));

      // Opt-in via PATCH /api/auth/profile invalidates /api/campaigns cache & reveals 'Renamed Scribe'
      await call6A('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: { anonUid: 'u_cache_1', showOnLeaderboard: true },
      });
      const campAfterOptIn = await call6A('/api/campaigns');
      assert.equal(campAfterOptIn.headers.get('X-Cache'), 'MISS');
      const campAfterOptInJson = await campAfterOptIn.json();
      assert.equal(campAfterOptInJson.leaderboard[0].displayName, 'Renamed Scribe');
      assert.equal(campAfterOptInJson.leaderboard[0].isAnonymous, false);

      // 16. /api/dashboard/stats single-scan optimization + 120s query-param cache + feedback invalidation
      const now6 = Date.now();
      await call6A('/api/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'mobile',
          anonUserId: 'u_ana_m1',
          sessionId: 's_ana_m1',
          events: [
            { type: 'scroll_open', screen: 'scroll', bookId: 'jonah', durationMs: 4000, ts: now6 - 1000 },
            { type: 'click', screen: 'scroll', bookId: 'jonah', nx: 0.5, ny: 0.5, ts: now6 - 500 },
          ],
        },
      });
      await call6A('/api/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'web',
          anonUserId: 'u_ana_w1',
          sessionId: 's_ana_w1',
          events: [
            { type: 'page_view', screen: 'landing', durationMs: 2500, ts: now6 - 3 * 86_400_000 },
          ],
        },
      });

      // Cold isolate B: first GET /api/dashboard/stats?app=all&range=all -> MISS, at most 2 events queries (1 scan + LIMIT 20)
      db6IsolateB.resetQueries();
      const dashMiss = await call6B('/api/dashboard/stats?app=all&range=all', {
        headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
      });
      assert.equal(dashMiss.status, 200);
      assert.equal(dashMiss.headers.get('X-Cache'), 'MISS');
      const eventsQueriesCount = db6IsolateB.queries.filter((q) => /\bFROM\s+events\b/i.test(q)).length;
      assert.ok(
        eventsQueriesCount <= 2,
        `Expected <=2 queries against events (1 scan + 1 LIMIT 20), got ${eventsQueriesCount}`
      );
      const dashMissJson = await dashMiss.json();
      assert.equal(dashMissJson.overview.totalEvents, 3);
      assert.equal(dashMissJson.overview.totalClicks, 1);
      assert.equal(dashMissJson.overview.appSplit.mobile.events, 2);
      assert.equal(dashMissJson.overview.appSplit.web.events, 1);

      // Repeat same query params on isolate B -> HIT-ISOLATE with 0 D1 queries
      db6IsolateB.resetQueries();
      const dashIsoHit = await call6B('/api/dashboard/stats?app=all&range=all', {
        headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
      });
      assert.equal(dashIsoHit.headers.get('X-Cache'), 'HIT-ISOLATE');
      assert.equal(db6IsolateB.queries.length, 0);

      // Different query params -> separate cache key -> MISS, filtered accurately
      const dashMobile24h = await call6B('/api/dashboard/stats?app=mobile&range=24h', {
        headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
      });
      assert.equal(dashMobile24h.headers.get('X-Cache'), 'MISS');
      const dashMobileJson = await dashMobile24h.json();
      assert.equal(dashMobileJson.overview.totalEvents, 2);
      assert.equal(dashMobileJson.overview.uniqueUsersAllTime, 1);

      // Isolate A (cold for dashboard stats) hits caches.default -> HIT-EDGE with 0 D1 queries
      db6IsolateA.resetQueries();
      const dashEdgeHit = await call6A('/api/dashboard/stats?app=all&range=all', {
        headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
      });
      assert.equal(dashEdgeHit.headers.get('X-Cache'), 'HIT-EDGE');
      assert.equal(db6IsolateA.queries.length, 0);

      // Feedback write invalidates dashboard stats cache across isolate & edge
      const fbInvalidateRes = await call6A('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'web',
          anonUserId: 'u_ana_w1',
          sessionId: 's_ana_w1',
          category: 'UI',
          text: 'Small typo in header',
        },
      });
      assert.equal(fbInvalidateRes.status, 201);
      await Promise.allSettled(waitUntilPromises);

      const dashAfterFb = await call6A('/api/dashboard/stats?app=all&range=all', {
        headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
      });
      assert.equal(dashAfterFb.headers.get('X-Cache'), 'MISS');
      const dashAfterFbJson = await dashAfterFb.json();
      assert.equal(dashAfterFbJson.overview.feedback.total, 1);

      // 17. Covering indexes, optimized daily_usage cron query plan, and batched 30d events retention pruning
      const indexNames = new Set(
        db6.sqlite
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
          .all()
          .map((r) => r.name)
      );
      for (const expectedIdx of [
        'idx_events_ts_user',
        'idx_events_app_ts_user',
        'idx_events_app_user_ts',
        'idx_users_first_seen',
        'idx_sessions_app_user',
        'idx_sessions_app_last_active',
        'idx_word_validations_status_valby',
      ]) {
        assert.ok(indexNames.has(expectedIdx), `Missing covering index ${expectedIdx}`);
      }

      // Verify ROLLUP_SQL uses covering index SEARCH rather than full-table SCAN on events/users
      const planRows = db6.sqlite
        .prepare(
          'EXPLAIN QUERY PLAN ' +
            ROLLUP_SQL.replace(/^INSERT OR REPLACE INTO daily_usage \([^)]+\)\s*/i, '')
        )
        .all(-480 * 60_000, now6 - 3 * 86_400_000, now6);
      const planDetails = planRows.map((r) => r.detail).join('\n');
      assert.ok(
        planDetails.includes('SEARCH users USING COVERING INDEX idx_users_first_seen'),
        `Expected ROLLUP_SQL to use idx_users_first_seen, got:\n${planDetails}`
      );
      assert.ok(
        !/\bSCAN\s+(?:events|ev|users)\b/i.test(planDetails),
        `ROLLUP_SQL should not full-scan events or users:\n${planDetails}`
      );

      // Seed 2,005 raw events at 35 days ago (>30d retention) + verify batched LIMIT 2000 pruning
      const db7 = createMockD1();
      try {
        // Drop covering indexes on db7 to verify ensureSchema() creates them dynamically
        db7.sqlite.exec(`
          DROP INDEX IF EXISTS idx_events_ts_user;
          DROP INDEX IF EXISTS idx_events_app_ts_user;
          DROP INDEX IF EXISTS idx_events_app_user_ts;
          DROP INDEX IF EXISTS idx_users_first_seen;
          DROP INDEX IF EXISTS idx_sessions_app_user;
          DROP INDEX IF EXISTS idx_sessions_app_last_active;
          DROP INDEX IF EXISTS idx_word_validations_status_valby;
        `);
        const oldTs = now6 - 35 * 86_400_000;
        const oldDay = dayKey(oldTs, -480);
        db7.sqlite
          .prepare(
            `INSERT INTO users (anon_user_id, first_app, last_app, first_seen, last_seen)
             VALUES ('u_old_1', 'mobile', 'mobile', ?, ?), ('u_recent_1', 'web', 'web', ?, ?)`
          )
          .run(oldTs, oldTs, now6 - 1000, now6 - 1000);
        db7.sqlite
          .prepare(
            `INSERT INTO sessions (session_id, anon_user_id, app, started_at, last_active_at, total_dwell_ms)
             VALUES ('s_old_1', 'u_old_1', 'mobile', ?, ?, 60000), ('s_recent_1', 'u_recent_1', 'web', ?, ?, 30000)`
          )
          .run(oldTs, oldTs, now6 - 1000, now6 - 1000);

        const insEv = db7.sqlite.prepare(
          `INSERT INTO events (app, anon_user_id, session_id, type, screen, duration_ms, ts)
           VALUES (?, ?, ?, 'click', 'scroll', ?, ?)`
        );
        db7.sqlite.exec('BEGIN IMMEDIATE');
        for (let i = 0; i < 2005; i += 1) {
          insEv.run('mobile', 'u_old_1', 's_old_1', 100, oldTs + i);
        }
        insEv.run('web', 'u_recent_1', 's_recent_1', 5000, now6 - 3_600_000);
        insEv.run('web', 'u_recent_1', 's_recent_1', 5000, now6 - 1000);
        db7.sqlite.exec('COMMIT');

        const env7 = { ...env, DB: db7, USAGE_TZ_OFFSET_MINUTES: '-480' };
        // Run 1: refreshes daily_usage first, then prunes at most 2000 expired events (leaving 5 old + 2 recent = 7)
        await worker.scheduled({ cron: '7 * * * *' }, env7, ctx);
        const db7Indexes = new Set(
          db7.sqlite
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
            .all()
            .map((r) => r.name)
        );
        assert.ok(db7Indexes.has('idx_events_ts_user'), 'ensureSchema() must recreate idx_events_ts_user');
        assert.ok(db7Indexes.has('idx_users_first_seen'), 'ensureSchema() must recreate idx_users_first_seen');
        assert.ok(db7Indexes.has('idx_events_app_user_ts'), 'ensureSchema() must recreate idx_events_app_user_ts');
        assert.ok(db7Indexes.has('idx_events_app_ts_user'), 'ensureSchema() must recreate idx_events_app_ts_user');
        const countAfterRun1 = db7.sqlite.prepare(`SELECT COUNT(*) AS c FROM events`).get().c;
        assert.equal(
          countAfterRun1,
          7,
          'First cron run must prune at most 2000 expired events (2005 old + 2 recent -> 7 left)'
        );
        const oldDailyRow = db7.sqlite
          .prepare(`SELECT users, new_users, events FROM daily_usage WHERE day = ? AND app = 'mobile'`)
          .get(oldDay);
        assert.ok(oldDailyRow, 'daily_usage snapshot must be written before old events are pruned');
        assert.equal(oldDailyRow.users, 1);
        assert.equal(oldDailyRow.new_users, 1);
        assert.equal(oldDailyRow.events, 2005);

        // Run 2: prunes remaining 5 expired events, leaving only the 2 recent events
        await worker.scheduled({ cron: '7 * * * *' }, env7, ctx);
        const countAfterRun2 = db7.sqlite.prepare(`SELECT COUNT(*) AS c FROM events`).get().c;
        assert.equal(countAfterRun2, 2, 'Second cron run must prune remaining 5 expired events');

        // Verify EXPLAIN QUERY PLAN for need7dQuery and ROLLUP_SQL after ANALYZE on a populated multi-row table
        db7.sqlite.exec('BEGIN IMMEDIATE');
        for (let i = 0; i < 400; i += 1) {
          insEv.run(i % 2 ? 'mobile' : 'web', `u_pop_${i % 25}`, 's_recent_1', 100, now6 - (i % 20) * 86_400_000);
        }
        db7.sqlite.exec('COMMIT');
        db7.sqlite.exec('ANALYZE');

        const need7dAllPlan = db7.sqlite
          .prepare(
            'EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT +anon_user_id) AS c FROM events WHERE ts >= ?'
          )
          .all(now6 - 7 * 86_400_000)
          .map((r) => r.detail)
          .join('\n');
        assert.ok(
          need7dAllPlan.includes('SEARCH events USING COVERING INDEX idx_events_ts_user'),
          `Expected 7d all-app query to use idx_events_ts_user, got:\n${need7dAllPlan}`
        );

        const need7dAppPlan = db7.sqlite
          .prepare(
            'EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT +anon_user_id) AS c FROM events WHERE app = ? AND ts >= ?'
          )
          .all('mobile', now6 - 7 * 86_400_000)
          .map((r) => r.detail)
          .join('\n');
        assert.ok(
          need7dAppPlan.includes('SEARCH events USING COVERING INDEX idx_events_app_ts_user'),
          `Expected 7d app-filtered query to use idx_events_app_ts_user, got:\n${need7dAppPlan}`
        );

        const oldDailyRowAfter = db7.sqlite
          .prepare(`SELECT users, new_users, events FROM daily_usage WHERE day = ? AND app = 'mobile'`)
          .get(oldDay);
        assert.equal(
          oldDailyRowAfter.events,
          2005,
          'Historical daily_usage snapshot must survive after old raw events are pruned'
        );
      } finally {
        db7.sqlite.close();
      }
    } finally {
      globalThis.caches = originalCaches;
      db6.sqlite.close();
    }


    // 17. Optional OAuth (Google + GitHub), Magic-Link, 5-Tier Engagement Ladder,
    //     Optional-Name Leaderboard & Automatic Notifications
    const db8 = createMockD1();
    const envNoOAuth = { ...env, DB: db8 };
    const envOAuth = {
      ...env,
      DB: db8,
      GOOGLE_CLIENT_ID: 'g-client-id',
      GOOGLE_CLIENT_SECRET: 'g-client-secret',
      GITHUB_OAUTH_CLIENT_ID: 'gh-client-id',
      GITHUB_OAUTH_CLIENT_SECRET: 'gh-client-secret',
      AUTH_SESSION_SECRET: 'test-auth-hmac-secret',
      EMAIL_FROM: 'SOURCES Bible <noreply@sourcesbible.org>',
    };
    const envOAuthWebhook = {
      ...env,
      DB: db8,
      GOOGLE_CLIENT_ID: 'g-client-id',
      GOOGLE_CLIENT_SECRET: 'g-client-secret',
      AUTH_SESSION_SECRET: 'test-auth-hmac-secret',
      MAIL_WEBHOOK_URL: 'https://script.google.com/macros/s/test-relay/exec',
      MAIL_WEBHOOK_SECRET: 'test-mail-webhook-secret',
    };
    const call8 = (pathname, opts = {}, customEnv = envOAuth) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body:
            opts.body !== undefined
              ? typeof opts.body === 'string'
                ? opts.body
                : JSON.stringify(opts.body)
              : undefined,
        }),
        customEnv,
        ctx
      );

    try {
      // 15a. CORS preflight allows Authorization and PATCH
      const authCorsRes = await call8('/api/auth/profile', { method: 'OPTIONS' });
      assert.equal(authCorsRes.status, 204);
      assert.ok(
        (authCorsRes.headers.get('Access-Control-Allow-Methods') || '').includes('PATCH'),
        'CORS must allow PATCH method'
      );
      assert.ok(
        (authCorsRes.headers.get('Access-Control-Allow-Headers') || '').includes('Authorization'),
        'CORS must allow Authorization header'
      );

      // 15b. /api/auth/providers & 503 when unconfigured (Resend sandbox onboarding@resend.dev must NOT advertise public magicLink)
      const provUnconf = await (await call8('/api/auth/providers', {}, envNoOAuth)).json();
      assert.equal(provUnconf.ok, true);
      assert.deepEqual(provUnconf.providers, { google: false, github: false, magicLink: false });
      assert.equal(provUnconf.nativeCallbackScheme, 'sourcesbible://auth/callback');
      assert.equal(provUnconf.authOptional, true);

      // Magic link POST must cleanly return 503 when only Resend sandbox sender is configured
      const sandboxMlRes = await call8(
        '/api/auth/magic-link',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { email: 'reader@example.com' },
        },
        envNoOAuth
      );
      assert.equal(sandboxMlRes.status, 503);
      assert.equal((await sandboxMlRes.json()).error, 'magic_link_not_configured');

      // Apps Script MAIL_WEBHOOK_URL turns magicLink back ON even when EMAIL_FROM is still onboarding@resend.dev
      const provWebhook = await (await call8('/api/auth/providers', {}, envOAuthWebhook)).json();
      assert.deepEqual(provWebhook.providers, { google: true, github: false, magicLink: true });

      const startUnconfRes = await call8(
        '/api/auth/start/google?redirect=https://sources-bible.pages.dev/',
        {},
        envNoOAuth
      );
      assert.equal(startUnconfRes.status, 503);
      const startUnconfJson = await startUnconfRes.json();
      assert.equal(startUnconfJson.error, 'provider_not_configured');

      const provConf = await (await call8('/api/auth/providers')).json();
      assert.deepEqual(provConf.providers, { google: true, github: true, magicLink: true });

      // Open redirect rejection & GitHub Pages allowlist
      const evilRedirectRes = await call8(
        '/api/auth/start/google?redirect=https://evil.example.com/steal'
      );
      assert.equal(evilRedirectRes.status, 400);
      assert.equal((await evilRedirectRes.json()).error, 'invalid_redirect');

      const evilGhPagesRes = await call8(
        '/api/auth/start/google?redirect=https://joeyspinny.github.io/other-repo/'
      );
      assert.equal(evilGhPagesRes.status, 400);
      assert.equal((await evilGhPagesRes.json()).error, 'invalid_redirect');

      const ghPagesWebStart = await call8(
        '/api/auth/start/google?redirect=https://joeyspinny.github.io/SOURCES-Bible-Web/'
      );
      assert.equal(ghPagesWebStart.status, 302);
      const ghPagesMobileStart = await call8(
        '/api/auth/start/google?redirect=https://joeyspinny.github.io/SOURCES-Bible-Mobile/'
      );
      assert.equal(ghPagesMobileStart.status, 302);

      // 15c. Guest engagement milestones & 1-time deduplication before login (anon_guest_merge)
      const gEv1 = await (
        await call8('/api/engagement/event', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { anonUid: 'anon_guest_merge', eventKey: 'explore_3d_bible' },
        })
      ).json();
      assert.equal(gEv1.ok, true);
      assert.equal(gEv1.recorded, true);
      assert.equal(gEv1.xpAwarded, 15);
      assert.equal(gEv1.engagement.tier.level, 1);
      assert.equal(gEv1.engagement.tier.name, 'Explorer');

      const gEvDup = await (
        await call8('/api/engagement/event', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { anonUid: 'anon_guest_merge', eventKey: 'explore_3d_bible' },
        })
      ).json();
      assert.equal(gEvDup.recorded, false);
      assert.equal(gEvDup.deduplicated, true);
      assert.equal(gEvDup.xpAwarded, 0);
      assert.equal(gEvDup.engagement.xp, 15);

      // 15d. Google OAuth start -> callback (tampered state fails 400, valid state merges anonUid & redirects with auth_token)
      const gStartRes = await call8(
        '/api/auth/start/google?redirect=https://sources-bible.pages.dev/&anonUid=anon_guest_merge&platform=web'
      );
      assert.equal(gStartRes.status, 302);
      const gAuthLoc = new URL(gStartRes.headers.get('Location'));
      assert.equal(gAuthLoc.hostname, 'accounts.google.com');
      const gState = gAuthLoc.searchParams.get('state');
      assert.ok(gState && gState.includes('.'));

      const tamperedCb = await call8(
        `/api/auth/callback/google?code=g_code_1&state=${encodeURIComponent(gState.slice(0, -4) + '0000')}`
      );
      assert.equal(tamperedCb.status, 400);

      const gCbRes = await call8(
        `/api/auth/callback/google?code=g_code_1&state=${encodeURIComponent(gState)}`
      );
      assert.equal(gCbRes.status, 302);
      const gRedirectLoc = new URL(gCbRes.headers.get('Location'));
      assert.equal(gRedirectLoc.origin, 'https://sources-bible.pages.dev');
      const googleToken = gRedirectLoc.searchParams.get('auth_token');
      assert.ok(googleToken && googleToken.startsWith('sbt_'));

      // Verify /api/auth/me resolves merged XP and defaults showOnLeaderboard to false
      const gMe = await (
        await call8('/api/auth/me', {
          headers: { Authorization: `Bearer ${googleToken}` },
        })
      ).json();
      assert.equal(gMe.ok, true);
      assert.equal(gMe.authenticated, true);
      assert.equal(gMe.user.provider, 'google');
      assert.equal(gMe.user.email, 'miriam@example.com');
      assert.equal(gMe.user.showOnLeaderboard, false);
      assert.equal(gMe.engagement.xp, 15, 'Merged anonymous explore_3d_bible event into Google account');
      assert.equal(gMe.engagement.showOnLeaderboard, false);

      // 15e. GitHub OAuth native callback -> sourcesbible://auth/callback?auth_token=...
      const ghStartRes = await call8(
        '/api/auth/start/github?redirect=sourcesbible://auth/callback&anonUid=anon_gh_1&platform=native'
      );
      assert.equal(ghStartRes.status, 302);
      const ghAuthLoc = new URL(ghStartRes.headers.get('Location'));
      assert.equal(ghAuthLoc.hostname, 'github.com');
      const ghState = ghAuthLoc.searchParams.get('state');

      const ghCbRes = await call8(
        `/api/auth/callback/github?code=gh_code_99&state=${encodeURIComponent(ghState)}`
      );
      assert.equal(ghCbRes.status, 302);
      const ghNativeLoc = ghCbRes.headers.get('Location');
      assert.ok(ghNativeLoc.startsWith('sourcesbible://auth/callback?auth_token=sbt_'));
      const ghToken = new URL(ghNativeLoc).searchParams.get('auth_token');
      const ghMe = await (
        await call8('/api/auth/me', {
          headers: { Authorization: `Bearer ${ghToken}` },
        })
      ).json();
      assert.equal(ghMe.user.provider, 'github');
      assert.equal(ghMe.user.email, 'david@example.com', 'Should resolve primary verified email from /user/emails');
      assert.equal(ghMe.user.displayName, 'David Scribe');

      // 15f. Magic-Link creation via verified Resend domain & via Apps Script MAIL_WEBHOOK_URL,
      //      one-time verification, replay rejection & logout
      const badMlRes = await call8('/api/auth/magic-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { email: 'not-an-email' },
      });
      assert.equal(badMlRes.status, 400);

      // Verify Apps Script webhook delivery path
      const webhookBefore = sentWebhookEmails.length;
      const whMlRes = await call8(
        '/api/auth/magic-link',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            email: 'ruth@example.com',
            displayName: 'Ruth <Scribe>',
            redirectUrl: 'https://sources-bible.pages.dev/',
          },
        },
        envOAuthWebhook
      );
      assert.equal(whMlRes.status, 200);
      assert.equal(sentWebhookEmails.length, webhookBefore + 1);
      const whMail = sentWebhookEmails[sentWebhookEmails.length - 1];
      assert.equal(whMail.body.to, 'ruth@example.com');
      assert.equal(whMail.body.secret, 'test-mail-webhook-secret');
      assert.equal(whMail.body.fromName, 'SOURCES Bible');
      assert.ok(
        whMail.body.html.includes('Hello Ruth') && !whMail.body.html.includes('<Scribe>'),
        'Display name must be sanitized/HTML-escaped'
      );
      assert.ok(
        /https:\/\/\S+\/api\/auth\/magic-verify\?token=\S+/.test(whMail.body.text),
        'Webhook magic-link email should contain verify URL'
      );

      // Verify Resend custom-domain delivery path + one-time verification + replay rejection
      const emailsBeforeMl = sentEmails.length;
      const mlReqRes = await call8('/api/auth/magic-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          email: 'elena@example.com',
          displayName: 'Elena R.',
          redirectUrl: 'http://localhost:5173/',
          anonUid: 'anon_elena_1',
          platform: 'web',
        },
      });
      assert.equal(mlReqRes.status, 200);
      const mlReqJson = await mlReqRes.json();
      assert.deepEqual(mlReqJson, { ok: true, sent: true, email: 'elena@example.com' });
      assert.equal(sentEmails.length, emailsBeforeMl + 1);
      const mlEmail = sentEmails[sentEmails.length - 1];
      const verifyMatch = mlEmail.body.text.match(/https:\/\/\S+\/api\/auth\/magic-verify\?token=\S+/);
      assert.ok(verifyMatch, 'Magic-link email should contain verify URL');
      const verifyPath = verifyMatch[0].replace(baseUrl, '');

      const mlVerifyRes = await call8(verifyPath);
      assert.equal(mlVerifyRes.status, 302);
      const mlRedirect = new URL(mlVerifyRes.headers.get('Location'));
      assert.equal(mlRedirect.origin, 'http://localhost:5173');
      const elenaToken = mlRedirect.searchParams.get('auth_token');
      assert.ok(elenaToken && elenaToken.startsWith('sbt_'));

      // Replay must fail 403
      const mlReplayRes = await call8(verifyPath);
      assert.equal(mlReplayRes.status, 403);

      // Logout revokes token
      const logoutRes = await call8('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${elenaToken}` },
      });
      assert.equal(logoutRes.status, 200);
      const afterLogoutMe = await (
        await call8('/api/auth/me', {
          headers: { Authorization: `Bearer ${elenaToken}` },
        })
      ).json();
      assert.equal(afterLogoutMe.authenticated, false);

      // 15g. All 5 Engagement Tiers (Explorer -> Witness -> Scribe -> Steward -> Co-Creator) + Tier-Up Notifications
      // Continue with Miriam's account (currently 15 XP, Level 1 Explorer)
      for (const evKey of [
        'open_manuscript',
        'open_codex_reader',
        'tap_original_word',
        'run_unified_search',
      ]) {
        await call8('/api/engagement/event', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${googleToken}`,
          },
          body: { eventKey: evKey },
        });
      }
      // Now 75 XP (still Tier 1 Explorer), next read_5_minutes (+25) -> 100 XP -> Tier 2 Witness + tier_up notif!
      const tier2Res = await (
        await call8('/api/engagement/event', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${googleToken}`,
          },
          body: { eventKey: 'read_5_minutes' },
        })
      ).json();
      assert.equal(tier2Res.engagement.xp, 100);
      assert.equal(tier2Res.tierUp, true);
      assert.equal(tier2Res.engagement.tier.level, 2);
      assert.equal(tier2Res.engagement.tier.name, 'Witness');
      assert.equal(tier2Res.engagement.counts.milestonesCompleted, 6);

      // Also test David reaching Tier 2 via >= 2 validations (< 100 XP)
      await call8('/api/engagement/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ghToken}` },
        body: { eventKey: 'validate_word' },
      });
      const davidTier2 = await (
        await call8('/api/engagement/event', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ghToken}` },
          body: { eventKey: 'validate_word' },
        })
      ).json();
      assert.equal(davidTier2.engagement.xp, 30);
      assert.equal(davidTier2.engagement.tier.level, 2);
      assert.equal(davidTier2.engagement.tier.name, 'Witness');

      // Miriam reaches Tier 3 Scribe via propose_mapping_fix (+30 -> 130 XP)
      const tier3Res = await (
        await call8('/api/engagement/event', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${googleToken}`,
          },
          body: { eventKey: 'propose_mapping_fix' },
        })
      ).json();
      assert.equal(tier3Res.tierUp, true);
      assert.equal(tier3Res.engagement.tier.level, 3);
      assert.equal(tier3Res.engagement.tier.name, 'Scribe');

      // Miriam reaches Tier 4 Steward via download_offline_pack (+30) + 2 accepted mappings (+100 -> 260 XP)
      await call8('/api/engagement/event', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${googleToken}`,
        },
        body: { eventKey: 'download_offline_pack' },
      });
      await call8('/api/engagement/event', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${googleToken}`,
        },
        body: { eventKey: 'mapping_accepted' },
      });
      const tier4Res = await (
        await call8('/api/engagement/event', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${googleToken}`,
          },
          body: { eventKey: 'mapping_accepted' },
        })
      ).json();
      assert.equal(tier4Res.tierUp, true);
      assert.equal(tier4Res.engagement.tier.level, 4);
      assert.equal(tier4Res.engagement.tier.name, 'Steward');

      // Miriam reaches Tier 5 Co-Creator via feedback_acted_on (+100 -> 360 XP, >=1 accepted mapping AND >=1 acted-on feedback)
      const tier5Res = await (
        await call8('/api/engagement/event', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${googleToken}`,
          },
          body: { eventKey: 'feedback_acted_on' },
        })
      ).json();
      assert.equal(tier5Res.tierUp, true);
      assert.equal(tier5Res.engagement.tier.level, 5);
      assert.equal(tier5Res.engagement.tier.name, 'Co-Creator');
      assert.equal(tier5Res.engagement.nextTier, null);
      assert.equal(tier5Res.engagement.progressPct, 100);

      // 15h. Unified Mobile + Desktop Leaderboard with Privacy-Preserving Anonymous Placeholders
      const lbHidden = await (
        await call8('/api/engagement/leaderboard', {
          headers: { Authorization: `Bearer ${googleToken}` },
        })
      ).json();
      assert.equal(lbHidden.ok, true);
      assert.equal(
        lbHidden.entries.length,
        3,
        'All non-opted-in auth_users (Miriam 360, David 30, Elena 0) must still appear anonymously'
      );
      assert.equal(lbHidden.totalParticipants, 3);
      assert.equal(lbHidden.totalOptedIn, 0);
      for (const entry of lbHidden.entries) {
        assert.equal(entry.isAnonymous, true);
        assert.equal(entry.showOnLeaderboard, false);
        assert.equal(entry.avatarUrl, null);
        assert.ok(entry.displayName.startsWith('Anonymous '));
        assert.ok(!entry.displayName.includes('Miriam'));
        assert.ok(!entry.displayName.includes('David'));
        assert.ok(!entry.displayName.includes('Elena'));
        assert.ok(!entry.displayName.includes('@'));
        assert.equal(typeof entry.tierLevel, 'number');
        assert.equal(typeof entry.tierName, 'string');
        assert.equal(typeof entry.acceptedFixes, 'number');
        assert.equal(typeof entry.validationsCount, 'number');
      }
      assert.equal(lbHidden.entries[0].isSelf, true);
      assert.ok(lbHidden.entries[0].displayName.startsWith('Anonymous Co-Creator #'));
      assert.equal(lbHidden.entries[0].xp, 360);
      assert.equal(lbHidden.entries[1].isSelf, false);
      assert.ok(lbHidden.entries[1].displayName.startsWith('Anonymous Witness #'));
      assert.equal(lbHidden.entries[1].xp, 30);
      assert.ok(lbHidden.self);
      assert.equal(lbHidden.self.rank, 1);
      assert.equal(lbHidden.self.xp, 360);
      assert.equal(lbHidden.self.tier.name, 'Co-Creator');
      assert.equal(lbHidden.self.tierLevel, 5);
      assert.equal(lbHidden.self.tierName, 'Co-Creator');
      assert.equal(lbHidden.self.showOnLeaderboard, false);
      assert.equal(lbHidden.self.isAnonymous, true);
      assert.equal(lbHidden.self.isSelf, true);

      // Opt Miriam in via PATCH /api/auth/profile
      const optInRes = await (
        await call8('/api/auth/profile', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${googleToken}`,
          },
          body: { displayName: 'Scholar Miriam', showOnLeaderboard: true },
        })
      ).json();
      assert.equal(optInRes.ok, true);
      assert.equal(optInRes.user.showOnLeaderboard, true);
      assert.equal(optInRes.user.displayName, 'Scholar Miriam');

      // Opt in a guest contributor too
      await call8('/api/engagement/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { anonUid: 'guest_optin_1', eventKey: 'validate_word' },
      });
      await call8('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: { anonUid: 'guest_optin_1', displayName: 'Guest Naomi', showOnLeaderboard: true },
      });

      // Add an unlinked private contributors row (show_on_leaderboard = 0, must NOT leak real name)
      await call8('/api/contributors/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { voterUid: 'anon_contrib_private', displayName: 'Hidden Contributor' },
      });
      await call8('/api/engagement/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { anonUid: 'anon_contrib_private', eventKey: 'propose_mapping_fix' },
      });

      // Add an unlinked engagement_events-only actor (no contributors or auth_users row, XP > 0)
      await call8('/api/engagement/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { anonUid: 'events_only_actor_1', eventKey: 'read_5_minutes' },
      });

      // Link a contributors row to David (auth_users) and verify zero double-counting / duplicate row
      const davidLinkedContribTs = Date.now();
      db8.sqlite
        .prepare(
          `INSERT INTO contributors (
            voter_uid, display_name, verifications_count, proposals_count, confirmations_count,
            xp, show_on_leaderboard, user_id, last_campaign, updated_at, created_at
          ) VALUES (?, ?, 2, 0, 1, 20, 0, ?, 'finish-jonah', ?, ?)`
        )
        .run('anon_gh_1', 'David Scribe', ghMe.user.id, davidLinkedContribTs, davidLinkedContribTs);

      const lbVisible = await (
        await call8('/api/engagement/leaderboard?anonUid=anon_gh_1', {
          headers: { Authorization: `Bearer ${ghToken}` },
        })
      ).json();
      assert.equal(lbVisible.ok, true);
      assert.equal(lbVisible.totalParticipants, 6, 'Miriam + David(merged) + privateContrib(30) + eventsOnly(25) + Naomi(15) + Elena(0)');
      assert.equal(lbVisible.totalOptedIn, 2, 'Scholar Miriam and Guest Naomi');
      assert.equal(lbVisible.entries.length, 6);

      // Opted-in users show real displayName + isAnonymous: false
      const miriamEntry = lbVisible.entries.find((e) => e.displayName === 'Scholar Miriam');
      assert.ok(miriamEntry);
      assert.equal(miriamEntry.rank, 1);
      assert.equal(miriamEntry.xp, 360);
      assert.equal(miriamEntry.isAnonymous, false);
      assert.equal(miriamEntry.showOnLeaderboard, true);
      assert.equal(miriamEntry.avatarUrl, 'https://example.com/miriam.png');
      assert.equal(miriamEntry.tierLevel, 5);
      assert.equal(miriamEntry.tierName, 'Co-Creator');
      assert.equal(miriamEntry.acceptedFixes, miriamEntry.acceptedMappings);
      assert.equal(miriamEntry.validationsCount, miriamEntry.validations);

      const naomiEntry = lbVisible.entries.find((e) => e.displayName === 'Guest Naomi');
      assert.ok(naomiEntry);
      assert.equal(naomiEntry.xp, 15);
      assert.equal(naomiEntry.isAnonymous, false);
      assert.equal(naomiEntry.showOnLeaderboard, true);

      // Non-opted-in users (David, Hidden Contributor, events_only_actor_1, Elena) NEVER expose real names/emails
      assert.ok(lbVisible.entries.every((e) => e.displayName !== 'David Scribe'));
      assert.ok(lbVisible.entries.every((e) => e.displayName !== 'Hidden Contributor'));
      assert.ok(lbVisible.entries.every((e) => e.displayName !== 'Elena R.'));
      assert.ok(lbVisible.entries.every((e) => !e.displayName.includes('@')));

      // David appears ONCE (auth_users + linked contributors merged without double-counting) and has isSelf: true
      const davidMatches = lbVisible.entries.filter((e) => e.id === ghMe.user.id);
      assert.equal(davidMatches.length, 1);
      const davidEntry = davidMatches[0];
      assert.equal(davidEntry.isSelf, true);
      assert.equal(davidEntry.isAnonymous, true);
      assert.equal(davidEntry.showOnLeaderboard, false);
      assert.equal(davidEntry.avatarUrl, null);
      assert.equal(davidEntry.xp, 30);
      assert.ok(davidEntry.displayName.startsWith('Anonymous Witness #'));

      // Self matches unified rank across leaderboard and /api/engagement/me
      assert.equal(lbVisible.self.displayName, 'David Scribe');
      assert.equal(lbVisible.self.showOnLeaderboard, false);
      assert.equal(lbVisible.self.isAnonymous, true);
      assert.equal(lbVisible.self.rank, davidEntry.rank);
      const davidMe = await (
        await call8('/api/engagement/me?anonUid=anon_gh_1', {
          headers: { Authorization: `Bearer ${ghToken}` },
        })
      ).json();
      assert.equal(davidMe.engagement.rank, davidEntry.rank);

      // Anonymous caller (events_only_actor_1) also gets accurate isSelf and unified rank
      const lbAnonSelf = await (
        await call8('/api/engagement/leaderboard?anonUid=events_only_actor_1')
      ).json();
      const eventsOnlyEntry = lbAnonSelf.entries.find((e) => e.id === 'guest_events_only_actor_1');
      assert.ok(eventsOnlyEntry);
      assert.equal(eventsOnlyEntry.isSelf, true);
      assert.equal(eventsOnlyEntry.isAnonymous, true);
      assert.ok(eventsOnlyEntry.displayName.startsWith('Anonymous Explorer #'));
      assert.equal(eventsOnlyEntry.xp, 25);
      assert.equal(lbAnonSelf.self.rank, eventsOnlyEntry.rank);

      // CampaignHub GET /api/campaigns .leaderboard reflects the exact same unified community & privacy rules
      const campUnifiedLb = await (await call8('/api/campaigns')).json();
      assert.equal(campUnifiedLb.leaderboard.length, 6);
      assert.equal(campUnifiedLb.leaderboard[0].displayName, 'Scholar Miriam');
      assert.equal(campUnifiedLb.leaderboard[0].isAnonymous, false);
      assert.ok(campUnifiedLb.leaderboard.every((e) => e.displayName !== 'David Scribe'));
      assert.ok(campUnifiedLb.leaderboard.every((e) => e.displayName !== 'Hidden Contributor'));
      assert.ok(
        campUnifiedLb.leaderboard.some(
          (e) => e.isAnonymous === true && e.displayName.startsWith('Anonymous ')
        )
      );

      // 15i. Automatic Notification Triggers:
      // 1) POST /api/validations/vote: Proposer proposes fix -> 2nd witness confirms -> promoted === true -> proposer gets mapping_accepted (+50 XP) + notification!
      await call8('/api/validations/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
        body: {
          items: [
            {
              wordKey: '1qisa-a:isaiah:53:5:0',
              manuscriptId: '1qisa-a',
              manuscriptName: 'Great Isaiah Scroll',
              language: 'Hebrew',
              imagePath: '/images/dss/1qisa-a/col_44.jpg',
              bookId: 'isaiah',
              chapter: 53,
              verse: 5,
              wordIdx: 0,
              origWord: 'וְהוּא',
              gloss: 'But he',
              aiBoxPct: { x: 30, y: 40, w: 5, h: 2.5 },
              status: 'unvalidated',
            },
          ],
        },
      });

      const propFixVote = await (
        await call8('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            wordKey: '1qisa-a:isaiah:53:5:0',
            verdict: 'fix',
            proposedBoxPct: { x: 31, y: 40, w: 5.5, h: 2.5 },
            voterUid: 'proposer_u1',
            contributorName: 'Proposer One',
            source: 'campaign_hub',
          },
        })
      ).json();
      assert.equal(propFixVote.status, 'proposed');

      const confirmFixVote = await (
        await call8('/api/validations/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            wordKey: '1qisa-a:isaiah:53:5:0',
            verdict: 'yes',
            voterUid: 'witness_u2',
            contributorName: 'Witness Two',
            source: 'campaign_hub',
          },
        })
      ).json();
      assert.equal(confirmFixVote.promoted, true);

      const proposerEng = await (
        await call8('/api/engagement/me?anonUid=proposer_u1')
      ).json();
      assert.equal(proposerEng.engagement.xp, 80, '30 (propose_mapping_fix) + 50 (mapping_accepted)');
      assert.equal(proposerEng.engagement.counts.acceptedMappings, 1);

      const proposerNotifs = await (
        await call8('/api/notifications?anonUid=proposer_u1')
      ).json();
      assert.equal(proposerNotifs.ok, true);
      assert.ok(proposerNotifs.unreadCount >= 1);
      const mapNotif = proposerNotifs.notifications.find((n) => n.kind === 'mapping_accepted');
      assert.ok(mapNotif);
      assert.equal(mapNotif.xpAwarded, 50);
      assert.ok(mapNotif.deepLink.includes('book=isaiah'));

      // 2) POST /api/bbox-fixes -> Gemini verified -> mapping_accepted notification
      nextGeminiDecision = 'BBOX_VERIFY';
      const bboxWaitBefore = waitUntilPromises.length;
      const bboxAcceptRes = await call8('/api/bbox-fixes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          bookId: 'isaiah',
          bookName: 'Isaiah',
          chapter: 53,
          verse: 11,
          manuscriptId: '1qisa-a',
          manuscriptName: 'Great Isaiah Scroll',
          wordIdx: 2,
          ancientLetters: 'אור',
          originalWord: 'אוֹר',
          gloss: 'light',
          oldBoxPct: { x: 42, y: 61, w: 5, h: 2 },
          newBoxPct: { x: 41.5, y: 60.8, w: 5.5, h: 2.4 },
          oldBoxPx: { x: 420, y: 610, w: 50, h: 20 },
          newBoxPx: { x: 415, y: 608, w: 55, h: 24 },
          anonUid: 'bbox_proposer_1',
        },
      });
      assert.equal(bboxAcceptRes.status, 202);
      await Promise.allSettled(waitUntilPromises.slice(bboxWaitBefore));

      const bboxNotifs = await (
        await call8('/api/notifications?anonUid=bbox_proposer_1')
      ).json();
      assert.ok(
        bboxNotifs.notifications.some((n) => n.kind === 'mapping_accepted' && n.xpAwarded === 50),
        'bbox-fixes verification should emit mapping_accepted notification'
      );

      // 3) POST /api/feedback (with David's token) -> POST /api/feedback/:id/resolve -> feedback_acted_on (+100 XP) + notification!
      nextGeminiDecision = 'NO_BRAINER';
      const fbWaitBefore = waitUntilPromises.length;
      const davidFbRes = await call8('/api/feedback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ghToken}`,
        },
        body: {
          app: 'web',
          anonUserId: 'anon_gh_1',
          sessionId: 's_gh_1',
          category: 'UX',
          text: 'Typo in Codex Sinaiticus subtitle',
          context: { stage: 'codex', bookId: 'john', chapter: 1, verse: 1 },
        },
      });
      assert.equal(davidFbRes.status, 201);
      const davidFbJson = await davidFbRes.json();
      assert.ok(davidFbJson.item.userId, 'Feedback should record authenticated user_id');
      await Promise.allSettled(waitUntilPromises.slice(fbWaitBefore));

      const resolveDavidFb = await call8(`/api/feedback/${davidFbJson.item.id}/resolve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.ADMIN_SECRET}`,
        },
        body: { resolutionNote: 'Fixed subtitle typo.' },
      });
      assert.equal(resolveDavidFb.status, 200);

      const davidNotifs = await (
        await call8('/api/notifications?anonUid=anon_gh_1', {
          headers: { Authorization: `Bearer ${ghToken}` },
        })
      ).json();
      const fbActedNotif = davidNotifs.notifications.find((n) => n.kind === 'feedback_acted_on');
      assert.ok(fbActedNotif, 'Resolving feedback must create feedback_acted_on notification');
      assert.equal(fbActedNotif.title, 'Your product feedback was acted on!');
      assert.equal(fbActedNotif.xpAwarded, 100);
      assert.ok(fbActedNotif.deepLink.includes('book=john'));

      // Mark one notification read + mark all read
      const countBeforeRead = davidNotifs.unreadCount;
      assert.ok(countBeforeRead >= 1);
      const readOne = await (
        await call8('/api/notifications/read', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ghToken}`,
          },
          body: { id: fbActedNotif.id, anonUid: 'anon_gh_1' },
        })
      ).json();
      assert.equal(readOne.ok, true);
      assert.equal(readOne.unreadCount, countBeforeRead - 1);

      const readAll = await (
        await call8('/api/notifications/read-all', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ghToken}`,
          },
          body: { anonUid: 'anon_gh_1' },
        })
      ).json();
      assert.equal(readAll.ok, true);
      assert.equal(readAll.unreadCount, 0);

      // 15j. Zero-downtime lazy migration check on legacy DB without new tables/columns
      const legacySqlite = new DatabaseSync(':memory:');
      legacySqlite.exec(`
        CREATE TABLE users (anon_user_id TEXT PRIMARY KEY, first_app TEXT NOT NULL, last_app TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);
        CREATE TABLE feedback (id TEXT PRIMARY KEY, app TEXT NOT NULL, anon_user_id TEXT NOT NULL, session_id TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', transcript TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'UI', screenshot_file TEXT, audio_file TEXT, audio_mime TEXT, context_json TEXT NOT NULL DEFAULT '{}', triage_json TEXT, decision TEXT, confidence REAL, risk_level TEXT, title TEXT, summary TEXT, reasoning TEXT, suggested_files_json TEXT NOT NULL DEFAULT '[]', action_plan TEXT, status TEXT NOT NULL DEFAULT 'triaging', github_repo TEXT, github_issue_number INTEGER, github_issue_url TEXT, github_dispatch_sent INTEGER NOT NULL DEFAULT 0, owner_note TEXT, decided_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE contributors (voter_uid TEXT PRIMARY KEY, display_name TEXT NOT NULL, verifications_count INTEGER NOT NULL DEFAULT 0, proposals_count INTEGER NOT NULL DEFAULT 0, confirmations_count INTEGER NOT NULL DEFAULT 0, xp INTEGER NOT NULL DEFAULT 0, last_campaign TEXT, updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      `);
      const legacyDb = {
        sqlite: legacySqlite,
        prepare(sql) {
          const makeP = (bound = []) => ({
            bind: (...args) => makeP(args),
            first: async () => legacySqlite.prepare(sql).get(...bound) || null,
            all: async () => ({ success: true, results: legacySqlite.prepare(sql).all(...bound) }),
            run: async () => {
              const info = legacySqlite.prepare(sql).run(...bound);
              return { success: true, meta: { changes: info.changes } };
            },
            _sql: sql,
            _bound: bound,
          });
          return makeP();
        },
        async batch(stmts) {
          const out = [];
          for (const st of stmts) out.push(await st.run());
          return out;
        },
      };
      try {
        const lazyRes = await call8(
          '/api/engagement/event',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: { anonUid: 'legacy_u1', eventKey: 'explore_3d_bible' },
          },
          { ...envOAuth, DB: legacyDb }
        );
        assert.equal(lazyRes.status, 200);
        const lazyJson = await lazyRes.json();
        assert.equal(lazyJson.engagement.xp, 15);
        const contribCols = legacySqlite.prepare(`PRAGMA table_info(contributors)`).all().map((r) => r.name);
        assert.ok(contribCols.includes('show_on_leaderboard'));
        const fbCols = legacySqlite.prepare(`PRAGMA table_info(feedback)`).all().map((r) => r.name);
        assert.ok(fbCols.includes('user_id'));
        const likeTables = legacySqlite
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'improvement_likes'`)
          .all();
        assert.equal(likeTables.length, 1, 'ensureAuthEngagementTables must lazily create improvement_likes');
      } finally {
        legacySqlite.close();
      }

      // 15k. Shipped Improvements & Community Activity Feed + Like Toggle + Strict Attribution Privacy
      // Seed 2 proposed mappings: 1 by opted-out private contributor, 1 by opted-in Guest Naomi
      await call8('/api/validations/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
        body: {
          items: [
            {
              wordKey: '1qisa-a:isaiah:9:6:1',
              manuscriptId: '1qisa-a',
              manuscriptName: 'Great Isaiah Scroll',
              language: 'Hebrew',
              imagePath: '/images/dss/1qisa-a/col_08.jpg',
              bookId: 'isaiah',
              chapter: 9,
              verse: 6,
              wordIdx: 1,
              origWord: 'יֶלֶד',
              gloss: 'a child',
              aiBoxPct: { x: 22, y: 31, w: 5, h: 2.5 },
              status: 'unvalidated',
            },
            {
              wordKey: '1qisa-a:isaiah:40:3:0',
              manuscriptId: '1qisa-a',
              manuscriptName: 'Great Isaiah Scroll',
              language: 'Hebrew',
              imagePath: '/images/dss/1qisa-a/col_33.jpg',
              bookId: 'isaiah',
              chapter: 40,
              verse: 3,
              wordIdx: 0,
              origWord: 'קוֹל',
              gloss: 'A voice',
              aiBoxPct: { x: 40, y: 20, w: 5, h: 2.5 },
              status: 'unvalidated',
            },
          ],
        },
      });

      await call8('/api/validations/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          wordKey: '1qisa-a:isaiah:9:6:1',
          verdict: 'fix',
          proposedBoxPct: { x: 22.5, y: 31.2, w: 5.4, h: 2.6 },
          voterUid: 'anon_private_prop',
          contributorName: 'Private Secret Name',
          source: 'campaign_hub',
        },
      });

      await call8('/api/validations/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          wordKey: '1qisa-a:isaiah:40:3:0',
          verdict: 'fix',
          proposedBoxPct: { x: 40.4, y: 20.3, w: 5.2, h: 2.6 },
          voterUid: 'guest_optin_1',
          contributorName: 'Guest Naomi',
          source: 'campaign_hub',
        },
      });

      // Submit & resolve feedback from opted-in Scholar Miriam (authUser show_on_leaderboard = 1)
      const miriamFbWait = waitUntilPromises.length;
      const miriamFbRes = await call8('/api/feedback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${googleToken}`,
        },
        body: {
          app: 'web',
          anonUserId: 'anon_guest_merge',
          sessionId: 's_miriam_1',
          category: 'UX',
          text: 'Add smooth keyboard jump between Isaiah 9:6 witnesses',
          context: { stage: 'scroll', bookId: 'isaiah', chapter: 9, verse: 6 },
        },
      });
      assert.equal(miriamFbRes.status, 201);
      const miriamFbJson = await miriamFbRes.json();
      await Promise.allSettled(waitUntilPromises.slice(miriamFbWait));

      const resolveMiriamFb = await call8(`/api/feedback/${miriamFbJson.item.id}/resolve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.ADMIN_SECRET}`,
        },
        body: { resolutionNote: 'Shipped keyboard witness switcher in v1.9.' },
      });
      assert.equal(resolveMiriamFb.status, 200);

      // Submit & resolve Connections Bible feedback — must NOT leak into SOURCES Bible feed, counts, or notifications
      const connFbWait = waitUntilPromises.length;
      const connFbRes = await call8('/api/feedback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${googleToken}`,
        },
        body: {
          app: 'connections',
          anonUserId: 'anon_conn_user_1',
          sessionId: 's_conn_1',
          category: 'Bug',
          text: 'Redesign Halo Snippets view into a scrollable list',
          context: { stage: 'explore', origin: 'https://connections-bible.pages.dev' },
        },
      });
      assert.equal(connFbRes.status, 201);
      const connFbJson = await connFbRes.json();
      await Promise.allSettled(waitUntilPromises.slice(connFbWait));

      const resolveConnFb = await call8(`/api/feedback/${connFbJson.item.id}/resolve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.ADMIN_SECRET}`,
        },
        body: { resolutionNote: 'Shipped Halo Snippets scrollable list in Connections Bible.' },
      });
      assert.equal(resolveConnFb.status, 200);

      const connNotifRow = await db8
        .prepare(`SELECT id FROM notifications WHERE related_id = ?`)
        .bind(connFbJson.item.id)
        .first();
      assert.equal(
        connNotifRow,
        null,
        'Resolving Connections Bible feedback must NOT emit a SOURCES Bible notification'
      );

      // Verify GET /api/improvements/feed volume stats, items, filters, sorting, GitHub PR/commit merge, and STRICT attribution privacy
      const ghCallsBeforeFeed = githubCalls.filter(
        (c) => c.url.includes('/pulls') || c.url.includes('/commits')
      ).length;
      const feedAllRes = await call8('/api/improvements/feed?anonUid=anon_liker_1&filter=all&limit=40');
      assert.equal(feedAllRes.status, 200);
      const feedAll = await feedAllRes.json();
      assert.equal(feedAll.ok, true);
      assert.equal(feedAll.filter, 'all');
      assert.equal(feedAll.sort, 'newest');
      assert.equal(feedAll.highlightedItemId, null);
      assert.equal(feedAll.stats.mappingsVerified, 2, '1 validated word_validations + 1 distinct accepted bbox_fixes');
      assert.equal(feedAll.stats.mappingsProposed, 2, '2 proposed word_validations awaiting 2nd witness');
      assert.equal(feedAll.stats.feedbackShipped, 6, '2 SOURCES resolved feedback items + 4 curated app releases (Connections excluded)');
      assert.equal(feedAll.stats.pullRequestsShipped, 6, '5 fallback merged PRs + live Ops PR #3 (Connections PRs #4/#6/#7 excluded)');
      assert.equal(feedAll.stats.totalAppChanges, 17, '6 feedback/releases + 11 SOURCES GitHub PRs/commits');
      assert.equal(feedAll.stats.totalLikes, 0);
      assert.ok(
        feedAll.nextReviewDeepLink &&
          feedAll.nextReviewDeepLink.includes('book=') &&
          feedAll.nextReviewDeepLink.includes('chapter=') &&
          feedAll.nextReviewDeepLink.includes('verse=') &&
          feedAll.nextReviewDeepLink.includes('ms=') &&
          feedAll.nextReviewDeepLink.includes('wi=') &&
          feedAll.nextReviewDeepLink.includes('review=1') &&
          !feedAll.nextReviewDeepLink.includes('campaign='),
        'nextReviewDeepLink should point directly to newest proposed verse+ms+wi without campaign='
      );

      // Verify Connections Bible feedback, PRs, and commits are completely excluded from SOURCES Bible feed
      for (const excludedId of [
        `fb:${connFbJson.item.id}`,
        'pr:ops:7',
        'pr:ops:6',
        'pr:ops:4',
        'commit:ops:cb11111',
        'commit:ops:cb22222',
      ]) {
        assert.equal(
          feedAll.items.some((it) => it.id === excludedId),
          false,
          `Connections Bible item ${excludedId} must NOT appear in SOURCES Bible feed`
        );
      }
      assert.equal(
        feedAll.items.some((it) =>
          /connections[\s-]*bible|halo\s+snippets|\/api\/cb/i.test(`${it.title} ${it.summary} ${it.manuscriptName || ''}`)
        ),
        false,
        'No Connections Bible text may leak into SOURCES Bible feed'
      );
      const excludedDeepLink = await (
        await call8(`/api/improvements/feed?filter=all&item=fb:${encodeURIComponent(connFbJson.item.id)}`)
      ).json();
      assert.equal(excludedDeepLink.highlightedItemId, null);
      assert.equal(
        excludedDeepLink.items.some((it) => it.id === `fb:${connFbJson.item.id}`),
        false,
        'Connections Bible feedback must remain excluded even on direct ?item= lookup'
      );

      // Verify GitHub PR & Commit deduplication + live merge + structured fields
      assert.equal(
        feedAll.items.some((it) => it.id === 'pr:web:14'),
        false,
        'Unmerged closed PR #14 must NOT appear'
      );
      assert.equal(
        feedAll.items.some((it) => it.id === 'commit:web:deadbee'),
        false,
        'Raw merge commit for PR #15 must be deduplicated'
      );
      assert.equal(
        feedAll.items.some((it) => it.id === 'commit:web:04366c1'),
        false,
        'Squash-merge commit (#15) must be deduplicated when PR #15 is present'
      );
      const braveFixItem = feedAll.items.find((it) => it.id === 'commit:web:8ba40a6');
      assert.ok(braveFixItem, 'commit:web:8ba40a6 must be present in feed');
      assert.equal(braveFixItem.category, 'app');
      assert.equal(braveFixItem.kind, 'app_commit');
      assert.equal(braveFixItem.repoName, 'Web');
      assert.equal(braveFixItem.commitSha, '8ba40a6');
      assert.equal(braveFixItem.prNumber, null);
      assert.equal(braveFixItem.githubUrl, 'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/8ba40a6');
      assert.equal(braveFixItem.itemDeepLink, '?improvements=1&item=commit%3Aweb%3A8ba40a6');
      assert.ok(braveFixItem.summary.includes('Brave browser toggle'));

      const opsPrItem = feedAll.items.find((it) => it.id === 'pr:ops:3');
      assert.ok(opsPrItem, 'Live merged PR #3 from SOURCES-Bible-Ops must appear');
      assert.equal(opsPrItem.category, 'app');
      assert.equal(opsPrItem.kind, 'pull_request');
      assert.equal(opsPrItem.repoName, 'Ops');
      assert.equal(opsPrItem.prNumber, 3);
      assert.equal(opsPrItem.githubUrl, 'https://github.com/joeyspinny/SOURCES-Bible-Ops/pull/3');
      assert.equal(opsPrItem.itemDeepLink, '?improvements=1&item=pr%3Aops%3A3');

      for (const reqId of [
        'commit:web:8ba40a6',
        'commit:web:d74a25b',
        'commit:web:c3eed45',
        'commit:web:a44bacb',
        'commit:web:fb0b026',
        'pr:web:15',
        'pr:web:13',
        'pr:web:9',
        'pr:mobile:21',
        'pr:mobile:20',
      ]) {
        const found = feedAll.items.find((it) => it.id === reqId);
        assert.ok(found, `Expected fallback/live GitHub item ${reqId} to be present`);
        assert.equal(found.category, 'app');
        assert.ok(found.githubUrl && found.githubUrl.startsWith('https://github.com/joeyspinny/'));
        assert.equal(found.itemDeepLink, `?improvements=1&item=${encodeURIComponent(reqId)}`);
      }

      // Verify 5-minute memory cache prevents duplicate GitHub API calls on subsequent feed reads
      const ghCallsAfterFirstFeed = githubCalls.filter(
        (c) => c.url.includes('/pulls') || c.url.includes('/commits')
      ).length;
      assert.equal(ghCallsAfterFirstFeed - ghCallsBeforeFeed, 6, 'First fetch queries 2 endpoints x 3 repos');
      await call8('/api/improvements/feed?filter=app');
      const ghCallsAfterSecondFeed = githubCalls.filter(
        (c) => c.url.includes('/pulls') || c.url.includes('/commits')
      ).length;
      assert.equal(ghCallsAfterSecondFeed, ghCallsAfterFirstFeed, 'Subsequent feed call uses 5-min cache');

      // Verify static fallback resilience when GitHub returns 403 rate limit
      const fallbackFeedRes = await call8(
        '/api/improvements/feed?filter=app&item=commit:web:8ba40a6',
        {},
        { ...envOAuth, DB: db8, GITHUB_API_BASE: 'https://mock-ratelimit.api.github.com' }
      );
      assert.equal(fallbackFeedRes.status, 200);
      const fallbackFeed = await fallbackFeedRes.json();
      assert.equal(fallbackFeed.ok, true);
      assert.equal(fallbackFeed.highlightedItemId, 'commit:web:8ba40a6');
      assert.ok(fallbackFeed.items.some((it) => it.id === 'commit:web:8ba40a6'));
      assert.ok(fallbackFeed.items.some((it) => it.id === 'pr:web:15'));
      assert.ok(fallbackFeed.items.some((it) => it.id === 'pr:mobile:20'));

      // Verify 4 curated app_release items are present with SOURCES Team public attribution and no advent-nativity
      const releaseItems = feedAll.items.filter((it) => it.kind === 'app_release');
      assert.equal(releaseItems.length, 4);
      assert.ok(
        releaseItems.every((it) => it.authorName === 'SOURCES Team' && it.authorIsPublic === true)
      );
      assert.ok(
        releaseItems.every(
          (it) =>
            !String(it.deepLink || '').includes('advent-nativity') &&
            !String(it.campaignSlug || '').includes('advent-nativity') &&
            it.category === 'app' &&
            it.itemDeepLink === `?improvements=1&item=${encodeURIComponent(it.id)}`
        )
      );

      // Strict Privacy Checks + Exact Deep Links:
      // 1) Opted-out contributor (anon_private_prop) MUST NOT leak 'Private Secret Name'
      const privPropItem = feedAll.items.find((it) => it.id === 'val:1qisa-a:isaiah:9:6:1');
      assert.ok(privPropItem, 'Private proposed mapping must appear in feed');
      assert.equal(privPropItem.kind, 'mapping_proposed');
      assert.equal(privPropItem.category, 'mapping');
      assert.equal(privPropItem.needsSecondWitness, true);
      assert.equal(privPropItem.authorName, null, 'Opted-out proposer name must NEVER leak');
      assert.equal(privPropItem.authorIsPublic, false);
      assert.equal(privPropItem.bookSlug, 'isaiah');
      assert.equal(privPropItem.chapter, 9);
      assert.equal(privPropItem.verse, 6);
      assert.equal(privPropItem.manuscriptId, '1qisa-a');
      assert.equal(privPropItem.wordIndex, 1);
      assert.equal(privPropItem.deepLink, '?book=isaiah&chapter=9&verse=6&ms=1qisa-a&wi=1');
      assert.equal(privPropItem.itemDeepLink, '?improvements=1&item=val%3A1qisa-a%3Aisaiah%3A9%3A6%3A1');
      assert.ok(
        privPropItem.reviewDeepLink.includes('book=isaiah&chapter=9&verse=6&ms=1qisa-a&wi=1&review=1')
      );
      assert.ok(!privPropItem.reviewDeepLink.includes('campaign='));

      // 2) Opted-in guest contributor (guest_optin_1) DOES show 'Guest Naomi'
      const pubPropItem = feedAll.items.find((it) => it.id === 'val:1qisa-a:isaiah:40:3:0');
      assert.ok(pubPropItem);
      assert.equal(pubPropItem.authorName, 'Guest Naomi');
      assert.equal(pubPropItem.authorIsPublic, true);

      // Verify ALL mapping_proposed and mapping_shipped items have structured metadata + exact deep links with NO campaign=
      const allMappingItems = feedAll.items.filter(
        (it) => it.kind === 'mapping_proposed' || it.kind === 'mapping_shipped'
      );
      assert.equal(allMappingItems.length, 4);
      for (const mp of allMappingItems) {
        assert.equal(mp.category, 'mapping');
        assert.ok(mp.bookSlug, 'mapping item must include bookSlug');
        assert.ok(Number.isInteger(mp.chapter), 'mapping item must include chapter');
        assert.ok(Number.isInteger(mp.verse), 'mapping item must include verse');
        assert.ok(mp.manuscriptId, 'mapping item must include manuscriptId');
        assert.ok(Number.isInteger(mp.wordIndex), 'mapping item must include wordIndex');
        assert.ok(mp.deepLink.includes(`book=${mp.bookSlug}`));
        assert.ok(mp.deepLink.includes(`chapter=${mp.chapter}`));
        assert.ok(mp.deepLink.includes(`verse=${mp.verse}`));
        assert.ok(mp.deepLink.includes(`ms=${encodeURIComponent(mp.manuscriptId)}`));
        assert.ok(mp.deepLink.includes(`wi=${mp.wordIndex}`));
        assert.ok(!mp.deepLink.includes('campaign='), 'mapping deepLink must NOT include campaign=');
        if (mp.kind === 'mapping_proposed') {
          assert.ok(mp.reviewDeepLink.includes('review=1'));
          assert.ok(mp.reviewDeepLink.includes(`ms=${encodeURIComponent(mp.manuscriptId)}`));
          assert.ok(mp.reviewDeepLink.includes(`wi=${mp.wordIndex}`));
          assert.ok(!mp.reviewDeepLink.includes('campaign='), 'reviewDeepLink must NOT include campaign=');
        }
      }

      // Verify live GET /api/campaigns and GET /api/campaigns/community-second-witness with privacy
      const campsRes8 = await call8('/api/campaigns');
      assert.equal(campsRes8.status, 200);
      const camps8 = await campsRes8.json();
      assert.equal(camps8.campaigns[0].slug, 'community-second-witness');
      assert.equal(camps8.campaigns[0].featured, true);
      assert.equal(camps8.campaigns[0].proposedCount, 2);
      assert.equal(camps8.campaigns[0].verifiedCount, 1);
      assert.equal(camps8.campaigns[0].remainingProposed, 2);
      assert.equal(camps8.campaigns.some((c) => c.slug === 'advent-nativity'), false);

      const cswRes8 = await call8('/api/campaigns/community-second-witness');
      assert.equal(cswRes8.status, 200);
      const csw8 = await cswRes8.json();
      assert.equal(csw8.ok, true);
      assert.equal(csw8.campaign.slug, 'community-second-witness');
      assert.equal(csw8.campaign.proposedCount, 2);
      assert.equal(csw8.campaign.verifiedCount, 1);
      assert.equal(csw8.campaign.remainingProposed, 2);
      assert.equal(csw8.queue.length, 2);
      assert.ok(csw8.verses.length >= 1);
      const cswPrivWord = csw8.queue.find((w) => w.wordKey === '1qisa-a:isaiah:9:6:1');
      assert.ok(cswPrivWord);
      assert.equal(cswPrivWord.book, 'isaiah');
      assert.equal(cswPrivWord.chapter, 9);
      assert.equal(cswPrivWord.verse, 6);
      assert.equal(cswPrivWord.manuscriptId, '1qisa-a');
      assert.equal(cswPrivWord.wordIndex, 1);
      assert.ok(cswPrivWord.wordText);
      assert.ok(cswPrivWord.proposedBox);
      assert.equal(cswPrivWord.status, 'proposed');
      assert.equal(cswPrivWord.proposerDisplayName, null, 'Opted-out proposer must stay anonymous in queue');
      const cswPubWord = csw8.queue.find((w) => w.wordKey === '1qisa-a:isaiah:40:3:0');
      assert.ok(cswPubWord);
      assert.equal(cswPubWord.proposerDisplayName, 'Guest Naomi', 'Opted-in proposer shows public name');

      // Legacy /api/campaigns/advent-nativity gracefully aliases to community-second-witness
      const aliasCsw8 = await (await call8('/api/campaigns/advent-nativity')).json();
      assert.equal(aliasCsw8.campaign.slug, 'community-second-witness');
      assert.equal(aliasCsw8.queue.length, 2);

      // 3) Opted-out authenticated contributor (David Scribe, show_on_leaderboard=0) MUST NOT leak name on feedback
      const davidFbFeedItem = feedAll.items.find((it) => it.id === `fb:${davidFbJson.item.id}`);
      assert.ok(davidFbFeedItem);
      assert.equal(davidFbFeedItem.kind, 'feedback_shipped');
      assert.equal(davidFbFeedItem.category, 'app');
      assert.equal(davidFbFeedItem.authorName, null, 'Opted-out auth user name must NEVER leak');
      assert.equal(davidFbFeedItem.authorIsPublic, false);

      // 4) Opted-in authenticated contributor (Scholar Miriam, show_on_leaderboard=1) DOES show 'Scholar Miriam'
      const miriamFbFeedItem = feedAll.items.find((it) => it.id === `fb:${miriamFbJson.item.id}`);
      assert.ok(miriamFbFeedItem);
      assert.equal(miriamFbFeedItem.kind, 'feedback_shipped');
      assert.equal(miriamFbFeedItem.category, 'app');
      assert.equal(miriamFbFeedItem.authorName, 'Scholar Miriam');
      assert.equal(miriamFbFeedItem.authorIsPublic, true);
      assert.ok(miriamFbFeedItem.summary.includes('Shipped keyboard witness switcher'));

      // Filter checks: needs_review, mappings, app (and legacy product alias)
      const feedNeedsReview = await (
        await call8('/api/improvements/feed?filter=needs_review')
      ).json();
      assert.equal(feedNeedsReview.items.length, 2);
      assert.ok(feedNeedsReview.items.every((it) => it.needsSecondWitness === true));

      const feedMappings = await (
        await call8('/api/improvements/feed?filter=mappings')
      ).json();
      assert.equal(feedMappings.items.length, 4);
      assert.ok(
        feedMappings.items.every(
          (it) =>
            it.category === 'mapping' &&
            (it.kind === 'mapping_proposed' || it.kind === 'mapping_shipped')
        )
      );

      const feedApp = await (
        await call8('/api/improvements/feed?filter=app')
      ).json();
      assert.equal(feedApp.filter, 'app');
      assert.equal(feedApp.items.length, 17);
      assert.ok(
        feedApp.items.every(
          (it) =>
            it.category === 'app' &&
            ['feedback_shipped', 'app_release', 'pull_request', 'app_commit'].includes(it.kind)
        )
      );

      const feedProductAlias = await (
        await call8('/api/improvements/feed?filter=product')
      ).json();
      assert.equal(feedProductAlias.filter, 'app');
      assert.equal(feedProductAlias.items.length, 17);

      // Exact item deep-link lookup: item=commit:web:8ba40a6 must be included even when limit=1 or sort=most_liked
      const exactLookupRes = await (
        await call8('/api/improvements/feed?filter=app&sort=newest&item=commit:web:8ba40a6&limit=1')
      ).json();
      assert.equal(exactLookupRes.highlightedItemId, 'commit:web:8ba40a6');
      assert.equal(exactLookupRes.items.length, 1);
      assert.equal(exactLookupRes.items[0].id, 'commit:web:8ba40a6');
      assert.equal(
        exactLookupRes.items[0].githubUrl,
        'https://github.com/joeyspinny/SOURCES-Bible-Web/commit/8ba40a6'
      );
      assert.equal(
        exactLookupRes.items[0].itemDeepLink,
        '?improvements=1&item=commit%3Aweb%3A8ba40a6'
      );

      // Even when limit=1 and sort puts another item first, item=pr:mobile:20 is guaranteed in items[]
      const exactCutOffLookupRes = await (
        await call8('/api/improvements/feed?filter=all&limit=1&item=pr:mobile:20')
      ).json();
      assert.equal(exactCutOffLookupRes.highlightedItemId, 'pr:mobile:20');
      assert.ok(exactCutOffLookupRes.items.some((it) => it.id === 'pr:mobile:20'));

      // POST /api/improvements/like validation & toggle ON/OFF
      const badLikeEmpty = await call8('/api/improvements/like', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { itemId: '', anonUid: 'anon_liker_1' },
      });
      assert.equal(badLikeEmpty.status, 400);

      const badLikeTooLong = await call8('/api/improvements/like', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { itemId: 'x'.repeat(121), anonUid: 'anon_liker_1' },
      });
      assert.equal(badLikeTooLong.status, 400);

      const badLikeNoActor = await call8('/api/improvements/like', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { itemId: 'rel:codex-continuous-reader' },
      });
      assert.equal(badLikeNoActor.status, 400);

      // Toggle ON on app_release -> likeCount = 1, liked = true, suggestedReviewDeepLink points to proposed item
      const likeReleaseOn = await (
        await call8('/api/improvements/like', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { itemId: 'rel:codex-continuous-reader', anonUid: 'anon_liker_1' },
        })
      ).json();
      assert.equal(likeReleaseOn.ok, true);
      assert.equal(likeReleaseOn.itemId, 'rel:codex-continuous-reader');
      assert.equal(likeReleaseOn.liked, true);
      assert.equal(likeReleaseOn.likeCount, 1);
      assert.equal(likeReleaseOn.isItemNeedingReview, false);
      assert.ok(likeReleaseOn.suggestedReviewDeepLink.includes('review=1'));
      assert.ok(likeReleaseOn.suggestedReviewDeepLink.includes('ms='));
      assert.ok(likeReleaseOn.suggestedReviewDeepLink.includes('wi='));
      assert.ok(!likeReleaseOn.suggestedReviewDeepLink.includes('campaign='));

      // Toggle ON on proposed mapping -> isItemNeedingReview = true, suggestedReviewDeepLink points to that verse+ms+wi
      const likeProposedOn = await (
        await call8('/api/improvements/like', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { itemId: 'val:1qisa-a:isaiah:9:6:1', anonUid: 'anon_liker_1' },
        })
      ).json();
      assert.equal(likeProposedOn.ok, true);
      assert.equal(likeProposedOn.liked, true);
      assert.equal(likeProposedOn.likeCount, 1);
      assert.equal(likeProposedOn.isItemNeedingReview, true);
      assert.ok(
        likeProposedOn.suggestedReviewDeepLink.includes(
          'book=isaiah&chapter=9&verse=6&ms=1qisa-a&wi=1&review=1'
        )
      );
      assert.ok(!likeProposedOn.suggestedReviewDeepLink.includes('campaign='));

      // Like pr:web:15 from two distinct actors (2 likes) to test sort=most_liked
      await call8('/api/improvements/like', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { itemId: 'pr:web:15', anonUid: 'anon_liker_1' },
      });
      await call8('/api/improvements/like', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { itemId: 'pr:web:15', anonUid: 'anon_liker_2' },
      });

      const feedMostLiked = await (
        await call8('/api/improvements/feed?filter=all&sort=most_liked&limit=40')
      ).json();
      assert.equal(feedMostLiked.sort, 'most_liked');
      assert.equal(feedMostLiked.items[0].id, 'pr:web:15');
      assert.equal(feedMostLiked.items[0].likeCount, 2);
      assert.ok(feedMostLiked.items[1].likeCount >= 1);

      const feedSortNeedsReview = await (
        await call8('/api/improvements/feed?filter=all&sort=needs_review&limit=40')
      ).json();
      assert.equal(feedSortNeedsReview.sort, 'needs_review');
      assert.equal(feedSortNeedsReview.items[0].needsSecondWitness, true);
      assert.equal(feedSortNeedsReview.items[1].needsSecondWitness, true);
      assert.equal(feedSortNeedsReview.items[2].needsSecondWitness, false);

      // Verify feed reflects totalLikes = 4 and likedByMe for anon_liker_1 (and false for another caller)
      const feedAfterLikes = await (
        await call8('/api/improvements/feed?anonUid=anon_liker_1')
      ).json();
      assert.equal(feedAfterLikes.stats.totalLikes, 4);
      assert.equal(
        feedAfterLikes.items.find((it) => it.id === 'rel:codex-continuous-reader')?.likedByMe,
        true
      );
      assert.equal(
        feedAfterLikes.items.find((it) => it.id === 'rel:codex-continuous-reader')?.likeCount,
        1
      );
      const feedOtherCaller = await (
        await call8('/api/improvements/feed?anonUid=anon_other_viewer')
      ).json();
      assert.equal(
        feedOtherCaller.items.find((it) => it.id === 'rel:codex-continuous-reader')?.likedByMe,
        false
      );
      assert.equal(
        feedOtherCaller.items.find((it) => it.id === 'rel:codex-continuous-reader')?.likeCount,
        1
      );

      // Toggle OFF on rel:codex-continuous-reader -> likeCount = 0, liked = false
      const likeReleaseOff = await (
        await call8('/api/improvements/like', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { itemId: 'rel:codex-continuous-reader', anonUid: 'anon_liker_1' },
        })
      ).json();
      assert.equal(likeReleaseOff.ok, true);
      assert.equal(likeReleaseOff.liked, false);
      assert.equal(likeReleaseOff.likeCount, 0);

      const feedAfterUnlike = await (
        await call8('/api/improvements/feed?anonUid=anon_liker_1')
      ).json();
      assert.equal(feedAfterUnlike.stats.totalLikes, 3);
      assert.equal(
        feedAfterUnlike.items.find((it) => it.id === 'rel:codex-continuous-reader')?.likedByMe,
        false
      );
    } finally {
      db8.sqlite.close();
    }

    // 18. Connections Bible ('connections' / 'connections-bible') tab, telemetry, feedback & GitHub repo routing
    const db9 = createMockD1();
    const envConn = { ...env, DB: db9 };
    const pendingConn = [];
    const ctxConn = { waitUntil: (p) => pendingConn.push(p) };
    const call9 = (pathname, opts = {}) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body:
            opts.body !== undefined
              ? typeof opts.body === 'string'
                ? opts.body
                : JSON.stringify(opts.body)
              : undefined,
        }),
        envConn,
        ctxConn
      );
    try {
      const dashRes9 = await call9('/dashboard');
      assert.equal(dashRes9.status, 200);
      const dashHtml9 = await dashRes9.text();
      assert.match(dashHtml9, /data-app="connections"/);
      assert.match(dashHtml9, /split-connections/);

      // Ingest via /api/events AND /api/telemetry with 'connections' & 'connections-bible'
      const evConn1 = await call9('/api/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'connections',
          anonUserId: 'conn_user_1',
          sessionId: 'conn_sess_1',
          viewport: { w: 375, h: 667 },
          events: [
            { type: 'verse_view', screen: 'landing', bookId: 'romans', chapter: 8, verse: 32, durationMs: 4000 },
            { type: 'click', screen: 'landing', nx: 0.5, ny: 0.5, bookId: 'romans', label: 'word_hop' },
          ],
        },
      });
      assert.equal(evConn1.status, 200);
      assert.equal((await evConn1.json()).accepted, 2);

      const evConn2 = await call9('/api/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'connections-bible',
          anonUserId: 'conn_user_2',
          sessionId: 'conn_sess_2',
          events: [
            { type: 'verse_view', screen: 'landing', bookId: 'psalms', chapter: 23, verse: 1, durationMs: 5000 },
          ],
        },
      });
      assert.equal(evConn2.status, 200);
      assert.equal((await evConn2.json()).accepted, 1);

      // Add a mobile event to confirm isolation when filtering app=connections
      await call9('/api/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'mobile',
          anonUserId: 'mob_user_1',
          sessionId: 'mob_sess_1',
          events: [{ type: 'scroll_open', screen: 'scroll', bookId: 'genesis', durationMs: 3000 }],
        },
      });

      const statsConn = await (
        await call9('/api/dashboard/stats?app=connections&range=all', {
          headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
        })
      ).json();
      assert.equal(statsConn.filters.app, 'connections');
      assert.equal(statsConn.overview.totalEvents, 3);
      assert.equal(statsConn.overview.uniqueUsersAllTime, 2);
      assert.equal(statsConn.overview.appSplit.connections.events, 3);
      assert.equal(statsConn.overview.appSplit.connections.users, 2);
      assert.equal(statsConn.overview.appSplit.mobile.events, 1);
      assert.equal(statsConn.booksHeatmap.find((b) => b.id === 'romans')?.opens, 1);
      assert.equal(statsConn.booksHeatmap.find((b) => b.id === 'genesis')?.opens, 0);

      // Submit feedback for connections + mobile and verify ?app=connections filtering & repo routing
      const ghCallsBefore = githubCalls.length;
      const fbConnRes = await call9('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'connections',
          anonUserId: 'conn_user_1',
          sessionId: 'conn_sess_1',
          category: 'Idea / UX',
          text: 'Maybe we should add a keyboard shortcut hint on desktop',
          context: { stage: 'landing', bookId: 'romans', chapter: 8, verse: 32 },
        },
      });
      await Promise.all(pendingConn.splice(0));
      assert.equal(fbConnRes.status, 201);
      const fbConnJson = await fbConnRes.json();
      assert.equal(fbConnJson.item.app, 'connections');
      assert.equal(fbConnJson.item.githubRepo, 'joeyspinny/connections-bible');
      assert.ok(
        githubCalls
          .slice(ghCallsBefore)
          .some((c) => c.url.includes('/repos/joeyspinny/connections-bible/issues')),
        'Connections feedback must route GitHub Issue to joeyspinny/connections-bible'
      );

      await call9('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'mobile',
          anonUserId: 'mob_user_1',
          sessionId: 'mob_sess_1',
          category: 'UI',
          text: 'Mobile scroll spacing feels tight',
        },
      });
      await Promise.all(pendingConn.splice(0));

      const fbListConn = await (
        await call9('/api/feedback?status=all&app=connections', {
          headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
        })
      ).json();
      assert.equal(fbListConn.items.length, 1);
      assert.equal(fbListConn.items[0].app, 'connections');

      const trendsConn = await (
        await call9('/api/dashboard/trends?days=7', {
          headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
        })
      ).json();
      assert.ok(Array.isArray(trendsConn.series.connections));
      assert.equal(trendsConn.totals.connections.sessions, 2);
    } finally {
      db9.sqlite.close();
    }

    // 19. Connections: dedicated GITHUB_TOKEN_CONNECTIONS, no-brainer dispatch payload, branded Resend email
    const db10 = createMockD1();
    const pending10 = [];
    const ctx10 = { waitUntil: (p) => pending10.push(p) };
    const env10 = {
      ...env,
      DB: db10,
      GITHUB_TOKEN: 'generic-token',
      GITHUB_TOKEN_CONNECTIONS: 'connections-only-token',
      GEMINI_API_KEY: 'test-gemini-key',
    };
    const call10 = (pathname, opts = {}) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env10,
        ctx10
      );
    const originalFetch10 = globalThis.fetch;
    const seenAuth = [];
    const seenEmails = [];
    globalThis.fetch = async (input, init = {}) => {
      const u = typeof input === 'string' ? input : input.url;
      if (u.includes('api.github.com/repos/')) {
        seenAuth.push({
          url: u,
          auth: (init.headers || {}).Authorization || '',
          body: init.body ? JSON.parse(String(init.body)) : null,
        });
      }
      if (u.includes('api.resend.com')) {
        seenEmails.push(JSON.parse(String(init.body)));
      }
      return originalFetch10(input, init);
    };
    try {
      nextGeminiDecision = 'NO_BRAINER';
      const fbNb = await call10('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'connections',
          anonUserId: 'conn_nb_1',
          sessionId: 'conn_nb_sess',
          category: 'UI',
          text: 'The compass button label has a typo',
          context: { stage: 'landing' },
        },
      });
      await Promise.all(pending10.splice(0));
      assert.equal(fbNb.status, 201);
      const nbJson = await fbNb.json();
      assert.equal(nbJson.item.githubRepo, 'joeyspinny/connections-bible');
      assert.equal(nbJson.item.githubDispatchSent, true);
      const connCalls = seenAuth.filter((c) => c.url.includes('/repos/joeyspinny/connections-bible/'));
      assert.ok(connCalls.length >= 2, 'issue + dispatch expected for connections repo');
      assert.ok(
        connCalls.every((c) => c.auth === 'Bearer connections-only-token'),
        'Connections repo must use GITHUB_TOKEN_CONNECTIONS'
      );
      const dispatch = connCalls.find((c) => c.url.endsWith('/dispatches'));
      assert.equal(dispatch.body.event_type, 'feedback-no-brainer');
      const payloadKeys = Object.keys(dispatch.body.client_payload);
      assert.ok(
        payloadKeys.length <= 10,
        `GitHub repository_dispatch client_payload allows max 10 keys, got ${payloadKeys.length}: ${payloadKeys.join(', ')}`
      );
      assert.equal(dispatch.body.client_payload.riskLevel, 'low');
      assert.ok(dispatch.body.client_payload.feedbackId);
      assert.ok(dispatch.body.client_payload.title);
      assert.ok('issueNumber' in dispatch.body.client_payload);
      assert.ok('text' in dispatch.body.client_payload);
      assert.ok('actionPlan' in dispatch.body.client_payload);
      assert.ok('suggestedFiles' in dispatch.body.client_payload);

      // Other apps keep using the generic token.
      seenAuth.length = 0;
      await call10('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'mobile',
          anonUserId: 'mob_nb_1',
          sessionId: 'mob_nb_sess',
          category: 'UI',
          text: 'Another typo in the header',
        },
      });
      await Promise.all(pending10.splice(0));
      const mobCalls = seenAuth.filter((c) => c.url.includes('/repos/joeyspinny/SOURCES-Bible-Mobile/'));
      assert.ok(mobCalls.length >= 1);
      assert.ok(mobCalls.every((c) => c.auth === 'Bearer generic-token'));

      // Needs-decision Connections feedback sends branded owner email.
      nextGeminiDecision = 'NEEDS_OWNER_DECISION';
      seenEmails.length = 0;
      await call10('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'connections',
          anonUserId: 'conn_nd_1',
          sessionId: 'conn_nd_sess',
          category: 'Idea / UX',
          text: 'Maybe make the whole app warmer',
        },
      });
      await Promise.all(pending10.splice(0));
      const decisionEmail = seenEmails.find((e) => String(e.subject).includes('NEEDS DECISION'));
      assert.ok(decisionEmail, 'owner email must be sent for queued_for_owner');
      assert.ok(String(decisionEmail.subject).startsWith('[Connections Bible · NEEDS DECISION]'));
      assert.ok(String(decisionEmail.html).includes('CONNECTIONS BIBLE · FEEDBACK OPS'));
      assert.ok(String(decisionEmail.html).includes('Approve &amp; Act'));
      assert.ok(String(decisionEmail.html).includes('Dismiss'));
    } finally {
      globalThis.fetch = originalFetch10;
      db10.sqlite.close();
    }

    // 20. Connections Bible (/api/cb/*) — Magic-Link Auth, Sync & Shareable Lists
    const db11 = createMockD1();
    const env11 = { ...env, DB: db11, ALLOWED_ORIGINS: 'https://sources-bible.pages.dev' };
    const call11 = (pathname, opts = {}) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env11,
        { waitUntil: () => {} }
      );
    const originalFetch11 = globalThis.fetch;
    const cbEmails = [];
    globalThis.fetch = async (input, init = {}) => {
      const u = typeof input === 'string' ? input : input.url;
      if (u.includes('api.resend.com')) {
        cbEmails.push(JSON.parse(String(init.body)));
      }
      return originalFetch11(input, init);
    };
    try {
      // CORS preflight allows PUT + Authorization + connections-bible origin
      const optRes = await call11('/api/cb/profile/sync', {
        method: 'OPTIONS',
        headers: { Origin: 'https://connections-bible.pages.dev' },
      });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), 'https://connections-bible.pages.dev');
      assert.ok((optRes.headers.get('Access-Control-Allow-Methods') || '').includes('PUT'));
      assert.ok((optRes.headers.get('Access-Control-Allow-Headers') || '').includes('Authorization'));

      // Invalid email rejected
      const badEmail = await call11('/api/cb/auth/request-magic-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { email: 'not-an-email' },
      });
      assert.equal(badEmail.status, 400);

      // Request magic link with untrusted redirectUrl -> sanitized to connections-bible.pages.dev
      const reqRes = await call11('/api/cb/auth/request-magic-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { email: 'Reader@Example.com', redirectUrl: 'https://evil.example.com/steal' },
      });
      assert.equal(reqRes.status, 200);
      const reqJson = await reqRes.json();
      assert.equal(reqJson.ok, true);
      assert.equal(reqJson.emailSent, true);
      assert.equal(reqJson.emailError, null);
      assert.ok(!('token' in reqJson) && !('magicUrl' in reqJson), 'never expose raw token in API response');

      assert.equal(cbEmails.length, 1);
      assert.equal(cbEmails[0].subject, 'Sign in to Connections Bible');
      const mTok = cbEmails[0].text.match(/https:\/\/connections-bible\.pages\.dev\/\?magic_token=([a-f0-9]{64})/);
      assert.ok(mTok, `Expected sanitized magic link in email, got: ${cbEmails[0].text}`);
      const magicTokenA = mTok[1];

      // Verify magic link -> creates user, session & default Favorites
      const verRes = await call11('/api/cb/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { token: magicTokenA },
      });
      assert.equal(verRes.status, 200);
      const verJson = await verRes.json();
      assert.equal(verJson.ok, true);
      assert.equal(verJson.user.email, 'reader@example.com');
      assert.ok(verJson.sessionToken);
      assert.ok(verJson.lists.some((l) => l.isFavorites && l.id === 'favorites'));
      const tokA = verJson.sessionToken;

      // Reusing same magic link fails
      const reuseRes = await call11('/api/cb/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { token: magicTokenA },
      });
      assert.equal(reuseRes.status, 401);

      // /me requires valid token
      assert.equal((await call11('/api/cb/auth/me')).status, 401);
      const meRes = await call11('/api/cb/auth/me', {
        headers: { Authorization: `Bearer ${tokA}` },
      });
      assert.equal(meRes.status, 200);
      assert.equal((await meRes.json()).user.email, 'reader@example.com');

      // Sync readVerses + lists (initial)
      const sync1 = await (
        await call11('/api/cb/profile/sync', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
          body: {
            readVerses: ['ROM.8.32', 'JHN.3.16'],
            unreadRandomOnly: true,
            lists: [
              { id: 'favorites', title: 'Favorites', isFavorites: true, verses: ['ROM.8.32'] },
              { id: 'grace', title: 'Grace Verses', verses: ['ROM.8.32', 'EPH.2.8'] },
            ],
          },
        })
      ).json();
      assert.equal(sync1.ok, true);
      assert.deepEqual(sync1.state.readVerses.sort(), ['JHN.3.16', 'ROM.8.32']);
      assert.equal(sync1.state.unreadRandomOnly, true);
      assert.equal(sync1.lists.length, 2);

      // Sync again with overlapping/different readVerses -> union merge never loses verses!
      // Delete 'grace' and try deleting 'favorites' (must survive!)
      const sync2 = await (
        await call11('/api/cb/profile/sync', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
          body: {
            readVerses: ['PSA.23.1'],
            deletedListIds: ['grace', 'favorites'],
          },
        })
      ).json();
      assert.deepEqual(sync2.state.readVerses.sort(), ['JHN.3.16', 'PSA.23.1', 'ROM.8.32']);
      assert.equal(sync2.lists.length, 1);
      assert.equal(sync2.lists[0].id, 'favorites');
      assert.equal(sync2.lists[0].verses[0], 'ROM.8.32');

      // User B isolation check (both users have id='favorites' on client without colliding in D1)
      await call11('/api/cb/auth/request-magic-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { email: 'second@example.com' },
      });
      const tokBMagic = cbEmails[1].text.match(/magic_token=([a-f0-9]{64})/)[1];
      const verB = await (
        await call11('/api/cb/auth/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { token: tokBMagic },
        })
      ).json();
      const tokB = verB.sessionToken;
      await call11('/api/cb/profile/sync', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokB}` },
        body: {
          lists: [{ id: 'favorites', title: 'Favorites', isFavorites: true, verses: ['GEN.1.1'] }],
        },
      });
      const meA = await (await call11('/api/cb/auth/me', { headers: { Authorization: `Bearer ${tokA}` } })).json();
      assert.deepEqual(meA.lists.find((l) => l.isFavorites).verses, ['ROM.8.32']);

      // Share signed list + public GET
      const shareSigned = await (
        await call11('/api/cb/lists/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
          body: { id: 'hope', title: 'Hope Study', verses: ['ROM.8.28', 'HEB.11.1'] },
        })
      ).json();
      assert.equal(shareSigned.ok, true);
      assert.ok(shareSigned.shareSlug);
      assert.equal(shareSigned.shareUrl, `https://connections-bible.pages.dev/?list=${shareSigned.shareSlug}`);

      // Unsigned caller CANNOT overwrite signed user's shared list!
      const attemptOverwrite = await (
        await call11('/api/cb/lists/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { shareSlug: shareSigned.shareSlug, title: 'Hijacked', verses: ['BAD.1.1'] },
        })
      ).json();
      assert.notEqual(attemptOverwrite.shareSlug, shareSigned.shareSlug);

      const getSigned = await (await call11(`/api/cb/lists/${shareSigned.shareSlug}`)).json();
      assert.equal(getSigned.ok, true);
      assert.equal(getSigned.list.title, 'Hope Study');
      assert.deepEqual(getSigned.list.verses, ['ROM.8.28', 'HEB.11.1']);

      // Unsigned share works + GET 404 for unknown slug
      const shareAnon = await (
        await call11('/api/cb/lists/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { title: 'Anon List', verses: ['JHN.1.1'] },
        })
      ).json();
      assert.equal(shareAnon.ok, true);
      assert.equal((await call11('/api/cb/lists/doesnotexist')).status, 404);

      // Saved Trails sync + multi-user isolation + deletedTrailIds
      assert.ok(Array.isArray(verJson.trails));
      assert.ok(Array.isArray(meA.trails));
      const trailSyncA = await (
        await call11('/api/cb/profile/sync', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
          body: {
            trails: [
              {
                id: 't1',
                title: 'Romans 8 → John 3',
                steps: [
                  { verseId: 'ROM.8.32' },
                  { verseId: 'ROM.8.33', via: 'next' },
                  { verseId: 'JHN.3.16', via: 'xref', category: 'Person', label: "God's Son" },
                  { verseId: 'REV.18.2', via: 'word', word: 'babylon' },
                ],
              },
              {
                id: 't2',
                title: 'Temporary Trail',
                steps: [{ verseId: 'GEN.1.1' }],
              },
            ],
          },
        })
      ).json();
      assert.equal(trailSyncA.ok, true);
      assert.equal(trailSyncA.trails.length, 2);
      const t1Slug = trailSyncA.trails.find((t) => t.id === 't1').shareSlug;
      assert.ok(t1Slug);

      // Delete t2 via deletedTrailIds; t1 survives with same shareSlug
      const trailSyncA2 = await (
        await call11('/api/cb/profile/sync', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
          body: { deletedTrailIds: ['t2'] },
        })
      ).json();
      assert.equal(trailSyncA2.trails.length, 1);
      assert.equal(trailSyncA2.trails[0].id, 't1');
      assert.equal(trailSyncA2.trails[0].shareSlug, t1Slug);

      // User B using same client id 't1' stays isolated
      await call11('/api/cb/profile/sync', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokB}` },
        body: { trails: [{ id: 't1', title: 'User B Trail', steps: [{ verseId: 'PSA.23.1' }] }] },
      });
      const meAAfterB = await (await call11('/api/cb/auth/me', { headers: { Authorization: `Bearer ${tokA}` } })).json();
      assert.equal(meAAfterB.trails.find((t) => t.id === 't1').title, 'Romans 8 → John 3');

      // Share signed trail + overwrite protection + public GET + validation + 404
      assert.equal((await call11('/api/cb/trails/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { title: 'Empty Trail', steps: [] },
      })).status, 400);

      const shareTrailSigned = await (
        await call11('/api/cb/trails/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
          body: {
            id: 't1',
            title: 'Romans 8 → John 3 (Updated)',
            steps: [
              { verseId: 'ROM.8.32' },
              { verseId: 'JHN.3.16', via: 'xref', category: 'Person', label: "God's Son" },
            ],
          },
        })
      ).json();
      assert.equal(shareTrailSigned.ok, true);
      assert.equal(shareTrailSigned.shareSlug, t1Slug, 'signed share must preserve existing trail shareSlug');
      assert.equal(shareTrailSigned.shareUrl, `https://connections-bible.pages.dev/?trail=${t1Slug}`);

      const hijackTrail = await (
        await call11('/api/cb/trails/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { shareSlug: t1Slug, title: 'Hijacked', steps: [{ verseId: 'BAD.1.1' }] },
        })
      ).json();
      assert.notEqual(hijackTrail.shareSlug, t1Slug);

      const getTrail = await (await call11(`/api/cb/trails/${t1Slug}`)).json();
      assert.equal(getTrail.ok, true);
      assert.equal(getTrail.trail.title, 'Romans 8 → John 3 (Updated)');
      assert.equal(getTrail.trail.steps.length, 2);
      assert.equal(getTrail.trail.steps[1].category, 'Person');
      assert.equal(getTrail.trail.steps[1].label, "God's Son");
      assert.equal((await call11('/api/cb/trails/doesnotexist')).status, 404);

      // Logout invalidates session
      assert.equal((await call11('/api/cb/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokA}` },
      })).status, 200);
      assert.equal((await call11('/api/cb/auth/me', {
        headers: { Authorization: `Bearer ${tokA}` },
      })).status, 401);
    } finally {
      globalThis.fetch = originalFetch11;
      db11.sqlite.close();
    }

    // 21. Web #25 Contribution Milestones (live + retroactive D1 inference + cross-UID aggregation)
    //     + Real Repo Suggested Files + agy-auto-fix-ready Issue Labeling
    const db12 = createMockD1();
    const pending12 = [];
    const ctx12 = { waitUntil: (p) => pending12.push(p) };
    const env12 = {
      ...env,
      DB: db12,
      GEMINI_API_KEY: 'test-gemini-key',
      GITHUB_TOKEN: 'test-gh-token',
      GOOGLE_CLIENT_ID: 'g-client-id',
      GOOGLE_CLIENT_SECRET: 'g-client-secret',
      AUTH_SESSION_SECRET: 'test-auth-hmac-secret',
    };
    const call12 = (pathname, opts = {}) =>
      worker.fetch(
        new Request(`${baseUrl}${pathname}`, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env12,
        ctx12
      );
    try {
      // 21a. Live action milestone completion: validate_word, propose_mapping_fix, submit_feedback
      await call12('/api/validations/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superuser-Key': 'scrolls-admin' },
        body: {
          items: [
            {
              wordKey: '1qisa-a:isaiah:53:6:0',
              manuscriptId: '1qisa-a',
              manuscriptName: 'Great Isaiah Scroll',
              language: 'Hebrew',
              imagePath: '/images/dss/1qisa-a/col_44.jpg',
              bookId: 'isaiah',
              chapter: 53,
              verse: 6,
              wordIdx: 0,
              origWord: 'כֻּלָּנוּ',
              gloss: 'All we',
              aiBoxPct: { x: 20, y: 30, w: 6, h: 2.5 },
              status: 'unvalidated',
            },
            {
              wordKey: '1qisa-a:isaiah:53:6:1',
              manuscriptId: '1qisa-a',
              manuscriptName: 'Great Isaiah Scroll',
              language: 'Hebrew',
              imagePath: '/images/dss/1qisa-a/col_44.jpg',
              bookId: 'isaiah',
              chapter: 53,
              verse: 6,
              wordIdx: 1,
              origWord: 'כַּצֹּאן',
              gloss: 'like sheep',
              aiBoxPct: { x: 27, y: 30, w: 6, h: 2.5 },
              status: 'unvalidated',
            },
          ],
        },
      });

      // Before any actions, all 3 contribution milestones are present in milestones[] with completed: false
      const initialMe = await (await call12('/api/auth/me?anonUid=web_live_u1')).json();
      assert.equal(initialMe.ok, true);
      const getMs = (prof, key) => prof.milestones.find((m) => m.key === key);
      assert.equal(getMs(initialMe.engagement, 'validate_word')?.completed, false);
      assert.equal(getMs(initialMe.engagement, 'propose_mapping_fix')?.completed, false);
      assert.equal(getMs(initialMe.engagement, 'submit_feedback')?.completed, false);

      // Step 1: Validate a word -> validate_word becomes completed: true, count: 1
      const voteYesRes = await call12('/api/validations/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          wordKey: '1qisa-a:isaiah:53:6:0',
          verdict: 'yes',
          voterUid: 'web_live_u1',
          source: 'web_viewer',
        },
      });
      assert.equal(voteYesRes.status, 200);
      const afterVoteMe = await (await call12('/api/auth/me?anonUid=web_live_u1')).json();
      assert.equal(getMs(afterVoteMe.engagement, 'validate_word')?.completed, true);
      assert.equal(getMs(afterVoteMe.engagement, 'validate_word')?.count, 1);
      assert.equal(getMs(afterVoteMe.engagement, 'propose_mapping_fix')?.completed, false);
      assert.equal(getMs(afterVoteMe.engagement, 'submit_feedback')?.completed, false);

      // Step 2: Adjust a box via /api/bbox-fixes -> propose_mapping_fix becomes completed: true
      nextGeminiDecision = 'BBOX_VERIFY';
      const bboxRes = await call12('/api/bbox-fixes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          bookId: 'isaiah',
          bookName: 'Isaiah',
          chapter: 53,
          verse: 6,
          manuscriptId: '1qisa-a',
          manuscriptName: 'Great Isaiah Scroll',
          wordIdx: 1,
          oldBoxPct: { x: 27, y: 30, w: 6, h: 2.5 },
          newBoxPct: { x: 27.5, y: 30.2, w: 5.8, h: 2.4 },
          oldBoxPx: { x: 270, y: 300, w: 60, h: 25 },
          newBoxPx: { x: 275, y: 302, w: 58, h: 24 },
          anonUid: 'web_live_u1',
        },
      });
      assert.equal(bboxRes.status, 202);
      await Promise.allSettled(pending12.splice(0));
      const afterBboxMe = await (await call12('/api/engagement/me?anonUid=web_live_u1')).json();
      assert.equal(getMs(afterBboxMe.engagement, 'propose_mapping_fix')?.completed, true);
      assert.equal(getMs(afterBboxMe.engagement, 'propose_mapping_fix')?.count, 1);

      // Step 3: Submit Web feedback -> submit_feedback becomes completed: true
      nextGeminiDecision = 'NO_BRAINER';
      const fbWebRes = await call12('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'web',
          anonUserId: 'web_live_u1',
          sessionId: 'sess_web_1',
          category: 'UI',
          text: 'Small typo in Profile Next Steps label',
          context: { stage: 'profile' },
        },
      });
      assert.equal(fbWebRes.status, 201);
      await Promise.allSettled(pending12.splice(0));
      const afterFbMe = await (await call12('/api/auth/me?anonUid=web_live_u1')).json();
      assert.equal(getMs(afterFbMe.engagement, 'validate_word')?.completed, true);
      assert.equal(getMs(afterFbMe.engagement, 'propose_mapping_fix')?.completed, true);
      assert.equal(getMs(afterFbMe.engagement, 'submit_feedback')?.completed, true);
      assert.equal(getMs(afterFbMe.engagement, 'submit_feedback')?.count, 1);

      // Connections Bible feedback must NOT complete submit_feedback for a SOURCES Bible guest
      await call12('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'connections',
          anonUserId: 'conn_only_u1',
          sessionId: 'sess_conn_1',
          category: 'UI',
          text: 'Typo in Connections compass',
        },
      });
      await Promise.allSettled(pending12.splice(0));
      const connMe = await (await call12('/api/auth/me?anonUid=conn_only_u1')).json();
      assert.equal(getMs(connMe.engagement, 'submit_feedback')?.completed, false);

      // 21b. Retroactive D1 inference + cross-UID aggregation (without engagement_events rows!)
      const retroStart = await call12(
        '/api/auth/start/google?redirect=https://sources-bible.pages.dev/&anonUid=retro_primary_uid'
      );
      const retroState = new URL(retroStart.headers.get('Location')).searchParams.get('state');
      const retroCb = await call12(
        `/api/auth/callback/google?code=g_code_1&state=${encodeURIComponent(retroState)}`
      );
      const retroToken = new URL(retroCb.headers.get('Location')).searchParams.get('auth_token');
      const retroMeInit = await (
        await call12('/api/auth/me', { headers: { Authorization: `Bearer ${retroToken}` } })
      ).json();
      const retroUserId = retroMeInit.user.id;
      const nowMs = Date.now();

      // Seed historical rows across MULTIPLE actor UIDs (linked via contributors / user_id) with ZERO engagement_events!
      db12.sqlite
        .prepare(
          `INSERT INTO contributors (
            voter_uid, display_name, verifications_count, proposals_count, confirmations_count,
            xp, show_on_leaderboard, user_id, last_campaign, updated_at, created_at
          ) VALUES (?, ?, 2, 1, 1, 45, 0, ?, 'finish-isaiah', ?, ?)`
        )
        .run('retro_voter_device_a', 'Retro Scholar', retroUserId, nowMs, nowMs - 50000);

      db12.sqlite
        .prepare(
          `INSERT INTO word_validation_votes (
            id, word_key, voter_uid, contributor_name, voter_role, verdict, proposed_box_pct_json, source, created_at
          ) VALUES (?, ?, ?, ?, 'user', 'yes', NULL, 'web_viewer', ?)`
        )
        .run('wv_retro_1', '1qisa-a:isaiah:53:6:0', 'retro_voter_device_a', 'Retro Scholar', nowMs - 40000);

      db12.sqlite
        .prepare(
          `INSERT INTO bbox_fixes (
            id, book_id, book_name, chapter, verse, manuscript_id, manuscript_name,
            folio, col_num, word_idx, ancient_letters, original_word, gloss,
            old_box_pct_json, new_box_pct_json, old_box_px_json, new_box_px_json,
            reporter_uid, user_id, status, created_at, updated_at
          ) VALUES (?, 'isaiah', 'Isaiah', 53, 6, '1qisa-a', 'Great Isaiah Scroll', '', 1, 1, '', '', '', '{}', '{}', '{}', '{}', ?, ?, 'verified', ?, ?)`
        )
        .run('bbox_retro_1', 'retro_bbox_device_b', retroUserId, nowMs - 30000, nowMs - 30000);

      db12.sqlite
        .prepare(
          `INSERT INTO feedback (
            id, app, anon_user_id, user_id, session_id, text, transcript, category, status, created_at, updated_at
          ) VALUES (?, 'web', ?, ?, 's_retro', 'Legacy feedback note', '', 'UI', 'resolved', ?, ?)`
        )
        .run('fb_retro_1', 'retro_telemetry_uid_c', retroUserId, nowMs - 20000, nowMs - 20000);

      // Also insert a Connections feedback under same user_id — must NOT inflate Web/Mobile submit_feedback count
      db12.sqlite
        .prepare(
          `INSERT INTO feedback (
            id, app, anon_user_id, user_id, session_id, text, transcript, category, status, created_at, updated_at
          ) VALUES (?, 'connections', ?, ?, 's_conn', 'Connections note', '', 'UI', 'resolved', ?, ?)`
        )
        .run('fb_retro_conn', 'retro_conn_uid', retroUserId, nowMs - 10000, nowMs - 10000);

      // Query from a brand-new browser device UID while authenticated -> all 3 inferred retroactively!
      const retroMeAfter = await (
        await call12('/api/auth/me?anonUid=brand_new_device_uid', {
          headers: { Authorization: `Bearer ${retroToken}` },
        })
      ).json();
      assert.equal(getMs(retroMeAfter.engagement, 'validate_word')?.completed, true);
      assert.ok(getMs(retroMeAfter.engagement, 'validate_word')?.count >= 1);
      assert.equal(getMs(retroMeAfter.engagement, 'propose_mapping_fix')?.completed, true);
      assert.ok(getMs(retroMeAfter.engagement, 'propose_mapping_fix')?.count >= 2);
      assert.equal(getMs(retroMeAfter.engagement, 'submit_feedback')?.completed, true);
      assert.equal(getMs(retroMeAfter.engagement, 'submit_feedback')?.count, 1);
      assert.ok(getMs(retroMeAfter.engagement, 'validate_word')?.completedAt);
      assert.ok(getMs(retroMeAfter.engagement, 'propose_mapping_fix')?.completedAt);
      assert.ok(getMs(retroMeAfter.engagement, 'submit_feedback')?.completedAt);

      // Guest with only historical word_validation_votes (no auth, no engagement_events) also sees validate_word completed
      db12.sqlite
        .prepare(
          `INSERT INTO word_validation_votes (
            id, word_key, voter_uid, contributor_name, voter_role, verdict, proposed_box_pct_json, source, created_at
          ) VALUES (?, ?, ?, 'Guest Legacy', 'user', 'yes', NULL, 'web_viewer', ?)`
        )
        .run('wv_guest_retro', '1qisa-a:isaiah:53:6:0', 'guest_retro_only', nowMs - 5000);
      const guestRetroMe = await (await call12('/api/engagement/me?anonUid=guest_retro_only')).json();
      assert.equal(getMs(guestRetroMe.engagement, 'validate_word')?.completed, true);
      assert.equal(getMs(guestRetroMe.engagement, 'validate_word')?.count, 1);

      // 21c. Real repo suggestedFiles sanitization + Gemini prompt repo paths + agy-auto-fix-ready labeling
      githubCalls.length = 0;
      geminiCalls.length = 0;
      nextGeminiDecision = 'HALLUCINATED_WEB';
      const webHallucinatedRes = await call12('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'web',
          anonUserId: 'web_triage_1',
          sessionId: 's_web_triage_1',
          category: 'UI',
          text: 'Typo in Profile Next Steps label',
          context: { stage: 'profile' },
        },
      });
      assert.equal(webHallucinatedRes.status, 201);
      const webHalJson = await webHallucinatedRes.json();
      await Promise.allSettled(pending12.splice(0));

      // Gemini prompt for Web explicitly lists real Web repo files
      const lastGeminiPrompt = geminiCalls[geminiCalls.length - 1]?.body?.contents?.[0]?.parts?.[0]?.text || '';
      assert.ok(lastGeminiPrompt.includes('SOURCES-Bible-Web'));
      assert.ok(lastGeminiPrompt.includes('src/components/EngagementProfileDrawer.tsx'));
      assert.ok(lastGeminiPrompt.includes('src/components/VerseScrollFlowInspector.tsx'));

      // Hallucinated/Mobile paths stripped; only real Web file survives
      assert.deepEqual(webHalJson.item.suggestedFiles, ['src/components/EngagementProfileDrawer.tsx']);

      // Auto-act NO_BRAINER GitHub issue gets both 'auto-act' and 'agy-auto-fix-ready'
      const autoActIssue = githubCalls.find(
        (c) => c.method === 'POST' && c.url.endsWith('/repos/joeyspinny/SOURCES-Bible-Web/issues')
      );
      assert.ok(autoActIssue, 'Auto-act feedback must create GitHub issue');
      assert.ok(autoActIssue.body.labels.includes('auto-act'));
      assert.ok(autoActIssue.body.labels.includes('agy-auto-fix-ready'));

      // When Gemini returns ONLY hallucinated paths, fallback picks real Web stage paths
      nextGeminiDecision = 'HALLUCINATED_ALL_FAKE';
      const webFallbackRes = await call12('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'web',
          anonUserId: 'web_triage_2',
          sessionId: 's_web_triage_2',
          category: 'UI',
          text: 'Scroll reader box alignment glitch',
          context: { stage: 'book_read' },
        },
      });
      const webFallbackJson = await webFallbackRes.json();
      await Promise.allSettled(pending12.splice(0));
      assert.deepEqual(webFallbackJson.item.suggestedFiles, [
        'src/components/VerseScrollFlowInspector.tsx',
        'src/styles/verseScrollFlow.css',
      ]);

      // Deterministic fallback (no GEMINI_API_KEY) for Mobile uses real Mobile paths
      const mobDetRes = await worker.fetch(
        new Request(`${baseUrl}/api/feedback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            app: 'mobile',
            anonUserId: 'mob_det_1',
            sessionId: 's_mob_det_1',
            category: 'UI',
            text: 'Typo in provenance sheet',
            context: { stage: 'provenance' },
          }),
        }),
        { ...env12, GEMINI_API_KEY: '' },
        ctx12
      );
      const mobDetJson = await mobDetRes.json();
      await Promise.allSettled(pending12.splice(0));
      assert.deepEqual(mobDetJson.item.suggestedFiles, [
        'src/components/ReverseProvenanceSheet.tsx',
        'src/data/textualCriticismInsights.ts',
      ]);

      // Owner approval of a NEEDS_OWNER_DECISION item (with existing issue #42) adds agy-auto-fix-ready + auto-act labels
      githubCalls.length = 0;
      nextGeminiDecision = 'NEEDS_OWNER_DECISION';
      const needsDecisionRes = await call12('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          app: 'web',
          anonUserId: 'web_owner_approve_1',
          sessionId: 's_owner_1',
          category: 'UX',
          text: 'Consider updating the codex sidebar spacing',
          context: { stage: 'codex_reader' },
        },
      });
      const needsDecisionJson = await needsDecisionRes.json();
      await Promise.allSettled(pending12.splice(0));
      assert.equal(needsDecisionJson.item.status, 'queued_for_owner');
      assert.equal(needsDecisionJson.item.githubIssueNumber, 42);

      githubCalls.length = 0;
      const approveRes = await call12(`/api/feedback/${needsDecisionJson.item.id}/decide`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.ADMIN_SECRET}`,
        },
        body: { action: 'approve', note: 'Ship this update' },
      });
      assert.equal(approveRes.status, 200);
      const labelCall = githubCalls.find(
        (c) => c.method === 'POST' && /\/issues\/42\/labels$/.test(c.url)
      );
      assert.ok(labelCall, 'Owner approval of existing issue must add labels via /issues/:num/labels');
      assert.ok(labelCall.body.labels.includes('owner-approved'));
      assert.ok(labelCall.body.labels.includes('auto-act'));
      assert.ok(labelCall.body.labels.includes('agy-auto-fix-ready'));

      // Owner approval when no GitHub issue existed yet creates one with agy-auto-fix-ready
      db12.sqlite
        .prepare(`UPDATE feedback SET github_issue_number = NULL WHERE id = ?`)
        .run(needsDecisionJson.item.id);
      githubCalls.length = 0;
      const approveCreateRes = await call12(`/api/feedback/${needsDecisionJson.item.id}/decide`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.ADMIN_SECRET}`,
        },
        body: { action: 'approve', note: 'Create issue with agy label' },
      });
      assert.equal(approveCreateRes.status, 200);
      const createdApproveIssue = githubCalls.find(
        (c) => c.method === 'POST' && c.url.endsWith('/repos/joeyspinny/SOURCES-Bible-Web/issues')
      );
      assert.ok(createdApproveIssue);
      assert.ok(createdApproveIssue.body.labels.includes('owner-approved'));
      assert.ok(createdApproveIssue.body.labels.includes('auto-act'));
      assert.ok(createdApproveIssue.body.labels.includes('agy-auto-fix-ready'));
    } finally {
      db12.sqlite.close();
    }

    console.log('ALL CLOUDFLARE WORKER + D1 + RESEND EMAIL TESTS PASSED (100%)');
  } finally {
    globalThis.fetch = originalFetch;
    db.sqlite.close();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
