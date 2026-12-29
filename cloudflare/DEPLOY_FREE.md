# \$0 Forever Deploy Guide — Cloudflare Workers + D1 + Email Alerts

Run **SOURCES Bible Ops** (always-on, zero cold-start sleep, 66-book & spatial heatmaps, annotated screenshot + voice feedback, Gemini 2.5 Flash AI triage, and instant Email alerts with 1-click Approve/Dismiss) for **\$0/month — no credit card and no custom domain required**.

---

## What You Need (All \$0 Free Tiers, No Credit Card)
1. **Cloudflare account** (free): https://dash.cloudflare.com/sign-up  
   - Free Workers: 100,000 requests/day, always on, free `*.workers.dev` HTTPS URL.
   - Free D1 SQLite: 5 GB persistent storage (stores all heatmaps, feedback, screenshots, and voice clips).
2. **Resend account** (free): https://resend.com/signup  
   - Free tier: 3,000 emails/month (100/day).
   - **No custom domain needed:** Resend lets you send from `onboarding@resend.dev` directly to the email address you signed up with!
   - Create an API key (`re_...`) under **API Keys → Create API Key**.
3. **Google AI Studio key** *(optional, free)*: https://aistudio.google.com/apikey  
   - Powers multimodal `gemini-2.5-flash` triage (reads annotated screenshots + transcribes voice notes). Without it, deterministic triage still runs automatically.
4. **GitHub Personal Access Token** *(optional, free)*: https://github.com/settings/tokens  
   - Lets `NO_BRAINER` fixes (and anything you click **Approve & Act** on in your email) auto-create GitHub Issues and trigger `auto-feedback-fix.yml`.

---

## Step 1 — Clone & Log Into Wrangler (1 Minute)

```bash
git clone https://github.com/joeyspinny/SOURCES-Bible-Ops.git
cd SOURCES-Bible-Ops
npx wrangler login
```
*(Opens your browser once to authorize your free Cloudflare account.)*

---

## Step 2 — Create Your Free D1 Database & Apply Schema (1 Minute)

```bash
npx wrangler d1 create sources-bible-ops-db
```

Copy the **`database_id`** UUID printed in the terminal and paste it into `cloudflare/wrangler.toml` replacing `REPLACE_WITH_YOUR_D1_DATABASE_ID`.

Then initialize the tables on Cloudflare:

```bash
npx wrangler d1 execute sources-bible-ops-db --config cloudflare/wrangler.toml --remote --file cloudflare/schema.sql
```

---

## Step 3 — Set Your Secrets (1 Minute)

Run these commands and paste each value when prompted:

```bash
# Required for email alerts (Resend free tier — no custom domain needed!)
npx wrangler secret put RESEND_API_KEY --config cloudflare/wrangler.toml
npx wrangler secret put OWNER_EMAIL --config cloudflare/wrangler.toml

# Recommended: strong password to protect your /dashboard & stats APIs
npx wrangler secret put ADMIN_SECRET --config cloudflare/wrangler.toml

# Optional: Gemini 2.5 Flash multimodal screenshot + voice triage (free tier)
npx wrangler secret put GEMINI_API_KEY --config cloudflare/wrangler.toml

# Optional: auto-create GitHub Issues + fire repository_dispatch on approved/no-brainer items
npx wrangler secret put GITHUB_TOKEN --config cloudflare/wrangler.toml
```

> **Tip:** Make sure `OWNER_EMAIL` is the **exact email address** you used to sign up for Resend when using the default `onboarding@resend.dev` sender.

---

## Step 4 — Deploy to Cloudflare Workers (30 Seconds)

```bash
npx wrangler deploy --config cloudflare/wrangler.toml
```

Wrangler prints your permanent free HTTPS URL, e.g.:
```
https://sources-bible-ops.<your-subdomain>.workers.dev
```

Verify it’s live:
- Health check: `https://sources-bible-ops.<your-subdomain>.workers.dev/health`  
  *(Should show `"status":"ok"`, `"runtime":"cloudflare-workers-d1"`, `"emailConfigured":true`.)*
- Owner Dashboard: `https://sources-bible-ops.<your-subdomain>.workers.dev/dashboard`

---

## Step 5 — Connect Your Live GitHub Pages Apps (1 Minute)

In **BOTH** GitHub repos (`joeyspinny/SOURCES-Bible-Mobile` and `joeyspinny/SOURCES-Bible-Web`):
1. Go to **Settings → Secrets and variables → Actions → Variables** tab.
2. Click **New repository variable**:
   - **Name:** `VITE_OPS_ENDPOINT`
   - **Value:** `https://sources-bible-ops.<your-subdomain>.workers.dev` *(no trailing slash)*
3. Go to **Actions → Deploy to GitHub Pages → Run workflow** (on `main`).

> **Instant Phone Test (Before Even Rebuilding):** Open your phone app URL with `?ops=https://sources-bible-ops.<your-subdomain>.workers.dev` once—it saves automatically to `localStorage` and starts sending feedback & heatmaps immediately!

