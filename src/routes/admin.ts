/**
 * Administration: article management (visibility black/white lists,
 * deletion) and user management (search, bans, deletion).
 * Every route is administrator-only; a regular account gets 403.
 */

import type { AuthorizedUser, Env } from '../types';
import { errors, json } from '../utils/response';
import { nowSeconds } from '../utils/time';
import {
  parsePositiveInt,
  readJsonBody,
  validateArticleId,
  validateAclKind,
  validateBanDays,
  validateBoolean,
  validateDefaultReadersMode,
  validateLevelIds,
  validateLevelColor,
  validateLevelName,
  validateUserIds,
  validateVisibility,
} from '../utils/validation';
import { requireAdmin } from '../middleware/auth';
import { deleteArticle } from '../services/article';
import { isBanned } from '../services/session';
import { CONFIG_KEYS, getValue } from '../services/config';
import * as q from '../database/queries';

export interface AdminRouteCtx {
  env: Env;
  request: Request;
  url: URL;
  params: Record<string, string>;
}

function publicUser(user: AuthorizedUser) {
  return {
    id: user.id,
    github_id: user.github_id,
    username: user.username,
    nickname: user.nickname,
    role: user.role,
    admin_granted: user.admin_granted === 1,
    level:
      user.role === 'admin'
        ? { id: null, name: user.admin_granted ? '授权管理' : '管理员', color: 'gold' }
        : user.level_id
          ? { id: user.level_id, name: user.level_name, color: user.level_color }
          : null,
    avatar_url: user.avatar_url,
    banned: isBanned(user),
    banned_until: user.banned_until,
    ban_permanent: user.ban_permanent === 1,
    created_at: user.created_at,
  };
}

function parseUserId(raw: string | undefined): number {
  const id = Number.parseInt(raw ?? '', 10);
  if (!Number.isInteger(id) || id < 1 || String(id) !== raw) {
    throw errors.badRequest('Malformed user id');
  }
  return id;
}

// ---------------------------------------------------------------------------
// Articles
// ---------------------------------------------------------------------------

/** GET /api/admin/articles — every article, whatever its visibility. */
export async function getAdminArticles(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, url } = ctx;
  await requireAdmin(env, request);
  const limit = parsePositiveInt(url.searchParams.get('limit'), 100, { min: 1, max: 500 });
  const items = await q.listAdminArticles(env, limit, url.searchParams.get('q') ?? '');
  return json({ success: true, items });
}

/** GET /api/admin/articles/:id — visibility plus the listed account ids. */
export async function getAdminArticle(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = validateArticleId(params.id);
  const article = await q.getArticleRecord(env, id);
  if (!article) throw errors.notFound('Article not found');
  return json({
    success: true,
    article: {
      id: article.id,
      title: article.title,
      created_at: article.created_at,
      visibility: article.visibility,
      acl_kind: article.acl_kind,
      comments_enabled: article.comments_enabled === 1,
      tags: await q.articleTagNames(env, article.id),
      like_count: await q.countLikes(env, id),
      comment_count: await q.countComments(env, id),
      user_ids: await q.getArticleAclUserIds(env, id),
      level_ids: await q.getArticleAclLevelIds(env, id),
    },
  });
}

