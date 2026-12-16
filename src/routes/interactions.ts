/**
 * Article interactions: likes and comments.
 *
 * Everything runs on the Worker with D1 storage — no external service.
 * Two switches gate it: the site-wide 「文章互动」 setting, and each
 * article's own comment-area switch (likes follow the site switch only).
 * Reading follows the article's visibility rule; liking and commenting
 * need a signed-in, unbanned account.
 */

import type { Env } from '../types';
import { errors, json } from '../utils/response';
import { randomId } from '../utils/crypto';
import { readJsonBody, validateArticleId, validateComment } from '../utils/validation';
import { requireAuth, requireAuthOrPublicAccess, viewerOf } from '../middleware/auth';
import { getInteractionsEnabled } from '../services/config';
import { enforce } from '../middleware/rate-limit';
import * as q from '../database/queries';

export interface InteractionRouteCtx {
  env: Env;
  request: Request;
  url: URL;
  params: Record<string, string>;
}

const COMMENT_PAGE_SIZE = 20;
const COMMENTS_PER_MINUTE = 10;

interface PublicComment {
  id: string;
  parent_id: string | null;
  content: string;
  created_at: number;
  author: {
    id: number;
    username: string;
    nickname: string | null;
    role: string;
    level: { name: string | null; color: string | null } | null;
    avatar_url: string | null;
  };
  reply_to: { id: number; username: string; nickname: string | null } | null;
  like_count: number;
  liked: boolean;
  can_delete: boolean;
  pinned: boolean;
  pinned_by_owner: boolean;
  replies: PublicComment[];
}

function publicComment(
  row: q.CommentRow,
  viewerId: number | null,
  isAdmin: boolean,
  isOwner = false
): PublicComment {
  return {
    id: row.id,
    parent_id: row.parent_id,
    content: row.content,
    created_at: row.created_at,
    author: {
      id: row.user_id,
      username: row.username,
      nickname: row.nickname,
      role: row.role,
      level:
        row.role === 'admin'
          ? { name: row.admin_granted ? '授权管理' : '管理员', color: 'gold' }
          : row.level_name
            ? { name: row.level_name, color: row.level_color }
            : null,
      avatar_url: row.avatar_url,
    },
    // Set only when answering a reply; the UI prefixes 「回复 @昵称」.
    reply_to:
      row.reply_to_user_id && row.reply_to_username
        ? {
            id: row.reply_to_user_id,
            username: row.reply_to_username,
            nickname: row.reply_to_nickname,
          }
        : null,
    like_count: row.like_count,
    liked: row.liked === 1,
    can_delete:
      row.user_id === viewerId ||
      (isAdmin && (isOwner || !(row.role === 'admin' && !row.admin_granted))),
    pinned: row.pinned_at !== null,
    pinned_by_owner: row.pinned_at !== null && row.pinned_by_granted === 0,
    replies: [],
  };
}

/** The article must exist and be readable by this viewer. */
async function loadVisibleArticle(ctx: InteractionRouteCtx) {
  const id = validateArticleId(ctx.params.id);
  const authed = await requireAuthOrPublicAccess(ctx.env, ctx.request);
  const viewer = viewerOf(authed);
  const article = await q.getVisibleArticleRecord(ctx.env, id, viewer);
  if (!article) throw errors.notFound('Article not found');
  return { article, authed, viewer };
}

/** GET /api/articles/:id/interactions */
export async function getInteractions(ctx: InteractionRouteCtx): Promise<Response> {
  const { env } = ctx;
  const { article, viewer } = await loadVisibleArticle(ctx);
  const enabled = await getInteractionsEnabled(env);
  if (!enabled) {
    return json({
      success: true,
      enabled: false,
      comments_enabled: false,
      like_count: 0,
      liked: false,
      comment_count: 0,
      comments: [],
      comments_has_more: false,
      comments_next_offset: 0,
    });
  }
  const commentsEnabled = article.comments_enabled === 1;
  const [likeCount, liked, commentCount, topCount, comments] = await Promise.all([
    q.countLikes(env, article.id),
    viewer.userId ? q.hasLiked(env, article.id, viewer.userId) : Promise.resolve(false),
    commentsEnabled ? q.countComments(env, article.id) : Promise.resolve(0),
    commentsEnabled ? q.countTopLevelComments(env, article.id) : Promise.resolve(0),
    commentsEnabled
      ? q.listComments(env, article.id, viewer.userId, COMMENT_PAGE_SIZE, 0)
      : Promise.resolve([] as q.CommentRow[]),
  ]);
  // Nest replies under their top-level comment.
  const topLevel: PublicComment[] = [];
  const byId = new Map<string, PublicComment>();
  for (const row of comments) {
    const view = publicComment(row, viewer.userId, viewer.isAdmin, viewer.isOwner);
    byId.set(view.id, view);
    if (!row.parent_id) topLevel.push(view);
  }
  for (const row of comments) {
    if (row.parent_id) byId.get(row.parent_id)?.replies.push(byId.get(row.id)!);
  }
  return json({
    success: true,
    enabled: true,
    comments_enabled: commentsEnabled,
    like_count: likeCount,
    liked,
    comment_count: commentCount,
    comments: topLevel,
    comments_has_more: topCount > COMMENT_PAGE_SIZE,
    comments_next_offset: Math.min(COMMENT_PAGE_SIZE, topCount),
  });
}

