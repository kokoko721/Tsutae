-- Tags: articles carry tags; each tag has its own default-readers rule;
-- readers choose which tags show in their own content display.
CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  default_mode TEXT NOT NULL DEFAULT 'site'
    CHECK (default_mode IN ('site','user_whitelist','user_blacklist','level_whitelist','level_blacklist')),
  created_at INTEGER NOT NULL
);
CREATE TABLE article_tags (
  article_id TEXT NOT NULL,
  tag_id INTEGER NOT NULL,
  PRIMARY KEY (article_id, tag_id)
);
CREATE INDEX idx_article_tags_tag ON article_tags(tag_id);
CREATE TABLE tag_acl (
  tag_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  PRIMARY KEY (tag_id, user_id)
);
CREATE TABLE tag_level_acl (
  tag_id INTEGER NOT NULL,
  level_id INTEGER NOT NULL,
  PRIMARY KEY (tag_id, level_id)
);
CREATE TABLE user_tag_prefs (
  user_id INTEGER NOT NULL,
  tag_id INTEGER NOT NULL,
  visible INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, tag_id)
);
-- Template applied to a tag the moment it is created.
CREATE TABLE new_tag_acl (
  user_id INTEGER PRIMARY KEY
);
CREATE TABLE new_tag_level_acl (
  level_id INTEGER PRIMARY KEY
);