/** PATCH /api/admin/articles/:id — set visibility and its account/level list. */
export async function patchAdminArticle(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = validateArticleId(params.id);
  const article = await q.getArticleRecord(env, id);
  if (!article) throw errors.notFound('Article not found');

  const body = await readJsonBody(request, 16 * 1024);
  // Validate all fields before writing any of them.
  let visibility = article.visibility;
  let aclKind = article.acl_kind;
  let userIds = await q.getArticleAclUserIds(env, id);
  let levelIds = await q.getArticleAclLevelIds(env, id);
  const changeVisibility =
    body.visibility !== undefined ||
    body.acl_kind !== undefined ||
    body.user_ids !== undefined ||
    body.level_ids !== undefined;
  if (changeVisibility) {
    visibility = validateVisibility(body.visibility ?? article.visibility);
    aclKind = validateAclKind(body.acl_kind ?? article.acl_kind);
    userIds = validateUserIds(body.user_ids ?? userIds);
    levelIds = validateLevelIds(body.level_ids ?? levelIds);
    if (visibility === 'default') {
      userIds = [];
      levelIds = [];
    } else if (aclKind === 'user') {
      levelIds = [];
      if ((await q.countExistingUsers(env, userIds)) !== userIds.length) {
        throw errors.unprocessable('user_ids contains an account that does not exist');
      }
    } else {
      userIds = [];
      if ((await q.countExistingLevels(env, levelIds)) !== levelIds.length) {
        throw errors.unprocessable('level_ids contains a level that does not exist');
      }
    }
  }
  let commentsEnabled = article.comments_enabled === 1;
  if (body.comments_enabled !== undefined) {
    commentsEnabled = validateBoolean(body.comments_enabled, 'comments_enabled');
  }
  if (changeVisibility) {
    await q.setArticleVisibility(env, id, visibility, aclKind, userIds, levelIds);
  }
  if (body.comments_enabled !== undefined) {
    await q.setArticleCommentsEnabled(env, id, commentsEnabled);
  }
  if (body.tag_ids !== undefined) {
    if (!Array.isArray(body.tag_ids) || body.tag_ids.some((v) => !Number.isInteger(v))) {
      throw errors.unprocessable('tag_ids must be an array of integers');
    }
    await q.setArticleTags(env, id, body.tag_ids as number[]);
  }
  return json({
    success: true,
    article: {
      id,
      visibility,
      acl_kind: aclKind,
      user_ids: userIds,
      level_ids: levelIds,
      comments_enabled: commentsEnabled,
      tags: await q.articleTagNames(env, id),
    },
  });
}

/** GET /api/admin/default-readers — policy for visibility='default' articles. */
export async function getDefaultReaders(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAdmin(env, request);
  return json({
    success: true,
    mode: (await getValue(env, CONFIG_KEYS.defaultReadersMode)) ?? 'site',
    user_ids: await q.getDefaultReaderUserIds(env),
    level_ids: await q.getDefaultReaderLevelIds(env),
  });
}

/** PATCH /api/admin/default-readers — set the default allowed readers. */
export async function patchDefaultReaders(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAdmin(env, request);
  const body = await readJsonBody(request, 16 * 1024);
  const mode = validateDefaultReadersMode(body.mode);
  let userIds = validateUserIds(body.user_ids ?? []);
  let levelIds = validateLevelIds(body.level_ids ?? []);
  if (mode === 'site') {
    userIds = [];
    levelIds = [];
  } else if (mode.startsWith('user_')) {
    levelIds = [];
    if ((await q.countExistingUsers(env, userIds)) !== userIds.length) {
      throw errors.unprocessable('user_ids contains an account that does not exist');
    }
  } else {
    userIds = [];
    if ((await q.countExistingLevels(env, levelIds)) !== levelIds.length) {
      throw errors.unprocessable('level_ids contains a level that does not exist');
    }
  }
  await q.setDefaultReaders(env, mode, userIds, levelIds);
  return json({ success: true, mode, user_ids: userIds, level_ids: levelIds });
}

/** DELETE /api/admin/articles/:id — index, list entries and body. */
export async function deleteAdminArticle(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = validateArticleId(params.id);
  if (!(await deleteArticle(env, id))) throw errors.notFound('Article not found');
  return json({ success: true, deleted: id });
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

/** GET /api/admin/users?q= — search by id, GitHub id, username, nickname. */
export async function getAdminUsers(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, url } = ctx;
  await requireAdmin(env, request);
  const search = url.searchParams.get('q') ?? '';
  const limit = parsePositiveInt(url.searchParams.get('limit'), 100, { min: 1, max: 500 });
  const users = await q.listUsers(env, search, limit);
  return json({ success: true, users: users.map(publicUser), total: await q.countUsers(env) });
}

