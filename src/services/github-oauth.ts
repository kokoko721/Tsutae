/**
 * GitHub OAuth authorization-code flow, single whitelisted account.
 *
 * One public callback URL serves both daily login and the initialization
 * binding; the purpose is remembered server side in the one-shot state row, so
 * nothing security-relevant is taken from the query string.
 *
 *  - `state` = 256 bit CSPRNG value, stored only as SHA-256, 10 min TTL, single use;
 *  - state is additionally bound to the browser by a cookie (CSRF protection);
 *  - identity = GitHub NUMERIC id (usernames are renameable, never trusted);
 *  - the access token is used once for /user and then dropped.
 */

import type { Env, GithubProfile } from '../types';
import { randomToken, sha256Hex } from '../utils/crypto';
import { errors } from '../utils/response';
import { nowSeconds } from '../utils/time';
import { buildSessionCookie, readCookie } from './session';
import * as q from '../database/queries';

const AUTHORIZE_ENDPOINT = 'https://github.com/login/oauth/authorize';
const TOKEN_ENDPOINT = 'https://github.com/login/oauth/access_token';
const USER_ENDPOINT = 'https://api.github.com/user';

export const OAUTH_CALLBACK_PATH = '/auth/github/callback';
export const OAUTH_STATE_COOKIE = '__Host-tsutae_oauth_state';
export const STATE_TTL_SECONDS = 10 * 60;

export type OAuthPurpose = 'login' | 'setup';

export function githubClientId(env: Env): string {
  const id = (env.GITHUB_OAUTH_CLIENT_ID ?? '').trim();
  if (!id || id.startsWith('REPLACE_WITH')) {
    throw errors.forbidden(
      'GitHub OAuth is not configured. Set GITHUB_OAUTH_CLIENT_ID and the GITHUB_OAUTH_CLIENT_SECRET.'
    );
  }
  return id;
}

export function baseUrl(env: Env, request: Request): string {
  const configured = (env.APP_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return new URL(request.url).origin;
}

export function redirectUri(env: Env, request: Request): string {
  return `${baseUrl(env, request)}${OAUTH_CALLBACK_PATH}`;
}

export async function startOAuth(
  env: Env,
  request: Request,
  purpose: OAuthPurpose,
  setupRef: string | null = null
): Promise<{ url: string; cookies: string[] }> {
  const state = randomToken(32);
  await q.insertOAuthState(env, {
    id: await sha256Hex(state),
    purpose,
    setup_ref: setupRef,
    expires_at: nowSeconds() + STATE_TTL_SECONDS,
  });
  await q.pruneOAuthStates(env);

  const scope = (env.GITHUB_OAUTH_SCOPE ?? 'read:user').trim();
  const params = new URLSearchParams({
    client_id: githubClientId(env),
    redirect_uri: redirectUri(env, request),
    state,
    prompt: 'consent',
  });
  if (scope.length > 0) params.set('scope', scope);

  return {
    url: `${AUTHORIZE_ENDPOINT}?${params.toString()}`,
    cookies: [buildSessionCookie(OAUTH_STATE_COOKIE, state, STATE_TTL_SECONDS)],
  };
}

export interface ConsumedState {
  purpose: OAuthPurpose;
  setupRef: string | null;
}

export async function consumeState(env: Env, request: Request, state: string): Promise<ConsumedState> {
  if (!state || state.length < 16) {
    throw errors.unauthorized('Missing or malformed OAuth state parameter');
  }
  const cookieState = readCookie(request, OAUTH_STATE_COOKIE);
  if (!cookieState || cookieState !== state) {
    throw errors.unauthorized('OAuth state does not match this browser (possible CSRF)');
  }

  const hash = await sha256Hex(state);
  const row = await q.peekOAuthState(env, hash);
  if (!row) throw errors.unauthorized('Unknown OAuth state');
  // The conditional DELETE is the atomic single-use claim.
  if (!(await q.consumeOAuthState(env, hash))) {
    throw errors.unauthorized('OAuth state has expired or was already used');
  }
  return {
    purpose: row.purpose === 'setup' ? 'setup' : 'login',
    setupRef: row.setup_ref ?? null,
  };
}

export async function exchangeCode(env: Env, request: Request, code: string): Promise<string> {
  const body = new URLSearchParams({
    client_id: githubClientId(env),
    client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
    code,
    redirect_uri: redirectUri(env, request),
  });
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  if (!res.ok) throw errors.unauthorized(`GitHub token exchange failed (HTTP ${res.status})`);
  const payload = (await res.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (payload.error || !payload.access_token) {
    throw errors.unauthorized(payload.error_description ?? 'GitHub OAuth token exchange failed');
  }
  return payload.access_token;
}

export async function fetchGithubProfile(accessToken: string): Promise<GithubProfile> {
  const res = await fetch(USER_ENDPOINT, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Tsutae-Worker',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!res.ok) throw errors.unauthorized(`GitHub profile lookup failed (HTTP ${res.status})`);
  const user = (await res.json()) as { id?: number; login?: string; avatar_url?: string };
  if (typeof user.id !== 'number' || typeof user.login !== 'string') {
    throw errors.unauthorized('Unexpected GitHub profile payload');
  }
  return {
    github_id: String(user.id),
    username: user.login,
    avatar_url: typeof user.avatar_url === 'string' ? user.avatar_url : null,
  };
}

export function clearOAuthCookie(): string {
  return buildSessionCookie(OAUTH_STATE_COOKIE, '', 0);
}
