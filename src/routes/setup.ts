/**
 * Routes for the one-time initialization wizard (spec 4 + 5).
 *
 * Flow:  status -> unlock (optional password) -> GitHub OAuth -> TOTP generate
 *        -> TOTP verify -> timezone/theme -> complete (terminal).
 *
 * The browser never decides the state: every step is validated against D1, and
 * `complete` flips INITIALIZING -> INITIALIZED with a single atomic UPDATE and
 * then destroys every setup session.
 */

import type { Env } from '../types';
import { ApiError, errors, json, redirect } from '../utils/response';
import { isTheme, isValidTimezone, nowSeconds } from '../utils/time';
import { optionalString, readJsonBody, requireString, validateTimezone, validateTheme } from '../utils/validation';
import {
  beginInitializing,
  CONFIG_KEYS,
  finalizeInitialized,
  getStatus,
  invalidateSetupPassword,
  setupGate,
  setValue,
  verifySetupPassword,
} from '../services/config';
import {
  clearPendingSecret,
  hasSecret,
  loadSecret,
  markVerified,
  provisionSecret,
  verifyCode,
  currentStep,
} from '../services/totp';
import * as q from '../database/queries';
import { startOAuth } from '../services/github-oauth';
import {
  advanceStage,
  createSetupSession,
  deleteSetupCookie,
  destroyAllSetupSessions,
  readSetupSessionOptional,
  requireSetupSession,
} from '../middleware/setup-guard';
import { createSession, sessionCookieHeader } from '../services/session';
import { LIMITS, clientKey, enforce } from '../middleware/rate-limit';
import { assertMasterKeyReady } from '../services/encryption';

export interface SetupProgress {
  status: 'UNINITIALIZED' | 'INITIALIZING' | 'INITIALIZED';
  needsPassword: boolean;
  lockedUntil: number | null;
  attemptsLeft: number | null;
  hasSetupSession: boolean;
  steps: {
    githubBound: boolean;
    totpGenerated: boolean;
    totpVerified: boolean;
    timezoneSet: boolean;
    themeSet: boolean;
  };
  boundUser: { username: string; avatar_url: string | null; github_id: string } | null;
}

async function buildProgress(env: Env, request: Request): Promise<SetupProgress> {
  const [status, gate, session] = await Promise.all([
    getStatus(env),
    setupGate(env),
    readSetupSessionOptional(env, request),
  ]);
  // After initialization this endpoint says nothing but the status: the
  // bound account's GitHub identity is not public information.
  if (status === 'INITIALIZED') {
    return {
      status,
      needsPassword: false,
      lockedUntil: null,
      attemptsLeft: null,
      hasSetupSession: false,
      steps: {
        githubBound: true,
        totpGenerated: true,
        totpVerified: true,
        timezoneSet: true,
        themeSet: true,
      },
      boundUser: null,
    };
  }
  const user = await q.getAnyAuthorizedUser(env);
  const securityRow = await q.readSecurity(env);
  const inWizard = Boolean(session);

  return {
    status,
    needsPassword: gate.required,
    // Lockout details only for the person actually running the wizard.
    lockedUntil: inWizard ? gate.lockedUntil : null,
    attemptsLeft: inWizard ? gate.attemptsLeft : null,
    hasSetupSession: inWizard,
    steps: {
      githubBound: Boolean(user),
      totpGenerated: Boolean(securityRow && securityRow.encrypted_totp_secret),
      totpVerified: Boolean(securityRow && securityRow.totp_verified === 1),
      timezoneSet: isValidTimezone((await q.configGet(env, CONFIG_KEYS.timezone)) ?? ''),
      themeSet: isTheme(await q.configGet(env, CONFIG_KEYS.theme)),
    },
    boundUser:
      inWizard && user
        ? { username: user.username, avatar_url: user.avatar_url, github_id: user.github_id }
        : null,
  };
}

/** GET /api/setup/status — public, reveals only non-sensitive wizard progress. */
export async function getStatusRoute(ctx: { env: Env; request: Request }): Promise<Response> {
  return json({ success: true, ...(await buildProgress(ctx.env, ctx.request)) });
}

