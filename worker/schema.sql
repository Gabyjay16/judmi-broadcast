-- Judmi Broadcast — Cloudflare D1 (SQLite) Schema
-- Apply with: npx wrangler d1 execute judmi-broadcast-db --remote --file=./schema.sql

-- Payment configuration managed by the admin from the dashboard.
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payment_phone TEXT NOT NULL DEFAULT '681597837',
  currency TEXT NOT NULL DEFAULT 'XAF',
  weekly_price TEXT NOT NULL DEFAULT '5000',
  monthly_price TEXT NOT NULL DEFAULT '15000',
  weekly_enabled INTEGER NOT NULL DEFAULT 1,
  monthly_enabled INTEGER NOT NULL DEFAULT 1,
  payment_instructions TEXT NOT NULL DEFAULT 'Send the payment to the MTN number above, then upload a clear screenshot of your payment receipt. Your account is activated once the admin approves it.',
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO settings (id) VALUES (1);

-- Google sign-in users. gabyjay16@gmail.com is auto-promoted to admin.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  picture TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  access_status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | suspended
  plan TEXT,                                     -- weekly | monthly
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_login_at DATETIME,
  approved_at DATETIME
);

-- Opaque session tokens (stored as SHA-256 hashes) with 30-day expiry.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- Payment proofs uploaded by users, reviewed by the admin.
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL,
  amount TEXT,
  currency TEXT,
  payment_phone TEXT,
  screenshot TEXT NOT NULL, -- base64 data URL of uploaded screenshot
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  admin_note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);

-- Reusable saved message templates, owned by a user.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT,
  body TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id);

-- Target Facebook Pages, owned by a user.
CREATE TABLE IF NOT EXISTS target_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_url TEXT NOT NULL UNIQUE,
  page_name TEXT,
  message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_target_pages_user ON target_pages(user_id);

-- Every post the bot has commented on (global dedupe + audit trail).
CREATE TABLE IF NOT EXISTS commented_posts (
  post_url TEXT PRIMARY KEY,
  page_id INTEGER REFERENCES target_pages(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  comment_text TEXT,
  commented_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_commented_posts_page ON commented_posts(page_id);
CREATE INDEX IF NOT EXISTS idx_commented_posts_user ON commented_posts(user_id);
