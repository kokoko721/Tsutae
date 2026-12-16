/**
 * Article read APIs (spec 10). Reading requires a web session, unless the
 * administrator has enabled public access — then anyone may read.
 */

import type { Env } from '../types';
import { errors, json } from '../utils/response';
import { parsePositiveInt, validateArticleId } from '../utils/validation';
import { requireAuthOrPublicAccess, viewerOf } from '../middleware/auth';
import { getArchive, getArticleById, getLatestArticle, listArticles } from '../services/article';
import { getTimezone } from '../utils/time';

export interface ArticleRouteCtx {
  env: Env;
  request: Request;
  url: URL;
  params: Record<string, string>;
}

/** GET /api/articles?page=1&limit=20 — metadata only, newest first. */
export async function getArticles(ctx: ArticleRouteCtx): Promise<Response> {
  const { env, request, url } = ctx;
  const viewer = viewerOf(await requireAuthOrPublicAccess(env, request));

  const page = parsePositiveInt(url.searchParams.get('page'), 1, { min: 1, max: 10_000 });
  const limit = parsePositiveInt(url.searchParams.get('limit'), 20, { min: 1, max: 100 });

  const result = await listArticles(env, viewer, page, limit);
  return json({ success: true, ...result });
}

/** GET /api/articles/latest — what the home page shows by default. */
export async function getLatest(ctx: ArticleRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  const viewer = viewerOf(await requireAuthOrPublicAccess(env, request));

  const article = await getLatestArticle(env, viewer);
  if (!article) {
    return json({
      success: true,
      article: null,
      message: 'No articles yet.',
    });
  }
  return json({ success: true, article });
}

/** GET /api/articles/:id — body comes from R2, keyed by the D1 index. */
export async function getOne(ctx: ArticleRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const viewer = viewerOf(await requireAuthOrPublicAccess(env, request));

  const id = validateArticleId(params.id);
  const article = await getArticleById(env, viewer, id);
  if (!article) throw errors.notFound('Article not found');
  return json({ success: true, article });
}

/** GET /api/archive — year / month / day / time index in the reader's zone. */
export async function getArchiveRoute(ctx: ArticleRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  const viewer = viewerOf(await requireAuthOrPublicAccess(env, request));
  const timezone = await getTimezone(env);
  return json({ success: true, ...(await getArchive(env, viewer, timezone)) });
}

export const articleRoutes: Record<string, (ctx: ArticleRouteCtx) => Promise<Response>> = {
  'GET /api/articles': getArticles,
  'GET /api/articles/latest': getLatest,
  'GET /api/archive': getArchiveRoute,
};