/** POST /api/setup/unlock { password? } */
export async function postUnlock(ctx: { env: Env; request: Request }): Promise<Response> {
  const { env, request } = ctx;
  const status = await getStatus(env);
  if (status === 'INITIALIZED') {
    throw errors.forbidden('Initialization is permanently closed for this deployment.');
  }

  const perIp = LIMITS.setupPerIp(env);
  const res = await enforce(env, `setup:unlock:${clientKey(request)}`, perIp.limit, perIp.window);
  if (!res.allowed) throw errors.tooManyRequests(`Too many unlock attempts. Retry in ${res.retryAfter}s.`);

  await assertMasterKeyReady(env);

  const body = await readJsonBody(request, 8 * 1024).catch(() => ({} as Record<string, unknown>));
  const password = optionalString(body, 'password', 256) ?? '';

  // Verifies against KV when configured, and passes straight through otherwise.
  await verifySetupPassword(env, password);

  const transition = await beginInitializing(env);
  const { cookie } = await createSetupSession(env, 'unlocked');

  return json(
    {
      success: true,
      message: transition.acquired
        ? 'Initialization started.'
        : 'Resuming an unfinished initialization.',
      status: transition.status,
    },
    { cookies: [cookie] }
  );
}

/**
 * POST /api/setup/restart — wipes partial wizard data so an abandoned attempt can
 * be redone by a different GitHub account. Refused once the site is INITIALIZED.
 */
export async function postRestart(ctx: { env: Env; request: Request }): Promise<Response> {
  const { env, request } = ctx;
  const session = await requireSetupSession(env, request);

  const body = await readJsonBody(request, 8 * 1024).catch(() => ({} as Record<string, unknown>));
  const password = optionalString(body, 'password', 256) ?? '';
  // Re-prove the initialization password when one is configured.
  await verifySetupPassword(env, password);

  await q.clearAuthorizedUsers(env);
  await q.clearSecurity(env);
  await clearPendingSecret(env);
  await setValue(env, CONFIG_KEYS.setupGithubId, '');
  await q.deleteSetupSession(env, session.id);
  await q.deleteAllSessions(env);

  const fresh = await createSetupSession(env, 'unlocked');
  return json(
    { success: true, message: 'Partial initialization data cleared.' },
    { cookies: [fresh.cookie] }
  );
}

/** GET /api/setup/github/start — begin the OAuth binding step. */
export async function getGithubStart(ctx: { env: Env; request: Request }): Promise<Response> {
  const { env, request } = ctx;
  const session = await requireSetupSession(env, request);

  const existing = await q.getAnyAuthorizedUser(env);
  if (existing) {
    // Already bound during this same (unfinished) initialization: nothing to do.
    await advanceStage(env, session.id, 'oauth');
    return redirect('/#/setup?step=2&bound=1');
  }

  const { url, cookies } = await startOAuth(env, request, 'setup', session.id);
  await advanceStage(env, session.id, 'oauth');
  return redirect(url, 302, { cookies });
}

/**
 * POST /api/setup/totp/generate — STEP 02.
 * Returns the cleartext secret exactly here, once per generation; the QR code is
 * rendered locally by the browser so the secret never leaves the page.
 */
export async function postTotpGenerate(ctx: { env: Env; request: Request }): Promise<Response> {
  const { env, request } = ctx;
  const session = await requireSetupSession(env, request);

  const bound = await q.getAnyAuthorizedUser(env);
  if (!bound) {
    throw errors.badRequest('Complete the GitHub binding step before generating a TOTP key.');
  }
  const existing = await loadSecret(env);
  if (existing?.verified) {
    throw errors.conflict('The TOTP key is already verified. Restart the wizard to start over.');
  }

  const issuer = (env.ISSUER_LABEL ?? 'NEWS').trim() || 'NEWS';
  const spec = await provisionSecret(env, bound.username, issuer);
  await advanceStage(env, session.id, 'totp_generated');

  return json({
    success: true,
    message: 'Store this secret now. It is shown only during initialization.',
    totp: spec,
  });
}

/**
 * POST /api/setup/totp/verify — STEP 03.
 * Limits consecutive failures and claims the time step so the same code cannot be
 * replayed against the upload API afterwards.
 */
