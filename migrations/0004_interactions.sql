-- Tsutae — migration 0004_interactions
-- Cloudflare D1 (SQLite). Apply with:
--   wrangler d1 migrations apply tsutae-db --remote
--
-- Article interactions: likes and comments, stored in D1 and served by the
-- Worker. The site-wide switch lives in system_config ('interactions_enabled',
-- default off); each article can also close its own comment area.

ALTER TABLE articles ADD COLUMN comments_enabled INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS article_likes (
  article_id TEXT    NOT NULL,
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (article_id, user_id),
  FOREIGN KEY (article_id) REFERENCES articles (id),
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);
CREATE INDEX IF NOT EXISTS idx_article_likes_user ON article_likes (user_id);

CREATE TABLE IF NOT EXISTS article_comments (
  id         TEXT    PRIMARY KEY,
  article_id TEXT    NOT NULL,
  user_id    INTEGER NOT NULL,
  content    TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (article_id) REFERENCES articles (id),
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);
CREATE INDEX IF NOT EXISTS idx_article_comments_article
  ON article_comments (article_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_article_comments_user ON article_comments (user_id);
