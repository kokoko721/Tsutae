/**
 * Data access layer — the only module that owns raw SQL.
 *
 * Every concurrency- or security-sensitive write is a single atomic, conditional
 * statement so the rest of the code base cannot turn it into a
 * read-then-write race.
 */

import type {
  ArticleMeta,
  ArticleRecord,
  AuthorizedUser,
  Env,
  SecurityConfigRow,
  SessionRow,
  SetupStatus,
} from '../types';
import { nowSeconds } from '../utils/time';

type Row<T> = T | null;

async function run(env: Env, sql: string, ...bindings: unknown[]) {
  return env.DB.prepare(sql).bind(...bindings).run();
}

async function one<T>(env: Env, sql: string, ...bindings: unknown[]): Promise<Row<T>> {
  return env.DB.prepare(sql).bind(...bindings).first<T>();
}

async function all<T>(env: Env, sql: string, ...bindings: unknown[]): Promise<T[]> {
  const res = await env.DB.prepare(sql).bind(...bindings).all<T>();
  return res.results ?? [];
}

function changes(res: { meta?: { changes?: number } }): number {
  return res.meta?.changes ?? 0;
}

// ---------------------------------------------------------------------------
// system_config
// ---------------------------------------------------------------------------

export const STATUS_KEY = 'setup_status';

export async function readStatus(env: Env): Promise<SetupStatus | null> {
  const row = await one<{ value: string }>(
    env,
    'SELECT value FROM system_config WHERE key = ?',
    STATUS_KEY
  );
  return row ? (row.value as SetupStatus) : null;
}

export async function seedStatus(env: Env, value: SetupStatus = 'UNINITIALIZED'): Promise<void> {
  await run(
    env,
    'INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)',
    STATUS_KEY,
    value,
    nowSeconds()
  );
}

/**
 * Atomic single-winner transition. Reverse moves are impossible because `from`
 * has to match the current value.
 */
export async function transitionStatus(
  env: Env,
  from: SetupStatus,
  to: SetupStatus
): Promise<boolean> {
  const res = await run(
    env,
    'UPDATE system_config SET value = ?, updated_at = ? WHERE key = ? AND value = ?',
    to,
    nowSeconds(),
    STATUS_KEY,
    from
  );
  return changes(res) === 1;
}

export async function configGet(env: Env, key: string): Promise<string | null> {
  const row = await one<{ value: string }>(
    env,
    'SELECT value FROM system_config WHERE key = ?',
    key
  );
  return row?.value ?? null;
}

