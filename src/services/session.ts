/**
 * Server side sessions for GitHub OAuth logins.
 *
 * The browser cookie holds a random 256 bit token; D1 stores ONLY
 * hex(sha256(token)) as the primary key. A stolen database dump therefore yields
 * no usable cookie, and the GitHub access token is never reused as a site
 * session (spec 6).
 */

import type { AuthorizedUser, Env, SessionRow } from '../types';
import { randomToken, sha256Hex } from '../utils/crypto';
import { errors, sessionTtl } from '../utils/response';
import { nowSeconds } from '../utils/time';
import * as q from '../database/queries';

export const SESSION_COOKIE = 'infotoday_session';

/** HttpOnly + Secure + SameSite=Lax + Path=/ exactly as required. */
export function buildSessionCookie(name: string, value: string, maxAge: number): string {
  return [
    `${name}=${value}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
  ].join('; ');
}

export function buildDeleteCookie(name: string): string {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  for (const chunk of header.split(';')) {
    const idx = chunk.indexOf('=');
    if (idx < 0) continue;
    if (chunk.slice(0, idx).trim() === name) return decodeURIComponent(chunk.slice(idx + 1).trim());
  }
  return null;
}

export async function createSession(
  env: Env,
  userId: number
): Promise<{ token: string; maxAge: number }> {
  const token = randomToken(32);
  const ttl = sessionTtl(env);
  await q.insertSession(env, {
    id: await sha256Hex(token),
    user_id: userId,
    expires_at: nowSeconds() + ttl,
  });
  await q.deleteExpiredSessions(env);
  return { token, maxAge: ttl };
}

export async function loadSession(env: Env, request: Request): Promise<SessionRow | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token || token.length < 32) return null;
  const row = await q.getSession(env, await sha256Hex(token));
  if (!row) return null;
  if (row.expires_at <= nowSeconds()) {
    await q.deleteSession(env, row.id);
    return null;
  }
  return row;
}

export async function destroySession(env: Env, request: Request): Promise<boolean> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return false;
  await q.deleteSession(env, await sha256Hex(token));
  return true;
}

export async function destroyAllSessions(env: Env): Promise<number> {
  return q.deleteAllSessions(env);
}

/** Resolve the current login or throw 401. */
export async function requireSession(
  env: Env,
  request: Request
): Promise<{ session: SessionRow; user: AuthorizedUser }> {
  const session = await loadSession(env, request);
  if (!session) throw errors.unauthorized('Login required');
  const user = await q.getAuthorizedUserById(env, session.user_id);
  if (!user) {
    await q.deleteSession(env, session.id);
    throw errors.unauthorized('Session is no longer valid');
  }
  return { session, user };
}

export async function optionalSession(
  env: Env,
  request: Request
): Promise<{ session: SessionRow; user: AuthorizedUser } | null> {
  const session = await loadSession(env, request);
  if (!session) return null;
  const user = await q.getAuthorizedUserById(env, session.user_id);
  return user ? { session, user } : null;
}

export function sessionCookieHeader(token: string, maxAge: number): string {
  return buildSessionCookie(SESSION_COOKIE, token, maxAge);
}

export function logoutCookieHeader(): string {
  return buildDeleteCookie(SESSION_COOKIE);
}
