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
import { requireAuth } from '../middleware/auth';
import { CONFIG_KEYS, getStatus } from '../services/config';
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

  const deny = (message: string): Response =>
    redirect(`/#/login-denied?reason=${encodeURIComponent(message)}`, 302, {
      cookies: [clearOAuthCookie()],
    });

  const gitHubError = url.searchParams.get('error');
  if (gitHubError) return deny(`GitHub reported: ${gitHubError}`);

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) return deny('Missing code or state parameter');

  let purpose: 'login' | 'setup';
  let setupRef: string | null;
  try {
    const consumed = await consumeState(env, request, state);
    purpose = consumed.purpose;
    setupRef = consumed.setupRef;
  } catch (error) {
    const message =
      error instanceof ApiError ? error.message : 'Could not validate the OAuth state';
    return deny(message);
  }

  let profile;
  try {
    profile = await fetchGithubProfile(await exchangeCode(env, request, code));
  } catch (error) {
    const message = error instanceof ApiError ? error.message : 'GitHub OAuth exchange failed';
    return deny(message);
  }

  const status = await getStatus(env);

  // ---------------- initialization binding (STEP 01) ----------------
  if (purpose === 'setup') {
    if (status === 'INITIALIZED') return deny('Initialization is already complete.');
    if (!setupRef) return deny('Initialization session reference is missing.');

    const setupRow = await q.getSetupSession(env, setupRef);
    if (!setupRow || setupRow.expires_at <= nowSeconds()) {
      return deny('Initialization session expired. Restart the wizard.');
    }

    const existing = await q.getAnyAuthorizedUser(env);
    if (existing) {
      if (existing.github_id !== profile.github_id) {
        return deny('A different GitHub account is already bound to this deployment.');
      }
    } else {
      const inserted = await q.insertSoleAuthorizedUser(env, {
        github_id: profile.github_id,
        username: profile.username,
        avatar_url: profile.avatar_url,
      });
      if (!inserted) return deny('Could not bind the GitHub account.');
      await q.configSet(env, CONFIG_KEYS.setupGithubId, profile.github_id);
    }
    await q.touchSetupSession(env, setupRef, 'oauth', setupRow.expires_at);

    // Return to the wizard; the reading UI stays locked until INITIALIZED.
    return redirect('/#/setup?step=2&bound=1', 302, { cookies: [clearOAuthCookie()] });
  }

  // ---------------- normal login ----------------
  if (status !== 'INITIALIZED') return redirect('/#/setup');

  const allowed = await q.getAuthorizedUserByGithubId(env, profile.github_id);
  if (!allowed) {
    // Numeric id whitelist — a renamed or different account is refused outright.
    return deny(`GitHub account @${profile.username} is not the authorized owner.`);
  }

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

/** POST /api/logout */
export async function postLogout(ctx: RouteCtx): Promise<Response> {
  await requireAuth(ctx.env, ctx.request);
  await destroySession(ctx.env, ctx.request);
  return json({ success: true, message: 'Signed out.' }, { cookies: [logoutCookieHeader()] });
}

/** POST /api/logout-all — revoke every session on every device. */
export async function postLogoutAll(ctx: RouteCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAuth(env, request);
  const removed = await destroyAllSessions(env);
  await destroyAllSetupSessions(env);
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
      github_id: found.user.github_id,
      avatar_url: found.user.avatar_url,
      bound_at: found.user.created_at,
    },
    session: { expires_at: found.session.expires_at },
  });
}

/**
 * GET /api/avatar — the bound GitHub picture, served from this origin.
 *
 * The loading screen is built around it, so it cannot depend on a third
 * party being reachable from wherever the reader happens to be. Signed-in
 * only, and only ever the avatar host GitHub itself gave us.
 */
export async function getAvatar(ctx: RouteCtx): Promise<Response> {
  const { user } = await requireAuth(ctx.env, ctx.request);
  if (!user.avatar_url) throw errors.notFound('No avatar');
  let upstream: URL;
  try {
    upstream = new URL(user.avatar_url);
  } catch {
    throw errors.notFound('No avatar');
  }
  if (upstream.protocol !== 'https:' || upstream.hostname !== 'avatars.githubusercontent.com') {
    throw errors.notFound('No avatar');
  }
  upstream.searchParams.set('s', '160');
  const image = await fetch(upstream.toString(), { headers: { Accept: 'image/*' } });
  if (!image.ok || !image.body) throw errors.notFound('No avatar');
  return new Response(image.body, {
    headers: {
      'Content-Type': image.headers.get('Content-Type') ?? 'image/png',
      'Cache-Control': 'private, max-age=86400',
    },
  });
}

export const authRoutes: Record<string, (ctx: RouteCtx) => Promise<Response>> = {
  'GET /api/bootstrap': getBootstrapRoute,
  'GET /auth/github/start': getLoginStart,
  'GET /auth/github/callback': getLoginCallback,
  'POST /api/logout': postLogout,
  'POST /api/logout-all': postLogoutAll,
  'GET /api/me': getMe,
  'GET /api/avatar': getAvatar,
};