async function loadManageableUser(
  env: Env,
  request: Request,
  rawId: string | undefined,
  opts: { allowAdmin?: boolean } = {}
): Promise<AuthorizedUser> {
  const { user: me } = await requireAdmin(env, request);
  const id = parseUserId(rawId);
  if (id === me.id && !opts.allowAdmin) {
    throw errors.forbidden('You cannot ban or delete your own account.');
  }
  const target = await q.getAuthorizedUserById(env, id);
  if (!target) throw errors.notFound('User not found');
  if (target.role === 'admin' && !target.admin_granted && !opts.allowAdmin) {
    throw errors.forbidden('An administrator account cannot be banned or deleted here.');
  }
  return target;
}

/** POST /api/admin/users/:id/ban — { days: 1..3650 } or { days: null } permanent. */
export async function postBanUser(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const target = await loadManageableUser(env, request, params.id);
  const body = await readJsonBody(request, 4 * 1024);
  const days = validateBanDays(body.days);
  const until = days === null ? null : nowSeconds() + days * 86_400;
  await q.setBan(env, target.id, until, days === null);
  // A ban takes effect now: every authenticated route rejects a banned
  // account. Sessions are kept only so the lock screen can identify the
  // account and show the ban notice.
  const updated = await q.getAuthorizedUserById(env, target.id);
  return json({ success: true, user: updated ? publicUser(updated) : null });
}

/** POST /api/admin/users/:id/unban */
export async function postUnbanUser(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  // Unbanning is always safe, including for an account promoted while banned.
  const target = await loadManageableUser(env, request, params.id, { allowAdmin: true });
  await q.setBan(env, target.id, null, false);
  const updated = await q.getAuthorizedUserById(env, target.id);
  return json({ success: true, user: updated ? publicUser(updated) : null });
}

/** DELETE /api/admin/users/:id — sessions, list entries and the account. */
export async function deleteAdminUser(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const target = await loadManageableUser(env, request, params.id);
  await q.deleteUser(env, target.id);
  return json({ success: true, deleted: target.id });
}


// ---------------------------------------------------------------------------
// User levels （用户层级）: custom name + seal colour, assigned per account.
// The administrator level is built in (gold, real permissions); ordinary
// users have no level and no seal. Registration always starts ordinary.
// ---------------------------------------------------------------------------

/** GET /api/admin/levels */
export async function getAdminLevels(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAdmin(env, request);
  return json({ success: true, levels: await q.listLevels(env) });
}

/** POST /api/admin/levels { name, color } */
export async function postAdminLevel(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAdmin(env, request);
  const body = await readJsonBody(request, 4096);
  const name = validateLevelName(body.name);
  const color = validateLevelColor(body.color);
  const level = await q.insertLevel(env, name, color);
  if (!level) throw errors.internal('Could not create the level');
  return json({ success: true, level }, { status: 201 });
}

/** PATCH /api/admin/levels/:id { name, color } */
export async function patchAdminLevel(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = parseUserId(params.id);
  const existing = await q.getLevel(env, id);
  if (!existing) throw errors.notFound('Level not found');
  const body = await readJsonBody(request, 4096);
  const name = body.name !== undefined ? validateLevelName(body.name) : existing.name;
  const color = body.color !== undefined ? validateLevelColor(body.color) : existing.color;
  await q.updateLevel(env, id, name, color);
  return json({ success: true, level: await q.getLevel(env, id) });
}

/** DELETE /api/admin/levels/:id — members return to ordinary users. */
export async function deleteAdminLevel(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = parseUserId(params.id);
  if (!(await q.getLevel(env, id))) throw errors.notFound('Level not found');
  await q.deleteLevel(env, id);
  return json({ success: true, deleted: id });
}