export async function configSet(env: Env, key: string, value: string): Promise<void> {
  await run(
    env,
    `INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value,
    nowSeconds()
  );
}

export async function configDelete(env: Env, key: string): Promise<void> {
  await run(env, 'DELETE FROM system_config WHERE key = ?', key);
}

// ---------------------------------------------------------------------------
// authorized_user — exactly one row, ever
// ---------------------------------------------------------------------------

export async function countAuthorizedUsers(env: Env): Promise<number> {
  const row = await one<{ n: number }>(env, 'SELECT COUNT(*) AS n FROM authorized_user');
  return row?.n ?? 0;
}

/** `WHERE NOT EXISTS` makes a second account impossible even under a race. */
export async function insertSoleAuthorizedUser(
  env: Env,
  user: { github_id: string; username: string; avatar_url: string | null }
): Promise<boolean> {
  const res = await run(
    env,
    `INSERT INTO authorized_user (github_id, username, avatar_url, created_at)
     SELECT ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM authorized_user)`,
    user.github_id,
    user.username,
    user.avatar_url,
    nowSeconds()
  );
  return changes(res) === 1;
}

export async function getAuthorizedUserByGithubId(
  env: Env,
  githubId: string
): Promise<AuthorizedUser | null> {
  return one<AuthorizedUser>(
    env,
    'SELECT id, github_id, username, avatar_url, created_at FROM authorized_user WHERE github_id = ?',
    githubId
  );
}

export async function getAuthorizedUserById(env: Env, id: number): Promise<AuthorizedUser | null> {
  return one<AuthorizedUser>(
    env,
    'SELECT id, github_id, username, avatar_url, created_at FROM authorized_user WHERE id = ?',
    id
  );
}

export async function getAnyAuthorizedUser(env: Env): Promise<AuthorizedUser | null> {
  return one<AuthorizedUser>(
    env,
    'SELECT id, github_id, username, avatar_url, created_at FROM authorized_user ORDER BY id LIMIT 1'
  );
}

/** Only reachable while the wizard is incomplete (guarded by the caller). */
export async function clearAuthorizedUsers(env: Env): Promise<void> {
  await run(env, 'DELETE FROM authorized_user');
}

/** Keeps identity on the numeric id while refreshing display fields on login. */
export async function refreshAuthorizedUser(
  env: Env,
  id: number,
  profile: { username: string; avatar_url: string | null }
): Promise<void> {
  await run(
    env,
    'UPDATE authorized_user SET username = ?, avatar_url = ? WHERE id = ?',
    profile.username,
    profile.avatar_url,
    id
  );
}

// ---------------------------------------------------------------------------
// security_config (encrypted TOTP + replay watermark)
// ---------------------------------------------------------------------------

export async function ensureSecurityRow(env: Env): Promise<void> {
  await run(
    env,
    'INSERT OR IGNORE INTO security_config (id, encrypted_totp_secret, totp_verified, last_used_totp_step, updated_at) VALUES (1, ?, 0, NULL, ?)',
    '',
    nowSeconds()
  );
}

export async function readSecurity(env: Env): Promise<SecurityConfigRow | null> {
  return one<SecurityConfigRow>(
    env,
    'SELECT id, encrypted_totp_secret, totp_verified, last_used_totp_step, updated_at FROM security_config WHERE id = 1'
  );
}

/**
 * Install / replace the active secret. `resetWatermark` is what makes an old
 * secret's codes useless immediately after a rotation.
 */
export async function writeTotpSecret(
  env: Env,
  encrypted: string,
  options: { resetWatermark?: boolean; verified?: boolean } = {}
): Promise<void> {
  const watermark = options.resetWatermark ? 'NULL' : 'last_used_totp_step';
  const verified = options.verified === undefined ? 'totp_verified' : options.verified ? '1' : '0';
  await run(
    env,
    `UPDATE security_config
        SET encrypted_totp_secret = ?,
            last_used_totp_step = ${watermark},
            totp_verified = ${verified},
            updated_at = ?
      WHERE id = 1`,
    encrypted,
    nowSeconds()
  );
}

export async function markTotpVerified(env: Env): Promise<void> {
  await run(
    env,
    'UPDATE security_config SET totp_verified = 1, updated_at = ? WHERE id = 1',
    nowSeconds()
  );
}

/**
 * Atomic anti-replay claim: only one caller may move the watermark forward, so a
 * captured code can never be spent twice.
 */
export async function claimTotpStep(env: Env, step: number): Promise<boolean> {
  const res = await run(
    env,
    `UPDATE security_config SET last_used_totp_step = ?, updated_at = ?
      WHERE id = 1 AND (last_used_totp_step IS NULL OR last_used_totp_step < ?)`,
    step,
    nowSeconds(),
    step
  );
  return changes(res) === 1;
}

export async function lastUsedTotpStep(env: Env): Promise<number | null> {
  const row = await one<{ last_used_totp_step: number | null }>(
    env,
    'SELECT last_used_totp_step FROM security_config WHERE id = 1'
  );
  return row?.last_used_totp_step ?? null;
}

export async function clearSecurity(env: Env): Promise<void> {
  await run(env, 'DELETE FROM security_config WHERE id = 1');
}

// ---------------------------------------------------------------------------
// articles (index rows only; bodies live in R2)
// ---------------------------------------------------------------------------

export async function insertArticle(env: Env, article: ArticleRecord): Promise<void> {
  await run(
    env,
    'INSERT INTO articles (id, title, object_key, created_at) VALUES (?, ?, ?, ?)',
    article.id,
    article.title,
    article.object_key,
    article.created_at
  );
}

export async function getArticleRecord(env: Env, id: string): Promise<ArticleRecord | null> {
  return one<ArticleRecord>(
    env,
    'SELECT id, title, object_key, created_at FROM articles WHERE id = ?',
    id
  );
}

export async function listArticleMeta(env: Env, limit: number, offset: number): Promise<ArticleMeta[]> {
  return all<ArticleMeta>(
    env,
    'SELECT id, title, created_at FROM articles ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
    limit,
    offset
  );
}

export async function countArticles(env: Env): Promise<number> {
  const row = await one<{ n: number }>(env, 'SELECT COUNT(*) AS n FROM articles');
  return row?.n ?? 0;
}

export async function latestArticleRecord(env: Env): Promise<ArticleRecord | null> {
  return one<ArticleRecord>(
    env,
    'SELECT id, title, object_key, created_at FROM articles ORDER BY created_at DESC, id DESC LIMIT 1'
  );
}

/** Flat newest-first index used to build the archive tree. */
export async function articleIndex(env: Env, limit: number): Promise<ArticleMeta[]> {
  return all<ArticleMeta>(
    env,
    'SELECT id, title, created_at FROM articles ORDER BY created_at DESC, id DESC LIMIT ?',
    limit
  );
}

// ---------------------------------------------------------------------------
// sessions — D1 stores hex(sha256(cookie token)) only
// ---------------------------------------------------------------------------

export async function insertSession(
  env: Env,
  session: { id: string; user_id: number; expires_at: number }
): Promise<void> {
  await run(
    env,
    'INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    session.id,
    session.user_id,
    session.expires_at,
    nowSeconds()
  );
}

export async function getSession(env: Env, id: string): Promise<SessionRow | null> {
  return one<SessionRow>(
    env,
    'SELECT id, user_id, expires_at, created_at FROM sessions WHERE id = ?',
    id
  );
}

export async function deleteSession(env: Env, id: string): Promise<void> {
  await run(env, 'DELETE FROM sessions WHERE id = ?', id);
}

export async function deleteExpiredSessions(env: Env): Promise<void> {
  await run(env, 'DELETE FROM sessions WHERE expires_at < ?', nowSeconds());
}

export async function deleteAllSessions(env: Env): Promise<number> {
  const res = await run(env, 'DELETE FROM sessions WHERE 1 = 1');
  return changes(res);
}

// ---------------------------------------------------------------------------
// oauth_states
// ---------------------------------------------------------------------------

export async function insertOAuthState(
  env: Env,
  state: { id: string; purpose: string; setup_ref: string | null; expires_at: number }
): Promise<void> {
  await run(
    env,
    'INSERT INTO oauth_states (id, purpose, setup_ref, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    state.id,
    state.purpose,
    state.setup_ref,
    state.expires_at,
    nowSeconds()
  );
}

export async function peekOAuthState(
  env: Env,
  id: string
): Promise<{ purpose: string; setup_ref: string | null; expires_at: number } | null> {
  return one<{ purpose: string; setup_ref: string | null; expires_at: number }>(
    env,
    'SELECT purpose, setup_ref, expires_at FROM oauth_states WHERE id = ?',
    id
  );
}

/** The conditional DELETE is the single-use claim. */
export async function consumeOAuthState(env: Env, id: string): Promise<boolean> {
  const res = await run(
    env,
    'DELETE FROM oauth_states WHERE id = ? AND expires_at > ?',
    id,
    nowSeconds()
  );
  return changes(res) === 1;
}

export async function pruneOAuthStates(env: Env): Promise<void> {
  await run(env, 'DELETE FROM oauth_states WHERE expires_at < ?', nowSeconds());
}

// ---------------------------------------------------------------------------
// setup_sessions
// ---------------------------------------------------------------------------

export interface SetupSessionRow {
  id: string;
  stage: string;
  expires_at: number;
}

export async function upsertSetupSession(
  env: Env,
  session: { id: string; stage: string; expires_at: number }
): Promise<void> {
  const ts = nowSeconds();
  await run(
    env,
    `INSERT INTO setup_sessions (id, stage, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       stage = excluded.stage,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
    session.id,
    session.stage,
    session.expires_at,
    ts,
    ts
  );
}

