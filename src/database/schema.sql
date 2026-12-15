-- InfoToday — D1 schema (reference copy)
--
-- The executable version of this file is migrations/0001_initial.sql, which is
-- what `wrangler d1 migrations apply` runs. This copy exists so the shape of the
-- database is readable next to the code that queries it.
--
-- Responsibility split
--   D1  : initialization state, the single authorized GitHub identity, the
--         encrypted TOTP secret + replay watermark, user preferences, article
--         index, sessions, OAuth/setup state, rate-limit buckets.
--   R2  : the raw Markdown bodies (private bucket, never served directly).
--   KV  : the OPTIONAL initialization password hash only — never authoritative.

PRAGMA foreign_keys = ON;

-- system_config: setup_status | timezone | theme | site_name | wizard guards
CREATE TABLE IF NOT EXISTS system_config (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);

-- authorized_user: exactly one row. Identity = github_id (numeric, immutable),
-- never the username, which can be renamed.
CREATE TABLE IF NOT EXISTS authorized_user (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  github_id  TEXT    NOT NULL UNIQUE,
  username   TEXT    NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL
);

-- security_config: one row. encrypted_totp_secret is AES-256-GCM ("v1:<b64>").
-- last_used_totp_step is the replay watermark; it only ever moves forward, and
-- it is advanced by a single conditional UPDATE so one time step can be spent
-- at most once.
CREATE TABLE IF NOT EXISTS security_config (
  id                    INTEGER PRIMARY KEY CHECK (id = 1),
  encrypted_totp_secret TEXT    NOT NULL,
  totp_verified         INTEGER NOT NULL DEFAULT 0,
  last_used_totp_step   INTEGER,
  updated_at            INTEGER NOT NULL
);

-- articles: metadata only, the body lives in R2 at object_key.
CREATE TABLE IF NOT EXISTS articles (
  id         TEXT    PRIMARY KEY,
  title      TEXT    NOT NULL,
  object_key TEXT    NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_articles_created_at ON articles (created_at DESC);

-- sessions: the browser cookie holds a random 256 bit token; `id` here is
-- hex(sha256(token)). A leaked table therefore yields no usable cookie.
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

-- oauth_states: hex(sha256(state)), one-shot, 10 min TTL. `purpose` decides
-- login vs initialization binding server side; `setup_ref` ties the OAuth round
-- trip to a specific wizard session.
CREATE TABLE IF NOT EXISTS oauth_states (
  id         TEXT    PRIMARY KEY,
  purpose    TEXT    NOT NULL,
  setup_ref  TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires_at ON oauth_states (expires_at);

-- setup_sessions: server-side wizard session (stage: unlocked | oauth |
-- totp_generated | totp_verified). All rows are deleted on completion.
CREATE TABLE IF NOT EXISTS setup_sessions (
  id         TEXT    PRIMARY KEY,
  stage      TEXT    NOT NULL DEFAULT 'unlocked',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_setup_sessions_expires_at ON setup_sessions (expires_at);

-- rate_limit_buckets: fixed-window counters for login / setup / upload.
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket            TEXT    PRIMARY KEY,
  count             INTEGER NOT NULL,
  window_started_at INTEGER NOT NULL,
  window_seconds    INTEGER NOT NULL
);

-- Seed: makes `UPDATE ... WHERE value = 'UNINITIALIZED'` an atomic,
-- single-winner transition.
INSERT OR IGNORE INTO system_config (key, value, updated_at)
VALUES ('setup_status', 'UNINITIALIZED', CAST(strftime('%s', 'now') AS INTEGER));
