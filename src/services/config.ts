/**
 * system_config access + the initialization state machine.
 *
 * Hard rules from the spec:
 *  - the state lives in D1 only — never KV, never the browser;
 *  - transitions are strictly one way: UNINITIALIZED -> INITIALIZING -> INITIALIZED;
 *  - every transition is a conditional UPDATE, so it is atomic and exactly one
 *    concurrent caller can win;
 *  - once INITIALIZED, initialization can never be reopened — not by clearing
 *    cookies, not by deleting the KV password, not by any API.
 */

import type { Env, SetupStatus } from '../types';
import { errors } from '../utils/response';
import { sha256Hex, timingSafeEqual } from '../utils/crypto';
import { nowSeconds, DEFAULT_THEME, DEFAULT_TIMEZONE } from '../utils/time';
import * as q from '../database/queries';

export const DEFAULT_SITE_NAME = 'Tsutae';

export const CONFIG_KEYS = {
  timezone: 'timezone',
  theme: 'theme',
  language: 'language',
  siteName: 'site_name',
  publicAccess: 'public_access',
  allowRegistration: 'allow_registration',
  interactionsEnabled: 'interactions_enabled',
  tempLinksEnabled: 'temp_links_enabled',
  tempLinksAllowPermanent: 'temp_links_allow_permanent',
  tempLinksMaxHours: 'temp_links_max_hours',
  defaultReadersMode: 'default_readers_mode',
  initializedAt: 'initialized_at',
  setupGithubId: 'setup_github_id',
  setupPasswordFail: 'setup_password_fail_count',
  setupPasswordLockUntil: 'setup_password_lock_until',
  pendingEncryptedSecret: 'pending_encrypted_totp_secret',
  pendingSecretLabel: 'pending_totp_account_label',
  pendingSecretCreatedAt: 'pending_totp_created_at',
} as const;

/** Authoritative status. Self healing when the seeded row is missing. */
export async function getStatus(env: Env): Promise<SetupStatus> {
  await q.seedStatus(env);
  const value = await q.readStatus(env);
  if (value === 'INITIALIZING' || value === 'INITIALIZED') return value;
  return 'UNINITIALIZED';
}

export async function getValue(env: Env, key: string): Promise<string | null> {
  return q.configGet(env, key);
}

/**
 * Generic config writer. It refuses to touch the status key, so no ordinary
 * settings endpoint can ever rewind initialization.
 */
export async function setValue(env: Env, key: string, value: string): Promise<void> {
  if (key === q.STATUS_KEY) {
    throw errors.forbidden('setup_status cannot be written through the config API');
  }
  await q.configSet(env, key, value);
}

export async function deleteKey(env: Env, key: string): Promise<void> {
  if (key === q.STATUS_KEY) {
    throw errors.forbidden('setup_status cannot be deleted');
  }
  await q.configDelete(env, key);
}

/**
 * UNINITIALIZED -> INITIALIZING. Exactly one racing caller gets acquired=true.
 * An interrupted INITIALIZING run may be resumed (spec 4.2 rule 4).
 */
export async function beginInitializing(
  env: Env
): Promise<{ status: SetupStatus; acquired: boolean }> {
  await q.seedStatus(env);
  if (await q.transitionStatus(env, 'UNINITIALIZED', 'INITIALIZING')) {
    return { status: 'INITIALIZING', acquired: true };
  }
  const status = await getStatus(env);
  if (status === 'INITIALIZED') {
    throw errors.forbidden(
      'This site has already been initialized. Re-initialization is permanently disabled.'
    );
  }
  return { status, acquired: false };
}

/** INITIALIZING -> INITIALIZED (terminal). */
export async function finalizeInitialized(env: Env): Promise<boolean> {
  const ok = await q.transitionStatus(env, 'INITIALIZING', 'INITIALIZED');
  if (ok) await q.configSet(env, CONFIG_KEYS.initializedAt, String(nowSeconds()));
  return ok;
}

/** Guard used by every setup endpoint. */
export async function assertNotInitialized(env: Env): Promise<SetupStatus> {
  const status = await getStatus(env);
  if (status === 'INITIALIZED') {
    throw errors.forbidden(
      'Initialization has already been completed and can never be repeated.'
    );
  }
  return status;
}

/** When true, anyone may read the blog without signing in. Default off. */
export async function getPublicAccess(env: Env): Promise<boolean> {
  return (await q.configGet(env, CONFIG_KEYS.publicAccess)) === '1';
}

/** When true, a new GitHub account may register by signing in. Default off. */
export async function getAllowRegistration(env: Env): Promise<boolean> {
  return (await q.configGet(env, CONFIG_KEYS.allowRegistration)) === '1';
}

/** Site-wide article interactions (likes + comments). Default off. */
export async function getInteractionsEnabled(env: Env): Promise<boolean> {
  return (await q.configGet(env, CONFIG_KEYS.interactionsEnabled)) === '1';
}

export interface TempLinkSettings {
  enabled: boolean;
  allow_permanent: boolean;
  max_hours: number;
}

export const DEFAULT_TEMP_LINK_MAX_HOURS = 720; // 30 days

