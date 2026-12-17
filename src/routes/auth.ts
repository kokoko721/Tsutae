/**
 * Daily GitHub OAuth login + logout (spec 6) and the public bootstrap endpoint.
 *
 * The same callback also finishes the wizard's GitHub step: the purpose is read
 * from the server-side one-shot state record, never from a client supplied flag.
 */

import type { Env } from '../types';
import { ApiError, errors, json, redirect } from '../utils/response';
import { nowSeconds } from '../utils/time';
import {
  clearOAuthCookie,
  consumeState,
  exchangeCode,
  fetchGithubProfile,
  startOAuth,
} from '../services/github-oauth';
import {
  createSession,
  destroyAllSessions,
  destroySession,
  logoutCookieHeader,
  optionalSession,
  sessionCookieHeader,
} from '../services/session';
import { getBootstrap } from '../services/bootstrap';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { CONFIG_KEYS, getAllowRegistration, getStatus } from '../services/config';
import { readJsonBody, validateLanguage, validateNickname, validateTheme, validateTimezone } from '../utils/validation';
import * as q from '../database/queries';
import { deleteSetupCookie, destroyAllSetupSessions } from '../middleware/setup-guard';
import { LIMITS, clientKey, enforce } from '../middleware/rate-limit';

export interface RouteCtx {
  env: Env;
  request: Request;
  url: URL;
  params: Record<string, string>;
}

/** GET /api/bootstrap — the only pre-login data the front end needs. */
export async function getBootstrapRoute(ctx: RouteCtx): Promise<Response> {
  return json(await getBootstrap(ctx.env, ctx.request));
}

/** GET /auth/github/start */
export async function getLoginStart(ctx: RouteCtx): Promise<Response> {
  const { env, request } = ctx;
  const status = await getStatus(env);
  if (status !== 'INITIALIZED') {
    // Nobody can log in before initialization defines the one allowed account.
    return redirect('/#/setup');
  }
  const perIp = LIMITS.loginPerIp(env);
  const res = await enforce(env, `login:ip:${clientKey(request)}`, perIp.limit, perIp.window);
  if (!res.allowed) {
    throw errors.tooManyRequests(`Too many login attempts. Retry in ${res.retryAfter}s.`);
  }
  const { url, cookies } = await startOAuth(env, request, 'login');
  return redirect(url, 302, { cookies });
}

/** GET /auth/github/callback */
export async function getLoginCallback(ctx: RouteCtx): Promise<Response> {
  const { env, request, url } = ctx;

  // Fixed codes only: the lock screen maps them to its own wording, so a
  // crafted link cannot put arbitrary text on the sign-in page.
  const deny = (code: string): Response =>
    redirect(`/#/login-denied?reason=${encodeURIComponent(code)}`, 302, {
      cookies: [clearOAuthCookie()],
    });

  const gitHubError = url.searchParams.get('error');
  if (gitHubError) return deny('github_error');

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) return deny('missing_params');

  let purpose: 'login' | 'setup';
  let setupRef: string | null;
  try {
    const consumed = await consumeState(env, request, state);
    purpose = consumed.purpose;
    setupRef = consumed.setupRef;
  } catch {
    return deny('invalid_state');
  }

  let profile;
  try {
    profile = await fetchGithubProfile(await exchangeCode(env, request, code));
  } catch {
    return deny('exchange_failed');
  }

  const status = await getStatus(env);

  // ---------------- initialization binding (STEP 01) ----------------
  if (purpose === 'setup') {
    if (status === 'INITIALIZED') return deny('already_initialized');
    if (!setupRef) return deny('setup_expired');

    const setupRow = await q.getSetupSession(env, setupRef);
    if (!setupRow || setupRow.expires_at <= nowSeconds()) {
      return deny('setup_expired');
    }

    const existing = await q.getAnyAuthorizedUser(env);
    if (existing) {
      if (existing.github_id !== profile.github_id) {
        return deny('already_bound');
      }
    } else {
      const inserted = await q.insertSoleAuthorizedUser(env, {
        github_id: profile.github_id,
        username: profile.username,
        avatar_url: profile.avatar_url,
      });
      if (!inserted) return deny('bind_failed');
      await q.configSet(env, CONFIG_KEYS.setupGithubId, profile.github_id);
    }
    await q.touchSetupSession(env, setupRef, 'oauth', setupRow.expires_at);

    // Return to the wizard; the reading UI stays locked until INITIALIZED.
    return redirect('/#/setup?step=2&bound=1', 302, { cookies: [clearOAuthCookie()] });
  }

  // ---------------- normal login ----------------
  if (status !== 'INITIALIZED') return redirect('/#/setup');

  let allowed = await q.getAuthorizedUserByGithubId(env, profile.github_id);
  if (!allowed) {
    // Open registration: signing in with GitHub creates the account.
    // With registration closed, only existing accounts may sign in.
    if (!(await getAllowRegistration(env))) {
      return deny('not_registered');
    }
    allowed = await q.insertRegisteredUser(env, {
      github_id: profile.github_id,
      username: profile.username,
      avatar_url: profile.avatar_url,
    });
    if (!allowed) return deny('register_failed');
  }
  // A banned account still gets a session so the front end can show the
  // lock screen with the ban notice; no authenticated route accepts it.

  // Username / avatar may change on GitHub; identity stays the numeric id.
  await q.refreshAuthorizedUser(env, allowed.id, {
    username: profile.username,
    avatar_url: profile.avatar_url,
  });

  const { token, maxAge } = await createSession(env, allowed.id);
  await q.configSet(env, 'last_login_at', String(nowSeconds()));

  return redirect('/#/', 302, {
    cookies: [sessionCookieHeader(token, maxAge), clearOAuthCookie(), deleteSetupCookie()],
  });
}