/** PATCH /api/admin/users/:id/level { level: 'admin' | 'user' | levelId } */
export async function patchAdminUserLevel(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const { user: admin } = await requireAdmin(env, request);
  const id = parseUserId(params.id);
  if (id === admin.id) {
    throw errors.forbidden('不能修改自己的层级');
  }
  const target = await q.getAuthorizedUserById(env, id);
  if (!target) throw errors.notFound('User not found');
  if (target.role === 'admin' && !target.admin_granted) {
    // The setup-bound owner cannot be demoted. Authorized managers
    // (promoted by an administrator) can be demoted again.
    throw errors.forbidden('不能修改管理员的层级');
  }
  const body = await readJsonBody(request, 4096);
  let level: 'admin' | number | null;
  if (body.level === 'admin') {
    level = 'admin';
  } else if (body.level === 'user' || body.level === null) {
    level = null;
  } else if (Number.isInteger(body.level) && (body.level as number) > 0) {
    if (!(await q.getLevel(env, body.level as number))) {
      throw errors.unprocessable('Level does not exist');
    }
    level = body.level as number;
  } else {
    throw errors.unprocessable('Field "level" must be "admin", "user", or a level id');
  }
  await q.setUserLevel(env, id, level);
  const updated = await q.getAuthorizedUserById(env, id);
  return json({ success: true, user: updated ? publicUser(updated) : null });
}

/** GET /api/admin/share-links — still-valid temporary links. */
export async function getAdminShareLinks(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAdmin(env, request);
  await q.deleteExpiredShareLinks(env);
  return json({ success: true, links: await q.listShareLinks(env) });
}

/** DELETE /api/admin/share-links/:hash — revoke one link. */
export async function deleteAdminShareLink(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const hash = params.hash ?? '';
  if (!/^[0-9a-f]{64}$/.test(hash)) throw errors.notFound('Link not found');
  await q.deleteShareLink(env, hash);
  return json({ success: true, deleted: hash });
}

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

function parseTagId(raw: string | undefined): number {
  const id = Number.parseInt(raw ?? '', 10);
  if (!Number.isInteger(id) || id <= 0) throw errors.notFound('Tag not found');
  return id;
}

async function validateReadersBody(
  env: Env,
  body: Record<string, unknown>
): Promise<{ mode: string; userIds: number[]; levelIds: number[] }> {
  const mode = validateDefaultReadersMode(body.mode);
  let userIds = validateUserIds(body.user_ids ?? []);
  let levelIds = validateLevelIds(body.level_ids ?? []);
  if (mode === 'site') {
    userIds = [];
    levelIds = [];
  } else if (mode.startsWith('user_')) {
    levelIds = [];
    if ((await q.countExistingUsers(env, userIds)) !== userIds.length) {
      throw errors.unprocessable('user_ids contains an account that does not exist');
    }
  } else {
    userIds = [];
    if ((await q.countExistingLevels(env, levelIds)) !== levelIds.length) {
      throw errors.unprocessable('level_ids contains a level that does not exist');
    }
  }
  return { mode, userIds, levelIds };
}

export async function getAdminTags(ctx: AdminRouteCtx): Promise<Response> {
  await requireAdmin(ctx.env, ctx.request);
  return json({ success: true, tags: await q.listTags(ctx.env) });
}

export async function postAdminTag(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAdmin(env, request);
  const body = await readJsonBody(request, 4 * 1024);
  const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
  if (!name || [...name].length > 30) throw errors.unprocessable('Invalid tag name');
  const existing = (await q.listTags(env)).find((t) => t.name === name);
  if (existing) throw errors.conflict('已有同名标签');
  const id = await q.ensureTag(env, name);
  return json({ success: true, tag: await q.getTag(env, id) });
}

