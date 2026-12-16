-- Tsutae — D1 schema (reference copy)
--
-- The executable version of this file is migrations/*.sql, which is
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

-- system_config: setup_status | timezone | theme | site_name | public_access |
--                allow_registration | wizard guards
CREATE TABLE IF NOT EXISTS system_config (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);

-- authorized_user: Identity = github_id (numeric, immutable), never the
-- username, which can be renamed. nickname is the display name; role is
-- 'admin' (built-in administrator level, gold seal) or 'user'; custom
-- levels live in user_levels and only drive the badge.
CREATE TABLE IF NOT EXISTS authorized_user (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  github_id  TEXT    NOT NULL UNIQUE,
  username   TEXT    NOT NULL,
  nickname   TEXT,  -- display name, may repeat; identity is the numeric id
  role       TEXT    NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  level_id   INTEGER REFERENCES user_levels (id),
  avatar_url TEXT,
  pref_theme    TEXT CHECK (pref_theme IS NULL OR pref_theme IN ('system', 'light', 'dark')),
  pref_timezone TEXT,
  pref_language TEXT CHECK (pref_language IS NULL OR pref_language IN ('zh-Hans', 'zh-Hant', 'ja', 'ko', 'en', 'es')),
  banned_until  INTEGER,             -- epoch deadline, NULL = not banned
  ban_permanent INTEGER NOT NULL DEFAULT 0,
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
  visibility TEXT    NOT NULL DEFAULT 'default'
             CHECK (visibility IN ('default', 'whitelist', 'blacklist')),
  acl_kind   TEXT    NOT NULL DEFAULT 'user'
             CHECK (acl_kind IN ('user', 'level')),
  comments_enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

-- Article interactions (likes and comments), served by the Worker from D1.
CREATE TABLE IF NOT EXISTS article_likes (
  article_id TEXT    NOT NULL,
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (article_id, user_id),
  FOREIGN KEY (article_id) REFERENCES articles (id),
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);

CREATE TABLE IF NOT EXISTS article_comments (
  id               TEXT    PRIMARY KEY,
  article_id       TEXT    NOT NULL,
  user_id          INTEGER NOT NULL,
  parent_id        TEXT,
  reply_to_user_id INTEGER,
  content          TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  FOREIGN KEY (article_id) REFERENCES articles (id),
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);

CREATE TABLE IF NOT EXISTS article_comment_likes (
  comment_id TEXT    NOT NULL,
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (comment_id, user_id),
  FOREIGN KEY (comment_id) REFERENCES article_comments (id),
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);
CREATE INDEX IF NOT EXISTS idx_article_comments_article
  ON article_comments (article_id, created_at DESC);

-- article_acl: the accounts on an article's white list (only they may read)
-- or black list (they may not), depending on articles.visibility.
CREATE TABLE IF NOT EXISTS article_acl (
  article_id TEXT    NOT NULL,
  user_id    INTEGER NOT NULL,
  PRIMARY KEY (article_id, user_id),
  FOREIGN KEY (article_id) REFERENCES articles (id),
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);
-- article_level_acl: the levels on an article's white/black list when
-- articles.acl_kind = 'level'. Level id 0 = ordinary users.
CREATE TABLE IF NOT EXISTS article_level_acl (
  article_id TEXT    NOT NULL,
  level_id   INTEGER NOT NULL,
  PRIMARY KEY (article_id, level_id),
  FOREIGN KEY (article_id) REFERENCES articles (id)
);

-- Default allowed readers: policy for visibility = 'default' articles.
-- Mode in system_config 'default_readers_mode':
-- site | user_whitelist | user_blacklist | level_whitelist | level_blacklist.
CREATE TABLE IF NOT EXISTS default_reader_acl (
  user_id INTEGER NOT NULL PRIMARY KEY,
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);
CREATE TABLE IF NOT EXISTS default_reader_level_acl (
  level_id INTEGER NOT NULL PRIMARY KEY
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

CREATE TABLE IF NOT EXISTS user_levels (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  color      TEXT    NOT NULL CHECK (color IN ('green', 'blue', 'red', 'pink')),
  created_at INTEGER NOT NULL
);