/** POST /api/logout — idempotent and unauthenticated on purpose: a banned
 *  account on the lock screen must still be able to sign out. */
export async function postLogout(ctx: RouteCtx): Promise<Response> {
  await destroySession(ctx.env, ctx.request);
  return json({ success: true, message: 'Signed out.' }, { cookies: [logoutCookieHeader()] });
}

/** POST /api/logout-all — revoke sessions on every device. An ordinary
 *  account revokes its own; the administrator revokes everyone's. */
export async function postLogoutAll(ctx: RouteCtx): Promise<Response> {
  const { env, request } = ctx;
  const { user } = await requireAuth(env, request);
  let removed: number;
  if (user.role === 'admin') {
    removed = await destroyAllSessions(env);
    await destroyAllSetupSessions(env);
  } else {
    removed = await q.deleteSessionsForUser(env, user.id);
  }
  return json(
    { success: true, message: 'All sessions revoked.', revoked: removed },
    { cookies: [logoutCookieHeader(), deleteSetupCookie()] }
  );
}

/** GET /api/me */
export async function getMe(ctx: RouteCtx): Promise<Response> {
  const found = await optionalSession(ctx.env, ctx.request);
  if (!found) throw errors.unauthorized('Login required');
  return json({
    success: true,
    user: {
      username: found.user.username,
      nickname: found.user.nickname,
      role: found.user.role,
      level:
        found.user.role === 'admin'
          ? { id: null, name: found.user.admin_granted ? '授权管理' : '管理员', color: 'gold' }
          : found.user.level_id
            ? { id: found.user.level_id, name: found.user.level_name, color: found.user.level_color }
            : null,
      github_id: found.user.github_id,
      avatar_url: found.user.avatar_url,
      pref_theme: found.user.pref_theme,
      pref_timezone: found.user.pref_timezone,
      pref_language: found.user.pref_language,
      bound_at: found.user.created_at,
    },
    session: { expires_at: found.session.expires_at },
  });
}

/** PATCH /api/me — the signed-in account's own profile: nickname and/or
 *  own theme/timezone overrides (null follows the site setting). */
export async function patchMe(ctx: RouteCtx): Promise<Response> {
  const { env, request } = ctx;
  const { user } = await requireAuth(env, request);
  const body = await readJsonBody(request, 4 * 1024);
  // Validate everything before writing anything.
  const nickname = body.nickname !== undefined ? validateNickname(body.nickname) : user.nickname;
  const theme =
    body.theme === undefined ? user.pref_theme : body.theme === null ? null : validateTheme(body.theme);
  const timezone =
    body.timezone === undefined
      ? user.pref_timezone
      : body.timezone === null
        ? null
        : validateTimezone(body.timezone);
  const language =
    body.language === undefined
      ? user.pref_language
      : body.language === null
        ? null
        : validateLanguage(body.language);
  if (body.nickname !== undefined) await q.updateNickname(env, user.id, nickname as string);
  if (body.theme !== undefined || body.timezone !== undefined || body.language !== undefined) {
    await q.updateUserPreferences(env, user.id, {
      ...(body.theme !== undefined ? { theme } : {}),
      ...(body.timezone !== undefined ? { timezone } : {}),
      ...(body.language !== undefined ? { language } : {}),
    });
  }
  return json({
    success: true,
    user: {
      username: user.username,
      nickname,
      role: user.role,
      level:
      user.role === 'admin'
        ? { id: null, name: user.admin_granted ? '授权管理' : '管理员', color: 'gold' }
        : user.level_id
        ? { id: user.level_id, name: user.level_name, color: user.level_color }
        : null,
      github_id: user.github_id,
      avatar_url: user.avatar_url,
      pref_theme: theme,
      pref_timezone: timezone,
      pref_language: language,
    },
  });
}

