-- InfoToday — migration 0001_initial
-- Cloudflare D1 (SQLite). Apply with:
--   wrangler d1 migrations apply infotoday-db --remote
--
-- D1 is the single source of truth for the initialization state. KV is never
-- consulted to decide whether the site has been initialized.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- 9.1 system_config : init status, timezone, theme, wizard progress, guards
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS system_config (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- 9.2 authorized_user : exactly one GitHub account may ever be bound
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS authorized_user (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  github_id  TEXT    NOT NULL UNIQUE,
  username   TEXT    NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- 9.3 security_config : encrypted TOTP secret + anti-replay watermark (1 row)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS security_config (
  id                    INTEGER PRIMARY KEY CHECK (id = 1),
  encrypted_totp_secret TEXT    NOT NULL,
  totp_verified         INTEGER NOT NULL DEFAULT 0,
  last_used_totp_step   INTEGER,
  updated_at            INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- 9.4 articles : index only, the Markdown body lives in R2
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS articles (
  id         TEXT    PRIMARY KEY,
  title      TEXT    NOT NULL,
  object_key TEXT    NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_articles_created_at ON articles (created_at DESC);

-- ---------------------------------------------------------------------------
-- 9.5 sessions : the cookie carries a random token, the DB stores
--     hex(sha256(token)) as the primary key — never the token itself.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

-- ---------------------------------------------------------------------------
-- Supporting tables
-- ---------------------------------------------------------------------------

-- One-shot GitHub OAuth `state` values (hex sha256), short lived. CSRF guard.
CREATE TABLE IF NOT EXISTS oauth_states (
  id         TEXT    PRIMARY KEY,
  purpose    TEXT    NOT NULL,      -- 'login' | 'setup'
  setup_ref  TEXT,                  -- setup_sessions.id this flow belongs to
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires_at ON oauth_states (expires_at);

-- Server-side session for the one-time initialization wizard.
CREATE TABLE IF NOT EXISTS setup_sessions (
  id         TEXT    PRIMARY KEY,
  stage      TEXT    NOT NULL DEFAULT 'unlocked',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_setup_sessions_expires_at ON setup_sessions (expires_at);

-- Fixed-window request limiter (used when the native Cloudflare Rate Limiting
-- binding is unavailable, and as a second layer when it is).
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket            TEXT    PRIMARY KEY,
  count             INTEGER NOT NULL,
  window_started_at INTEGER NOT NULL,
  window_seconds    INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- Seed: the system is UNINITIALIZED until the wizard atomically claims it.
-- This row is what makes `UPDATE ... WHERE value = 'UNINITIALIZED'` an atomic,
-- single-winner transition.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO system_config (key, value, updated_at)
VALUES ('setup_status', 'UNINITIALIZED', CAST(strftime('%s', 'now') AS INTEGER));
