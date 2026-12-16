-- Tsutae — migration 0003_registration_acl_bans
-- Cloudflare D1 (SQLite). Apply with:
--   wrangler d1 migrations apply tsutae-db --remote
--
-- Registration (GitHub OAuth), per-article black/white lists, and account
-- bans. Nicknames are display names only and may repeat — there is
-- deliberately no unique constraint on them; identity is the numeric id.

-- Ban state: banned_until is an epoch-seconds deadline, ban_permanent = 1
-- means the ban never expires. Both clear means the account is in good standing.
ALTER TABLE authorized_user ADD COLUMN banned_until INTEGER;
ALTER TABLE authorized_user ADD COLUMN ban_permanent INTEGER NOT NULL DEFAULT 0;

-- Per-article visibility:
--   'default'   follow the site-wide rule (public-access switch / signed in)
--   'whitelist' only the administrator and listed accounts may read
--   'blacklist' everyone the site-wide rule allows, except listed accounts
ALTER TABLE articles
  ADD COLUMN visibility TEXT NOT NULL DEFAULT 'default'
  CHECK (visibility IN ('default', 'whitelist', 'blacklist'));

CREATE TABLE IF NOT EXISTS article_acl (
  article_id TEXT    NOT NULL,
  user_id    INTEGER NOT NULL,
  PRIMARY KEY (article_id, user_id),
  FOREIGN KEY (article_id) REFERENCES articles (id),
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);
CREATE INDEX IF NOT EXISTS idx_article_acl_user ON article_acl (user_id);
