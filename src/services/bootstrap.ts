/**
 * Public pre-login info + preference helpers.
 *
 * Deliberately exposes nothing beyond: initialization status, whether the
 * optional setup password is required, and whether this request has a valid
 * session. Article data never flows through here.
 */

import type { Env } from '../types';
import {
  CONFIG_KEYS,
  DEFAULT_SITE_NAME,
  getAllowRegistration,
  getInteractionsEnabled,
  getPublicAccess,
  getStatus,
  getTempLinkSettings,
  type TempLinkSettings,
  setupGate,
} from './config';
import { bannedSession, optionalSession } from './session';
import { getPreferences } from './config';
import * as q from '../database/queries';
import { hasSecret, isVerified } from './totp';

export interface Bootstrap {
  success: true;
  status: 'UNINITIALIZED' | 'INITIALIZING' | 'INITIALIZED';
  initialized: boolean;
  needsPassword: boolean;
  authenticated: boolean;
  banned: { banned_until: number | null; ban_permanent: boolean } | null;
  public_access: boolean;
  allow_registration: boolean;
  interactions_enabled: boolean;
  temp_links: TempLinkSettings;
  user: {
    username: string;
    nickname: string | null;
    role: string;
    admin_granted: boolean;
    level: { id: number | null; name: string | null; color: string | null } | null;
    github_id: string;
    avatar_url: string | null;
  } | null;
  preferences: {
    timezone: string;
    theme: string;
    site_timezone: string;
    site_theme: string;
    own_timezone: string | null;
    own_theme: string | null;
    language: string;
    site_language: string;
    own_language: string | null;
    site_name: string;
  };
  counts: { articles: number };
  totp: { provisioned: boolean; verified: boolean };
  server_time: number;
}

export async function getBootstrap(env: Env, request: Request): Promise<Bootstrap> {
  const [status, gate, session, banned] = await Promise.all([
    getStatus(env),
    setupGate(env),
    optionalSession(env, request),
    bannedSession(env, request),
  ]);
  const basePreferences = await getPreferences(env);
  const publicAccess = status === 'INITIALIZED' && (await getPublicAccess(env));
  const allowRegistration = status === 'INITIALIZED' && (await getAllowRegistration(env));
  const interactionsEnabled = status === 'INITIALIZED' && (await getInteractionsEnabled(env));
  // The custom title belongs to the blog itself: signed-in readers and, when
  // the blog is public, anonymous visitors see it. While the blog is private
  // an anonymous caller only ever sees the product's default name.
  const preferences = {
    // Effective values: the account's own override wins over the site's.
    timezone: session?.user.pref_timezone ?? basePreferences.timezone,
    theme: session?.user.pref_theme ?? basePreferences.theme,
    site_timezone: basePreferences.timezone,
    site_theme: basePreferences.theme,
    own_timezone: session?.user.pref_timezone ?? null,
    own_theme: session?.user.pref_theme ?? null,
    language: session?.user.pref_language ?? basePreferences.language,
    site_language: basePreferences.language,
    own_language: session?.user.pref_language ?? null,
    site_name:
      session || publicAccess
        ? ((await q.configGet(env, CONFIG_KEYS.siteName)) ?? DEFAULT_SITE_NAME)
        : DEFAULT_SITE_NAME,
  };
  const articles = await q.countArticles(env, {
    userId: session?.user.id ?? null,
    isAdmin: session?.user.role === 'admin',
  });
  const [provisioned, verified] = await Promise.all([hasSecret(env), isVerified(env)]);

  return {
    success: true,
    status,
    initialized: status === 'INITIALIZED',
    needsPassword: gate.required,
    authenticated: Boolean(session),
    banned,
    public_access: publicAccess,
    allow_registration: allowRegistration,
    interactions_enabled: interactionsEnabled,
    temp_links:
      status === 'INITIALIZED'
        ? await getTempLinkSettings(env)
        : { enabled: false, allow_permanent: false, max_hours: 0 },
    user: session
      ? {
          username: session.user.username,
          nickname: session.user.nickname,
          role: session.user.role,
          admin_granted: Boolean(session.user.admin_granted),
          level:
            session.user.role === 'admin'
              ? { id: null, name: session.user.admin_granted ? '授权管理' : '管理员', color: 'gold' }
              : session.user.level_id
                ? {
                    id: session.user.level_id,
                    name: session.user.level_name,
                    color: session.user.level_color,
                  }
                : null,
          github_id: session.user.github_id,
          avatar_url: session.user.avatar_url,
        }
      : null,
    preferences,
    counts: { articles },
    totp: { provisioned, verified },
    server_time: Math.floor(Date.now() / 1000),
  };
}

/** Read one config value without importing the whole config module everywhere. */
export async function getConfigValueSafe(env: Env, key: string): Promise<string | null> {
  return q.configGet(env, key);
}
