-- Tsutae — migration 0007_level_acl_default_readers
-- Cloudflare D1 (SQLite). Apply with:
--   wrangler d1 migrations apply tsutae-db --remote
--
-- Article black/white lists can now be by user level as well as by account:
-- articles.acl_kind says which list the visibility mode refers to.
-- Level id 0 is the sentinel for ordinary users (no custom level);
-- administrators always bypass every list.
ALTER TABLE articles
  ADD COLUMN acl_kind TEXT NOT NULL DEFAULT 'user'
  CHECK (acl_kind IN ('user', 'level'));

CREATE TABLE IF NOT EXISTS article_level_acl (
  article_id TEXT    NOT NULL,
  level_id   INTEGER NOT NULL,
  PRIMARY KEY (article_id, level_id),
  FOREIGN KEY (article_id) REFERENCES articles (id)
);
CREATE INDEX IF NOT EXISTS idx_article_level_acl_level ON article_level_acl (level_id);

-- "Default allowed readers": the policy applied to articles whose
-- visibility is 'default'. The mode lives in system_config under
-- 'default_readers_mode': site | user_whitelist | user_blacklist |
-- level_whitelist | level_blacklist. 'site' is the original rule
-- (public-access switch / signed in).
CREATE TABLE IF NOT EXISTS default_reader_acl (
  user_id INTEGER NOT NULL PRIMARY KEY,
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);

CREATE TABLE IF NOT EXISTS default_reader_level_acl (
  level_id INTEGER NOT NULL PRIMARY KEY
);
