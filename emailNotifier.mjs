const encoder = new TextEncoder();

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function getSigningSecret(env = {}) {
  return String(env.ADMIN_SECRET || env.RESEND_API_KEY || 'sources-bible-ops-default-hmac');
}

export async function signEmailAction(env, feedbackId, action, expiresAt) {
  const secret = getSigningSecret(env);
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const msg = `${feedbackId}:${action}:${expiresAt}`;
  const sigBuf = await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(msg));
  return bytesToHex(new Uint8Array(sigBuf));
}

export async function verifyEmailAction(env, feedbackId, action, expiresAt, providedSig) {
  const exp = Number(expiresAt);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  if (action !== 'approve' && action !== 'dismiss') return false;
  if (!providedSig || typeof providedSig !== 'string') return false;
  const expected = await signEmailAction(env, feedbackId, action, exp);
  return constantTimeEqual(expected, providedSig.trim().toLowerCase());
}

export async function buildEmailActionUrl(baseUrl, env, feedbackId, action, ttlMs = 14 * 24 * 60 * 60 * 1000) {
  const cleanBase = String(baseUrl || '').replace(/\/$/, '');
  if (!cleanBase) return null;
  const expiresAt = Date.now() + ttlMs;
  const sig = await signEmailAction(env, feedbackId, action, expiresAt);
  const params = new URLSearchParams({
    action,
    exp: String(expiresAt),
    sig,
  });
  return `${cleanBase}/api/feedback/${encodeURIComponent(feedbackId)}/email-action?${params.toString()}`;
}

function formatContextSummary(context = {}) {
  const parts = [];
  if (context.stage || context.screen) parts.push(`Screen: ${context.stage || context.screen}`);
  if (context.bookId) {
    let ref = `Book: ${context.bookId}`;
    if (context.chapter) ref += ` ${context.chapter}`;
    if (context.verse) ref += `:${context.verse}`;
    parts.push(ref);
  }
  if (context.sourceId) parts.push(`Source: ${context.sourceId}`);
  if (context.journeyStep) parts.push(`Orientation Step: ${context.journeyStep}`);
  if (context.viewport?.w && context.viewport?.h) {
    parts.push(`Viewport: ${context.viewport.w}x${context.viewport.h}`);
  }
  return parts.join(' · ') || 'General screen';
}

function extForMime(mimeType) {
  const m = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (m === 'image/jpeg' || m === 'image/jpg') return 'jpg';
  if (m === 'image/webp') return 'webp';
  return 'png';
}

export function isEmailConfigured(env = {}) {
  return Boolean(env.RESEND_API_KEY && env.OWNER_EMAIL);
}

/**
 * Sends a rich HTML + plain-text feedback triage alert via Resend API.
 * Works on Resend's free tier (3,000 emails/mo, no credit card, no custom domain
 * required when using default from: "SOURCES Bible Ops <onboarding@resend.dev>").
 */
