/**
 * Judmi Broadcast — Cloudflare Worker API
 *
 * Authentication:
 *   1. `Authorization: Bearer <API_SECRET>`  -> service/bot access (full access)
 *   2. `Authorization: Bearer <session>`     -> Google sign-in user session
 *
 * Sessions are issued after Google OAuth 2.0 and stored (hashed) in D1.
 * Non-admin users must be approved by the admin (after payment proof review)
 * before they can access message/target/log features.
 */

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      console.error('[judmi-api] Unhandled error:', error);
      return respond({ error: 'Internal server error', detail: String(error.message || error) }, 500, request, env);
    }
  },
};

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  // CORS preflight
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request.headers.get('Origin'), env) });
  }

  // --- Public routes (needed to sign in and to render the payment wall) ---
  if (method === 'GET' && path === '/api/auth/google') return googleLogin(request, env, url);
  if (method === 'GET' && path === '/api/auth/callback') return googleCallback(request, env, url);
  if (method === 'GET' && path === '/api/settings') return getPublicSettings(request, env);

  // --- All remaining routes require authentication ---
  const actor = await authenticate(request, env);
  if (!actor) {
    return respond({ error: 'Unauthorized. Sign in with Google or provide a valid Bearer token.' }, 401, request, env);
  }

  if (method === 'GET' && path === '/api/me') return getMe(request, env, actor);
  if (method === 'POST' && path === '/api/auth/logout') return logout(request, env, actor);

  // Payment submission & viewing (available to users awaiting approval too)
  if (path === '/api/payments') {
    if (method === 'GET') return listPayments(request, env, actor);
    if (method === 'POST') return submitPayment(request, env, actor);
  }
  if (method === 'PUT' && /^\/api\/payments\/(\d+)$/.test(path)) {
    return reviewPayment(request, env, actor, Number(path.match(/^\/api\/payments\/(\d+)$/)[1]));
  }
  if (method === 'GET' && /^\/api\/payments\/(\d+)\/screenshot$/.test(path)) {
    return getPaymentScreenshot(request, env, actor, Number(path.match(/^\/api\/payments\/(\d+)\/screenshot$/)[1]));
  }
  if (method === 'PUT' && path === '/api/settings') return updateSettings(request, env, actor);

  // Admin-only user management
  if (method === 'GET' && path === '/api/users') return listUsers(request, env, actor);
  if (method === 'DELETE' && /^\/api\/users\/(\d+)$/.test(path)) {
    return deleteUser(request, env, actor, Number(path.match(/^\/api\/users\/(\d+)$/)[1]));
  }

  // --- Paywalled features ---
  const gate = requireFeatureAccess(actor);
  if (gate) return respond(gate, 403, request, env);

  if (method === 'GET' && path === '/api/targets') return getTargets(request, env, actor);
  if (path === '/api/pages') {
    if (method === 'GET') return listPages(request, env, actor);
    if (method === 'POST') return createPage(request, env, actor);
  }
  if (/^\/api\/pages\/(\d+)$/.test(path)) {
    const id = Number(path.match(/^\/api\/pages\/(\d+)$/)[1]);
    if (method === 'PUT') return updatePage(request, env, actor, id);
    if (method === 'DELETE') return deletePage(request, env, actor, id);
  }
  if (path === '/api/messages') {
    if (method === 'GET') return listMessages(request, env, actor);
    if (method === 'POST') return createMessage(request, env, actor);
  }
  if (/^\/api\/messages\/(\d+)$/.test(path)) {
    const id = Number(path.match(/^\/api\/messages\/(\d+)$/)[1]);
    if (method === 'PUT') return updateMessage(request, env, actor, id);
    if (method === 'DELETE') return deleteMessage(request, env, actor, id);
  }
  if (method === 'GET' && path === '/api/exists') return postExists(request, env, url);
  if (method === 'POST' && path === '/api/log') return logComment(request, env, actor);
  if (method === 'GET' && path === '/api/logs') return listLogs(request, env, actor);

  return respond({ error: 'Not found' }, 404, request, env);
}

/* ========================================================================= */
/* Helpers                                                                    */
/* ========================================================================= */

function corsHeaders(origin, env) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && isAllowedOrigin(origin, env)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return headers;
}

