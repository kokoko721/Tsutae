-- Only top-level comments can be pinned.
UPDATE article_comments SET pinned_at = NULL, pinned_by = NULL WHERE parent_id IS NOT NULL;