export async function sendFeedbackEmailAlert({
  env = {},
  baseUrl = '',
  item,
  triage,
  status,
  screenshotBase64 = null,
  screenshotMimeType = 'image/png',
  githubIssueUrl = null,
}) {
  const apiKey = env.RESEND_API_KEY;
  const ownerEmailRaw = env.OWNER_EMAIL;
  if (!apiKey || !ownerEmailRaw) {
    return { ok: false, skipped: true, reason: 'RESEND_API_KEY or OWNER_EMAIL not configured' };
  }

  const recipients = String(ownerEmailRaw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (recipients.length === 0) {
    return { ok: false, skipped: true, reason: 'OWNER_EMAIL is empty' };
  }

  const from = String(env.EMAIL_FROM || 'SOURCES Bible Ops <onboarding@resend.dev>').trim();
  const cleanBase = String(baseUrl || env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  const isAutoAct = status === 'auto_acted';
  const isConnections = String(item?.app || '').toLowerCase() === 'connections';
  const confidencePct = Math.round((Number(triage?.confidence) || 0) * 100);
  const title = triage?.title || `Feedback (${item.category || 'UI'})`;
  const subjectPrefix = isConnections
    ? isAutoAct
      ? '[Connections Bible · AUTO-ACTED]'
      : '[Connections Bible · NEEDS DECISION]'
    : isAutoAct
      ? '[AUTO-ACTED · NO-BRAINER]'
      : '[NEEDS DECISION]';
  const subject = `${subjectPrefix} ${title}`.slice(0, 140);
  const headerEyebrow = isConnections
    ? 'CONNECTIONS BIBLE · FEEDBACK OPS'
    : 'SOURCES BIBLE · FEEDBACK OPS';

  const contextSummary = formatContextSummary(item.context || {});
  const transcript = triage?.transcript || item.transcript || '';
  const dashboardUrl = cleanBase ? `${cleanBase}/dashboard` : null;
  const screenshotPublicUrl =
    cleanBase && item.screenshotUrl ? `${cleanBase}${item.screenshotUrl}` : null;
  const audioPublicUrl = cleanBase && item.audioUrl ? `${cleanBase}${item.audioUrl}` : null;

  const approveUrl = !isAutoAct
    ? await buildEmailActionUrl(cleanBase, env, item.id, 'approve')
    : null;
  const dismissUrl = !isAutoAct
    ? await buildEmailActionUrl(cleanBase, env, item.id, 'dismiss')
    : null;

  const badgeBg = isAutoAct ? '#14532d' : '#78350f';
  const badgeText = isAutoAct ? '#bbf7d0' : '#fde68a';
  const badgeLabel = isAutoAct
    ? `NO-BRAINER · AUTO-ACTED (${confidencePct}% conf)`
    : `NEEDS YOUR DECISION (${confidencePct}% conf · ${triage?.riskLevel || 'medium'} risk)`;

  const suggestedFilesHtml =
    Array.isArray(triage?.suggestedFiles) && triage.suggestedFiles.length > 0
      ? `<ul style="margin:6px 0 0 18px;padding:0;color:#e5e7eb;">${triage.suggestedFiles
          .map((f) => `<li style="margin:2px 0;font-family:ui-monospace,Menlo,monospace;font-size:12px;">${escapeHtml(f)}</li>`)
          .join('')}</ul>`
      : '<p style="margin:6px 0 0;color:#9ca3af;font-size:13px;">None suggested</p>';

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px 12px;background:#0b0d12;color:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:620px;margin:0 auto;background:#131722;border:1px solid #262c3d;border-radius:14px;overflow:hidden;">
    <div style="padding:20px 24px;border-bottom:1px solid #262c3d;background:linear-gradient(135deg,#181d2c,#11141e);">
      <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#d4af68;font-weight:700;">${escapeHtml(headerEyebrow)}</div>
      <h1 style="margin:8px 0 10px;font-size:20px;line-height:1.3;color:#ffffff;">${escapeHtml(title)}</h1>
      <span style="display:inline-block;padding:5px 10px;border-radius:999px;background:${badgeBg};color:${badgeText};font-size:12px;font-weight:700;letter-spacing:0.04em;">${escapeHtml(badgeLabel)}</span>
    </div>

    <div style="padding:20px 24px;">
      <p style="margin:0 0 14px;font-size:13px;color:#9ca3af;">
        <strong style="color:#e5e7eb;">App:</strong> ${escapeHtml(item.app || 'mobile')} &nbsp;·&nbsp;
        <strong style="color:#e5e7eb;">Category:</strong> ${escapeHtml(item.category || 'UI')} &nbsp;·&nbsp;
        <strong style="color:#e5e7eb;">Context:</strong> ${escapeHtml(contextSummary)}
      </p>

      <div style="background:#0f131d;border:1px solid #232a3b;border-radius:10px;padding:14px 16px;margin-bottom:14px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#d4af68;margin-bottom:6px;">User Note</div>
        <div style="font-size:14px;line-height:1.5;color:#f9fafb;white-space:pre-wrap;">${escapeHtml(item.text || '(No typed text)')}</div>
        ${
          transcript
            ? `<div style="margin-top:12px;padding-top:10px;border-top:1px solid #232a3b;">
                 <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#93c5fd;margin-bottom:4px;">Voice Transcript</div>
                 <div style="font-size:14px;line-height:1.5;color:#e5e7eb;white-space:pre-wrap;">${escapeHtml(transcript)}</div>
               </div>`
            : ''
        }
        ${
          audioPublicUrl
            ? `<div style="margin-top:10px;"><a href="${escapeHtml(audioPublicUrl)}" style="color:#93c5fd;font-size:13px;font-weight:600;text-decoration:none;">Listen to voice recording &rarr;</a></div>`
            : ''
        }
      </div>

      <div style="background:#0f131d;border:1px solid #232a3b;border-radius:10px;padding:14px 16px;margin-bottom:14px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#d4af68;margin-bottom:6px;">AI Triage Analysis (${escapeHtml(triage?.engine || 'triage')})</div>
        <div style="font-size:13px;line-height:1.55;color:#d1d5db;margin-bottom:10px;">${escapeHtml(triage?.reasoning || '')}</div>
        ${
          triage?.actionPlan
            ? `<div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#9ca3af;margin-top:10px;">Action Plan</div>
               <div style="font-size:13px;line-height:1.5;color:#e5e7eb;white-space:pre-wrap;margin-top:4px;">${escapeHtml(triage.actionPlan)}</div>`
            : ''
        }
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#9ca3af;margin-top:10px;">Likely Files</div>
        ${suggestedFilesHtml}
      </div>

      ${
        screenshotPublicUrl
          ? `<div style="margin-bottom:16px;">
               <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#9ca3af;margin-bottom:6px;">Annotated Screenshot</div>
               <a href="${escapeHtml(screenshotPublicUrl)}" style="display:block;">
                 <img src="${escapeHtml(screenshotPublicUrl)}" alt="Annotated user screenshot" style="max-width:100%;border-radius:10px;border:1px solid #2b3246;" />
               </a>
             </div>`
          : ''
      }

      <div style="margin-top:18px;display:flex;flex-wrap:wrap;gap:10px;">
        ${
          approveUrl
            ? `<a href="${escapeHtml(approveUrl)}" style="display:inline-block;padding:11px 16px;border-radius:8px;background:#16a34a;color:#ffffff;font-size:13px;font-weight:700;text-decoration:none;margin-right:8px;margin-bottom:8px;">Approve &amp; Act</a>`
            : ''
        }
        ${
          dismissUrl
            ? `<a href="${escapeHtml(dismissUrl)}" style="display:inline-block;padding:11px 16px;border-radius:8px;background:#374151;color:#f3f4f6;font-size:13px;font-weight:600;text-decoration:none;margin-right:8px;margin-bottom:8px;">Dismiss</a>`
            : ''
        }
        ${
          dashboardUrl
            ? `<a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;padding:11px 16px;border-radius:8px;background:#d4af68;color:#0b0d12;font-size:13px;font-weight:700;text-decoration:none;margin-right:8px;margin-bottom:8px;">Open Ops Dashboard</a>`
            : ''
        }
        ${
          githubIssueUrl
            ? `<a href="${escapeHtml(githubIssueUrl)}" style="display:inline-block;padding:11px 16px;border-radius:8px;background:#1f2937;color:#93c5fd;border:1px solid #374151;font-size:13px;font-weight:600;text-decoration:none;margin-bottom:8px;">View GitHub Issue</a>`
            : ''
        }
      </div>

      <p style="margin:18px 0 0;font-size:11px;color:#6b7280;">Feedback ID: ${escapeHtml(item.id)}</p>
    </div>
  </div>
</body>
</html>`;

  const textLines = [
    `${isConnections ? 'Connections Bible' : 'SOURCES Bible'} Feedback (${item.id})`,
    `Verdict: ${badgeLabel}`,
    `App: ${item.app || 'mobile'} | Category: ${item.category || 'UI'} | ${contextSummary}`,
    '',
    `Note: ${item.text || '(none)'}`,
    transcript ? `Voice Transcript: ${transcript}` : null,
    audioPublicUrl ? `Voice Clip: ${audioPublicUrl}` : null,
    screenshotPublicUrl ? `Screenshot: ${screenshotPublicUrl}` : null,
    '',
    `AI Analysis: ${triage?.reasoning || ''}`,
    triage?.actionPlan ? `Action Plan:\n${triage.actionPlan}` : null,
    '',
    approveUrl ? `Approve & Act: ${approveUrl}` : null,
    dismissUrl ? `Dismiss: ${dismissUrl}` : null,
    dashboardUrl ? `Dashboard: ${dashboardUrl}` : null,
    githubIssueUrl ? `GitHub Issue: ${githubIssueUrl}` : null,
  ].filter((line) => line !== null);

  const emailPayload = {
    from,
    to: recipients,
    subject,
    html,
    text: textLines.join('\n'),
  };

  // Attach annotated screenshot directly if present and <= ~3.5 MB base64 so it opens
  // immediately in Gmail / Apple Mail even when remote images are blocked.
  if (screenshotBase64 && screenshotBase64.length <= 4_800_000) {
    emailPayload.attachments = [
      {
        filename: `${item.id}.${extForMime(screenshotMimeType)}`,
        content: screenshotBase64,
      },
    ];
  }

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
      body: JSON.stringify(emailPayload),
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

export function renderEmailActionResultHtml({ ok, title, message, dashboardUrl, githubIssueUrl }) {
  const accent = ok ? '#22c55e' : '#ef4444';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — SOURCES Bible Ops</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#0b0d12;color:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:460px;width:100%;background:#131722;border:1px solid #262c3d;border-radius:16px;padding:28px;text-align:center;">
    <div style="width:46px;height:46px;margin:0 auto 14px;border-radius:999px;background:${accent}22;border:1px solid ${accent};color:${accent};font-size:22px;line-height:44px;font-weight:700;">${ok ? '&#10003;' : '!'}</div>
    <h1 style="margin:0 0 10px;font-size:20px;color:#ffffff;">${escapeHtml(title)}</h1>
    <p style="margin:0 0 22px;font-size:14px;line-height:1.55;color:#cbd5e1;">${escapeHtml(message)}</p>
    <div>
      ${
        dashboardUrl
          ? `<a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;padding:11px 18px;border-radius:9px;background:#d4af68;color:#0b0d12;font-weight:700;font-size:13px;text-decoration:none;margin:4px;">Open Dashboard</a>`
          : ''
      }
      ${
        githubIssueUrl
          ? `<a href="${escapeHtml(githubIssueUrl)}" style="display:inline-block;padding:11px 18px;border-radius:9px;background:#1f2937;color:#93c5fd;border:1px solid #374151;font-weight:600;font-size:13px;text-decoration:none;margin:4px;">View GitHub Issue</a>`
          : ''
      }
    </div>
  </div>
</body>
</html>`;
}

/**
 * Sends a crisp dark-gold "Fixed & Live!" confirmation email via Resend API
 * when a feedback item is resolved and deployed live.
 */
export async function sendResolutionEmailAlert({
  env = {},
  baseUrl = '',
  item,
  resolutionNote = '',
  liveUrl = '',
  commitSha = '',
}) {
  const apiKey = env.RESEND_API_KEY;
  const ownerEmailRaw = env.OWNER_EMAIL;
  if (!apiKey || !ownerEmailRaw) {
    return { ok: false, skipped: true, reason: 'RESEND_API_KEY or OWNER_EMAIL not configured' };
  }

  const recipients = String(ownerEmailRaw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (recipients.length === 0) {
    return { ok: false, skipped: true, reason: 'OWNER_EMAIL is empty' };
  }

  const from = String(env.EMAIL_FROM || 'SOURCES Bible Ops <onboarding@resend.dev>').trim();
  const cleanBase = String(baseUrl || env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  const isConnections = String(item?.app || '').toLowerCase() === 'connections';
  const title = item?.title || item?.summary || `Feedback (${item?.category || 'UI'})`;
  const subject = `${isConnections ? '[Connections Bible · FIXED & LIVE!]' : '[FIXED & LIVE!]'} ${title}`.slice(0, 140);
  const resEyebrow = isConnections
    ? 'CONNECTIONS BIBLE · FIXED &amp; LIVE'
    : 'SOURCES BIBLE · FIXED &amp; LIVE';

  const contextSummary = formatContextSummary(item?.context || {});
  const transcript = item?.transcript || '';
  const dashboardUrl = cleanBase ? `${cleanBase}/dashboard` : null;
  const cleanLiveUrl = String(liveUrl || '').trim();
  const cleanNote = String(resolutionNote || item?.ownerNote || '').trim();
  const cleanCommit = String(commitSha || '').trim();
  const githubIssueUrl = item?.githubIssueUrl || null;

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px 12px;background:#0b0d12;color:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:620px;margin:0 auto;background:#131722;border:1px solid #2b3246;border-radius:14px;overflow:hidden;">
    <div style="padding:22px 24px;border-bottom:1px solid #262c3d;background:linear-gradient(135deg,#181d2c,#10141f);">
      <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#d4af68;font-weight:700;">${resEyebrow}</div>
      <h1 style="margin:8px 0 10px;font-size:20px;line-height:1.3;color:#ffffff;">${escapeHtml(title)}</h1>
      <span style="display:inline-block;padding:5px 11px;border-radius:999px;background:#14532d;color:#bbf7d0;border:1px solid #22c55e55;font-size:12px;font-weight:700;letter-spacing:0.04em;">&#10003; FIXED &amp; LIVE!</span>
    </div>

    <div style="padding:20px 24px;">
      <p style="margin:0 0 14px;font-size:13px;color:#9ca3af;">
        <strong style="color:#e5e7eb;">App:</strong> ${escapeHtml(item?.app || 'mobile')} &nbsp;&middot;&nbsp;
        <strong style="color:#e5e7eb;">Category:</strong> ${escapeHtml(item?.category || 'UI')} &nbsp;&middot;&nbsp;
        <strong style="color:#e5e7eb;">Context:</strong> ${escapeHtml(contextSummary)}
      </p>

      <div style="background:#0f131d;border:1px solid #2a3346;border-left:3px solid #22c55e;border-radius:10px;padding:14px 16px;margin-bottom:14px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#86efac;font-weight:700;margin-bottom:6px;">What Was Fixed</div>
        <div style="font-size:14px;line-height:1.55;color:#f9fafb;white-space:pre-wrap;">${escapeHtml(cleanNote || 'Issue fixed, verified, and deployed live.')}</div>
        ${
          cleanCommit
            ? `<div style="margin-top:10px;font-size:12px;color:#9ca3af;">Commit: <code style="color:#d4af68;font-family:ui-monospace,Menlo,monospace;">${escapeHtml(cleanCommit)}</code></div>`
            : ''
        }
      </div>

      ${
        item?.text || transcript
          ? `<div style="background:#0f131d;border:1px solid #232a3b;border-radius:10px;padding:14px 16px;margin-bottom:14px;">
               <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#d4af68;margin-bottom:6px;">Original Feedback</div>
               ${item?.text ? `<div style="font-size:13px;line-height:1.5;color:#e5e7eb;white-space:pre-wrap;">${escapeHtml(item.text)}</div>` : ''}
               ${transcript ? `<div style="margin-top:8px;font-size:13px;line-height:1.5;color:#cbd5e1;white-space:pre-wrap;"><strong style="color:#93c5fd;">Voice:</strong> ${escapeHtml(transcript)}</div>` : ''}
             </div>`
          : ''
      }

      <div style="margin-top:18px;">
        ${
          cleanLiveUrl
            ? `<a href="${escapeHtml(cleanLiveUrl)}" style="display:inline-block;padding:12px 18px;border-radius:8px;background:linear-gradient(135deg,#d4af68,#b88c3a);color:#0b0d12;font-size:13px;font-weight:800;text-decoration:none;margin-right:8px;margin-bottom:8px;">Open Fresh Live App &rarr;</a>`
            : ''
        }
        ${
          dashboardUrl
            ? `<a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;padding:12px 16px;border-radius:8px;background:#1f2937;color:#f3f4f6;border:1px solid #374151;font-size:13px;font-weight:600;text-decoration:none;margin-right:8px;margin-bottom:8px;">Open Ops Dashboard</a>`
            : ''
        }
        ${
          githubIssueUrl
            ? `<a href="${escapeHtml(githubIssueUrl)}" style="display:inline-block;padding:12px 16px;border-radius:8px;background:#1f2937;color:#93c5fd;border:1px solid #374151;font-size:13px;font-weight:600;text-decoration:none;margin-bottom:8px;">View GitHub Issue</a>`
            : ''
        }
      </div>

      <p style="margin:18px 0 0;font-size:11px;color:#6b7280;">Feedback ID: ${escapeHtml(item?.id || '')}</p>
    </div>
  </div>
</body>
</html>`;

  const textLines = [
    `FIXED & LIVE! — SOURCES Bible (${item?.id || ''})`,
    `Title: ${title}`,
    `App: ${item?.app || 'mobile'} | Category: ${item?.category || 'UI'} | ${contextSummary}`,
    '',
    `What Was Fixed: ${cleanNote || 'Issue fixed, verified, and deployed live.'}`,
    cleanCommit ? `Commit: ${cleanCommit}` : null,
    cleanLiveUrl ? `Fresh Live Link: ${cleanLiveUrl}` : null,
    '',
    item?.text ? `Original Note: ${item.text}` : null,
    transcript ? `Voice Transcript: ${transcript}` : null,
    dashboardUrl ? `Ops Dashboard: ${dashboardUrl}` : null,
    githubIssueUrl ? `GitHub Issue: ${githubIssueUrl}` : null,
  ].filter((line) => line !== null);

  const emailPayload = {
    from,
    to: recipients,
    subject,
    html,
    text: textLines.join('\n'),
  };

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
      body: JSON.stringify(emailPayload),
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

export const GAME_CHOICE_LABELS = {
  'scroll-seek': '1. Classic Scroll Seek',
  'hybrid-journey': '2. Hybrid Journey',
  'community-witness': '3. Community Witness',
};

function formatModesCompletedText(modesCompleted) {
  if (!modesCompleted) return 'Not specified';
  if (Array.isArray(modesCompleted)) {
    if (modesCompleted.length === 0) return 'None recorded';
    return modesCompleted.map((m) => GAME_CHOICE_LABELS[m] || String(m)).join(', ');
  }
  if (typeof modesCompleted === 'object') {
    const entries = Object.entries(modesCompleted).filter(([, v]) => Boolean(v));
    if (entries.length === 0) return 'None recorded';
    return entries
      .map(([k, v]) => {
        const label = GAME_CHOICE_LABELS[k] || k;
        if (v === true) return label;
        if (typeof v === 'object') {
          const parts = Object.entries(v)
            .filter(([, mv]) => mv !== null && mv !== undefined && mv !== '')
            .map(([mk, mv]) => `${mk}: ${mv}`);
          return parts.length ? `${label} (${parts.join(', ')})` : label;
        }
        return `${label}: ${v}`;
      })
      .join(' | ');
  }
  return String(modesCompleted);
}

function formatMetricsRows(metrics) {
  if (!metrics || typeof metrics !== 'object') return [];
  const rows = [];
  for (const [key, val] of Object.entries(metrics)) {
    if (val === null || val === undefined || val === '') continue;
    const label = GAME_CHOICE_LABELS[key] || key;
    if (typeof val === 'object' && !Array.isArray(val)) {
      const subParts = Object.entries(val)
        .filter(([, sv]) => sv !== null && sv !== undefined && sv !== '')
        .map(([sk, sv]) => `${sk}: ${typeof sv === 'object' ? JSON.stringify(sv) : sv}`);
      if (subParts.length > 0) {
        rows.push({ label, value: subParts.join(' · ') });
      }
    } else {
      rows.push({ label, value: Array.isArray(val) ? val.join(', ') : String(val) });
    }
  }
  return rows;
}

/**
 * Sends an instant Resend email notification when a player votes on a Daily Run variation.
 */
export async function sendGameVoteEmailAlert({
  env = {},
  vote,
  counts = {},
  total = 0,
}) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    return { ok: false, skipped: true, reason: 'RESEND_API_KEY not configured' };
  }

  const ownerEmailRaw = env.OWNER_EMAIL || env.ALERT_EMAIL || 'Joeyspin@gmail.com';
  const recipients = String(ownerEmailRaw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (recipients.length === 0) {
    return { ok: false, skipped: true, reason: 'No recipient email configured' };
  }

  const from = String(env.EMAIL_FROM || 'SOURCES Bible Ops <onboarding@resend.dev>').trim();
  const choiceLabel = GAME_CHOICE_LABELS[vote?.choice] || vote?.choice || 'Unknown';
  const voterName = String(vote?.voterName || '').trim();
  const comment = String(vote?.comment || '').trim();
  const subject = `[SOURCES Bible Vote] ${choiceLabel} — ${voterName || 'Anonymous'} (Total: ${total})`;

  const modesSummary = formatModesCompletedText(vote?.modesCompleted);
  const metricRows = formatMetricsRows(vote?.metrics);
  const c1 = Number(counts['scroll-seek'] || 0);
  const c2 = Number(counts['hybrid-journey'] || 0);
  const c3 = Number(counts['community-witness'] || 0);

  const metricsHtml =
    metricRows.length > 0
      ? `<table style="width:100%;border-collapse:collapse;margin-top:8px;">${metricRows
          .map(
            (r) =>
              `<tr><td style="padding:4px 0;font-size:12px;color:#9ca3af;vertical-align:top;width:36%;">${escapeHtml(r.label)}</td><td style="padding:4px 0;font-size:13px;color:#f3f4f6;">${escapeHtml(r.value)}</td></tr>`
          )
          .join('')}</table>`
      : '<div style="font-size:13px;color:#9ca3af;margin-top:4px;">No extra performance metrics attached.</div>';

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px 12px;background:#0b0d12;color:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:600px;margin:0 auto;background:#131722;border:1px solid #262c3d;border-radius:14px;overflow:hidden;">
    <div style="padding:20px 24px;border-bottom:1px solid #262c3d;background:linear-gradient(135deg,#181d2c,#11141e);">
      <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#d4af68;font-weight:700;">SOURCES BIBLE · DAILY GAME VOTE</div>
      <h1 style="margin:8px 0 8px;font-size:20px;line-height:1.3;color:#ffffff;">Voted Favorite: ${escapeHtml(choiceLabel)}</h1>
      <div style="font-size:13px;color:#cbd5e1;">
        <strong style="color:#ffffff;">Voter:</strong> ${escapeHtml(voterName || 'Anonymous')}
        ${vote?.updated ? ' &nbsp;·&nbsp; <span style="color:#93c5fd;">Updated vote</span>' : ''}
      </div>
    </div>

    <div style="padding:20px 24px;">
      <div style="background:#0f131d;border:1px solid #232a3b;border-radius:10px;padding:14px 16px;margin-bottom:14px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#d4af68;margin-bottom:6px;">Voter Comment</div>
        <div style="font-size:14px;line-height:1.5;color:#f9fafb;white-space:pre-wrap;">${escapeHtml(comment || '(No comment provided)')}</div>
      </div>

      <div style="background:#0f131d;border:1px solid #232a3b;border-radius:10px;padding:14px 16px;margin-bottom:14px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#d4af68;margin-bottom:6px;">Modes Completed &amp; Performance Summary</div>
        <div style="font-size:13px;line-height:1.5;color:#e5e7eb;"><strong style="color:#9ca3af;">Completed:</strong> ${escapeHtml(modesSummary)}</div>
        ${metricsHtml}
      </div>

      <div style="background:#0f131d;border:1px solid #2a3346;border-left:3px solid #d4af68;border-radius:10px;padding:14px 16px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#d4af68;margin-bottom:8px;">Live Running Tallies (Total Votes: ${total})</div>
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
          <tr><td style="padding:4px 0;color:#e5e7eb;">Classic Scroll Seek</td><td style="padding:4px 0;text-align:right;font-weight:700;color:#ffffff;">${c1}</td></tr>
          <tr><td style="padding:4px 0;color:#e5e7eb;">Hybrid Journey</td><td style="padding:4px 0;text-align:right;font-weight:700;color:#ffffff;">${c2}</td></tr>
          <tr><td style="padding:4px 0;color:#e5e7eb;">Community Witness</td><td style="padding:4px 0;text-align:right;font-weight:700;color:#ffffff;">${c3}</td></tr>
          <tr style="border-top:1px solid #232a3b;"><td style="padding:8px 0 2px;color:#d4af68;font-weight:700;">Total Votes</td><td style="padding:8px 0 2px;text-align:right;color:#d4af68;font-weight:800;">${total}</td></tr>
        </table>
      </div>

      ${vote?.pageUrl ? `<p style="margin:14px 0 0;font-size:11px;color:#9ca3af;">Page: ${escapeHtml(vote.pageUrl)}</p>` : ''}
      <p style="margin:6px 0 0;font-size:11px;color:#6b7280;">Vote ID: ${escapeHtml(vote?.id || '')}</p>
    </div>
  </div>
</body>
</html>`;

  const textLines = [
    `SOURCES BIBLE — DAILY GAME VOTE`,
    `Voted Favorite: ${choiceLabel}`,
    `Voter Name: ${voterName || 'Anonymous'}`,
    `Comment: ${comment || '(None provided)'}`,
    '',
    `Modes Completed: ${modesSummary}`,
    ...metricRows.map((r) => `  - ${r.label}: ${r.value}`),
    '',
    `Live Running Tallies:`,
    `  Classic Scroll Seek: ${c1}`,
    `  Hybrid Journey: ${c2}`,
    `  Community Witness: ${c3}`,
    `  Total Votes: ${total}`,
    '',
    vote?.pageUrl ? `Page URL: ${vote.pageUrl}` : null,
    `Vote ID: ${vote?.id || ''}`,
  ].filter((line) => line !== null);

  const endpoint =
    String(env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/$/, '') + '/emails';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: recipients,
        subject,
        html,
        text: textLines.join('\n'),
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