function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  if (origin === env.FRONTEND_URL || origin === env.ALLOWED_ORIGIN) return true;
  if (/\.pages\.dev$/.test(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

function respond(data, status = 200, request, env, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(request?.headers?.get('Origin'), env),
      ...extraHeaders,
    },
  });
}

async function parseBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function nowIso() {
  return new Date().toISOString();
}

function requireAdmin(actor) {
  return actor.isService || actor.isAdmin
    ? null
    : { error: 'Admin access required.', code: 'ADMIN_REQUIRED' };
}

function requireFeatureAccess(actor) {
  if (actor.isService || actor.isAdmin) return null;
  if (actor.user.access_status === 'approved') return null;
  return {
    error: 'Payment approval required before you can use Judmi Broadcast features.',
    code: 'PAYMENT_REQUIRED',
    access_status: actor.user.access_status,
  };
}

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function b64urlEncode(bytes) {
  let binary = '';
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function hmacSign(payload, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return b64urlEncode(sig);
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function authenticate(request, env) {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  if (!token) return null;

  if (env.API_SECRET && constantTimeEqual(token, env.API_SECRET)) {
    return { type: 'service', isService: true, isAdmin: true };
  }

  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.expires_at, u.id, u.email, u.name, u.picture, u.role, u.access_status,
            u.plan, u.created_at, u.last_login_at, u.approved_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`
  ).bind(hash).first();
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(hash).run();
    return null;
  }
  return { type: 'user', isService: false, isAdmin: row.role === 'admin', user: row, tokenHash: hash };
}

async function getSettings(env) {
  return (await env.DB.prepare('SELECT * FROM settings WHERE id = 1').first()) || {};
}

function publicSettings(s) {
  return {
    payment_phone: s.payment_phone || '681597837',
    currency: s.currency || 'XAF',
    weekly_price: s.weekly_price || '0',
    monthly_price: s.monthly_price || '0',
    weekly_enabled: Boolean(s.weekly_enabled),
    monthly_enabled: Boolean(s.monthly_enabled),
    payment_instructions: s.payment_instructions || '',
    updated_at: s.updated_at || null,
  };
}

function cleanUser(u) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    picture: u.picture,
    role: u.role,
    access_status: u.access_status,
    plan: u.plan,
    created_at: u.created_at,
    last_login_at: u.last_login_at,
    approved_at: u.approved_at,
  };
}

/* ========================================================================= */
/* Google OAuth 2.0                                                           */
/* ========================================================================= */

function allowedReturnTo(value, request, env) {
  if (!value) return `${env.FRONTEND_URL || new URL(request.url).origin}/`;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return isAllowedOrigin(u.origin, env) ? u.origin + u.pathname : null;
  } catch {
    return null;
  }
}

async function googleLogin(request, env, url) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return respond({ error: 'Google OAuth is not configured on this Worker. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET secrets.' }, 500, request, env);
  }
  const returnTo = allowedReturnTo(url.searchParams.get('return_to'), request, env) ||
    `${env.FRONTEND_URL || new URL(request.url).origin}/`;
  const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify({ r: returnTo, t: Date.now() })));
  const sig = await hmacSign(payload, env.API_SECRET || env.GOOGLE_CLIENT_SECRET);
  const state = `${payload}.${sig}`;

  const origin = new URL(request.url).origin;
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${origin}/api/auth/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
    access_type: 'online',
  });
  return new Response(null, {
    status: 302,
    headers: { Location: `${GOOGLE_AUTH_URL}?${params.toString()}`, 'Cache-Control': 'no-store' },
  });
}

async function googleCallback(request, env, url) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state') || '';
  if (!code || !state.includes('.')) {
    return respond({ error: 'Invalid OAuth callback (missing code or state).' }, 400, request, env);
  }

  const [payload, sig] = state.split('.');
  const expected = await hmacSign(payload, env.API_SECRET || env.GOOGLE_CLIENT_SECRET);
  if (!constantTimeEqual(sig, expected)) {
    return respond({ error: 'Invalid OAuth state signature.' }, 400, request, env);
  }
  let stateData;
  try {
    stateData = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
  } catch {
    return respond({ error: 'Invalid OAuth state payload.' }, 400, request, env);
  }
  if (Date.now() - Number(stateData.t) > STATE_TTL_MS) {
    return respond({ error: 'Sign-in request expired. Please try again.' }, 400, request, env);
  }
  const returnTo = allowedReturnTo(stateData.r, request, env) || `${env.FRONTEND_URL}/`;

  const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${new URL(request.url).origin}/api/auth/callback`,
      grant_type: 'authorization_code',
    }).toString(),
  });
  if (!tokenResponse.ok) {
    return respond({ error: 'Google token exchange failed.', detail: await tokenResponse.text() }, 502, request, env);
  }
  const { access_token } = await tokenResponse.json();
  if (!access_token) return respond({ error: 'No access token from Google.' }, 502, request, env);

  const infoResponse = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  if (!infoResponse.ok) return respond({ error: 'Could not fetch Google profile.' }, 502, request, env);
  const profile = await infoResponse.json();
  if (!profile.email) return respond({ error: 'Google account has no email.' }, 400, request, env);
  if (profile.email_verified === false) {
    return respond({ error: 'Please verify your Google email address first.' }, 403, request, env);
  }

  const email = String(profile.email).toLowerCase();
  const adminEmail = String(env.ADMIN_EMAIL || 'gabyjay16@gmail.com').toLowerCase();
  const isAdmin = email === adminEmail;
  const ts = nowIso();

  let user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (user) {
    await env.DB.prepare(
      `UPDATE users SET name = ?, picture = ?, last_login_at = ?,
       role = CASE WHEN ? = 1 THEN 'admin' ELSE role END,
       access_status = CASE WHEN ? = 1 THEN 'approved' ELSE access_status END
       WHERE id = ?`
    ).bind(profile.name || user.name, profile.picture || user.picture, ts, isAdmin ? 1 : 0, isAdmin ? 1 : 0, user.id).run();
    user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  } else {
    const result = await env.DB.prepare(
      `INSERT INTO users (email, name, picture, role, access_status, last_login_at, approved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      email,
      profile.name || email.split('@')[0],
      profile.picture || null,
      isAdmin ? 'admin' : 'user',
      isAdmin ? 'approved' : 'pending',
      ts,
      isAdmin ? ts : null
    ).run();
    user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(result.meta.last_row_id).first();
  }

  const token = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'
  ).bind(await sha256Hex(token), user.id, new Date(Date.now() + SESSION_TTL_MS).toISOString()).run();

  // Pass the session to the SPA in the URL fragment (never sent to the server).
  const sep = returnTo.includes('#') ? '&' : '#';
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${returnTo}${sep}session=${encodeURIComponent(token)}`,
      'Cache-Control': 'no-store',
    },
  });
}

