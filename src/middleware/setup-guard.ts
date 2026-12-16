/**
 * Guards for the one-time initialization wizard.
 *
 * A setup session is a D1 record tied to an HttpOnly cookie and exists only
 * while the status is UNINITIALIZED / INITIALIZING. All setup sessions are wiped
 * the moment initialization completes — clearing cookies cannot reopen the wizard.
 */

import type { Env } from '../types';
import { errors, setupSessionTtl } from '../utils/response';
import { randomToken, sha256Hex } from '../utils/crypto';
import { nowSeconds } from '../utils/time';
import { buildDeleteCookie, buildSessionCookie, readCookie } from '../services/session';
import { assertNotInitialized, getStatus } from '../services/config';
import { LIMITS, clientKey, enforce } from './rate-limit';
import * as q from '../database/queries';

export const SETUP_COOKIE = '__Host-tsutae_setup';
export const SETUP_STAGES = ['unlocked', 'oauth', 'totp_generated', 'totp_verified'] as const;
export type SetupStage = (typeof SETUP_STAGES)[number];

export interface SetupSession {
  id: string;
  stage: SetupStage;
  expires_at: number;
}

export function stageAtLeast(stage: SetupStage, wanted: SetupStage): boolean {
  return SETUP_STAGES.indexOf(stage) >= SETUP_STAGES.indexOf(wanted);
}

export async function createSetupSession(
  env: Env,
  stage: SetupStage = 'unlocked'
): Promise<{ token: string; cookie: string }> {
  // One live wizard session at a time: a fresh unlock invalidates every
  // earlier one, so a second visitor cannot run the wizard in parallel
  // and hijack a half-finished initialization.
  await q.deleteAllSetupSessions(env);
  const token = randomToken(32);
  const ttl = setupSessionTtl(env);
  await q.upsertSetupSession(env, { id: await sha256Hex(token), stage, expires_at: nowSeconds() + ttl });
  return { token, cookie: buildSessionCookie(SETUP_COOKIE, token, ttl) };
}

async function findSetupSession(env: Env, request: Request): Promise<SetupSession | null> {
  const token = readCookie(request, SETUP_COOKIE);
  if (!token || token.length < 32) return null;
  const row = await q.getSetupSession(env, await sha256Hex(token));
  if (!row) return null;
  if (row.expires_at <= nowSeconds()) {
    await q.deleteSetupSession(env, row.id);
    return null;
  }
  const stage = (SETUP_STAGES as readonly string[]).includes(row.stage)
    ? (row.stage as SetupStage)
    : 'unlocked';
  return { id: row.id, stage, expires_at: row.expires_at };
}

/** Not-initialized check + rate limit + live setup session. */
export async function requireSetupSession(env: Env, request: Request): Promise<SetupSession> {
  await assertNotInitialized(env);
  const perIp = LIMITS.setupPerIp(env);
  const res = await enforce(env, `setup:ip:${clientKey(request)}`, perIp.limit, perIp.window);
  if (!res.allowed) {
    throw errors.tooManyRequests(`Setup rate limit reached. Retry in ${res.retryAfter}s.`);
  }
  const session = await findSetupSession(env, request);
  if (!session) {
    throw errors.unauthorized('Initialization session is missing or expired. Restart the wizard.');
  }
  return session;
}

/** Status only (no session needed) — used by GET /api/setup/status. */
export async function readSetupSessionOptional(env: Env, request: Request): Promise<SetupSession | null> {
  const status = await getStatus(env);
  if (status === 'INITIALIZED') return null;
  return findSetupSession(env, request);
}

export async function advanceStage(env: Env, id: string, stage: SetupStage): Promise<void> {
  await q.touchSetupSession(env, id, stage, nowSeconds() + setupSessionTtl(env));
}

export async function destroyAllSetupSessions(env: Env): Promise<void> {
  await q.deleteAllSetupSessions(env);
}

export function deleteSetupCookie(): string {
  return buildDeleteCookie(SETUP_COOKIE);
}

/**
 * @deprecated Kept only to document the hazard: comma-joined Set-Cookie values
 * are invalid HTTP. Emit one header per cookie via `json(..., { cookies })` or
 * `redirect(..., { cookies })` instead.
 */
export function mergeCookies(cookies: string[]): never {
  void cookies;
  throw new Error('mergeCookies is unsafe and unused: pass cookies: string[] instead');
}
