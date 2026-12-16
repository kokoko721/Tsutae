/**
 * Rate limiting.
 *
 * Primary implementation: an atomic D1 fixed-window counter — works on every
 * plan and across isolates. When the optional native Cloudflare `ratelimits`
 * binding is configured in wrangler.jsonc, it is consulted as an extra layer.
 */

import type { Env } from '../types';
import { errors, intFromEnv } from '../utils/response';
import { nowSeconds } from '../utils/time';
import * as q from '../database/queries';

export interface LimitResult {
  allowed: boolean;
  remaining: number;
  retryAfter: number;
}

export function clientKey(request: Request): string {
  return request.headers.get('CF-Connecting-IP') ?? 'unknown-ip';
}

/** Consume one unit of budget. */
export async function enforce(env: Env, bucket: string, limit: number, windowSeconds: number): Promise<LimitResult> {
  try {
    const row = await q.bumpRateBucket(env, bucket, windowSeconds);
    if (!row) return { allowed: true, remaining: limit, retryAfter: 0 };
    const allowed = row.count <= limit;
    const retryAfter = Math.max(1, row.window_started_at + row.window_seconds - nowSeconds());
    return {
      allowed,
      remaining: Math.max(0, limit - row.count),
      retryAfter: allowed ? 0 : retryAfter,
    };
  } catch {
    // Fail closed on authentication / upload endpoints.
    return { allowed: false, remaining: 0, retryAfter: windowSeconds };
  }
}

/** Check without consuming budget. */
export async function peek(
  env: Env,
  bucket: string,
  limit: number
): Promise<{ blocked: boolean; retryAfter: number }> {
  const row = await q.peekRateBucket(env, bucket);
  if (!row) return { blocked: false, retryAfter: 0 };
  const endsAt = row.window_started_at + row.window_seconds;
  if (nowSeconds() >= endsAt) return { blocked: false, retryAfter: 0 };
  return { blocked: row.count >= limit, retryAfter: Math.max(1, endsAt - nowSeconds()) };
}

export async function limitOrThrow(
  env: Env,
  bucket: string,
  limit: number,
  windowSeconds: number,
  message?: string
): Promise<void> {
  const res = await enforce(env, bucket, limit, windowSeconds);
  if (!res.allowed) {
    throw errors.tooManyRequests(message ?? `Too many requests. Retry in ${res.retryAfter}s.`);
  }
}

export async function resetBucket(env: Env, bucket: string): Promise<void> {
  await q.resetRateBucket(env, bucket);
}

/** Optional native Cloudflare Rate Limiting binding. */
export async function nativeLimit(env: Env, key: string): Promise<boolean> {
  const binding = env.UPLOAD_RATE_LIMITER;
  if (!binding || typeof binding.limit !== 'function') return true;
  try {
    const res = await binding.limit({ key });
    return res.success;
  } catch {
    return true; // binding unavailable; the D1 limiter already protects the route
  }
}

export const LIMITS = {
  uploadPerIp: (env: Env) => ({
    limit: intFromEnv(env.UPLOAD_RATE_LIMIT, 12, { min: 1, max: 120 }),
    window: 60,
  }),
  uploadGlobal: () => ({ limit: 20, window: 60 }),
  loginPerIp: (env: Env) => ({
    limit: intFromEnv(env.LOGIN_RATE_LIMIT, 10, { min: 1, max: 60 }),
    window: 60,
  }),
  setupPerIp: (env: Env) => ({
    limit: intFromEnv(env.SETUP_RATE_LIMIT, 20, { min: 1, max: 60 }),
    window: 60,
  }),
  /** Invalid-code attempts against the upload API, per IP. */
  totpFailures: () => ({ limit: 10, window: 300 }),
  /** Invalid-code attempts site-wide: caps distributed guessing of the
   *  6-digit code. Trade-off: sustained attack also pauses publishing
   *  until the window ends; the publisher retries next round. */
  totpFailuresGlobal: () => ({ limit: 25, window: 600 }),
  /** Invalid-code attempts inside the wizard. */
  setupTotpFailures: () => ({ limit: 10, window: 600 }),
};