function nestComments(
  rows: q.CommentRow[],
  viewer: { userId: number | null; isAdmin: boolean; isOwner?: boolean }
) {
  const topLevel: PublicComment[] = [];
  const byId = new Map<string, PublicComment>();
  for (const row of rows) {
    const view = publicComment(row, viewer.userId, viewer.isAdmin, viewer.isOwner);
    byId.set(view.id, view);
    if (!row.parent_id) topLevel.push(view);
  }
  for (const row of rows) {
    if (row.parent_id) byId.get(row.parent_id)?.replies.push(byId.get(row.id)!);
  }
  return topLevel;
}

/** GET /api/articles/:id/comments?offset=20 — next page of top-level
 *  comments (20 at a time) for infinite scroll. */
export async function getCommentsPage(ctx: InteractionRouteCtx): Promise<Response> {
  const { env, url } = ctx;
  const { article, viewer } = await loadVisibleArticle(ctx);
  const enabled = await getInteractionsEnabled(env);
  if (!enabled || article.comments_enabled !== 1) {
    return json({ success: true, comments: [], comment_count: 0, has_more: false, next_offset: 0 });
  }
  const rawOffset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.min(rawOffset, 100_000)) : 0;
  const [rows, topCount, commentCount] = await Promise.all([
    q.listComments(env, article.id, viewer.userId, COMMENT_PAGE_SIZE, offset),
    q.countTopLevelComments(env, article.id),
    q.countComments(env, article.id),
  ]);
  const nextOffset = offset + COMMENT_PAGE_SIZE;
  return json({
    success: true,
    comments: nestComments(rows, viewer),
    comment_count: commentCount,
    has_more: nextOffset < topCount,
    next_offset: Math.min(nextOffset, topCount),
  });
}

/** POST /api/articles/:id/like — toggle the signed-in account's like. */
export async function postLike(ctx: InteractionRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  const { user } = await requireAuth(env, request);
  if (!(await getInteractionsEnabled(env))) {
    throw errors.forbidden('Article interactions are turned off.');
  }
  const id = validateArticleId(ctx.params.id);
  const viewer = { userId: user.id, isAdmin: user.role === 'admin' };
  const article = await q.getVisibleArticleRecord(env, id, viewer);
  if (!article) throw errors.notFound('Article not found');
  const gate = await enforce(env, `like:user:${user.id}`, 60, 60);
  if (!gate.allowed) throw errors.tooManyRequests('操作太频繁了，请稍后再试');
  const result = await q.toggleLike(env, id, user.id);
  return json({ success: true, liked: result.liked, like_count: result.likeCount });
}

/** POST /api/articles/:id/comments */
export async function postComment(ctx: InteractionRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  const { user } = await requireAuth(env, request);
  if (!(await getInteractionsEnabled(env))) {
    throw errors.forbidden('Article interactions are turned off.');
  }
  const id = validateArticleId(ctx.params.id);
  const viewer = { userId: user.id, isAdmin: user.role === 'admin' };
  const article = await q.getVisibleArticleRecord(env, id, viewer);
  if (!article) throw errors.notFound('Article not found');
  if (article.comments_enabled !== 1) {
    throw errors.forbidden('Comments are closed for this article.');
  }
  const body = await readJsonBody(request, 16 * 1024);
  const content = validateComment(body.content);

  // Optional reply: reply_to_comment_id names the comment being answered.
  // Answering a top-level comment nests under it; answering a reply nests
  // under the same top-level comment and records who was answered.
  let parentId: string | null = null;
  let replyToUserId: number | null = null;
  if (body.reply_to_comment_id !== undefined && body.reply_to_comment_id !== null) {
    if (typeof body.reply_to_comment_id !== 'string') {
      throw errors.unprocessable('Field "reply_to_comment_id" must be a string');
    }
    const targetId = validateArticleId(body.reply_to_comment_id);
    const target = await q.getComment(env, targetId);
    if (!target || target.article_id !== id) {
      throw errors.notFound('Comment not found');
    }
    if (target.parent_id) {
      parentId = target.parent_id;
      replyToUserId = target.user_id;
    } else {
      parentId = target.id;
    }
  }

  const gate = await enforce(env, `comment:user:${user.id}`, COMMENTS_PER_MINUTE, 60);
  if (!gate.allowed) {
    throw errors.tooManyRequests(`评论太频繁了，请 ${gate.retryAfter} 秒后再试`);
  }

  const row = await q.insertComment(env, {
    id: randomId(16),
    article_id: id,
    user_id: user.id,
    parent_id: parentId,
    reply_to_user_id: replyToUserId,
    content,
  });
  if (!row) throw errors.internal('Could not save the comment');
  return json(
    {
      success: true,
      comment: publicComment(row, user.id, viewer.isAdmin),
      comment_count: await q.countComments(env, id),
    },
    { status: 201 }
  );
}

