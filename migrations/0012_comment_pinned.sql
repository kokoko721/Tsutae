-- Pinned comments: administrators and authorized managers can pin any
-- comment; pinned comments sort first and carry a 「置顶」 badge.
ALTER TABLE article_comments ADD COLUMN pinned_at INTEGER;
