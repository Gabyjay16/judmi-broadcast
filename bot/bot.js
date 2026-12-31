/**
 * Judmi Broadcast — Low-memory Facebook Page Monitor & Auto-Commenter
 *
 * Designed for 64-bit Windows with 4GB RAM:
 *   - ONE browser, ONE browser context, ONE reused tab for the entire run
 *   - Low-memory Chromium flags + small V8 heap cap
 *   - Sequential page checks, 90-second loop
 *
 * Usage: node bot.js
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const WORKER_URL = (process.env.WORKER_URL || '').replace(/\/+$/, '');
const API_SECRET = process.env.API_SECRET || '';
const HEADLESS = String(process.env.HEADLESS || 'true').toLowerCase() !== 'false';
const LOOP_MS = Math.max(30_000, Number(process.env.LOOP_MS) || 90_000);
const MIN_HUMAN_DELAY_MS = 15_000;
const MAX_HUMAN_DELAY_MS = 40_000;
const PAGE_TIMEOUT_MS = 20_000;
const MAX_POST_CANDIDATES = 3; // scan top 2-3 post links (pinned posts are skipped via /api/exists)
const AUTH_FILE = path.join(__dirname, 'auth.json');

const LOW_MEMORY_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion',
  '--js-flags=--max-old-space-size=256',
  '--renderer-process-limit=1',
  '--no-first-run',
  '--no-default-browser-check',
  '--mute-audio',
  '--disable-breakpad',
];

const COMMENT_BOX_SELECTORS = [
  '[aria-label*="Write a comment" i]',
  '[aria-label*="Write a public comment" i]',
  '[placeholder*="Write a comment" i]',
  'textarea[placeholder*="comment" i]',
  'div[role="textbox"][contenteditable="true"]',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const stamp = () => new Date().toLocaleTimeString();
const log = (...args) => console.log(`[${stamp()}]`, ...args);
const err = (...args) => console.error(`[${stamp()}] ERROR:`, ...args);

let running = true;
let browser;

async function api(endpoint, options = {}) {
  const headers = { Authorization: `Bearer ${API_SECRET}`, ...(options.headers || {}) };
  let body = options.body;
  if (body && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(WORKER_URL + endpoint, { ...options, headers, body });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON response */ }
  if (!res.ok) throw new Error(`${res.status} ${data.error || res.statusText}`);
  return data;
}

/** Normalize a Facebook post href into a canonical URL for deduplication. */
function normalizePostUrl(href, base) {
  try {
    const url = new URL(href, base);
    if (!/^https?:$/.test(url.protocol)) return null;
    url.hostname = url.hostname.replace(/^mbasic\./i, 'www.');
    url.hash = '';
    ['__cft__', '__tn__', 'ref', 'refsrc', 'mibextid'].forEach((k) => url.searchParams.delete(k));
    return url.toString();
  } catch {
    return null;
  }
}

function isPostLink(url) {
  return /(facebook\.com\/.*\/(posts|videos|reels|photos)\/|permalink\.php|story\.php\?.*story_fbid=|photo\.php\?.*fbid=|\/reel\/)/i.test(url);
}

async function collectPostLinks(page) {
  const rawHrefs = await page.$$eval('a[href]', (anchors) =>
    anchors.slice(0, 300).map((a) => a.getAttribute('href')).filter(Boolean)
  );
  const seen = new Set();
  const links = [];
  for (const href of rawHrefs) {
    const url = normalizePostUrl(href, page.url());
    if (!url || !isPostLink(url) || seen.has(url)) continue;
    seen.add(url);
    links.push(url);
    if (links.length >= MAX_POST_CANDIDATES) break;
  }
  return links;
}

async function isFacebookLoginPage(page) {
  return page.url().includes('/login') ||
    (await page.locator('input[name="email"], input[id="email"]').count().catch(() => 0)) > 0;
}

async function submitComment(page, message) {
  let box = null;
  for (const selector of COMMENT_BOX_SELECTORS) {
    const candidate = page.locator(selector).first();
    try {
      await candidate.waitFor({ state: 'visible', timeout: 10_000 });
      box = candidate;
      break;
    } catch { /* try next selector */ }
  }
  if (!box) throw new Error('Comment box not found (Facebook selector may have changed).');

  await box.click({ timeout: 8_000 });
  await page.keyboard.type(message, { delay: rand(15, 45) });
  await page.waitForTimeout(rand(400, 900));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1800);

  // Fallback: if Enter did not submit, click the visible "Comment" button.
  const stillHasText = await box.innerText().catch(() => '');
  if (stillHasText && stillHasText.trim() === message.trim()) {
    const btn = page.getByRole('button', { name: /^Comment$/i }).last();
    if (await btn.count().catch(() => 0)) {
      await btn.click({ timeout: 8_000 });
      await page.waitForTimeout(1200);
    }
  }
}