/** Temporary share links. Default off; permanent links default off. */
export async function getTempLinkSettings(env: Env): Promise<TempLinkSettings> {
  const [enabled, permanent, maxRaw] = await Promise.all([
    q.configGet(env, CONFIG_KEYS.tempLinksEnabled),
    q.configGet(env, CONFIG_KEYS.tempLinksAllowPermanent),
    q.configGet(env, CONFIG_KEYS.tempLinksMaxHours),
  ]);
  const max = Number.parseInt(maxRaw ?? '', 10);
  return {
    enabled: enabled === '1',
    allow_permanent: permanent === '1',
    max_hours: Number.isFinite(max) && max > 0 ? max : DEFAULT_TEMP_LINK_MAX_HOURS,
  };
}

export const DEFAULT_LANGUAGE = 'zh-Hans';

export async function getPreferences(
  env: Env
): Promise<{ timezone: string; theme: string; language: string }> {
  const timezone = (await q.configGet(env, CONFIG_KEYS.timezone)) ?? DEFAULT_TIMEZONE;
  const theme = (await q.configGet(env, CONFIG_KEYS.theme)) ?? DEFAULT_THEME;
  const language = (await q.configGet(env, CONFIG_KEYS.language)) ?? DEFAULT_LANGUAGE;
  return { timezone, theme, language };
}

// ---------------------------------------------------------------------------
// Optional initialization password (SHA-256 hash kept in KV)
// ---------------------------------------------------------------------------

export const SETUP_PASSWORD_HASH_KEY = 'SETUP_PASSWORD_HASH';
export const SETUP_LOCK_THRESHOLD = 5;
export const SETUP_LOCK_SECONDS = 15 * 60;

export interface SetupGate {
  /** True when a password hash exists in KV. */
  required: boolean;
  /** Epoch seconds until which attempts are blocked. */
  lockedUntil: number | null;
  attemptsLeft: number | null;
}

export async function setupGate(env: Env): Promise<SetupGate> {
  const hash = await env.CONFIG_KV.get(SETUP_PASSWORD_HASH_KEY);
  const required = Boolean(hash && hash.trim().length >= 16);
  const lockRaw = await q.configGet(env, CONFIG_KEYS.setupPasswordLockUntil);
  const lockedUntil = Number.parseInt(lockRaw ?? '0', 10) || 0;
  const fails = Number.parseInt((await q.configGet(env, CONFIG_KEYS.setupPasswordFail)) ?? '0', 10) || 0;
  return {
    required,
    lockedUntil: lockedUntil > nowSeconds() ? lockedUntil : null,
    attemptsLeft: required ? Math.max(0, SETUP_LOCK_THRESHOLD - fails) : null,
  };
}

async function registerPasswordFailure(env: Env): Promise<number> {
  const fails = Number.parseInt((await q.configGet(env, CONFIG_KEYS.setupPasswordFail)) ?? '0', 10) || 0;
  const next = fails + 1;
  await q.configSet(env, CONFIG_KEYS.setupPasswordFail, String(next));
  if (next >= SETUP_LOCK_THRESHOLD) {
    await q.configSet(env, CONFIG_KEYS.setupPasswordLockUntil, String(nowSeconds() + SETUP_LOCK_SECONDS));
    await q.configSet(env, CONFIG_KEYS.setupPasswordFail, '0');
    return 0;
  }
  return SETUP_LOCK_THRESHOLD - next;
}

/**
 * Verify the optional initialization password. Returns true when no password was
 * configured (spec 4.1: the wizard may then be entered directly).
 */
export async function verifySetupPassword(env: Env, candidate: string): Promise<void> {
  const stored = await env.CONFIG_KV.get(SETUP_PASSWORD_HASH_KEY);
  if (!stored || stored.trim().length < 16) return; // not configured

  const gate = await setupGate(env);
  if (gate.lockedUntil) {
    throw errors.locked(
      `Too many failed attempts. Try again after ${new Date(gate.lockedUntil * 1000).toISOString()}`
    );
  }

  const digest = await sha256Hex(candidate);
  const ok = timingSafeEqual(digest, stored.trim().toLowerCase());
  if (!ok) {
    const remaining = await registerPasswordFailure(env);
    throw errors.unauthorized(
      remaining > 0
        ? `Incorrect initialization password. ${remaining} attempt(s) left before a cool-down.`
        : 'Incorrect initialization password. Attempts are now paused for a few minutes.'
    );
  }
  await q.configSet(env, CONFIG_KEYS.setupPasswordFail, '0');
  await q.configSet(env, CONFIG_KEYS.setupPasswordLockUntil, '0');
}

/**
 * Best-effort cleanup at completion. KV is deliberately NOT the authority: even
 * if the operator re-adds the key, the D1 status still blocks the wizard.
 */
export async function invalidateSetupPassword(env: Env): Promise<void> {
  try {
    await env.CONFIG_KV.delete(SETUP_PASSWORD_HASH_KEY);
  } catch {
    /* ignore — status in D1 is what actually enforces the lock out */
  }
  await q.configSet(env, CONFIG_KEYS.setupPasswordFail, '0');
  await q.configSet(env, CONFIG_KEYS.setupPasswordLockUntil, '0');
}
