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
- **Owner Command Dashboard (`GET /dashboard` & `GET /`)**: Dark museum-obsidian mobile + desktop dashboard.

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

## Deploy in 2 Minutes
See [DEPLOY.md](./DEPLOY.md) for 1-click Render / Fly.io deployment and connecting `VITE_OPS_ENDPOINT` to GitHub Pages.
