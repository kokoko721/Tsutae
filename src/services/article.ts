/** Article domain service: D1 index + R2 body. */

import type { ArticleMeta, ArticleWithContent, ArchiveResponse, Env } from '../types';
import { errors } from '../utils/response';
import { randomId } from '../utils/crypto';
import { nowSeconds } from '../utils/time';
import { buildObjectKey, deleteMarkdown, getMarkdown, newObjectSlug, putMarkdown } from './storage';
import { buildArchiveTree } from './archive';
import { sanitizeTitle } from '../utils/validation';
import * as q from '../database/queries';

const ARCHIVE_SCAN_LIMIT = 5000;

export async function createArticle(
  env: Env,
  input: { title: string; content: string }
): Promise<{ id: string; createdAt: number; objectKey: string }> {
  const createdAt = nowSeconds();
  const objectKey = buildObjectKey(createdAt, newObjectSlug());
  const id = randomId(16);
  const title = sanitizeTitle(input.title);

  await putMarkdown(env, objectKey, input.content);
  try {
    await q.insertArticle(env, { id, title, object_key: objectKey, created_at: createdAt });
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
  page: number,
  limit: number
): Promise<{ items: ArticleMeta[]; total: number; page: number; limit: number; has_more: boolean }> {
  const total = await q.countArticles(env);
  const items = await q.listArticleMeta(env, limit, (page - 1) * limit);
  return { items, total, page, limit, has_more: page * limit < total };
}

export async function getLatestArticle(env: Env): Promise<ArticleWithContent | null> {
  const row = await q.latestArticleRecord(env);
  return row ? hydrate(env, row) : null;
}

export async function getArticleById(env: Env, id: string): Promise<ArticleWithContent | null> {
  const row = await q.getArticleRecord(env, id);
  return row ? hydrate(env, row) : null;
}

async function hydrate(
  env: Env,
  row: { id: string; title: string; object_key: string; created_at: number }
): Promise<ArticleWithContent> {
  const content = await getMarkdown(env, row.object_key);
  if (content === null) {
    throw errors.notFound('The stored Markdown file for this article is missing');
  }
  return { id: row.id, title: row.title, created_at: row.created_at, content };
}

export async function getArchive(env: Env, timezone: string): Promise<ArchiveResponse> {
  const rows = await q.articleIndex(env, ARCHIVE_SCAN_LIMIT);
  return { timezone, total: rows.length, years: buildArchiveTree(rows, timezone) };
}
