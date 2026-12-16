/**
 * Authentication middlewares.
 *
 *  - requireAuth : session based (GitHub OAuth) — protects account/settings APIs.
 *  - requireAuthOrPublicAccess : reading APIs; anonymous when the blog is public.
 *  - upload checks: RFC 6238 TOTP based — protects the publishing API.
 *
 * The two mechanisms are deliberately independent (spec: 上传认证与网页登录认证
 * 相互独立).
 *
 * Upload authentication is split in two on purpose:
 *    gateUploadRequest()  -> transport rules + rate limits (cheap, no state)
 *    authenticateTotp()   -> verifies the code AND atomically claims its step
 * The claim runs after the payload has validated, so a malformed request cannot
 * burn one of the publisher's 30-second windows.
 */

import type { AuthorizedUser, Env, SessionRow } from '../types';
import { errors, maxUploadBytes } from '../utils/response';
import { assertNoAuthInQuery, parseTotpCode } from '../utils/validation';
import { claimStep, currentStep, loadSecret, verifyCode } from '../services/totp';
import { bannedSession, optionalSession, requireSession } from '../services/session';
import { getPublicAccess, getStatus } from '../services/config';
import { LIMITS, clientKey, enforce, nativeLimit, peek } from './rate-limit';

export interface AuthedContext {
  user: AuthorizedUser;
  session: SessionRow;
}

export async function requireAuth(env: Env, request: Request): Promise<AuthedContext> {
  return requireSession(env, request);
}

/** Site settings and management belong to the administrator alone — with
 *  registration open, a regular account must never reach them. */
export async function requireAdmin(env: Env, request: Request): Promise<AuthedContext> {
  const ctx = await requireSession(env, request);
  if (ctx.user.role !== 'admin') throw errors.forbidden('Administrator only');
  return ctx;
}

/**
 * Reading gate: a signed-in account always passes; an anonymous visitor
 * passes only while the administrator has enabled public access
 * (「访问无需登录」 in settings). Returns null for an anonymous reader.
 */
export async function requireAuthOrPublicAccess(
  env: Env,
  request: Request
): Promise<AuthedContext | null> {
  const session = await optionalSession(env, request);
  if (session) return session;
  // A banned account holding its session sees the lock screen, not the
  // reader — even while public access is on. (Signing out makes them a
  // plain guest; public articles are public either way.)
  if (await bannedSession(env, request)) {
    throw errors.forbidden('This account has been banned.');
  }
  if (await getPublicAccess(env)) return null;
  throw errors.unauthorized('Login required');
}

/** The black/white-list identity of a reading request. */
export function viewerOf(
  ctx: AuthedContext | null
): { userId: number | null; isAdmin: boolean; isOwner: boolean } {
  return {
    userId: ctx?.user.id ?? null,
    isAdmin: ctx?.user.role === 'admin',
    isOwner: ctx?.user.role === 'admin' && !ctx.user.admin_granted,
  };
}

/** The upload API needs no web session, but the site must be initialized. */
export async function requireInitialized(env: Env): Promise<void> {
  const status = await getStatus(env);
  if (status !== 'INITIALIZED') {
    throw errors.forbidden('Site is not initialized yet — the upload API is closed.');
  }
}

/**
 * Stage 1 of upload auth: transport-level rules.
 * HTTPS is checked by the route; here: no credential in the URL, rate limits
 * (per IP + site-wide + optional native binding) and the declared body size.
 */
export async function gateUploadRequest(env: Env, request: Request): Promise<void> {
  assertNoAuthInQuery(new URL(request.url));

  const ip = clientKey(request);
  const perIp = LIMITS.uploadPerIp(env);
  const global = LIMITS.uploadGlobal();

  const [ipRes, globalRes] = await Promise.all([
    enforce(env, `upload:ip:${ip}`, perIp.limit, perIp.window),
    enforce(env, 'upload:global', global.limit, global.window),
  ]);
  if (!ipRes.allowed) {
    throw errors.tooManyRequests(`Upload rate limit reached. Retry in ${ipRes.retryAfter}s.`);
  }
  if (!globalRes.allowed) {
    throw errors.tooManyRequests('Site-wide upload rate limit reached. Retry shortly.');
  }
  if (!(await nativeLimit(env, ip))) {
    throw errors.tooManyRequests('Upload rate limit reached (Cloudflare rate limiting).');
  }

  const maxBytes = maxUploadBytes(env);
  const declared = request.headers.get('Content-Length');
  if (declared && Number.parseInt(declared, 10) > maxBytes) {
    throw errors.tooLarge(`Request body exceeds ${maxBytes} bytes`);
  }
}

/**
 * Stage 2 of upload auth: prove the code, then spend it.
 *
 * The cool-down bucket is keyed per client IP, so an attacker spamming wrong
 * codes cannot lock the legitimate publisher out globally, while brute forcing
 * 10^6 codes from one address stays impractical.
 */
export async function authenticateTotp(env: Env, request: Request): Promise<{ step: number }> {
  const stored = await loadSecret(env);
  if (!stored) throw errors.forbidden('TOTP has not been provisioned yet.');
  if (!stored.verified) throw errors.forbidden('TOTP was never verified during initialization.');

  const ip = clientKey(request);
  const budget = LIMITS.totpFailures();
  const failBucket = `totp:fail:${ip}`;
  const globalBudget = LIMITS.totpFailuresGlobal();
  const globalFailBucket = 'totp:fail:global';

  // Read-only pre-check: a successful request must never consume the fail budget.
  const gate = await peek(env, failBucket, budget.limit);
  if (gate.blocked) {
    throw errors.locked(`Too many invalid TOTP codes. Cool-down ${gate.retryAfter}s.`);
  }
  const globalGate = await peek(env, globalFailBucket, globalBudget.limit);
  if (globalGate.blocked) {
    throw errors.locked(`Too many invalid TOTP codes. Cool-down ${globalGate.retryAfter}s.`);
  }
  const recordFailure = async (): Promise<void> => {
    await enforce(env, failBucket, budget.limit, budget.window);
    await enforce(env, globalFailBucket, globalBudget.limit, globalBudget.window);
  };

  let code: string;
  try {
    code = parseTotpCode(request.headers.get('X-TOTP-Code'));
  } catch (error) {
    await recordFailure();
    throw error;
  }

  const matched = await verifyCode(stored.secret, code, currentStep());
  if (matched === null) {
    await recordFailure();
    throw errors.unauthorized('Invalid TOTP code');
  }
  if (stored.lastUsedStep !== null && matched <= stored.lastUsedStep) {
    // Well-formed code from an already spent window: replay, not a brute-force try.
    throw errors.conflict('This TOTP time step has already been used (replay rejected).');
  }
  // Atomic claim — this is what makes "one upload per 30s window" hold.
  if (!(await claimStep(env, matched))) {
    throw errors.conflict('This TOTP time step has already been used (replay rejected).');
  }
  return { step: matched };
}