async function getMe(request, env, actor) {
  const settings = publicSettings(await getSettings(env));
  return respond({
    user: actor.isService ? null : cleanUser(actor.user),
    isAdmin: actor.isAdmin,
    isService: actor.isService,
    canUseFeatures: !requireFeatureAccess(actor),
    settings,
  }, 200, request, env);
}

async function logout(request, env, actor) {
  if (actor.tokenHash) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(actor.tokenHash).run();
  }
  return respond({ ok: true }, 200, request, env);
}

async function getPublicSettings(request, env) {
  return respond(publicSettings(await getSettings(env)), 200, request, env);
}

async function updateSettings(request, env, actor) {
  const denied = requireAdmin(actor);
  if (denied) return respond(denied, 403, request, env);
  const b = await parseBody(request);
  const current = await getSettings(env);
  const phone = b.payment_phone !== undefined ? String(b.payment_phone).trim() : current.payment_phone;
  const currency = b.currency !== undefined ? String(b.currency).trim() : current.currency;
  const weekly_price = b.weekly_price !== undefined ? String(b.weekly_price).trim() : current.weekly_price;
  const monthly_price = b.monthly_price !== undefined ? String(b.monthly_price).trim() : current.monthly_price;
  const weekly_enabled = b.weekly_enabled !== undefined ? (b.weekly_enabled ? 1 : 0) : current.weekly_enabled;
  const monthly_enabled = b.monthly_enabled !== undefined ? (b.monthly_enabled ? 1 : 0) : current.monthly_enabled;
  const instructions = b.payment_instructions !== undefined ? String(b.payment_instructions) : current.payment_instructions;
  if (!phone) return respond({ error: 'Payment phone number is required.' }, 400, request, env);

  await env.DB.prepare(
    `UPDATE settings SET payment_phone = ?, currency = ?, weekly_price = ?, monthly_price = ?,
     weekly_enabled = ?, monthly_enabled = ?, payment_instructions = ?, updated_at = ? WHERE id = 1`
  ).bind(phone, currency, weekly_price, monthly_price, weekly_enabled, monthly_enabled, instructions, nowIso()).run();
  return respond({ ok: true, settings: publicSettings(await getSettings(env)) }, 200, request, env);
}

