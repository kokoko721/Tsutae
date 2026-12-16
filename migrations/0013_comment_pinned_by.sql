-- Who pinned a comment, so an authorized manager cannot undo the
-- administrator's pin. Only one pinned comment per article.
ALTER TABLE article_comments ADD COLUMN pinned_by INTEGER;
