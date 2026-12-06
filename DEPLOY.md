# 2-Minute Deploy Guide (`sources-bible-ops`)

## Option A — 1-Click Render Blueprint (`render.yaml`)
1. Push `/home/antigravity/sources-bible-ops` to a GitHub repository (e.g., `joeyspinny/sources-bible-ops`).
2. Open [Render Dashboard → New → Blueprint](https://dashboard.render.com/blueprints) and connect `sources-bible-ops`.
3. Render automatically provisions the Docker service + **1 GB persistent disk** at `/app/data`.
4. Set these secret environment variables in Render:
   - `ADMIN_SECRET` — any strong password/token to protect `/dashboard` APIs (leave blank only for private testing).
   - `GEMINI_API_KEY` — Google AI Studio key for multimodal screenshot + audio triage (`gemini-2.5-flash`).
   - `GITHUB_TOKEN` — Fine-grained or classic PAT with `Issues: Read & write` and `Contents/Actions: Read & write` on `SOURCES-Bible-Mobile` & `SOURCES-Bible-Web`.
5. Copy your live Render URL, e.g. `https://sources-bible-ops.onrender.com`.

## Option B — Fly.io (`fly.toml`)
```bash
fly launch --no-deploy
fly volumes create sources_bible_ops_data --region iad --size 1
fly secrets set ADMIN_SECRET="..." GEMINI_API_KEY="..." GITHUB_TOKEN="..."
fly deploy
```

## Connect Both GitHub Pages Apps Automatically
In BOTH `joeyspinny/SOURCES-Bible-Mobile` and `joeyspinny/SOURCES-Bible-Web`:
1. Go to **Settings → Secrets and variables → Actions → Variables** tab.
2. Click **New repository variable**:
   - Name: `VITE_OPS_ENDPOINT`
   - Value: `https://sources-bible-ops.onrender.com` (your deployed Ops URL, no trailing slash)
3. Re-run the **Deploy Pages** workflow (or push a commit). Both apps will immediately stream heatmaps, dwell time, and annotated screenshot + voice feedback to your Ops Command Dashboard!

> **Instant Phone Testing Tip:** You can also point any open app build at your Ops URL immediately without rebuilding by appending `?ops=https://sources-bible-ops.onrender.com` to the URL once (it saves to `localStorage`).