/* ========================================================================= */
/* Payment proofs & Admin                                                     */
/* ========================================================================= */

const PAYMENT_FIELDS = 'p.id, p.user_id, p.plan, p.amount, p.currency, p.payment_phone, p.status, p.admin_note, p.created_at, p.reviewed_at';

async function listPayments(request, env, actor) {
  if (actor.isAdmin) {
    const { results } = await env.DB.prepare(
      `SELECT ${PAYMENT_FIELDS}, u.email AS user_email, u.name AS user_name, u.access_status
       FROM payments p JOIN users u ON u.id = p.user_id
       ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, p.id DESC LIMIT 100`
    ).all();
    return respond({ payments: results }, 200, request, env);
  }
  const { results } = await env.DB.prepare(
    `SELECT ${PAYMENT_FIELDS} FROM payments p WHERE p.user_id = ? ORDER BY p.id DESC LIMIT 50`
  ).bind(actor.user.id).all();
  return respond({ payments: results }, 200, request, env);
}

async function getPaymentScreenshot(request, env, actor, id) {
  const payment = await env.DB.prepare('SELECT id, user_id, screenshot FROM payments WHERE id = ?').bind(id).first();
  if (!payment) return respond({ error: 'Payment not found.' }, 404, request, env);
  if (!actor.isAdmin && payment.user_id !== actor.user.id) return respond({ error: 'Forbidden.' }, 403, request, env);
  return respond({ screenshot: payment.screenshot }, 200, request, env);
}

