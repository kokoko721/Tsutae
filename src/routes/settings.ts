/**
 * Settings (spec 11): timezone, theme, bound account, TOTP rotation, sign out.
 * No registration, no user management, no roles — single owner by design.
 */

import type { Env } from '../types';
import { errors, json } from '../utils/response';
import { readJsonBody, optionalString, validateTimezone, validateTheme } from '../utils/validation';
import { requireAuth } from '../middleware/auth';
import { CONFIG_KEYS, getPreferences, setValue } from '../services/config';
import * as q from '../database/queries';
import {
  clearPendingSecret,
  commitPendingSecret,
  currentStep,
  getPendingSecret,
  loadSecret,
  stagePendingSecret,
  verifyCode,
  lastUsedStep,
} from '../services/totp';
import { LIMITS, clientKey, enforce } from '../middleware/rate-limit';

export interface SettingsCtx {
  env: Env;
  request: Request;
  url: URL;
  params: Record<string, string>;
}

/** GET /api/settings */
export async function getSettings(ctx: SettingsCtx): Promise<Response> {
  const { env, request } = ctx;
  const { user } = await requireAuth(env, request);
  const prefs = await getPreferences(env);
  const security = await q.readSecurity(env);
  const pending = await q.configGet(env, CONFIG_KEYS.pendingEncryptedSecret);

  return json({
    success: true,
    settings: {
      timezone: prefs.timezone,
      theme: prefs.theme,
      site_name: (await q.configGet(env, CONFIG_KEYS.siteName)) ?? 'InfoToday',
    },
    account: {
      username: user.username,
      github_id: user.github_id,
      avatar_url: user.avatar_url,
      bound_at: user.created_at,
    },
    totp: {
      provisioned: Boolean(security?.encrypted_totp_secret),
      verified: security?.totp_verified === 1,
      rotation_pending: Boolean(pending),
      last_used_step: security?.last_used_totp_step ?? null,
    },
  });
}

/** PATCH /api/settings — timezone and/or theme. */
export async function patchSettings(ctx: SettingsCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAuth(env, request);

  const body = await readJsonBody(request, 8 * 1024);
  const updated: Record<string, string> = {};

  if (body.timezone !== undefined) {
    updated.timezone = validateTimezone(body.timezone);
    await setValue(env, CONFIG_KEYS.timezone, updated.timezone);
  }
  if (body.theme !== undefined) {
    updated.theme = validateTheme(body.theme);
    await setValue(env, CONFIG_KEYS.theme, updated.theme);
  }
  if (body.site_name !== undefined) {
    const name = optionalString(body, 'site_name', 80);
    if (!name) throw errors.unprocessable('site_name must be a non-empty string');
    updated.site_name = name;
    await setValue(env, CONFIG_KEYS.siteName, name);
  }
  if (Object.keys(updated).length === 0) {
    throw errors.unprocessable('Nothing to update: send timezone, theme and/or site_name');
  }
  return json({ success: true, updated });
}

/**
 * POST /api/settings/totp/rotate — STEP A.
 * Identity confirmation = valid web session AND a currently valid TOTP code from
 * the existing key. The brand new secret is only staged, never active yet.
 */
export async function postRotateStart(ctx: SettingsCtx): Promise<Response> {
  const { env, request } = ctx;
  const { user } = await requireAuth(env, request);

  const budget = LIMITS.setupTotpFailures();
  const gate = await enforce(env, `rotate:ip:${clientKey(request)}`, budget.limit, budget.window);
  if (!gate.allowed) {
    throw errors.tooManyRequests(`Too many rotation attempts. Retry in ${gate.retryAfter}s.`);
  }

  const body = await readJsonBody(request, 4 * 1024);
  const confirmCode = optionalString(body, 'current_totp_code', 8);
  if (!confirmCode) {
    throw errors.unprocessable('current_totp_code is required to confirm the rotation');
  }
  const stored = await loadSecret(env);
  if (!stored) throw errors.forbidden('No TOTP secret is configured.');
  if ((await verifyCode(stored.secret, confirmCode.replace(/[\s-]/g, ''), currentStep())) === null) {
    throw errors.unauthorized('Confirmation code is not valid for the current TOTP secret');
  }

  const issuer = (env.ISSUER_LABEL ?? 'NEWS').trim() || 'NEWS';
  const spec = await stagePendingSecret(env, user.username, issuer);

  return json({
    success: true,
    message: 'New secret staged. It becomes active only after you verify a code from it.',
    totp: spec,
  });
}

/** POST /api/settings/totp/rotate/verify — STEP B: commit (old key dies now). */
export async function postRotateVerify(ctx: SettingsCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAuth(env, request);

  const body = await readJsonBody(request, 4 * 1024);
  const code = optionalString(body, 'code', 8);
  if (!code) throw errors.unprocessable('code is required');

  const pending = await getPendingSecret(env);
  if (!pending) throw errors.badRequest('No pending TOTP rotation in progress');

  const matched = await verifyCode(pending.secret, code.replace(/[\s-]/g, ''), currentStep());
  if (matched === null) throw errors.unauthorized('Incorrect code for the new secret');

  const issuer = (env.ISSUER_LABEL ?? 'NEWS').trim() || 'NEWS';
  await commitPendingSecret(env, issuer, matched);

  return json({
    success: true,
    message: 'TOTP secret replaced. The previous secret and all its codes are now invalid.',
    last_used_step: await lastUsedStep(env),
  });
}

/** POST /api/settings/totp/rotate/cancel */
export async function postRotateCancel(ctx: SettingsCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAuth(env, request);
  await clearPendingSecret(env);
  return json({ success: true, message: 'Rotation cancelled. The existing secret is unchanged.' });
}

export const settingsRoutes: Record<string, (ctx: SettingsCtx) => Promise<Response>> = {
  'GET /api/settings': getSettings,
  'PATCH /api/settings': patchSettings,
  'POST /api/settings/totp/rotate': postRotateStart,
  'POST /api/settings/totp/rotate/verify': postRotateVerify,
  'POST /api/settings/totp/rotate/cancel': postRotateCancel,
};