/** DELETE /api/comments/:id — the author, or the administrator. */
export async function deleteCommentRoute(ctx: InteractionRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const { user } = await requireAuth(env, request);
  const id = validateArticleId(params.id);
  const comment = await q.getComment(env, id);
  if (!comment) throw errors.notFound('Comment not found');
  const viewer = { userId: user.id, isAdmin: user.role === 'admin' };
  const article = await q.getVisibleArticleRecord(env, comment.article_id, viewer);
  // Invisible article or someone else's comment: same 404 either way, so
  // comment ids cannot be probed for existence.
  const ownerComment = comment.role === 'admin' && !comment.admin_granted;
  const managerBlocked =
    user.role === 'admin' && user.admin_granted && ownerComment && comment.user_id !== user.id;
  if (!article || managerBlocked || (user.role !== 'admin' && comment.user_id !== user.id)) {
    throw errors.notFound('Comment not found');
  }
  if (user.role !== 'admin' && article.comments_enabled !== 1) {
    throw errors.forbidden('Comments are closed for this article.');
  }
  await q.deleteComment(env, id);
  return json({
    success: true,
    deleted: id,
    comment_count: await q.countComments(env, comment.article_id),
  });
}

/** POST /api/comments/:id/like — toggle the signed-in account's like. */
export async function postCommentLike(ctx: InteractionRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const { user } = await requireAuth(env, request);
  if (!(await getInteractionsEnabled(env))) {
    throw errors.forbidden('Article interactions are turned off.');
  }
  const id = validateArticleId(params.id);
  const comment = await q.getComment(env, id);
  if (!comment) throw errors.notFound('Comment not found');
  const viewer = { userId: user.id, isAdmin: user.role === 'admin' };
  const article = await q.getVisibleArticleRecord(env, comment.article_id, viewer);
  if (!article) throw errors.notFound('Comment not found');
  if (article.comments_enabled !== 1) {
    throw errors.forbidden('Comments are closed for this article.');
  }
  const gate = await enforce(env, `like:user:${user.id}`, 60, 60);
  if (!gate.allowed) throw errors.tooManyRequests('操作太频繁了，请稍后再试');
  const result = await q.toggleCommentLike(env, id, user.id);
  return json({ success: true, liked: result.liked, like_count: result.likeCount });
}

/** POST /api/comments/:id/pin — administrators and authorized managers
 *  toggle a comment's pinned state. */
export async function postCommentPin(ctx: InteractionRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const { user } = await requireAuth(env, request);
  if (user.role !== 'admin') throw errors.notFound('Comment not found');
  const id = validateArticleId(params.id);
  const comment = await q.getComment(env, id);
  if (!comment) throw errors.notFound('Comment not found');
  if (comment.parent_id) throw errors.forbidden('回复不能置顶');
  const wantPin = comment.pinned_at === null;
  if (user.admin_granted) {
    // An authorized manager cannot undo (or replace) the administrator's pin.
    const current = await q.getPinnedComment(env, comment.article_id);
    if (current && current.pinned_by_granted === 0) {
      throw errors.forbidden('管理员设置的置顶不能取消');
    }
  }
  const pinned = await q.setCommentPinned(env, id, comment.article_id, wantPin, user.id);
  return json({ success: true, pinned });
}

export const interactionRoutes: Record<string, (ctx: InteractionRouteCtx) => Promise<Response>> = {
  'GET /api/articles/:id/interactions': getInteractions,
  'GET /api/articles/:id/comments': getCommentsPage,
  'POST /api/articles/:id/like': postLike,
  'POST /api/articles/:id/comments': postComment,
  'DELETE /api/comments/:id': deleteCommentRoute,
  'POST /api/comments/:id/like': postCommentLike,
  'POST /api/comments/:id/pin': postCommentPin,
};