export async function patchAdminTag(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = parseTagId(params.id);
  const tag = await q.getTag(env, id);
  if (!tag) throw errors.notFound('Tag not found');
  if (tag.name === q.UNCATEGORIZED) throw errors.unprocessable('未分类不能修改');
  const body = await readJsonBody(request, 4 * 1024);
  const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
  if (!name || [...name].length > 30) throw errors.unprocessable('Invalid tag name');
  try {
    await q.renameTag(env, id, name);
  } catch {
    throw errors.conflict('已有同名标签');
  }
  return json({ success: true, tag: await q.getTag(env, id) });
}

export async function deleteAdminTag(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = parseTagId(params.id);
  const tag = await q.getTag(env, id);
  if (!tag) throw errors.notFound('Tag not found');
  if (tag.name === q.UNCATEGORIZED) throw errors.unprocessable('未分类不能删除');
  await q.deleteTag(env, id);
  return json({ success: true, deleted: id });
}

export async function getAdminTagReaders(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = parseTagId(params.id);
  const tag = await q.getTag(env, id);
  if (!tag) throw errors.notFound('Tag not found');
  return json({ success: true, tag, ...(await q.getTagReaders(env, id)) });
}

export async function patchAdminTagReaders(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  await requireAdmin(env, request);
  const id = parseTagId(params.id);
  if (!(await q.getTag(env, id))) throw errors.notFound('Tag not found');
  const body = await readJsonBody(request, 16 * 1024);
  const { mode, userIds, levelIds } = await validateReadersBody(env, body);
  await q.setTagReaders(env, id, mode, userIds, levelIds);
  return json({ success: true, mode, user_ids: userIds, level_ids: levelIds });
}

export async function getAdminNewTagReaders(ctx: AdminRouteCtx): Promise<Response> {
  await requireAdmin(ctx.env, ctx.request);
  return json({ success: true, ...(await q.getNewTagReaders(ctx.env)) });
}

export async function patchAdminNewTagReaders(ctx: AdminRouteCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAdmin(env, request);
  const body = await readJsonBody(request, 16 * 1024);
  const { mode, userIds, levelIds } = await validateReadersBody(env, body);
  await q.setNewTagReaders(env, mode, userIds, levelIds);
  return json({ success: true, mode, user_ids: userIds, level_ids: levelIds });
}

export const adminRoutes: Record<string, (ctx: AdminRouteCtx) => Promise<Response>> = {
  'GET /api/admin/articles': getAdminArticles,
  'GET /api/admin/articles/:id': getAdminArticle,
  'PATCH /api/admin/articles/:id': patchAdminArticle,
  'DELETE /api/admin/articles/:id': deleteAdminArticle,
  'GET /api/admin/default-readers': getDefaultReaders,
  'PATCH /api/admin/default-readers': patchDefaultReaders,
  'GET /api/admin/users': getAdminUsers,
  'POST /api/admin/users/:id/ban': postBanUser,
  'POST /api/admin/users/:id/unban': postUnbanUser,
  'DELETE /api/admin/users/:id': deleteAdminUser,
  'GET /api/admin/levels': getAdminLevels,
  'POST /api/admin/levels': postAdminLevel,
  'PATCH /api/admin/levels/:id': patchAdminLevel,
  'DELETE /api/admin/levels/:id': deleteAdminLevel,
  'PATCH /api/admin/users/:id/level': patchAdminUserLevel,
  'GET /api/admin/tags': getAdminTags,
  'POST /api/admin/tags': postAdminTag,
  'PATCH /api/admin/tags/:id': patchAdminTag,
  'DELETE /api/admin/tags/:id': deleteAdminTag,
  'GET /api/admin/tags/:id/readers': getAdminTagReaders,
  'PATCH /api/admin/tags/:id/readers': patchAdminTagReaders,
  'GET /api/admin/new-tag-readers': getAdminNewTagReaders,
  'PATCH /api/admin/new-tag-readers': patchAdminNewTagReaders,
  'GET /api/admin/share-links': getAdminShareLinks,
  'DELETE /api/admin/share-links/:hash': deleteAdminShareLink,
};
