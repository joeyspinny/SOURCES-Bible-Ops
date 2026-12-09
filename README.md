# SOURCES Bible — Ops, Heatmap & Autonomous AI Triage Service

A self-contained, zero-dependency Node.js 22 service powering real-time telemetry, 66-book scroll heatmaps, spatial click-density heatmaps, annotated screenshot + voice feedback ingestion, and autonomous Gemini 2.5 Flash triage for **SOURCES Bible** (`Mobile` and `Web`).

## Architecture
- **Zero native dependencies**: Built purely on Node 22 (`node:http`, `node:sqlite` `DatabaseSync` with WAL mode).
- **Telemetry (`POST /api/telemetry`)**: Captures anonymous user/session metrics, spatial tap coordinates `(nx, ny)`, dwell times, 66-book scroll opens, Supporting Codices reads, and Guided Journey step progress (supports both `fetch` and `navigator.sendBeacon`).
- **Feedback Studio (`POST /api/feedback`)**: Accepts up to 15 MB payloads containing annotated PNG screenshots, recorded voice clips (`webm`/`mp4`), transcripts, and app context; stores media under `data/uploads/` and runs `triageFeedback()`.
- **Autonomous AI Triage (`triageListener.mjs`)**:
  - Uses **Gemini 2.5 Flash** (`GEMINI_API_KEY`) to inspect the annotated screenshot + transcribe/evaluate the voice note + classify `NO_BRAINER` vs `NEEDS_OWNER_DECISION`.
  - Falls back deterministically when `GEMINI_API_KEY` is unset so the pipeline works out of the box.
  - Low-risk `NO_BRAINER` fixes (`confidence >= 0.82`) automatically create a labeled GitHub Issue and fire `repository_dispatch` (`feedback-no-brainer`) when `GITHUB_TOKEN` is set.
  - Subjective/design requests queue cleanly in the **Owner Decision Queue** on `/dashboard` for 1-tap **Approve & Act** or **Dismiss**.
- **Email Alerts with 1-Click Decisions (`emailNotifier.mjs`)**: Sends instant HTML + plain-text alerts via **Resend** (free tier: 3,000 emails/mo, no credit card, no custom domain needed with `onboarding@resend.dev`) including the annotated screenshot attachment, voice transcript/link, AI analysis, and cryptographically signed 1-click **Approve & Act** / **Dismiss** buttons.
- **Owner Command Dashboard (`GET /dashboard` & `GET /`)**: Dark museum-obsidian mobile + desktop dashboard.
- **Two Runtimes Included**:
  - **\$0 Forever (Recommended):** Cloudflare Workers + D1 SQLite ([`cloudflare/DEPLOY_FREE.md`](./cloudflare/DEPLOY_FREE.md)) — always-on, zero cold starts, 5 GB persistent DB, no credit card, no custom domain.
  - **Docker / Node 22:** Render / Fly.io ([`DEPLOY.md`](./DEPLOY.md)).

## Local Quickstart

```bash
cp .env.example .env
npm start
# Open http://localhost:8787/dashboard
```

## Run Tests

```bash
npm test
```

## Pixel-Box Regional Re-Check (`POST /api/box-flags` + Gemini Batch)
- **Flag Submission (`POST /api/box-flags`)**: Accepts `{ manuscriptId, book, chapter, verse, wordIndex, wordText, folioImage, oldBoxPct, proposedBoxPct, affectedCount, note, app }` with normalized `0..100` bounds validation.
- **Queue & Status (`GET /api/box-flags`, `PATCH /api/box-flags/:id`)**: Token-gated via `ADMIN_SECRET`; supports statuses `pending | batched | verified | applied | rejected`.
- **Batch Re-Check Script (`scripts/recheck_pixel_box_region.py`)**:
  - Groups flags by `(manuscriptId, folioImage)` and finds all neighboring words in the affected vertical/column band.
  - Crops and annotates a high-res Pillow reference PNG (`USER ANCHOR` green + neighboring boxes `#0..#N` amber).
  - Defaults to `gemini-3.5-flash-lite` (AI Studio Free Tier) with Gemini Batch API (`--mode batch` for ≥2 regions) and paced `generateContent` (`--mode paced --rpm 5 --max-requests-per-run 15`) with exponential backoff.

## Deploy in 2 Minutes
- **\$0 Forever (Cloudflare Workers + D1 + Email Alerts):** See [cloudflare/DEPLOY_FREE.md](./cloudflare/DEPLOY_FREE.md)
- **Docker (Render / Fly.io):** See [DEPLOY.md](./DEPLOY.md)

