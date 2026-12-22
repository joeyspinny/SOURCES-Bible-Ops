import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BOX_FLAG_STATUSES,
  createDatabase,
  normalizeBookId,
  normalizeBoxPct,
} from './db.mjs';
import {
  isEmailConfigured,
  renderEmailActionResultHtml,
  sendResolutionEmailAlert,
  verifyEmailAction,
} from './emailNotifier.mjs';
import { executeOwnerApproval, triageFeedback } from './triageListener.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadDotEnvIfPresent() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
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

loadDotEnvIfPresent();

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.webm': 'audio/webm',
  '.mp4': 'audio/mp4',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

function parseDataUrl(dataUrl, fallbackMime) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:([^;,]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (match) {
    return {
      mimeType: match[1].trim().toLowerCase(),
      buffer: Buffer.from(match[2].replace(/\s+/g, ''), 'base64'),
    };
  }
  // Also tolerate raw base64 string when fallbackMime is given
  if (fallbackMime && /^[A-Za-z0-9+/=\r\n]{16,}$/.test(dataUrl.trim())) {
    return {
      mimeType: fallbackMime.split(';')[0].trim().toLowerCase(),
      buffer: Buffer.from(dataUrl.trim(), 'base64'),
    };
  }
  return null;
}

function extForMime(mimeType, fallbackExt) {
  const m = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (m === 'image/png') return '.png';
  if (m === 'image/jpeg' || m === 'image/jpg') return '.jpg';
  if (m === 'image/webp') return '.webp';
  if (m === 'audio/webm' || m === 'video/webm') return '.webm';
  if (m === 'audio/mp4' || m === 'audio/x-m4a' || m === 'video/mp4') return '.mp4';
  if (m === 'audio/ogg') return '.ogg';
  if (m === 'audio/wav' || m === 'audio/x-wav') return '.wav';
  return fallbackExt;
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error(`Payload exceeds ${maxBytes} bytes limit`);
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function getCorsHeaders(req) {
  const configured = (process.env.ALLOWED_ORIGINS || '*').trim();
  const reqOrigin = req.headers.origin;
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

function sendJson(req, res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...getCorsHeaders(req),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function isAuthorizedAdmin(req, urlObj) {
  const secret = process.env.ADMIN_SECRET;
  if (!secret) return true;
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token === secret) return true;
  }
  const queryToken = urlObj.searchParams.get('token');
  if (queryToken && queryToken === secret) return true;
  return false;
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
    app: payload.app || 'web',
  };
}

async function dispatchBoxFlagBatch(flag) {
  const token = process.env.GITHUB_TOKEN;
  const enabled = String(process.env.BOX_FLAG_AUTO_DISPATCH || '').toLowerCase();
  if (!token || (enabled !== '1' && enabled !== 'true')) {
    return { ok: false, skipped: true };
  }
  const repo = process.env.GITHUB_REPO_BOX_RECHECK || process.env.GITHUB_REPO_OPS || 'joeyspinny/SOURCES-Bible-Ops';
  const ghBase = String(process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const res = await fetch(`${ghBase}/repos/${repo}/dispatches`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'sources-bible-ops',
    },
    body: JSON.stringify({
      event_type: 'box-flag-recheck',
      client_payload: {
        flagId: flag.id,
        manuscriptId: flag.manuscriptId,
        book: flag.book,
        chapter: flag.chapter,
        verse: flag.verse,
        folioImage: flag.folioImage,
      },
    }),
  });
  return { ok: res.ok, status: res.status };
}

