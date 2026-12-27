import fs from 'node:fs';
import path from 'node:path';

const STAGE_FILE_MAP = {
  landing: ['src/components/CosmicBibleScene.tsx', 'src/App.tsx'],
  exploded: ['src/components/CosmicBibleScene.tsx', 'src/App.tsx'],
  scroll: ['src/components/ScrollReader.tsx', 'src/styles/scroll.css'],
  provenance: ['src/components/VerseProvenanceSheet.tsx', 'src/data/intermediarySources.ts'],
  codex: ['src/components/SupportingBookReader.tsx', 'src/data/intermediarySources.ts'],
  codices_list: ['src/components/SupportingCodicesSheet.tsx', 'src/data/intermediarySources.ts'],
  journey: ['src/components/IntroJourneyOverlay.tsx', 'src/data/introJourney.ts'],
  search: ['src/components/SearchOverlay.tsx', 'src/App.tsx'],
};

const NO_BRAINER_REGEX =
  /\b(typo|misspell\w*|spelling|grammar|broken\s+link|dead\s+link|404|overlap\w*|clipp\w*|cut\s*off|truncat\w*|overflow|contrast|unreadable|wrong\s+label|missing\s+label|align\w*|padding|margin|z-index|typo\s+in|crash|exception|blank\s+screen|typo:)\b/i;

const SUBJECTIVE_REGEX =
  /\b(redesign|restyle|change\s+the\s+(?:theme|color|palette|font|layout|order)|new\s+feature|add\s+a\s+|remove\s+the|delete\s+the|replace\s+with|make\s+it\s+look|reorganize|pricing|subscription|login|account|architecture|rewrite|overhaul|prefer|would\s+be\s+cool|maybe\s+we\s+could)\b/i;

function resolveRepo(app) {
  if (app === 'connections') {
    return process.env.GITHUB_REPO_CONNECTIONS || 'joeyspinny/connections-bible';
  }
  if (app === 'web') {
    return process.env.GITHUB_REPO_WEB || 'joeyspinny/SOURCES-Bible-Web';
  }
  return process.env.GITHUB_REPO_MOBILE || 'joeyspinny/SOURCES-Bible-Mobile';
}

function githubTokenForRepo(repo) {
  const connRepo = process.env.GITHUB_REPO_CONNECTIONS || 'joeyspinny/connections-bible';
  if (repo && repo === connRepo && process.env.GITHUB_TOKEN_CONNECTIONS) {
    return String(process.env.GITHUB_TOKEN_CONNECTIONS).trim();
  }
  return String(process.env.GITHUB_TOKEN || '').trim();
}

