/**
 * One-time manual Facebook login helper.
 * Launches Chromium visibly, waits for you to log into a secondary Facebook
 * account, then saves the browser session to auth.json for bot.js.
 *
 * Usage: node login.js
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const AUTH_FILE = path.join(__dirname, 'auth.json');
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes to sign in manually

const LOW_MEMORY_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-background-networking',
  '--js-flags=--max-old-space-size=256',
  '--renderer-process-limit=1',
  '--no-first-run',
  '--no-default-browser-check',
  '--mute-audio',
  '--disable-breakpad',
];

async function isLoggedIn(page) {
  if (page.url().includes('/login') || page.url().includes('checkpoint')) return false;
  return page.evaluate(() => {
    // Logged-out pages show a login form; logged-in pages show the app shell.
    const hasLoginForm = Boolean(document.querySelector('input[name="pass"], input[id="pass"]'));
    if (hasLoginForm) return false;
    const nav =
      document.querySelector('[aria-label="Facebook"]') ||
      document.querySelector('[aria-label="Account"]') ||
      document.querySelector('[aria-label="Menu"]') ||
      document.querySelector('a[href="/me/"], a[href*="profile.php?id="]') ||
      document.querySelector('[data-testid="left_nav_menu"]');
    const hasUserCookie = document.cookie.includes('c_user=');
    return Boolean(nav) || hasUserCookie;
  });
}

(async () => {
  console.log('=== Judmi Broadcast — Facebook Session Login ===');
  console.log('A Chromium window will open at facebook.com.');
  console.log('Log in manually with your secondary Facebook account, then wait a few seconds.');
  console.log('Your session will be saved to bot/auth.json (never commit this file).\n');

  let browser;
  try {
    browser = await chromium.launch({ headless: false, channel: 'chrome', args: LOW_MEMORY_ARGS });
  } catch {
    browser = await chromium.launch({ headless: false, args: LOW_MEMORY_ARGS });
  }
  try {
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    await page.goto('https://www.facebook.com', { waitUntil: 'domcontentloaded' });

    const start = Date.now();
    let loggedIn = false;
    while (Date.now() - start < LOGIN_TIMEOUT_MS) {
      loggedIn = await isLoggedIn(page).catch(() => false);
      if (loggedIn) break;
      await page.waitForTimeout(2000);
    }

    if (!loggedIn) {
      throw new Error('Login was not detected within 10 minutes. Run `node login.js` again.');
    }

    // Allow Facebook to finish setting cookies after login.
    await page.waitForTimeout(2500);
    await context.storageState({ path: AUTH_FILE });
    console.log('\n✅ Login successful! Session saved to auth.json.');
    console.log('You can now run: node bot.js');
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('\n❌ Login failed:', err.message);
  process.exit(1);
});