async function submitPayment(request, env, actor) {
  if (actor.isService) return respond({ error: 'Service tokens cannot submit payments.' }, 400, request, env);
  const b = await parseBody(request);
  const plan = String(b.plan || '').toLowerCase();
  const screenshot = String(b.screenshot || '');
  const settings = publicSettings(await getSettings(env));
  if (plan !== 'weekly' && plan !== 'monthly') {
    return respond({ error: 'Choose a weekly or monthly plan.' }, 400, request, env);
  }
  if (plan === 'weekly' && !settings.weekly_enabled) return respond({ error: 'Weekly plan is currently unavailable.' }, 400, request, env);
  if (plan === 'monthly' && !settings.monthly_enabled) return respond({ error: 'Monthly plan is currently unavailable.' }, 400, request, env);
  if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(screenshot) || screenshot.length > 2_500_000) {
    return respond({ error: 'Upload a PNG, JPG or WEBP screenshot under ~1.8 MB.' }, 400, request, env);
  }
  const amount = plan === 'weekly' ? settings.weekly_price : settings.monthly_price;
  const result = await env.DB.prepare(
    `INSERT INTO payments (user_id, plan, amount, currency, payment_phone, screenshot, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).bind(actor.user.id, plan, amount, settings.currency, settings.payment_phone, screenshot, nowIso()).run();

  const payment = await env.DB.prepare(
    'SELECT id, user_id, plan, amount, currency, payment_phone, status, created_at FROM payments WHERE id = ?'
  ).bind(result.meta.last_row_id).first();
  return respond({ ok: true, payment }, 201, request, env);
}

async function reviewPayment(request, env, actor, id) {
  const denied = requireAdmin(actor);
  if (denied) return respond(denied, 403, request, env);
  const b = await parseBody(request);
  const status = String(b.status || '').toLowerCase();
  if (status !== 'approved' && status !== 'rejected') {
    return respond({ error: 'Status must be approved or rejected.' }, 400, request, env);
  }
  const payment = await env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(id).first();
  if (!payment) return respond({ error: 'Payment not found.' }, 404, request, env);
  const note = b.note ? String(b.note).slice(0, 500) : null;
  const ts = nowIso();

  await env.DB.prepare('UPDATE payments SET status = ?, admin_note = ?, reviewed_at = ? WHERE id = ?')
    .bind(status, note, ts, id).run();

  if (status === 'approved') {
    await env.DB.prepare(
      `UPDATE users SET access_status = 'approved', plan = ?, approved_at = ? WHERE id = ?`
    ).bind(payment.plan, ts, payment.user_id).run();
    // Close other pending proofs for this user
    await env.DB.prepare(
      `UPDATE payments SET status = 'rejected', admin_note = 'Superseded by an approved payment', reviewed_at = ?
       WHERE user_id = ? AND id != ? AND status = 'pending'`
    ).bind(ts, payment.user_id, id).run();
  }
  return respond({ ok: true }, 200, request, env);
}

async function listUsers(request, env, actor) {
  const denied = requireAdmin(actor);
  if (denied) return respond(denied, 403, request, env);
  const { results } = await env.DB.prepare(
    `SELECT u.*,
       (SELECT COUNT(*) FROM target_pages tp WHERE tp.user_id = u.id) AS page_count,
       (SELECT COUNT(*) FROM messages m WHERE m.user_id = u.id) AS message_count,
       (SELECT COUNT(*) FROM commented_posts cp WHERE cp.user_id = u.id) AS comment_count,
       (SELECT COUNT(*) FROM payments p WHERE p.user_id = u.id AND p.status = 'pending') AS pending_payments
     FROM users u ORDER BY u.id ASC`
  ).all();
  return respond({ users: results.map(cleanUser).map((u, i) => ({ ...u, ...metrics(results[i]) })) }, 200, request, env);
}

function metrics(row) {
  return {
    page_count: row.page_count,
    message_count: row.message_count,
    comment_count: row.comment_count,
    pending_payments: row.pending_payments,
  };
}

async function deleteUser(request, env, actor, id) {
  const denied = requireAdmin(actor);
  if (denied) return respond(denied, 403, request, env);
  if (actor.user && actor.user.id === id) {
    return respond({ error: 'You cannot delete your own admin account.' }, 400, request, env);
  }
  const user = await env.DB.prepare('SELECT id, email FROM users WHERE id = ?').bind(id).first();
  if (!user) return respond({ error: 'User not found.' }, 404, request, env);

  // Delete children explicitly (D1 foreign keys may vary by configuration).
  await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM payments WHERE user_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM commented_posts WHERE user_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM target_pages WHERE user_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM messages WHERE user_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
  return respond({ ok: true, deleted: user.email }, 200, request, env);
}

/* ========================================================================= */
/* Core feature API                                                          */
/* ========================================================================= */

async function getTargets(request, env, actor) {
  // The bot uses API_SECRET and needs every approved user's active targets.
  const { results } = await env.DB.prepare(
    `SELECT tp.id, tp.page_url, tp.page_name, tp.message_id, tp.is_active, tp.created_at,
            tp.user_id, m.title AS message_title, m.body AS message_body,
            u.email AS user_email, u.name AS user_name
     FROM target_pages tp
     LEFT JOIN messages m ON m.id = tp.message_id
     JOIN users u ON u.id = tp.user_id
     WHERE tp.is_active = 1 AND (u.access_status = 'approved' OR u.role = 'admin')
     ORDER BY tp.id ASC`
  ).all();
  return respond({ targets: results }, 200, request, env);
}

async function listMessages(request, env, actor) {
  const isAdminAll = actor.isAdmin;
  const { results } = await env.DB.prepare(
    `SELECT m.*, u.email AS user_email
     FROM messages m LEFT JOIN users u ON u.id = m.user_id
     ${isAdminAll ? '' : 'WHERE m.user_id = ?'}
     ORDER BY m.id DESC`
  ).bind(...(isAdminAll ? [] : [actor.user.id])).all();
  return respond({ messages: results }, 200, request, env);
}

async function createMessage(request, env, actor) {
  const b = await parseBody(request);
  const body = String(b.body || '').trim();
  const title = String(b.title || '').trim();
  if (!body) return respond({ error: 'Message body is required.' }, 400, request, env);
  const ownerId = actor.isAdmin && b.user_id ? Number(b.user_id) : actor.user ? actor.user.id : Number(b.user_id);
  if (!ownerId) return respond({ error: 'user_id is required for service requests.' }, 400, request, env);
  const result = await env.DB.prepare(
    'INSERT INTO messages (user_id, title, body, created_at) VALUES (?, ?, ?, ?)'
  ).bind(ownerId, title || null, body, nowIso()).run();
  const message = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(result.meta.last_row_id).first();
  return respond({ message }, 201, request, env);
}

async function updateMessage(request, env, actor, id) {
  const existing = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(id).first();
  if (!existing) return respond({ error: 'Message not found.' }, 404, request, env);
  if (!actor.isAdmin && existing.user_id !== actor.user.id) return respond({ error: 'Forbidden.' }, 403, request, env);
  const b = await parseBody(request);
  const title = b.title !== undefined ? String(b.title).trim() : existing.title;
  const body = b.body !== undefined ? String(b.body).trim() : existing.body;
  if (!body) return respond({ error: 'Message body cannot be empty.' }, 400, request, env);
  await env.DB.prepare('UPDATE messages SET title = ?, body = ? WHERE id = ?').bind(title || null, body, id).run();
  return respond({ ok: true }, 200, request, env);
}

async function deleteMessage(request, env, actor, id) {
  const existing = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(id).first();
  if (!existing) return respond({ error: 'Message not found.' }, 404, request, env);
  if (!actor.isAdmin && existing.user_id !== actor.user.id) return respond({ error: 'Forbidden.' }, 403, request, env);
  await env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(id).run();
  return respond({ ok: true }, 200, request, env);
}

async function listPages(request, env, actor) {
  const isAdminAll = actor.isAdmin;
  const { results } = await env.DB.prepare(
    `SELECT tp.*, m.title AS message_title, u.email AS user_email
     FROM target_pages tp
     LEFT JOIN messages m ON m.id = tp.message_id
     LEFT JOIN users u ON u.id = tp.user_id
     ${isAdminAll ? '' : 'WHERE tp.user_id = ?'}
     ORDER BY tp.id DESC`
  ).bind(...(isAdminAll ? [] : [actor.user.id])).all();
  return respond({ pages: results }, 200, request, env);
}

async function createPage(request, env, actor) {
  const b = await parseBody(request);
  const page_url = String(b.page_url || '').trim();
  const page_name = String(b.page_name || '').trim();
  const message_id = b.message_id ? Number(b.message_id) : null;
  const is_active = b.is_active === undefined ? 1 : (b.is_active ? 1 : 0);
  if (!/^https?:\/\/(www\.)?facebook\.com\/.+/i.test(page_url)) {
    return respond({ error: 'Enter a valid Facebook Page URL (https://www.facebook.com/...).' }, 400, request, env);
  }
  const ownerId = actor.isAdmin && b.user_id ? Number(b.user_id) : actor.user ? actor.user.id : Number(b.user_id);
  if (!ownerId) return respond({ error: 'user_id is required for service requests.' }, 400, request, env);
  if (message_id) {
    const message = await env.DB.prepare('SELECT id, user_id FROM messages WHERE id = ?').bind(message_id).first();
    if (!message) return respond({ error: 'Assigned message not found.' }, 400, request, env);
    if (!actor.isAdmin && message.user_id !== ownerId) return respond({ error: 'You can only assign your own messages.' }, 403, request, env);
  }
  try {
    const result = await env.DB.prepare(
      `INSERT INTO target_pages (user_id, page_url, page_name, message_id, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(ownerId, page_url, page_name || null, message_id, is_active, nowIso()).run();
    const page = await env.DB.prepare('SELECT * FROM target_pages WHERE id = ?').bind(result.meta.last_row_id).first();
    return respond({ page }, 201, request, env);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return respond({ error: 'This Facebook Page URL is already being monitored.' }, 409, request, env);
    throw e;
  }
}

