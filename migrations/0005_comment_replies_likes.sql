-- Tsutae — migration 0005_comment_replies_likes
-- Cloudflare D1 (SQLite). Apply with:
--   wrangler d1 migrations apply tsutae-db --remote
--
-- Comments can be replied to and liked. Replies nest one level under their
-- top-level comment (parent_id); replying to a reply records who was
-- answered (reply_to_user_id) so the UI can prefix 「回复 @昵称」.

ALTER TABLE article_comments ADD COLUMN parent_id TEXT;
ALTER TABLE article_comments ADD COLUMN reply_to_user_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_article_comments_parent
  ON article_comments (parent_id, created_at ASC);

CREATE TABLE IF NOT EXISTS article_comment_likes (
  comment_id TEXT    NOT NULL,
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (comment_id, user_id),
  FOREIGN KEY (comment_id) REFERENCES article_comments (id),
  FOREIGN KEY (user_id) REFERENCES authorized_user (id)
);
CREATE INDEX IF NOT EXISTS idx_article_comment_likes_user
  ON article_comment_likes (user_id);
