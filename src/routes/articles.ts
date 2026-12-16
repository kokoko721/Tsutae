/**
 * Article read APIs (spec 10). Reading requires a web session, unless the
 * administrator has enabled public access — then anyone may read.
 */

import type { Env } from '../types';
import { errors, json } from '../utils/response';
import { parsePositiveInt, readJsonBody, validateArticleId } from '../utils/validation';
import { requireAuth, requireAuthOrPublicAccess, viewerOf } from '../middleware/auth';
import {
  getArchive,
  getArticleById,
  getArticleForShare,
  getLatestArticle,
  listArticles,
} from '../services/article';
import { getTempLinkSettings } from '../services/config';
import { randomId, sha256Hex } from '../utils/crypto';
import { nowSeconds } from '../utils/time';
import * as q from '../database/queries';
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

/** POST /api/articles/:id/share — mint a temporary link to this article.
 *  Body: { duration_hours: number | null } (null = permanent, if allowed). */
export async function postShare(ctx: ArticleRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const auth = await requireAuth(env, request);
  const { user } = auth;
  const settings = await getTempLinkSettings(env);
  if (!settings.enabled) throw errors.forbidden('Temporary links are not enabled');
  const id = validateArticleId(params.id);
  const article = await getArticleById(env, viewerOf(auth), id);
  if (!article) throw errors.notFound('Article not found');
  const body = await readJsonBody(request, 1024);
  let expiresAt: number | null;
  if (body.duration_hours === null) {
    if (!settings.allow_permanent) {
      throw errors.unprocessable('Permanent links are not allowed');
    }
    expiresAt = null;
  } else {
    const hours = Number(body.duration_hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > settings.max_hours) {
      throw errors.unprocessable(`duration_hours must be within ${settings.max_hours}`);
    }
    expiresAt = nowSeconds() + Math.round(hours * 3600);
  }
  await q.deleteExpiredShareLinks(env);
  const token = randomId(24);
  await q.insertShareLink(env, {
    token_hash: await sha256Hex(token),
    article_id: id,
    created_by: user.id,
    expires_at: expiresAt,
  });
  return json({ success: true, token, expires_at: expiresAt });
}

/** GET /api/share/:token — read through a temporary link. */
export async function getShare(ctx: ArticleRouteCtx): Promise<Response> {
  const { env, params } = ctx;
  const token = params.token ?? '';
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw errors.notFound('Link not found');
  const tokenHash = await sha256Hex(token);
  const link = await q.getShareLink(env, tokenHash);
  if (!link) throw errors.notFound('Link not found');
  if (link.expires_at !== null && link.expires_at <= nowSeconds()) {
    await q.deleteShareLink(env, tokenHash);
    throw errors.notFound('Link not found');
  }
  const article = await getArticleForShare(env, link.article_id);
  if (!article) throw errors.notFound('Article not found');
  return json({ success: true, article, expires_at: link.expires_at });
}

export const articleRoutes: Record<string, (ctx: ArticleRouteCtx) => Promise<Response>> = {
  'GET /api/articles': getArticles,
  'GET /api/articles/latest': getLatest,
  'GET /api/archive': getArchiveRoute,
  'POST /api/articles/:id/share': postShare,
  'GET /api/share/:token': getShare,
};