async function updatePage(request, env, actor, id) {
  const existing = await env.DB.prepare('SELECT * FROM target_pages WHERE id = ?').bind(id).first();
  if (!existing) return respond({ error: 'Target page not found.' }, 404, request, env);
  if (!actor.isAdmin && existing.user_id !== actor.user.id) return respond({ error: 'Forbidden.' }, 403, request, env);
  const b = await parseBody(request);
  const page_url = b.page_url !== undefined ? String(b.page_url).trim() : existing.page_url;
  const page_name = b.page_name !== undefined ? String(b.page_name).trim() : existing.page_name;
  const message_id = b.message_id !== undefined ? (b.message_id ? Number(b.message_id) : null) : existing.message_id;
  const is_active = b.is_active !== undefined ? (b.is_active ? 1 : 0) : existing.is_active;
  if (!/^https?:\/\/(www\.)?facebook\.com\/.+/i.test(page_url)) {
    return respond({ error: 'Enter a valid Facebook Page URL.' }, 400, request, env);
  }
  if (message_id) {
    const message = await env.DB.prepare('SELECT id, user_id FROM messages WHERE id = ?').bind(message_id).first();
    if (!message) return respond({ error: 'Assigned message not found.' }, 400, request, env);
    if (!actor.isAdmin && message.user_id !== existing.user_id) return respond({ error: 'You can only assign your own messages.' }, 403, request, env);
  }
  try {
    await env.DB.prepare(
      'UPDATE target_pages SET page_url = ?, page_name = ?, message_id = ?, is_active = ? WHERE id = ?'
    ).bind(page_url, page_name || null, message_id, is_active, id).run();
    return respond({ ok: true }, 200, request, env);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return respond({ error: 'This Facebook Page URL is already being monitored.' }, 409, request, env);
    throw e;
  }
}