function guessSuggestedFiles(context = {}, app = 'mobile', combinedText = '') {
  if (app === 'connections') {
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

export function runDeterministicTriage(item) {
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
      actionPlan: 'Inspect the attached screenshot and audio recording in the Ops Dashboard, then Approve or Dismiss.',
      engine: 'deterministic-fallback',
    };
  }

  if (isNoBrainerSignal && !isSubjective) {
    const cleanTitle =
      shortSnippet.length > 64 ? `${shortSnippet.slice(0, 61)}...` : shortSnippet;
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

function readUploadBase64(uploadsDir, filename) {
  if (!filename) return null;
  const fullPath = path.join(uploadsDir, path.basename(filename));
  if (!fs.existsSync(fullPath)) return null;
  const buf = fs.readFileSync(fullPath);
  return buf.toString('base64');
}

export async function runGeminiTriage(item, uploadsDir, apiKey) {
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const parts = [];
  const context = item.context || {};
  const isConnections = item.app === 'connections';
  const appIntro = isConnections
    ? 'Connections Bible (a pure-white, mobile-first single-verse Bible exploration app across all 31,102 BSB/ESV verses with dual-leaf page swipes, Word Matches, categorized OpenBible/TSK Cross-References, Quick Guide orientation, Canon Tap game, and 3D Journey Constellation)'
    : 'SOURCES Bible (a mobile & web Scripture + manuscript provenance study app with 66 Bible books, Supporting Codices, and a 10-step Guided Journey)';
  const filesHint = isConnections
    ? "likely source files in Connections Bible (choose from: index.html, src/main.ts, src/styles.css, src/lib/bibleEngine.ts, src/lib/onboarding.ts, src/lib/versePicker.ts, src/lib/dailyState.ts, src/lib/feedbackStudio.ts, public/canon-tap/index.html, public/journey-3d/index.html)"
    : 'likely source files in src/';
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
- Choose "NO_BRAINER" with riskLevel "low" and confidence >= 0.82 ONLY for unambiguous, non-subjective fixes: typos, misspellings, broken links, missing labels, clipped/overlapping UI elements shown in the annotated screenshot, obvious contrast/padding bugs, or clear runtime crashes.
- Choose "NEEDS_OWNER_DECISION" for any subjective design/theme change, new feature request, removing features, theological/translation preference, layout restructuring, or ambiguous request.

Submission metadata:
- App: ${item.app}
- Category: ${item.category}
- User text note: ${JSON.stringify(item.text || '')}
- Browser speech transcript: ${JSON.stringify(item.transcript || '')}
- App context: ${JSON.stringify(context)}`;

  parts.push({ text: promptText });

  const screenshotB64 = readUploadBase64(uploadsDir, item.screenshotFile);
  if (screenshotB64) {
    const ext = path.extname(item.screenshotFile || '').toLowerCase();
    const mimeType =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/png';
    parts.push({ inlineData: { mimeType, data: screenshotB64 } });
  }

  const audioB64 = readUploadBase64(uploadsDir, item.audioFile);
  if (audioB64) {
    const mimeType = (item.audioMimeType || 'audio/webm').split(';')[0].trim();
    parts.push({ inlineData: { mimeType, data: audioB64 } });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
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
      throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) throw new Error('Empty Gemini response');
    const parsed = JSON.parse(rawText);

    const decision =
      parsed.decision === 'NO_BRAINER' ? 'NO_BRAINER' : 'NEEDS_OWNER_DECISION';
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
        : guessSuggestedFiles(context, item.app, `${item.text || ''} ${item.transcript || ''}`),
      actionPlan: String(parsed.actionPlan || '').slice(0, 2000),
      engine: model,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function githubRequest(pathSuffix, body) {
  const m = String(pathSuffix || '').match(/^\/repos\/([^/]+\/[^/]+)/);
  const token = githubTokenForRepo(m ? m[1] : null);
  if (!token) return { ok: false, skipped: true, reason: 'GITHUB_TOKEN not configured' };
  const baseUrl = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const res = await fetch(`${baseUrl}${pathSuffix}`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'sources-bible-ops',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, reason: errText.slice(0, 250) };
  }
  if (res.status === 204) return { ok: true, status: 204, data: null };
  const data = await res.json().catch(() => null);
  return { ok: true, status: res.status, data };
}

function formatIssueBody(item, triage) {
  const ctx = item.context || {};
  return [
    `## SOURCES Bible Field Feedback (\`${item.id}\`)`,
    '',
    `- **App:** \`${item.app}\``,
    `- **Category:** \`${item.category}\``,
    `- **Triage Verdict:** \`${triage.decision}\` (confidence: \`${Math.round((triage.confidence || 0) * 100)}%\`, risk: \`${triage.riskLevel}\`)`,
    `- **Context:** ${buildContextSummary(ctx)}`,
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

export async function createGitHubIssue(repo, item, triage, labels) {
  return githubRequest(`/repos/${repo}/issues`, {
    title: triage.title || `Feedback: ${item.category} (${item.id})`,
    body: formatIssueBody(item, triage),
    labels,
  });
}

export async function dispatchFeedbackFix(repo, item, triage, issueNumber, issueUrl) {
  // GitHub REST API enforces a strict maximum of 10 top-level properties in client_payload (HTTP 422 otherwise).
  const fullText = [item.text || '', triage.transcript || item.transcript || '']
    .filter(Boolean)
    .join('\n')
    .slice(0, 1500);
  return githubRequest(`/repos/${repo}/dispatches`, {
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
  });
}

export async function triageFeedback(item, dbStore, { baseUrl = '' } = {}) {
  const apiKey = process.env.GEMINI_API_KEY;
  let triage;
  if (apiKey) {
    try {
      triage = await runGeminiTriage(item, dbStore.uploadsDir, apiKey);
    } catch (err) {
      console.warn(`[triage] Gemini fallback for ${item.id}:`, err?.message || err);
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
  const repo = resolveRepo(item.app);
  const ghToken = githubTokenForRepo(repo);
  let githubIssueNumber = null;
  let githubIssueUrl = null;
  let githubDispatchSent = false;

  if (ghToken) {
    const labels = isAutoAct
      ? ['feedback', 'auto-act', 'no-brainer']
      : ['feedback', 'needs-decision'];
    const issueRes = await createGitHubIssue(repo, item, triage, labels);
    if (issueRes.ok && issueRes.data) {
      githubIssueNumber = issueRes.data.number || null;
      githubIssueUrl = issueRes.data.html_url || null;
    } else if (!issueRes.skipped) {
      console.warn(`[triage] GitHub issue failed for ${repo}:`, issueRes.status, issueRes.reason);
    }
    if (isAutoAct) {
      const dispatchRes = await dispatchFeedbackFix(
        repo,
        item,
        triage,
        githubIssueNumber,
        githubIssueUrl
      );
      githubDispatchSent = Boolean(dispatchRes.ok);
      if (!dispatchRes.ok && !dispatchRes.skipped) {
        console.warn(`[triage] GitHub dispatch failed for ${repo}:`, dispatchRes.status, dispatchRes.reason);
      }
    }
  }

  const updated = dbStore.updateFeedbackTriage(item.id, {
    transcript: triage.transcript,
    triage,
    decision: triage.decision,
    confidence: triage.confidence,
    riskLevel: triage.riskLevel,
    title: triage.title,
    summary: triage.summary,
    reasoning: triage.reasoning,
    suggestedFiles: triage.suggestedFiles,
    actionPlan: triage.actionPlan,
    status,
    githubRepo: ghToken ? repo : null,
    githubIssueNumber,
    githubIssueUrl,
    githubDispatchSent,
  });

  if (process.env.RESEND_API_KEY && process.env.OWNER_EMAIL) {
    const screenshotBase64 = readUploadBase64(dbStore.uploadsDir, item.screenshotFile);
    const ext = path.extname(item.screenshotFile || '').toLowerCase();
    const screenshotMimeType =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/png';
    const emailRes = await sendFeedbackEmailAlert({
      env: process.env,
      baseUrl,
      item: updated || item,
      triage,
      status,
      screenshotBase64,
      screenshotMimeType,
      githubIssueUrl,
    });
    if (!emailRes.ok && !emailRes.skipped) {
      console.warn(`[email] alert failed for ${item.id}:`, emailRes.reason);
    }
  }

  return updated;
}

export async function executeOwnerApproval(item, dbStore, ownerNote = null) {
  const repo = item.githubRepo || resolveRepo(item.app);
  const ghToken = githubTokenForRepo(repo);
  const triage = item.triage || {
    decision: item.decision || 'NEEDS_OWNER_DECISION',
    confidence: item.confidence ?? 0.75,
    riskLevel: item.riskLevel || 'medium',
    title: existingFallbackTitle(item),
    summary: item.summary || item.text || '',
    transcript: item.transcript || '',
    reasoning: item.reasoning || '',
    suggestedFiles: item.suggestedFiles || [],
    actionPlan: item.actionPlan || '',
  };

  let githubIssueNumber = item.githubIssueNumber || null;
  let githubIssueUrl = item.githubIssueUrl || null;
  let githubDispatchSent = Boolean(item.githubDispatchSent);
  let githubStatus = { issueCreated: false, dispatchSent: false, reason: null };

  if (ghToken) {
    if (!githubIssueNumber) {
      const issueRes = await createGitHubIssue(repo, item, triage, [
        'feedback',
        'owner-approved',
        'auto-act',
      ]);
      if (issueRes.ok && issueRes.data) {
        githubIssueNumber = issueRes.data.number || null;
        githubIssueUrl = issueRes.data.html_url || null;
        githubStatus.issueCreated = true;
      } else if (!issueRes.skipped) {
        githubStatus.reason = issueRes.reason || 'Failed to create GitHub issue';
      }
    }
    const dispatchRes = await dispatchFeedbackFix(
      repo,
      item,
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

  const updated = dbStore.decideFeedback(item.id, {
    status: 'approved',
    ownerNote,
    githubRepo: ghToken ? repo : item.githubRepo,
    githubIssueNumber,
    githubIssueUrl,
    githubDispatchSent,
  });

  return { item: updated, github: githubStatus };
}

function existingFallbackTitle(item) {
  return item.title || `Owner Approved: ${item.id}`;
}