async function processTarget(page, target) {
  const label = target.page_name || target.page_url;
  const owner = target.user_email ? ` [${target.user_email}]` : '';
  const message = (target.message_body || '').trim();
  if (!message) {
    log(`Skipping ${label}${owner}: no message assigned.`);
    return;
  }

  log(`Checking ${label}${owner}`);
  await page.goto(target.page_url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS });
  await page.waitForTimeout(rand(1200, 2500));

  if (await isFacebookLoginPage(page)) {
    throw new Error('Facebook session expired — run `node login.js` and log in again.');
  }

  const candidates = await collectPostLinks(page);
  if (!candidates.length) {
    log(`  No public post links found on ${label} (skipping).`);
    return;
  }

  // Scan the top 2-3 post links: previously commented / pinned posts are skipped.
  let newPost = null;
  for (const candidate of candidates) {
    const { exists } = await api(`/api/exists?post_url=${encodeURIComponent(candidate)}`);
    if (!exists) { newPost = candidate; break; }
    log(`  Skipping already-commented post: ${candidate.slice(0, 90)}...`);
  }
  if (!newPost) {
    log(`  No new posts on ${label}.`);
    return;
  }

  const delay = rand(MIN_HUMAN_DELAY_MS, MAX_HUMAN_DELAY_MS);
  log(`  New post found: ${newPost}`);
  log(`  Waiting ${Math.round(delay / 1000)}s (human-like delay) before commenting...`);
  await sleep(delay);

  await page.goto(newPost, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS });
  await page.waitForTimeout(rand(1200, 2500));

  await submitComment(page, message);
  await api('/api/log', {
    method: 'POST',
    body: { post_url: newPost, page_id: target.id, comment_text: message },
  });
  log(`  ✅ Commented and logged for ${label}${owner}`);
}

async function main() {
  if (!WORKER_URL || !API_SECRET) {
    throw new Error('Missing WORKER_URL or API_SECRET. Copy .env.example to .env and fill it in.');
  }
  if (!fs.existsSync(AUTH_FILE)) {
    throw new Error('auth.json not found. Run `node login.js` first to sign in to Facebook.');
  }
  const storageState = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));

  log('Starting Judmi Broadcast bot (low-memory mode)');
  log(`Worker: ${WORKER_URL} | Loop: ${LOOP_MS / 1000}s | Headless: ${HEADLESS}`);

  // ONE browser, ONE context, ONE tab for the whole lifetime of the process.
  // Prefer the installed Google Chrome (no 300MB download on flaky networks),
  // fall back to Playwright's bundled Chromium.
  try {
    browser = await chromium.launch({ headless: HEADLESS, channel: 'chrome', args: LOW_MEMORY_ARGS });
  } catch {
    browser = await chromium.launch({ headless: HEADLESS, args: LOW_MEMORY_ARGS });
  }
  const context = await browser.newContext({ storageState, viewport: { width: 1024, height: 720 } });
  const page = await context.newPage();
  page.setDefaultTimeout(PAGE_TIMEOUT_MS);

  while (running) {
    const cycleStart = Date.now();
    try {
      const { targets } = await api('/api/targets');
      log(`Fetched ${targets.length} active target page(s).`);
      for (const target of targets) {
        if (!running) break;
        try {
          await processTarget(page, target);
        } catch (pageErr) {
          err(`Target ${target.page_name || target.page_url} failed: ${pageErr.message}`);
          // Keep going — never crash the whole loop because one page failed.
        }
      }
    } catch (cycleErr) {
      err(`Cycle error: ${cycleErr.message}`);
    }
    if (!running) break;
    const remaining = Math.max(0, LOOP_MS - (Date.now() - cycleStart));
    log(`Cycle done in ${Math.round((Date.now() - cycleStart) / 1000)}s. Next run in ${Math.round(remaining / 1000)}s.`);
    await sleep(remaining);
  }
  await browser.close();
}

async function shutdown() {
  running = false;
  log('Shutting down...');
  if (browser) await browser.close().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch(async (errMsg) => {
  err(errMsg.message);
  if (browser) await browser.close().catch(() => {});
  process.exit(1);
});