---

## What Happens When a User Sends Feedback
1. User taps the **Feedback** button, draws on the screenshot, records a voice note or types text, and taps **Send**.
2. Your Cloudflare Worker stores the screenshot + voice clip inside D1, runs **Gemini 2.5 Flash** triage, and classifies it as **`NO_BRAINER`** or **`NEEDS_OWNER_DECISION`**.
3. Within ~2–5 seconds, **you receive an email** with:
   - The AI verdict, confidence score, and exact Bible book / verse / screen context
   - The user’s note + voice transcript + link to play the voice clip
   - The **annotated screenshot attached directly in the email**
   - **1-click `Approve & Act` and `Dismiss` buttons** (cryptographically signed with HMAC-SHA256—just tap from your phone inbox!) plus a link to your `/dashboard`.

---

## Optional OAuth (Google + GitHub), Magic-Link Sign-In & 5-Tier Engagement Ladder

Signing in is **100% optional** for readers and contributors.

- **Google OAuth ("Continue with Google")** works at **\$0 forever** with no custom domain required.
- **1-Click Email Magic-Link Sign-In** is automatically shown whenever either:
  1. A **\$0 Google Apps Script Mail Relay** (`MAIL_WEBHOOK_URL` + `MAIL_WEBHOOK_SECRET`, 100 emails/day via Gmail — see `cloudflare/apps_script_mail_relay.gs`) is configured, **or**
  2. `RESEND_API_KEY` is configured with a verified custom domain in `EMAIL_FROM` (not `onboarding@resend.dev`).

### 1. Apply the Zero-Downtime D1 Migration (Existing Databases)
If you already created `sources-bible-ops-db` earlier, run:
```bash
node scripts/migrate_d1_auth_engagement.mjs --remote
```
*(The Worker also runs a lazy `ensureAuthEngagementTables()` check on first auth/engagement/notification request so zero-downtime deploys never fail.)*

### 2. Set OAuth, Session & Mail-Relay Secrets (Optional)
```bash
# Strong random secret for HMAC-signing OAuth state payloads (recommended)
npx wrangler secret put AUTH_SESSION_SECRET --config cloudflare/wrangler.toml

# Optional: Google OAuth 2.0 (https://console.cloud.google.com/apis/credentials)
npx wrangler secret put GOOGLE_CLIENT_ID --config cloudflare/wrangler.toml
npx wrangler secret put GOOGLE_CLIENT_SECRET --config cloudflare/wrangler.toml

# Optional: GitHub OAuth App (https://github.com/settings/developers)
npx wrangler secret put GITHUB_OAUTH_CLIENT_ID --config cloudflare/wrangler.toml
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET --config cloudflare/wrangler.toml

# Optional: $0 Google Apps Script Mail Relay for 1-click email magic links
# (paste cloudflare/apps_script_mail_relay.gs into https://script.new and deploy as Web App)
npx wrangler secret put MAIL_WEBHOOK_URL --config cloudflare/wrangler.toml
npx wrangler secret put MAIL_WEBHOOK_SECRET --config cloudflare/wrangler.toml
```

### 3. Register OAuth Callback URLs
In your Google Cloud OAuth 2.0 Client and GitHub OAuth App settings, register these exact callback URLs (replace `<your-subdomain>` with your `workers.dev` subdomain):
- **Google Authorized Redirect URI:**
  `https://sources-bible-ops.<your-subdomain>.workers.dev/api/auth/callback/google`
- **GitHub Authorization Callback URL:**
  `https://sources-bible-ops.<your-subdomain>.workers.dev/api/auth/callback/github`
- **Native Capacitor Mobile Deep-Link Return Scheme:**
  `sourcesbible://auth/callback`

### 4. Allowed Post-Login Redirect Targets
For open-redirect protection, `/api/auth/start/:provider` and `/api/auth/magic-link` only redirect back to:
- `https://sources-bible.pages.dev` (and `*.sources-bible.pages.dev`)
- `https://sources-bible-mobile.pages.dev` (and `*.sources-bible-mobile.pages.dev`)
- `https://sources-bible-mobile-preview.pages.dev` (and `*.sources-bible-mobile-preview.pages.dev`)
- `https://joeyspinny.github.io/SOURCES-Bible-Web/*` and `https://joeyspinny.github.io/SOURCES-Bible-Mobile/*`
- `http://localhost` / `http://127.0.0.1` (local dev)
- `sourcesbible://auth/callback` (Capacitor iOS/Android app)

### 5. Automated CI Deployment
Pushing changes under `cloudflare/**` to `main` automatically runs `.github/workflows/deploy-worker.yml`, which executes the full Worker test suite and deploys `sources-bible-ops` via `cloudflare/wrangler-action@v3` (with `--keep-vars`) when `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are configured in repository Actions secrets.



