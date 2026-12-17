/** Article domain service: D1 index + R2 body. */

import type { ArticleMeta, ArticleWithContent, ArchiveResponse, Env } from '../types';
import { errors } from '../utils/response';
import { randomId } from '../utils/crypto';
import { nowSeconds } from '../utils/time';
import { buildObjectKey, deleteMarkdown, getMarkdown, newObjectSlug, putMarkdown } from './storage';
import { buildArchiveTree } from './archive';
import { sanitizeTitle } from '../utils/validation';
import * as q from '../database/queries';

const ARCHIVE_SCAN_LIMIT = 20000;

export async function createArticle(
  env: Env,
  input: { title: string; content: string; tags?: string[] }
): Promise<{ id: string; createdAt: number; objectKey: string }> {
  const createdAt = nowSeconds();
  const objectKey = buildObjectKey(createdAt, newObjectSlug());
  const id = randomId(16);
  const title = sanitizeTitle(input.title);

  await putMarkdown(env, objectKey, input.content);
  try {
    await q.insertArticle(env, { id, title, object_key: objectKey, created_at: createdAt });
    if (input.tags?.length) await q.attachTags(env, id, input.tags);
  } catch (error) {
    await deleteMarkdown(env, objectKey); // keep R2 and D1 consistent
    throw errors.internal(
      `Could not index the article: ${String((error as Error | undefined)?.message ?? 'unknown')}`
    );
  }
  return { id, createdAt, objectKey };
}

export async function listArticles(
  env: Env,
  viewer: q.Viewer,
  page: number,
  limit: number
): Promise<{ items: ArticleMeta[]; total: number; page: number; limit: number; has_more: boolean }> {
  const total = await q.countArticles(env, viewer);
  const rawItems = await q.listArticleMeta(env, viewer, limit, (page - 1) * limit);
  const items = rawItems.map((item) => ({
    ...item,
    tags: (item as { tag_names?: string | null }).tag_names
      ? String((item as { tag_names?: string | null }).tag_names).split('\u001f')
      : [],
  }));
  return { items, total, page, limit, has_more: page * limit < total };
}

export async function getLatestArticle(
  env: Env,
  viewer: q.Viewer
): Promise<ArticleWithContent | null> {
  const row = await q.latestArticleRecord(env, viewer);
  return row ? hydrate(env, row) : null;
}

/** Null covers both "no such article" and "not on its white list / on its
 *  black list" — a reader cannot tell the two apart. */
export async function getArticleById(
  env: Env,
  viewer: q.Viewer,
  id: string
): Promise<ArticleWithContent | null> {
  const row = await q.getVisibleArticleRecord(env, id, viewer);
  return row ? hydrate(env, row) : null;
}

/** A valid temporary share link reads its article regardless of the
 *  article's own black/white lists — that is what the link is for. */
export async function getArticleForShare(
  env: Env,
  id: string
): Promise<ArticleWithContent | null> {
  const row = await q.getArticleRecord(env, id);
  return row ? hydrate(env, row) : null;
}

/** Administrator deletion: index row, list entries and the R2 body. */
export async function deleteArticle(env: Env, id: string): Promise<boolean> {
  const row = await q.getArticleRecord(env, id);
  if (!row) return false;
  await q.deleteArticleRecord(env, id);
  await deleteMarkdown(env, row.object_key);
  return true;
}

async function hydrate(
  env: Env,
  row: { id: string; title: string; object_key: string; created_at: number }
): Promise<ArticleWithContent> {
  const content = await getMarkdown(env, row.object_key);
  if (content === null) {
    throw errors.notFound('The stored Markdown file for this article is missing');
  }
  const tags = await q.articleTagNames(env, row.id);
  return { id: row.id, title: row.title, created_at: row.created_at, content, tags };
}

export async function getArchive(
  env: Env,
  viewer: q.Viewer,
  timezone: string
): Promise<ArchiveResponse> {
  const rows = await q.articleIndex(env, viewer, ARCHIVE_SCAN_LIMIT);
  // total is the real visible count even when the tree itself is capped.
  const total = await q.countArticles(env, viewer);
  return { timezone, total, years: buildArchiveTree(rows, timezone) };
}