/** GET /api/me/comments?offset= — own comments （评论足迹）, newest first. */
export async function getMyComments(ctx: RouteCtx): Promise<Response> {
  const { user } = await requireAuth(ctx.env, ctx.request);
  const raw = Number(ctx.url.searchParams.get('offset') ?? 0);
  const offset = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 100000) : 0;
  const rows = await q.listOwnComments(ctx.env, user.id, 21, offset);
  const hasMore = rows.length > 20;
  return json({
    success: true,
    comments: rows.slice(0, 20),
    has_more: hasMore,
    next_offset: offset + Math.min(rows.length, 20),
  });
}

/**
 * GET /api/avatar — the bound GitHub picture, served from this origin.
 *
 * The loading screen is built around it, so it cannot depend on a third
 * party being reachable from wherever the reader happens to be. Signed-in
 * only, and only ever the avatar host GitHub itself gave us.
 */
async function proxyAvatar(avatarUrl: string | null, cacheControl: string): Promise<Response> {
  if (!avatarUrl) throw errors.notFound('No avatar');
  let upstream: URL;
  try {
    upstream = new URL(avatarUrl);
  } catch {
    throw errors.notFound('No avatar');
  }
  if (upstream.protocol !== 'https:' || upstream.hostname !== 'avatars.githubusercontent.com') {
    throw errors.notFound('No avatar');
  }
  upstream.searchParams.set('s', '160');
  let image: Response;
  try {
    image = await fetch(upstream.toString(), {
      headers: { Accept: 'image/*' },
      redirect: 'manual',
    });
  } catch {
    throw errors.notFound('No avatar');
  }
  const contentType = (image.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (!image.ok || !image.body || !/^image\/(png|jpeg|webp|gif)$/.test(contentType)) {
    throw errors.notFound('No avatar');
  }
  return new Response(image.body, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
}

export async function getAvatar(ctx: RouteCtx): Promise<Response> {
  const { user } = await requireAuth(ctx.env, ctx.request);
  // Same URL for every account: never let one account's picture be
  // served from cache to the next account on this browser.
  return proxyAvatar(user.avatar_url, 'private, no-cache');
}

/** GET /api/me/tags — tags open to me, with my display choices. */
export async function getMyTags(ctx: RouteCtx): Promise<Response> {
  const { user } = await requireAuth(ctx.env, ctx.request);
  const tags = await q.listViewerTags(ctx.env, {
    userId: user.id,
    isAdmin: user.role === 'admin',
  });
  return json({ success: true, tags });
}

/** PATCH /api/me/tags/:id — show or hide one tag in my content display. */
export async function patchMyTag(ctx: RouteCtx): Promise<Response> {
  const { env, request, params } = ctx;
  const { user } = await requireAuth(env, request);
  const id = Number.parseInt(params.id ?? '', 10);
  if (!Number.isInteger(id) || id <= 0 || !(await q.getTag(env, id))) {
    throw errors.notFound('Tag not found');
  }
  const body = await readJsonBody(request, 4 * 1024);
  if (typeof body.visible !== 'boolean') {
    throw errors.unprocessable('visible must be a boolean');
  }
  await q.setTagPref(env, user.id, id, body.visible);
  return json({ success: true, id, visible: body.visible });
}

export const authRoutes: Record<string, (ctx: RouteCtx) => Promise<Response>> = {
  'GET /api/bootstrap': getBootstrapRoute,
  'GET /auth/github/start': getLoginStart,
  'GET /auth/github/callback': getLoginCallback,
  'POST /api/logout': postLogout,
  'POST /api/logout-all': postLogoutAll,
  'GET /api/me': getMe,
  'PATCH /api/me': patchMe,
  'GET /api/me/comments': getMyComments,
  'GET /api/me/tags': getMyTags,
  'PATCH /api/me/tags/:id': patchMyTag,
  'GET /api/avatar': getAvatar,
};
