/**
 * Settings (spec 11): timezone, theme, bound account, TOTP rotation, sign out.
 * No registration, no user management, no roles — single owner by design.
 */

import type { Env } from '../types';
import { errors, json } from '../utils/response';
import {
  readJsonBody,
  optionalString,
  validateBoolean,
  validateTimezone,
  validateTheme,
  validateLanguage,
} from '../utils/validation';
import { requireAdmin, requireAuth } from '../middleware/auth';
import {
  CONFIG_KEYS,
  DEFAULT_SITE_NAME,
  getAllowRegistration,
  getInteractionsEnabled,
  getPreferences,
  getPublicAccess,
  getTempLinkSettings,
  setValue,
} from '../services/config';
import * as q from '../database/queries';
import {
  claimStep,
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
  const isAdmin = user.role === 'admin';
  const isOwner = isAdmin && !user.admin_granted;
  const prefs = await getPreferences(env);
  const security = isOwner ? await q.readSecurity(env) : null;
  const pending = isOwner ? await q.configGet(env, CONFIG_KEYS.pendingEncryptedSecret) : null;

  return json({
    success: true,
    is_admin: isAdmin,
    user_count: isAdmin ? await q.countUsers(env) : 1,
    settings: {
      timezone: prefs.timezone,
      theme: prefs.theme,
      language: prefs.language,
      site_name: (await q.configGet(env, CONFIG_KEYS.siteName)) ?? DEFAULT_SITE_NAME,
      // Site switches are the administrator's business; an ordinary
      // account only ever sees its own account section.
      public_access: isAdmin ? await getPublicAccess(env) : false,
      allow_registration: isAdmin ? await getAllowRegistration(env) : false,
      interactions_enabled: isAdmin ? await getInteractionsEnabled(env) : false,
      temp_links: isAdmin
        ? await getTempLinkSettings(env)
        : { enabled: false, allow_permanent: false, max_hours: 0 },
    },
    account: {
      username: user.username,
      nickname: user.nickname,
      role: user.role,
      level:
      user.role === 'admin'
        ? { id: null, name: user.admin_granted ? '授权管理' : '管理员', color: 'gold' }
        : user.level_id
        ? { id: user.level_id, name: user.level_name, color: user.level_color }
        : null,
      github_id: user.github_id,
      avatar_url: user.avatar_url,
      pref_theme: user.pref_theme,
      pref_timezone: user.pref_timezone,
      pref_language: user.pref_language,
      admin_granted: Boolean(user.admin_granted),
      bound_at: user.created_at,
    },
    totp: isOwner
      ? {
          provisioned: Boolean(security?.encrypted_totp_secret),
          verified: security?.totp_verified === 1,
          rotation_pending: Boolean(pending),
          last_used_step: security?.last_used_totp_step ?? null,
        }
      : null,
  });
}

/** PATCH /api/settings — site title, timezone, theme and/or public access. */
export async function patchSettings(ctx: SettingsCtx): Promise<Response> {
  const { env, request } = ctx;
  await requireAdmin(env, request);

  const body = await readJsonBody(request, 8 * 1024);
  // Validate everything first: a bad field must not leave earlier fields
  // already saved behind a 422.
  const writes: Array<[string, string]> = [];
  const updated: Record<string, string | boolean | number> = {};
  if (body.timezone !== undefined) {
    updated.timezone = validateTimezone(body.timezone);
    writes.push([CONFIG_KEYS.timezone, updated.timezone]);
  }
  if (body.theme !== undefined) {
    updated.theme = validateTheme(body.theme);
    writes.push([CONFIG_KEYS.theme, updated.theme]);
  }
  if (body.language !== undefined) {
    updated.language = validateLanguage(body.language);
    writes.push([CONFIG_KEYS.language, updated.language]);
  }
  if (body.site_name !== undefined) {
    const name = optionalString(body, 'site_name', 80);
    if (!name) throw errors.unprocessable('site_name must be a non-empty string');
    updated.site_name = name;
    writes.push([CONFIG_KEYS.siteName, name]);
  }
  if (body.public_access !== undefined) {
    const publicAccess = validateBoolean(body.public_access, 'public_access');
    updated.public_access = publicAccess;
    writes.push([CONFIG_KEYS.publicAccess, publicAccess ? '1' : '0']);
  }
  if (body.allow_registration !== undefined) {
    const allowRegistration = validateBoolean(body.allow_registration, 'allow_registration');
    updated.allow_registration = allowRegistration;
    writes.push([CONFIG_KEYS.allowRegistration, allowRegistration ? '1' : '0']);
  }
  if (body.interactions_enabled !== undefined) {
    const interactions = validateBoolean(body.interactions_enabled, 'interactions_enabled');
    updated.interactions_enabled = interactions;
    writes.push([CONFIG_KEYS.interactionsEnabled, interactions ? '1' : '0']);
  }
  if (body.temp_links_enabled !== undefined) {
    const enabled = validateBoolean(body.temp_links_enabled, 'temp_links_enabled');
    updated.temp_links_enabled = enabled;
    writes.push([CONFIG_KEYS.tempLinksEnabled, enabled ? '1' : '0']);
  }
  if (body.temp_links_allow_permanent !== undefined) {
    const allow = validateBoolean(
      body.temp_links_allow_permanent,
      'temp_links_allow_permanent'
    );
    updated.temp_links_allow_permanent = allow;
    writes.push([CONFIG_KEYS.tempLinksAllowPermanent, allow ? '1' : '0']);
  }
  if (body.temp_links_max_hours !== undefined) {
    const hours = Number(body.temp_links_max_hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 87600) {
      throw errors.unprocessable('temp_links_max_hours must be 1..87600');
    }
    updated.temp_links_max_hours = hours;
    writes.push([CONFIG_KEYS.tempLinksMaxHours, String(hours)]);
  }
  if (writes.length === 0) {
    throw errors.unprocessable(
      'Nothing to update: send timezone, theme, site_name, public_access, allow_registration and/or interactions_enabled'
    );
  }
  for (const [key, value] of writes) await setValue(env, key, value);
  return json({ success: true, updated });
}

/**
 * POST /api/settings/totp/rotate — STEP A.
 * Identity confirmation = valid web session AND a currently valid TOTP code from
 * the existing key. The brand new secret is only staged, never active yet.
 */
export async function postRotateStart(ctx: SettingsCtx): Promise<Response> {
  const { env, request } = ctx;
  const { user } = await requireAdmin(env, request);
  if (user.admin_granted) throw errors.forbidden('Only the administrator can rotate the publishing key.');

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
  const matched = await verifyCode(stored.secret, confirmCode.replace(/[\s-]/g, ''), currentStep());
  if (matched === null) {
    throw errors.unauthorized('Confirmation code is not valid for the current TOTP secret');
  }
  // Spend the confirmation code so an intercepted one cannot be replayed
  // to stage another secret inside the same window.
  if (!(await claimStep(env, matched))) {
    throw errors.conflict('This confirmation code was already used. Wait for a new one.');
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
  const { user } = await requireAdmin(env, request);
  if (user.admin_granted) throw errors.forbidden('Only the administrator can rotate the publishing key.');

  const budget = LIMITS.setupTotpFailures();
  const gate = await enforce(env, `rotate:verify:${clientKey(request)}`, budget.limit, budget.window);
  if (!gate.allowed) {
    throw errors.tooManyRequests(`Too many verification attempts. Retry in ${gate.retryAfter}s.`);
  }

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
  const { user } = await requireAdmin(env, request);
  if (user.admin_granted) throw errors.forbidden('Only the administrator can rotate the publishing key.');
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