export function createAppServer({
  dataDir = process.env.DATA_DIR || path.join(__dirname, 'data'),
  publicDir = path.join(__dirname, 'public'),
} = {}) {
  const dbStore = createDatabase(dataDir);
  const startedAt = Date.now();
  const pendingTriages = new Set();

  const server = http.createServer(async (req, res) => {
    const cors = getCorsHeaders(req);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    try {
      // GET /health
      if (req.method === 'GET' && pathname === '/health') {
        const stats = dbStore.getHealthStats();
        sendJson(req, res, 200, {
          status: 'ok',
          ...stats,
          geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
          githubConfigured: Boolean(process.env.GITHUB_TOKEN),
          emailConfigured: isEmailConfigured(process.env),
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        });
        return;
      }

      // GET / or /dashboard
      if (req.method === 'GET' && (pathname === '/' || pathname === '/dashboard')) {
        const dashPath = path.join(publicDir, 'dashboard.html');
        if (!fs.existsSync(dashPath)) {
          sendJson(req, res, 404, { error: 'dashboard.html not found' });
          return;
        }
        const html = fs.readFileSync(dashPath);
        res.writeHead(200, {
          ...cors,
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(html);
        return;
      }

      // GET /uploads/:file (with HTTP Range support for audio playback)
      if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
        const rawName = decodeURIComponent(pathname.slice('/uploads/'.length));
        const safeName = path.basename(rawName);
        if (!safeName || safeName !== rawName || safeName.includes('..')) {
          sendJson(req, res, 400, { error: 'Invalid filename' });
          return;
        }
        const filePath = path.join(dbStore.uploadsDir, safeName);
        if (!fs.existsSync(filePath)) {
          sendJson(req, res, 404, { error: 'File not found' });
          return;
        }
        const stat = fs.statSync(filePath);
        const ext = path.extname(safeName).toLowerCase();
        const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
        const rangeHeader = req.headers.range;

        if (rangeHeader) {
          const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
          if (match) {
            const start = Number.parseInt(match[1], 10);
            const end = match[2] ? Math.min(stat.size - 1, Number.parseInt(match[2], 10)) : stat.size - 1;
            if (start <= end && start < stat.size) {
              res.writeHead(206, {
                ...cors,
                'Content-Type': contentType,
                'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': end - start + 1,
                'Cache-Control': 'public, max-age=3600',
              });
              fs.createReadStream(filePath, { start, end }).pipe(res);
              return;
            }
          }
        }

        res.writeHead(200, {
          ...cors,
          'Content-Type': contentType,
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600',
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      // POST /api/telemetry (or /api/events)
      if (req.method === 'POST' && (pathname === '/api/telemetry' || pathname === '/api/events')) {
        const rawBody = await readRequestBody(req, 2 * 1024 * 1024);
        let payload;
        try {
          payload = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          sendJson(req, res, 400, { error: 'Invalid JSON payload' });
          return;
        }
        const accepted = dbStore.ingestTelemetryBatch(
          payload,
          String(req.headers['user-agent'] || '')
        );
        sendJson(req, res, 200, { ok: true, accepted });
        return;
      }

      // POST /api/feedback (15 MB limit)
      if (req.method === 'POST' && pathname === '/api/feedback') {
        const rawBody = await readRequestBody(req, 15 * 1024 * 1024);
        let payload;
        try {
          payload = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          sendJson(req, res, 400, { error: 'Invalid JSON payload' });
          return;
        }

        const id = `fb_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        let screenshotFile = null;
        let audioFile = null;
        let audioMimeType = payload.audioMimeType || null;

        if (payload.screenshotDataUrl) {
          const parsedImg = parseDataUrl(payload.screenshotDataUrl, 'image/png');
          if (parsedImg && parsedImg.buffer.length > 0) {
            const ext = extForMime(parsedImg.mimeType, '.png');
            screenshotFile = `${id}${ext}`;
            fs.writeFileSync(path.join(dbStore.uploadsDir, screenshotFile), parsedImg.buffer);
          }
        }

        if (payload.audioDataUrl) {
          const parsedAudio = parseDataUrl(
            payload.audioDataUrl,
            audioMimeType || 'audio/webm'
          );
          if (parsedAudio && parsedAudio.buffer.length > 0) {
            audioMimeType = audioMimeType || parsedAudio.mimeType;
            const ext = extForMime(parsedAudio.mimeType, '.webm');
            audioFile = `${id}${ext}`;
            fs.writeFileSync(path.join(dbStore.uploadsDir, audioFile), parsedAudio.buffer);
          }
        }

        const context =
          payload.context && typeof payload.context === 'object' ? payload.context : {};

        const initialRow = dbStore.insertFeedback({
          id,
          app: payload.app || 'mobile',
          anonUserId: payload.anonUserId || 'anon_unknown',
          sessionId: payload.sessionId || '',
          text: payload.text || '',
          transcript: payload.transcript || '',
          category: payload.category || 'UI',
          screenshotFile,
          audioFile,
          audioMimeType,
          context,
        });

        const triageInput = {
          ...initialRow,
          screenshotFile,
          audioFile,
          audioMimeType,
        };

        const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
        const publicBaseUrl = (
          process.env.PUBLIC_BASE_URL || `${proto}://${req.headers.host || 'localhost'}`
        ).replace(/\/$/, '');

        // Run autonomous triage asynchronously; await up to 8s so clients get immediate verdict
        // while slower multimodal calls finish cleanly in the background.
        const triagePromise = triageFeedback(triageInput, dbStore, { baseUrl: publicBaseUrl })
          .catch((err) => {
            console.error(`[feedback] triage error for ${id}:`, err);
            return dbStore.getFeedbackById(id);
          })
          .finally(() => {
            pendingTriages.delete(triagePromise);
          });
        pendingTriages.add(triagePromise);

        const raceResult = await Promise.race([
          triagePromise.then((item) => ({ finished: true, item })),
          new Promise((resolve) => setTimeout(() => resolve({ finished: false }), 8000)),
        ]);

        const finalItem = raceResult.finished ? raceResult.item : dbStore.getFeedbackById(id);
        sendJson(req, res, 201, {
          ok: true,
          triaged: raceResult.finished,
          item: finalItem,
        });
        return;
      }

      // GET /api/feedback/:id/email-action?action=approve|dismiss&exp=...&sig=...
      const emailActionMatch = pathname.match(/^\/api\/feedback\/([^/]+)\/email-action$/);
      if (req.method === 'GET' && emailActionMatch) {
        const id = decodeURIComponent(emailActionMatch[1]);
        const action = String(urlObj.searchParams.get('action') || '').toLowerCase();
        const exp = urlObj.searchParams.get('exp');
        const sig = urlObj.searchParams.get('sig');
        const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
        const publicBaseUrl = (
          process.env.PUBLIC_BASE_URL || `${proto}://${req.headers.host || 'localhost'}`
        ).replace(/\/$/, '');
        const dashboardUrl = `${publicBaseUrl}/dashboard`;

        const valid = await verifyEmailAction(process.env, id, action, exp, sig);
        if (!valid) {
          res.writeHead(403, { ...cors, 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderEmailActionResultHtml({
              ok: false,
              title: 'Link Expired or Invalid',
              message:
                'This email action link is invalid or expired. You can still review this item in the Ops Dashboard.',
              dashboardUrl,
            })
          );
          return;
        }

        const existing = dbStore.getFeedbackById(id);
        if (!existing) {
          res.writeHead(404, { ...cors, 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderEmailActionResultHtml({
              ok: false,
              title: 'Feedback Not Found',
              message: `No feedback item with ID "${id}" was found.`,
              dashboardUrl,
            })
          );
          return;
        }

        if (action === 'approve') {
          const result = await executeOwnerApproval(existing, dbStore, 'Approved via email');
          res.writeHead(200, { ...cors, 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderEmailActionResultHtml({
              ok: true,
              title: 'Approved & Dispatched',
              message: result.item?.githubIssueUrl
                ? `Feedback "${result.item.title || id}" has been approved and sent to GitHub.`
                : `Feedback "${result.item?.title || id}" has been marked Approved in your Ops Dashboard.`,
              dashboardUrl,
              githubIssueUrl: result.item?.githubIssueUrl || null,
            })
          );
          return;
        }

        dbStore.decideFeedback(id, { status: 'dismissed', ownerNote: 'Dismissed via email' });
        res.writeHead(200, { ...cors, 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderEmailActionResultHtml({
            ok: true,
            title: 'Feedback Dismissed',
            message: `Feedback "${existing.title || id}" has been dismissed and archived.`,
            dashboardUrl,
          })
        );
        return;
      }

      // POST /api/box-flags (public endpoint for Web & Mobile pixel-box flag submissions)
      if (req.method === 'POST' && pathname === '/api/box-flags') {
        const rawBody = await readRequestBody(req, 256 * 1024);
        let payload;
        try {
          payload = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          sendJson(req, res, 400, { error: 'Invalid JSON payload' });
          return;
        }
        const parsed = parseBoxFlagPayload(payload);
        const id = `bf_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const created = dbStore.insertBoxFlag({ id, ...parsed });

        const debounceMs = Math.max(
          0,
          Number.parseInt(process.env.BOX_FLAG_DEBOUNCE_MS || '900000', 10) || 900_000
        );
        let dispatchSent = false;
        if (!dbStore.hasRecentBoxFlag(Date.now() - debounceMs, id)) {
          const disp = await dispatchBoxFlagBatch(created).catch(() => ({ ok: false }));
          dispatchSent = Boolean(disp?.ok);
        }

        sendJson(req, res, 201, {
          ok: true,
          id: created.id,
          status: created.status,
          dispatchSent,
          item: created,
        });
        return;
      }

      // Admin-protected routes (open when ADMIN_SECRET is unset)
      if (
        pathname === '/api/dashboard/stats' ||
        pathname === '/api/dashboard/trends' ||
        pathname === '/api/feedback' ||
        pathname.startsWith('/api/feedback/') ||
        pathname === '/api/box-flags' ||
        pathname.startsWith('/api/box-flags/')
      ) {
        if (!isAuthorizedAdmin(req, urlObj)) {
          sendJson(req, res, 401, { error: 'Unauthorized: valid ADMIN_SECRET required' });
          return;
        }
      }

      // GET /api/dashboard/stats
      if (req.method === 'GET' && pathname === '/api/dashboard/stats') {
        const app = urlObj.searchParams.get('app') || 'all';
        const range = urlObj.searchParams.get('range') || 'all';
        const stats = dbStore.getDashboardStats({ app, range });
        sendJson(req, res, 200, stats);
        return;
      }

      // GET /api/dashboard/trends?days=90|all — daily users + reading hours per app
      if (req.method === 'GET' && pathname === '/api/dashboard/trends') {
        const trends = dbStore.getUsageTrends({ days: urlObj.searchParams.get('days') || 90 });
        sendJson(req, res, 200, trends);
        return;
      }

      // GET /api/feedback
      if (req.method === 'GET' && pathname === '/api/feedback') {
        const status = urlObj.searchParams.get('status') || 'all';
        const app = urlObj.searchParams.get('app') || 'all';
        const limit = urlObj.searchParams.get('limit') || '100';
        const items = dbStore.listFeedback({ status, app, limit });
        sendJson(req, res, 200, { items });
        return;
      }

      // POST /api/feedback/:id/decide
      const decideMatch = pathname.match(/^\/api\/feedback\/([^/]+)\/decide$/);
      if (req.method === 'POST' && decideMatch) {
        const id = decodeURIComponent(decideMatch[1]);
        const existing = dbStore.getFeedbackById(id);
        if (!existing) {
          sendJson(req, res, 404, { error: 'Feedback item not found' });
          return;
        }
        const rawBody = await readRequestBody(req, 256 * 1024);
        let body;
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          sendJson(req, res, 400, { error: 'Invalid JSON payload' });
          return;
        }

        const action = String(body.action || '').toLowerCase();
        const ownerNote = body.note ? String(body.note).slice(0, 1000) : null;

        if (action === 'approve') {
          const result = await executeOwnerApproval(existing, dbStore, ownerNote);
          sendJson(req, res, 200, { ok: true, ...result });
          return;
        }

        if (action === 'dismiss') {
          const updated = dbStore.decideFeedback(id, {
            status: 'dismissed',
            ownerNote,
          });
          sendJson(req, res, 200, { ok: true, item: updated });
          return;
        }

        sendJson(req, res, 400, { error: "Invalid action; expected 'approve' or 'dismiss'" });
        return;
      }

      // POST /api/feedback/:id/resolve
      const resolveMatch = pathname.match(/^\/api\/feedback\/([^/]+)\/resolve$/);
      if (req.method === 'POST' && resolveMatch) {
        const id = decodeURIComponent(resolveMatch[1]);
        const existing = dbStore.getFeedbackById(id);
        if (!existing) {
          sendJson(req, res, 404, { error: 'Feedback item not found' });
          return;
        }
        const rawBody = await readRequestBody(req, 256 * 1024);
        let body;
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          sendJson(req, res, 400, { error: 'Invalid JSON payload' });
          return;
        }

        const rawNote = body.resolutionNote ?? body.note ?? '';
        const resolutionNote = String(rawNote).trim().slice(0, 2000);
        const liveUrl = body.liveUrl ? String(body.liveUrl).trim().slice(0, 500) : '';
        const commitSha = body.commitSha ? String(body.commitSha).trim().slice(0, 64) : '';

        const updated = dbStore.decideFeedback(id, {
          status: 'resolved',
          ownerNote: resolutionNote || null,
        });

        if (updated?.githubRepo && updated?.githubIssueNumber && process.env.GITHUB_TOKEN) {
          const ghBase = String(process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
          const ghHeaders = {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
            'User-Agent': 'sources-bible-ops',
          };
          const commentParts = ['**Fixed & Live!**'];
          if (resolutionNote) commentParts.push(`\n**Resolution:** ${resolutionNote}`);
          if (liveUrl) commentParts.push(`**Live Link:** ${liveUrl}`);
          if (commitSha) commentParts.push(`**Commit:** \`${commitSha}\``);
          try {
            if (resolutionNote || liveUrl || commitSha) {
              await fetch(
                `${ghBase}/repos/${updated.githubRepo}/issues/${updated.githubIssueNumber}/comments`,
                {
                  method: 'POST',
                  headers: ghHeaders,
                  body: JSON.stringify({ body: commentParts.join('\n') }),
                }
              );
            }
            await fetch(
              `${ghBase}/repos/${updated.githubRepo}/issues/${updated.githubIssueNumber}`,
              {
                method: 'PATCH',
                headers: ghHeaders,
                body: JSON.stringify({ state: 'closed' }),
              }
            );
          } catch (err) {
            console.warn(`[resolve] GitHub close failed for ${id}:`, err?.message || err);
          }
        }

        const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
        const publicBaseUrl = (
          process.env.PUBLIC_BASE_URL || `${proto}://${req.headers.host || 'localhost'}`
        ).replace(/\/$/, '');

        const emailResult = await sendResolutionEmailAlert({
          env: process.env,
          baseUrl: publicBaseUrl,
          item: updated,
          resolutionNote,
          liveUrl,
          commitSha,
        });
        if (!emailResult.ok && !emailResult.skipped) {
          console.warn(`[resolve] email failed for ${id}:`, emailResult.reason);
        }

        sendJson(req, res, 200, {
          ok: true,
          item: updated,
          emailAlert: {
            ok: Boolean(emailResult.ok),
            skipped: Boolean(emailResult.skipped),
            id: emailResult.id || null,
            reason: emailResult.reason || null,
          },
        });
        return;
      }

      // GET /api/box-flags?status=pending&manuscriptId=...&limit=100
      if (req.method === 'GET' && pathname === '/api/box-flags') {
        const status = urlObj.searchParams.get('status') || 'all';
        const manuscriptId = urlObj.searchParams.get('manuscriptId') || null;
        const limit = urlObj.searchParams.get('limit') || '100';
        const items = dbStore.listBoxFlags({ status, manuscriptId, limit });
        sendJson(req, res, 200, { ok: true, items });
        return;
      }

      // PATCH /api/box-flags/:id
      const boxFlagMatch = pathname.match(/^\/api\/box-flags\/([^/]+)$/);
      if (req.method === 'PATCH' && boxFlagMatch) {
        const id = decodeURIComponent(boxFlagMatch[1]);
        const existing = dbStore.getBoxFlagById(id);
        if (!existing) {
          sendJson(req, res, 404, { error: 'Box flag not found' });
          return;
        }
        const rawBody = await readRequestBody(req, 64 * 1024);
        let body;
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          sendJson(req, res, 400, { error: 'Invalid JSON payload' });
          return;
        }
        let nextStatus = null;
        if (body.status !== undefined && body.status !== null) {
          const s = String(body.status).trim().toLowerCase();
          if (!BOX_FLAG_STATUSES.has(s)) {
            sendJson(req, res, 400, {
              error: `Invalid status; expected one of ${Array.from(BOX_FLAG_STATUSES).join(', ')}`,
            });
            return;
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
            sendJson(req, res, 400, { error: 'affectedCount must be a non-negative integer' });
            return;
          }
          nextAffected = n;
        }
        const updated = dbStore.updateBoxFlag(id, {
          status: nextStatus,
          note: nextNote,
          affectedCount: nextAffected,
        });
        sendJson(req, res, 200, { ok: true, item: updated });
        return;
      }

      sendJson(req, res, 404, { error: 'Not found' });
    } catch (err) {
      const code = err?.statusCode || 500;
      if (code >= 500) console.error('[server] request error:', err);
      sendJson(req, res, code, { error: err?.message || 'Internal server error' });
    }
  });

  return {
    server,
    dbStore,
    async waitForPendingTriages() {
      if (pendingTriages.size > 0) {
        await Promise.allSettled(Array.from(pendingTriages));
      }
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => {
          try {
            dbStore.db.close();
          } catch {}
          resolve();
        });
      });
    },
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const port = Number.parseInt(process.env.PORT || '8787', 10);
  const host = process.env.HOST || '0.0.0.0';
  const app = createAppServer();
  // Hourly daily-usage snapshot (Node equivalent of the Cloudflare Cron Trigger).
  const rollup = () => {
    try {
      app.dbStore.rollupDailyUsage();
    } catch (err) {
      console.error('[ops] daily usage rollup failed:', err);
    }
  };
  rollup();
  setInterval(rollup, 60 * 60 * 1000).unref();
  app.server.listen(port, host, () => {
    console.log(
      `SOURCES Bible Ops Server listening on http://${host}:${port} (dataDir=${process.env.DATA_DIR || path.join(__dirname, 'data')})`
    );
  });
}
