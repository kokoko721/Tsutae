/**
 * Public pre-login info + preference helpers.
 *
 * Deliberately exposes nothing beyond: initialization status, whether the
 * optional setup password is required, and whether this request has a valid
 * session. Article data never flows through here.
 */

import type { Env } from '../types';
import { CONFIG_KEYS, getStatus, setupGate } from './config';
import { optionalSession } from './session';
import { getPreferences } from './config';
import * as q from '../database/queries';
import { hasSecret, isVerified } from './totp';

export interface Bootstrap {
  success: true;
  status: 'UNINITIALIZED' | 'INITIALIZING' | 'INITIALIZED';
  initialized: boolean;
  needsPassword: boolean;
  authenticated: boolean;
  user: { username: string; github_id: string; avatar_url: string | null } | null;
  preferences: { timezone: string; theme: string; site_name: string };
  counts: { articles: number };
  totp: { provisioned: boolean; verified: boolean };
  server_time: number;
}

export async function getBootstrap(env: Env, request: Request): Promise<Bootstrap> {
  const [status, gate, session] = await Promise.all([
    getStatus(env),
    setupGate(env),
    optionalSession(env, request),
  ]);
  const basePreferences = await getPreferences(env);
  // The custom title is part of the private reader, so anonymous callers
  // only ever see the product's default name.
  const preferences = {
    ...basePreferences,
    site_name: session ? ((await q.configGet(env, CONFIG_KEYS.siteName)) ?? 'InfoToday') : 'InfoToday',
  };
  const articles = await q.countArticles(env);
  const [provisioned, verified] = await Promise.all([hasSecret(env), isVerified(env)]);

  return {
    success: true,
    status,
    initialized: status === 'INITIALIZED',
    needsPassword: gate.required,
    authenticated: Boolean(session),
    user: session
      ? {
          username: session.user.username,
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
