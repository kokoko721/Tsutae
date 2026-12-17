INSERT OR IGNORE INTO tags(name, default_mode, created_at) VALUES('未分类', 'site', 0);
INSERT OR IGNORE INTO article_tags(article_id, tag_id)
  SELECT a.id, (SELECT id FROM tags WHERE name='未分类') FROM articles a
  WHERE NOT EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id);
