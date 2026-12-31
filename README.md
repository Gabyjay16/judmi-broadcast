# Judmi Broadcast

A **$0/month** Facebook Page Monitor & Auto-Commenter built on Cloudflare (Pages + Workers + D1) with a lightweight local Windows Playwright bot.

- **Google sign-in** with private per-user sessions (each user has their own saved messages, target pages, and logs).
- **Admin:** `gabyjay16@gmail.com` (auto-promoted on first Google sign-in).
- **Payment wall:** new users must pay to MTN **681597837**, upload a payment screenshot, and wait for admin approval before using any messaging/monitoring features.
- **Admin dashboard:** approve/reject payment screenshots, set weekly/monthly plans & prices & MTN number, delete users, and see exactly what every user is posting and which Facebook Pages they monitor.

**Deployed instance:** Dashboard https://judmi-broadcast.pages.dev · API https://judmi-broadcast-api.gabyjay16.workers.dev · Google Cloud project `judmi-broadcast-16` (app in production) · D1 `judmi-broadcast-db`.

```
/worker     Cloudflare Worker API + D1 schema
/frontend   Cloudflare Pages single-page control dashboard (no build step)
/bot        Local Node.js + Playwright scraper/auto-commenter (one browser, one tab)
```

---

## 1. Prerequisites (all free)

- Node.js 18+ on your Windows PC ([nodejs.org](https://nodejs.org))
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up)
- A free [Google Cloud account](https://console.cloud.google.com)
- A GitHub repository for this monorepo

---

## 2. Create & initialize the Cloudflare D1 database

Open PowerShell in the **project root** and run:

```powershell
cd worker
npm install
npx wrangler login
npx wrangler d1 create judmi-broadcast-db
```

Copy the `database_id` from the output into `worker/wrangler.toml` (replace `REPLACE_WITH_YOUR_D1_DATABASE_ID`).

Apply the schema:

```powershell
npx wrangler d1 execute judmi-broadcast-db --remote --file=./schema.sql
```

(For local testing first: `npx wrangler d1 execute judmi-broadcast-db --local --file=./schema.sql` and run `npx wrangler dev`.)

---

## 3. Set up Google OAuth (free)

1. Go to **Google Cloud Console → APIs & Services → Credentials → Create Credentials → OAuth client ID**.
2. Choose **Web application** and name it `Judmi Broadcast`.
3. First deploy the Worker (step 4 below) so you know its URL, then add this **Authorized redirect URI**:
   ```
   https://judmi-broadcast-api.<YOUR_SUBDOMAIN>.workers.dev/api/auth/callback
   ```
   For local `wrangler dev`, also add `http://localhost:8787/api/auth/callback`.
4. Copy the **Client ID** and **Client Secret** and set them as Worker secrets:

```powershell
cd worker
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put API_SECRET
```

Generate a strong `API_SECRET` (e.g. in PowerShell: `-join ((1..48) | ForEach-Object { 'abcdefghijklmnopqrstuvwxyz0123456789'[(Get-Random -Maximum 36)] })`). **Keep it private** — it grants full bot/service access to your API.

Also update `FRONTEND_URL` and `ALLOWED_ORIGIN` in `worker/wrangler.toml` to your Cloudflare Pages URL (CORS allows any `*.pages.dev` origin and localhost automatically as well).

---

## 4. Deploy `/worker` and `/frontend` to Cloudflare via GitHub

### Push to GitHub

```powershell
cd <project-root>
git init
git add .
git commit -m "Initial Judmi Broadcast"
git branch -M main
git remote add origin https://github.com/<YOUR_USERNAME>/judmi-broadcast.git
git push -u origin main
```

### Worker via GitHub Actions (optional) or Wrangler

Quick manual deploy:

```powershell
cd worker
npx wrangler deploy
```

To deploy the Worker automatically from GitHub, add a repository secret `CLOUDFLARE_API_TOKEN` (Cloudflare → My Profile → API Tokens → **Edit Cloudflare Workers** template) and a token with D1 edit permission, then create `.github/workflows/deploy-worker.yml`:

```yaml
name: Deploy Worker
on:
  push:
    branches: [main]
    paths: ['worker/**']
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npm ci
        working-directory: worker
      - run: npx wrangler deploy
        working-directory: worker
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

### Frontend on Cloudflare Pages (connected to GitHub)

1. Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git** → select your repo.
2. Build settings (no build step):
   - **Build command:** *(leave empty)*
   - **Build output directory:** `frontend`
   - **Root directory:** `/` (leave empty)
3. Deploy. Your site will be at `https://judmi-broadcast.pages.dev` (or your chosen project name).
4. Open the site → click **⚙ Settings** → paste your **Worker API URL** (e.g. `https://judmi-broadcast-api.<subdomain>.workers.dev`) → Save → **Continue with Google**.
5. Sign in as `gabyjay16@gmail.com` to become admin, then open **Admin Panel → Payment Settings** to confirm the MTN number and weekly/monthly prices.

---

## 5. Run the local bot on Windows (64-bit, 4GB RAM)

```powershell
cd bot
npm install
npx playwright install chromium
Copy-Item .env.example .env
```

Edit `bot/.env` and set your real `WORKER_URL` and `API_SECRET`.

One-time Facebook login using a **secondary Facebook account**:

```powershell
node login.js
```

A Chromium window opens at facebook.com. Log in manually; the script detects the login and saves `bot/auth.json` (ignored by git). Then start the bot:

```powershell
node bot.js
```

The bot:
- Reuses **one** Chromium browser, **one** context, and **one** tab (low-memory flags, `--max-old-space-size=256`).
- Polls every **90 seconds** (`GET /api/targets`).
- For each active page, scans the top 2–3 post links, checks `GET /api/exists`, and skips pinned/already-commented posts.
- On a new post, waits a random **15–40 seconds**, types the assigned message with human-like keystroke delays, presses Enter, then calls `POST /api/log`.
- Logs errors per page and continues without crashing.

> Keep `auth.json` and `.env` private. Facebook may occasionally require re-running `node login.js` if the session expires.

---

## 6. Daily usage

| Role | What they can do |
| --- | --- |
| **New user** | Google sign-in → sees payment wall (MTN `681597837`, weekly/monthly plans) → uploads receipt screenshot |
| **Admin** (`gabyjay16@gmail.com`) | Full access immediately; Admin Panel → review/approve screenshots, edit MTN number + weekly/monthly prices + enable/disable plans, view all users & delete them, see all monitored Facebook Pages and every comment posted with user email |
| **Approved user** | Saved Messages (create/edit/delete), Target Pages (add URL + name + assign message + Active/Paused), Activity Logs (own 50 most recent commented posts) |

---

## Cost

$0/month: Cloudflare free tier (Pages, Workers, D1), Google OAuth free tier, and local Playwright on your own PC. No paid scraper APIs.