export async function postTotpVerify(ctx: { env: Env; request: Request }): Promise<Response> {
  const { env, request } = ctx;
  const session = await requireSetupSession(env, request);

  if (!(await hasSecret(env))) {
    throw errors.badRequest('Generate a TOTP secret first (STEP 02).');
  }
  const budget = LIMITS.setupTotpFailures();
  const gate = await enforce(env, `setup:totp:${session.id}`, budget.limit, budget.window);
  if (!gate.allowed) {
    throw errors.locked(`Too many failed codes. Retry in ${gate.retryAfter}s.`);
  }

  const body = await readJsonBody(request, 4 * 1024);
  const code = requireString(body, 'code', { min: 6, max: 8 });

  const stored = await loadSecret(env);
  if (!stored) throw errors.internal('TOTP secret disappeared from storage');

  const matched = await verifyCode(stored.secret, code.replace(/\s|-/g, ''), currentStep());
  if (matched === null) {
    throw errors.unauthorized('Incorrect verification code');
  }
  // Same anti-replay rule as the upload API: one code, one time step, once.
  if (stored.lastUsedStep !== null && matched <= stored.lastUsedStep) {
    throw errors.conflict('This verification code was already used. Wait for a new one.');
  }
  if (!(await markVerified(env, matched))) {
    throw errors.conflict('This verification code was already used. Wait for a new one.');
  }
  await advanceStage(env, session.id, 'totp_verified');

  return json({ success: true, message: 'TOTP verified. Continue to STEP 04.' });
}

/**
 * POST /api/setup/complete — STEP 04. Validates everything, saves preferences,
 * transitions to INITIALIZED, kills the wizard and opens a real session.
 */
export async function postComplete(ctx: { env: Env; request: Request }): Promise<Response> {
  const { env, request } = ctx;
  const session = await requireSetupSession(env, request);

  const body = await readJsonBody(request, 8 * 1024);
  const timezone = validateTimezone(body.timezone);
  const theme = validateTheme(body.theme);

  // Completeness checks — server side, never trusted from the client.
  const user = await q.getAnyAuthorizedUser(env);
  if (!user) throw errors.badRequest('No GitHub account has been bound yet.');
  const security = await q.readSecurity(env);
  if (!security || !security.encrypted_totp_secret) {
    throw errors.badRequest('TOTP secret has not been generated yet.');
  }
  if (security.totp_verified !== 1) {
    throw errors.badRequest('TOTP has not been verified yet.');
  }

  await setValue(env, CONFIG_KEYS.timezone, timezone);
  await setValue(env, CONFIG_KEYS.theme, theme);
  const siteName = optionalString(body, 'site_name', 80);
  if (siteName) await setValue(env, CONFIG_KEYS.siteName, siteName);
  await setValue(env, CONFIG_KEYS.setupGithubId, user.github_id);

  // Terminal transition: exactly one caller can win.
  const finalized = await finalizeInitialized(env);
  if (!finalized) {
    const status = await getStatus(env);
    if (status === 'INITIALIZED') {
      throw errors.conflict('Initialization was already completed by another request.');
    }
    throw errors.conflict('Initialization state changed, please restart the wizard.');
  }

  // Close every door behind us.
  await invalidateSetupPassword(env);
  await clearPendingSecret(env);
  await destroyAllSetupSessions(env);

  const { token, maxAge } = await createSession(env, user.id);

  return json(
    { success: true, message: 'Site initialized.', redirect: '/#/', initialized_at: nowSeconds() },
    { cookies: [sessionCookieHeader(token, maxAge), deleteSetupCookie()] }
  );
}

/** Router table for this module. */
export const setupRoutes: Record<string, (ctx: { env: Env; request: Request }) => Promise<Response>> = {
  'GET /api/setup/status': getStatusRoute,
  'POST /api/setup/unlock': postUnlock,
  'POST /api/setup/restart': postRestart,
  'GET /api/setup/github/start': getGithubStart,
  'POST /api/setup/totp/generate': postTotpGenerate,
  'POST /api/setup/totp/verify': postTotpVerify,
  'POST /api/setup/complete': postComplete,
};

export { ApiError };