async function deletePage(request, env, actor, id) {
  const existing = await env.DB.prepare('SELECT * FROM target_pages WHERE id = ?').bind(id).first();
  if (!existing) return respond({ error: 'Target page not found.' }, 404, request, env);
  if (!actor.isAdmin && existing.user_id !== actor.user.id) return respond({ error: 'Forbidden.' }, 403, request, env);
  await env.DB.prepare('DELETE FROM commented_posts WHERE page_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM target_pages WHERE id = ?').bind(id).run();
  return respond({ ok: true }, 200, request, env);
}

async function postExists(request, env, url) {
  const post_url = url.searchParams.get('post_url');
  if (!post_url) return respond({ error: 'post_url query parameter is required.' }, 400, request, {});
  const row = await env.DB.prepare('SELECT 1 FROM commented_posts WHERE post_url = ?').bind(post_url).first();
  return respond({ exists: Boolean(row) }, 200, request, {});
}

async function logComment(request, env, actor) {
  const b = await parseBody(request);
  const post_url = String(b.post_url || '').trim();
  const page_id = Number(b.page_id);
  const comment_text = String(b.comment_text || '');
  if (!post_url || !page_id) return respond({ error: 'post_url and page_id are required.' }, 400, request, env);
  const page = await env.DB.prepare('SELECT id, user_id FROM target_pages WHERE id = ?').bind(page_id).first();
  if (!page) return respond({ error: 'Target page not found.' }, 404, request, env);
  if (!actor.isAdmin && page.user_id !== actor.user.id) return respond({ error: 'Forbidden.' }, 403, request, env);
  const ownerId = page.user_id;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO commented_posts (post_url, page_id, user_id, comment_text, commented_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(post_url, page_id, ownerId, comment_text, nowIso()).run();
  return respond({ ok: true }, 200, request, env);
}

async function listLogs(request, env, actor) {
  const where = actor.isAdmin ? '' : 'WHERE cp.user_id = ?';
  const { results } = await env.DB.prepare(
    `SELECT cp.post_url, cp.page_id, cp.comment_text, cp.commented_at,
            tp.page_name, tp.page_url, u.id AS user_id, u.email AS user_email, u.name AS user_name
     FROM commented_posts cp
     LEFT JOIN target_pages tp ON tp.id = cp.page_id
     LEFT JOIN users u ON u.id = cp.user_id
     ${where}
     ORDER BY cp.commented_at DESC, cp.rowid DESC LIMIT 50`
  ).bind(...(actor.isAdmin ? [] : [actor.user.id])).all();
  return respond({ logs: results }, 200, request, env);
}