export async function getSetupSession(env: Env, id: string): Promise<SetupSessionRow | null> {
  return one<SetupSessionRow>(
    env,
    'SELECT id, stage, expires_at FROM setup_sessions WHERE id = ?',
    id
  );
}

export async function touchSetupSession(
  env: Env,
  id: string,
  stage: string,
  expiresAt: number
): Promise<void> {
  await run(
    env,
    'UPDATE setup_sessions SET stage = ?, expires_at = ?, updated_at = ? WHERE id = ?',
    stage,
    expiresAt,
    nowSeconds(),
    id
  );
}

export async function deleteSetupSession(env: Env, id: string): Promise<void> {
  await run(env, 'DELETE FROM setup_sessions WHERE id = ?', id);
}

export async function deleteAllSetupSessions(env: Env): Promise<void> {
  await run(env, 'DELETE FROM setup_sessions');
}

// ---------------------------------------------------------------------------
// rate_limit_buckets
// ---------------------------------------------------------------------------

export interface RateRow {
  count: number;
  window_started_at: number;
  window_seconds: number;
}

/** Atomic fixed-window increment (one statement, safe across isolates). */
export async function bumpRateBucket(
  env: Env,
  bucket: string,
  windowSeconds: number
): Promise<RateRow | null> {
  const now = nowSeconds();
  await run(
    env,
    `INSERT INTO rate_limit_buckets (bucket, count, window_started_at, window_seconds)
     VALUES (?, 1, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE
         WHEN (? - rate_limit_buckets.window_started_at) < rate_limit_buckets.window_seconds
         THEN rate_limit_buckets.count + 1 ELSE 1 END,
       window_started_at = CASE
         WHEN (? - rate_limit_buckets.window_started_at) < rate_limit_buckets.window_seconds
         THEN rate_limit_buckets.window_started_at ELSE ? END,
       window_seconds = excluded.window_seconds`,
    bucket,
    now,
    windowSeconds,
    now,
    now,
    now
  );
  return one<RateRow>(
    env,
    'SELECT count, window_started_at, window_seconds FROM rate_limit_buckets WHERE bucket = ?',
    bucket
  );
}

export async function peekRateBucket(env: Env, bucket: string): Promise<RateRow | null> {
  return one<RateRow>(
    env,
    'SELECT count, window_started_at, window_seconds FROM rate_limit_buckets WHERE bucket = ?',
    bucket
  );
}

export async function resetRateBucket(env: Env, bucket: string): Promise<void> {
  await run(env, 'DELETE FROM rate_limit_buckets WHERE bucket = ?', bucket);
}
