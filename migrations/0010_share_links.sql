-- Temporary share links: anyone holding the link can read that one
-- article until it expires (NULL expiry = permanent, if allowed).
CREATE TABLE share_links (
  token_hash TEXT PRIMARY KEY,
  article_id TEXT NOT NULL REFERENCES articles(id),
  created_by INTEGER NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_share_links_article ON share_links(article_id);
