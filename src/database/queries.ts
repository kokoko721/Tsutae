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
// authorized_user — the bound account(s); the first one is the administrator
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
    `INSERT INTO authorized_user (github_id, username, role, avatar_url, created_at)
     SELECT ?, ?, 'admin', ?, ?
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
    `SELECT ${USER_COLUMNS} FROM authorized_user u LEFT JOIN user_levels l ON l.id = u.level_id WHERE u.github_id = ?`,
    githubId
  );
}

export async function getAuthorizedUserById(env: Env, id: number): Promise<AuthorizedUser | null> {
  return one<AuthorizedUser>(
    env,
    `SELECT ${USER_COLUMNS} FROM authorized_user u LEFT JOIN user_levels l ON l.id = u.level_id WHERE u.id = ?`,
    id
  );
}

export async function getAnyAuthorizedUser(env: Env): Promise<AuthorizedUser | null> {
  return one<AuthorizedUser>(
    env,
    `SELECT ${USER_COLUMNS} FROM authorized_user u LEFT JOIN user_levels l ON l.id = u.level_id ORDER BY u.id LIMIT 1`
  );
}

/** Only reachable while the wizard is incomplete (guarded by the caller). */
export async function clearAuthorizedUsers(env: Env): Promise<void> {
  await run(env, 'DELETE FROM authorized_user');
}

/** Keeps identity on the numeric id while refreshing display fields on login. */
const USER_COLUMNS =
  'u.id, u.github_id, u.username, u.nickname, u.role, u.admin_granted, u.level_id, ' +
  'l.name AS level_name, l.color AS level_color, ' +
  'u.avatar_url, u.pref_theme, u.pref_timezone, u.pref_language, u.banned_until, u.ban_permanent, u.created_at';
const USER_FROM = 'authorized_user u LEFT JOIN user_levels l ON l.id = u.level_id';

/** A brand-new account from open registration. Always a regular user. */
export async function insertRegisteredUser(
  env: Env,
  user: { github_id: string; username: string; avatar_url: string | null }
): Promise<AuthorizedUser | null> {
  await run(
    env,
    `INSERT OR IGNORE INTO authorized_user (github_id, username, role, avatar_url, created_at)
     VALUES (?, ?, 'user', ?, ?)`,
    user.github_id,
    user.username,
    user.avatar_url,
    nowSeconds()
  );
  return getAuthorizedUserByGithubId(env, user.github_id);
}

/** Admin user list. Search matches id, GitHub id, username or nickname —
 *  nicknames may repeat, so the id is what tells accounts apart. */
export async function listUsers(env: Env, search: string, limit: number): Promise<AuthorizedUser[]> {
  const term = search.trim();
  if (!term) {
    return all<AuthorizedUser>(
      env,
      `SELECT ${USER_COLUMNS} FROM ${USER_FROM} ORDER BY u.id LIMIT ?`,
      limit
    );
  }
  const like = `%${term.replace(/[%_\\]/g, '\\$&')}%`;
  return all<AuthorizedUser>(
    env,
    `SELECT ${USER_COLUMNS} FROM ${USER_FROM}
      WHERE CAST(u.id AS TEXT) = ? OR u.github_id = ?
         OR u.username LIKE ? ESCAPE '\\' OR u.nickname LIKE ? ESCAPE '\\'
      ORDER BY u.id LIMIT ?`,
    term,
    term,
    like,
    like,
    limit
  );
}

export async function countUsers(env: Env): Promise<number> {
  const row = await one<{ n: number }>(env, 'SELECT COUNT(*) AS n FROM authorized_user');
  return row?.n ?? 0;
}

// --- custom user levels （用户层级） ---

export interface LevelRow {
  id: number;
  name: string;
  color: string;
  user_count: number;
  created_at: number;
}

export async function listLevels(env: Env): Promise<LevelRow[]> {
  return all<LevelRow>(
    env,
    `SELECT l.id, l.name, l.color, l.created_at,
            (SELECT COUNT(*) FROM authorized_user u WHERE u.level_id = l.id) AS user_count
       FROM user_levels l ORDER BY l.id`
  );
}

export async function getLevel(env: Env, id: number): Promise<LevelRow | null> {
  const rows = await listLevels(env);
  return rows.find((l) => l.id === id) ?? null;
}

export async function insertLevel(
  env: Env,
  name: string,
  color: string
): Promise<LevelRow | null> {
  const res = await run(
    env,
    'INSERT INTO user_levels (name, color, created_at) VALUES (?, ?, ?)',
    name,
    color,
    nowSeconds()
  );
  const id = (res.meta as { last_row_id?: number } | undefined)?.last_row_id;
  return id ? getLevel(env, id) : null;
}

export async function updateLevel(
  env: Env,
  id: number,
  name: string,
  color: string
): Promise<void> {
  await run(env, 'UPDATE user_levels SET name = ?, color = ? WHERE id = ?', name, color, id);
}

/** Deleting a level returns its members to ordinary users. */
export async function deleteLevel(env: Env, id: number): Promise<void> {
  await run(env, 'UPDATE authorized_user SET level_id = NULL WHERE level_id = ?', id);
  await run(env, 'DELETE FROM article_level_acl WHERE level_id = ?', id);
  await run(env, 'DELETE FROM default_reader_level_acl WHERE level_id = ?', id);
  await run(env, 'DELETE FROM user_levels WHERE id = ?', id);
}

/** Assign a level: 'admin' grants the administrator role, a level id sets
 *  that badge, null returns the account to an ordinary user. */
export async function setUserLevel(
  env: Env,
  userId: number,
  level: 'admin' | number | null
): Promise<void> {
  if (level === 'admin') {
    await run(env, "UPDATE authorized_user SET role = 'admin', admin_granted = 1, level_id = NULL WHERE id = ?", userId);
  } else if (level === null) {
    await run(env, "UPDATE authorized_user SET role = 'user', admin_granted = 0, level_id = NULL WHERE id = ?", userId);
  } else {
    await run(env, "UPDATE authorized_user SET role = 'user', admin_granted = 0, level_id = ? WHERE id = ?", level, userId);
  }
}

export async function setBan(
  env: Env,
  id: number,
  bannedUntil: number | null,
  permanent: boolean
): Promise<void> {
  await run(
    env,
    'UPDATE authorized_user SET banned_until = ?, ban_permanent = ? WHERE id = ?',
    bannedUntil,
    permanent ? 1 : 0,
    id
  );
}

export async function deleteSessionsForUser(env: Env, userId: number): Promise<number> {
  const res = await run(env, 'DELETE FROM sessions WHERE user_id = ?', userId);
  return changes(res);
}

/** Thorough deletion: sessions, article list entries, then the account. */
export async function deleteUser(env: Env, id: number): Promise<void> {
  await run(env, 'DELETE FROM sessions WHERE user_id = ?', id);
  await run(env, 'DELETE FROM article_acl WHERE user_id = ?', id);
  await run(env, 'DELETE FROM default_reader_acl WHERE user_id = ?', id);
  await run(env, 'DELETE FROM tag_acl WHERE user_id = ?', id);
  await run(env, 'DELETE FROM new_tag_acl WHERE user_id = ?', id);
  await run(env, 'DELETE FROM user_tag_prefs WHERE user_id = ?', id);
  await run(env, 'DELETE FROM article_likes WHERE user_id = ?', id);
  await run(env, 'DELETE FROM article_comment_likes WHERE user_id = ?', id);
  await run(
    env,
    `DELETE FROM article_comment_likes
      WHERE comment_id IN (SELECT id FROM article_comments WHERE user_id = ?)`,
    id
  );
  // Replies to this account's comments go with them; replies *by* others
  // that merely answered this account keep their text, prefix cleared.
  await run(
    env,
    `DELETE FROM article_comments
      WHERE parent_id IN (SELECT id FROM article_comments WHERE user_id = ? AND parent_id IS NULL)`,
    id
  );
  await run(env, 'UPDATE article_comments SET reply_to_user_id = NULL WHERE reply_to_user_id = ?', id);
  await run(env, 'DELETE FROM article_comments WHERE user_id = ?', id);
  await run(env, 'DELETE FROM authorized_user WHERE id = ?', id);
}

export async function updateNickname(env: Env, id: number, nickname: string): Promise<void> {
  await run(env, 'UPDATE authorized_user SET nickname = ? WHERE id = ?', nickname, id);
}

/** Own theme/timezone overrides; null clears back to the site setting. */
export async function updateUserPreferences(
  env: Env,
  id: number,
  prefs: { theme?: string | null; timezone?: string | null; language?: string | null }
): Promise<void> {
  if (prefs.theme !== undefined) {
    await run(env, 'UPDATE authorized_user SET pref_theme = ? WHERE id = ?', prefs.theme, id);
  }
  if (prefs.timezone !== undefined) {
    await run(env, 'UPDATE authorized_user SET pref_timezone = ? WHERE id = ?', prefs.timezone, id);
  }
  if (prefs.language !== undefined) {
    await run(env, 'UPDATE authorized_user SET pref_language = ? WHERE id = ?', prefs.language, id);
  }
}

export interface OwnCommentRow {
  id: number;
  article_id: string;
  article_title: string;
  parent_id: number | null;
  content: string;
  created_at: number;
}

/** The account's own comments, newest first, for the 评论足迹 level. */
export async function listOwnComments(
  env: Env,
  userId: number,
  limit: number,
  offset: number
): Promise<OwnCommentRow[]> {
  return all<OwnCommentRow>(
    env,
    `SELECT c.id, c.article_id, a.title AS article_title, c.parent_id,
            c.content, c.created_at
     FROM article_comments c JOIN articles a ON a.id = c.article_id
     WHERE c.user_id = ?
     ORDER BY c.created_at DESC, c.id DESC
     LIMIT ? OFFSET ?`,
    userId,
    limit,
    offset
  );
}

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

export async function insertArticle(
  env: Env,
  article: Omit<ArticleRecord, 'visibility' | 'acl_kind' | 'comments_enabled'>
): Promise<void> {
  await run(
    env,
    'INSERT INTO articles (id, title, object_key, created_at) VALUES (?, ?, ?, ?)',
    article.id,
    article.title,
    article.object_key,
    article.created_at
  );
}

const ARTICLE_COLUMNS =
  'a.id, a.title, a.object_key, a.visibility, a.acl_kind, a.comments_enabled, a.created_at';

/** Who is reading: an account id (null for a guest) and the admin bypass. */
export interface Viewer {
  userId: number | null;
  isAdmin: boolean;
}

/**
 * The black/white-list rule as one SQL condition, shared by every read so
 * lists, the archive, counts and single articles can never disagree.
 */
function visibleCondition(
  viewer: Viewer,
  applyPrefs = false
): { sql: string; bindings: unknown[] } {
  if (viewer.isAdmin) {
    if (!applyPrefs || viewer.userId === null) return { sql: '1 = 1', bindings: [] };
    return {
      sql: `(NOT EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id)
        OR EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id
          AND NOT EXISTS (SELECT 1 FROM user_tag_prefs p
            WHERE p.user_id = ? AND p.tag_id = at.tag_id AND p.visible = 0)))`,
      bindings: [viewer.userId],
    };
  }
  const uid = viewer.userId;
  // The viewer's level id (0 = ordinary user), resolved in SQL so every
  // caller stays in agreement. Guests (uid NULL) match no list at all:
  // every black/white-list mode, per-article or default, requires sign-in.
  const levelOf = 'COALESCE((SELECT level_id FROM authorized_user WHERE id = ?), 0)';
  const mode = "(SELECT value FROM system_config WHERE key = 'default_readers_mode')";
  // Tag gate: an article passes when it has no tags, or any one of its tags
  // is open to this viewer under that tag's own default-readers rule.
  const tagGate = `(
      NOT EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id)
      OR EXISTS (
        SELECT 1 FROM article_tags at JOIN tags t ON t.id = at.tag_id
        WHERE at.article_id = a.id AND (
          t.default_mode = 'site'
          OR (t.default_mode = 'user_whitelist' AND ? IS NOT NULL AND EXISTS
                (SELECT 1 FROM tag_acl ta WHERE ta.tag_id = t.id AND ta.user_id = ?))
          OR (t.default_mode = 'user_blacklist' AND ? IS NOT NULL AND NOT EXISTS
                (SELECT 1 FROM tag_acl ta WHERE ta.tag_id = t.id AND ta.user_id = ?))
          OR (t.default_mode = 'level_whitelist' AND ? IS NOT NULL AND EXISTS
                (SELECT 1 FROM tag_level_acl tl WHERE tl.tag_id = t.id AND tl.level_id = ${levelOf}))
          OR (t.default_mode = 'level_blacklist' AND ? IS NOT NULL AND NOT EXISTS
                (SELECT 1 FROM tag_level_acl tl WHERE tl.tag_id = t.id AND tl.level_id = ${levelOf}))
        )
      )
    )`;
  // Content-display prefs (lists/archive/count/latest only, not direct
  // article links): shown when untagged, or at least one tag is not hidden.
  const prefsClause = applyPrefs
    ? ` AND (
      ? IS NULL
      OR NOT EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id)
      OR EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id
        AND NOT EXISTS (SELECT 1 FROM user_tag_prefs p
          WHERE p.user_id = ? AND p.tag_id = at.tag_id AND p.visible = 0))
    )`
    : '';
  return {
    sql: `((
      (a.visibility = 'default' AND (
        COALESCE(${mode}, 'site') = 'site'
        OR (${mode} = 'user_whitelist' AND ? IS NOT NULL AND EXISTS
              (SELECT 1 FROM default_reader_acl d WHERE d.user_id = ?))
        OR (${mode} = 'user_blacklist' AND ? IS NOT NULL AND NOT EXISTS
              (SELECT 1 FROM default_reader_acl d WHERE d.user_id = ?))
        OR (${mode} = 'level_whitelist' AND ? IS NOT NULL AND EXISTS
              (SELECT 1 FROM default_reader_level_acl d WHERE d.level_id = ${levelOf}))
        OR (${mode} = 'level_blacklist' AND ? IS NOT NULL AND NOT EXISTS
              (SELECT 1 FROM default_reader_level_acl d WHERE d.level_id = ${levelOf}))
      ))
      OR (a.visibility = 'blacklist' AND a.acl_kind = 'user' AND ? IS NOT NULL AND NOT EXISTS
            (SELECT 1 FROM article_acl acl WHERE acl.article_id = a.id AND acl.user_id = ?))
      OR (a.visibility = 'whitelist' AND a.acl_kind = 'user' AND ? IS NOT NULL AND EXISTS
            (SELECT 1 FROM article_acl acl WHERE acl.article_id = a.id AND acl.user_id = ?))
      OR (a.visibility = 'blacklist' AND a.acl_kind = 'level' AND ? IS NOT NULL AND NOT EXISTS
            (SELECT 1 FROM article_level_acl acl WHERE acl.article_id = a.id AND acl.level_id = ${levelOf}))
      OR (a.visibility = 'whitelist' AND a.acl_kind = 'level' AND ? IS NOT NULL AND EXISTS
            (SELECT 1 FROM article_level_acl acl WHERE acl.article_id = a.id AND acl.level_id = ${levelOf}))
    ) AND ${tagGate}${prefsClause})`,
    // 16 base + 8 tag gate, plus 2 when content-display prefs apply.
    bindings: applyPrefs
      ? Array(26).fill(uid)
      : Array(24).fill(uid),
  };
}

/** Articles a signed-out visitor can read: default visibility while the
 *  default-readers rule is unrestricted, and at least one tag (if any) is
 *  unrestricted too. Only these enter the discovery layer (sitemap, share
 *  cards); anything restricted stays out. */
export async function listPublicArticles(
  env: Env
): Promise<Array<{ id: string; title: string; created_at: number }>> {
  return all(
    env,
    `SELECT id, title, created_at FROM articles a
      WHERE a.visibility = 'default'
        AND COALESCE((SELECT value FROM system_config WHERE key = 'default_readers_mode'), 'site') = 'site'
        AND (
          NOT EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id)
          OR EXISTS (SELECT 1 FROM article_tags at JOIN tags t ON t.id = at.tag_id
            WHERE at.article_id = a.id AND t.default_mode = 'site')
        )
      ORDER BY a.created_at DESC
      LIMIT 5000`
  );
}

export async function getArticleRecord(env: Env, id: string): Promise<ArticleRecord | null> {
  return one<ArticleRecord>(
    env,
    'SELECT id, title, object_key, visibility, acl_kind, comments_enabled, created_at FROM articles WHERE id = ?',
    id
  );
}

export async function getVisibleArticleRecord(
  env: Env,
  id: string,
  viewer: Viewer
): Promise<ArticleRecord | null> {
  const cond = visibleCondition(viewer);
  return one<ArticleRecord>(
    env,
    `SELECT ${ARTICLE_COLUMNS} FROM articles a WHERE a.id = ? AND ${cond.sql}`,
    id,
    ...cond.bindings
  );
}

export async function listArticleMeta(
  env: Env,
  viewer: Viewer,
  limit: number,
  offset: number
): Promise<ArticleMeta[]> {
  const cond = visibleCondition(viewer, true);
  return all<ArticleMeta>(
    env,
    `SELECT a.id, a.title, a.created_at,
            (SELECT GROUP_CONCAT(t.name, '\u001f') FROM article_tags at JOIN tags t ON t.id = at.tag_id WHERE at.article_id = a.id) AS tag_names
       FROM articles a WHERE ${cond.sql}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`,
    ...cond.bindings,
    limit,
    offset
  );
}

export async function countArticles(env: Env, viewer?: Viewer): Promise<number> {
  if (!viewer) {
    const row = await one<{ n: number }>(env, 'SELECT COUNT(*) AS n FROM articles');
    return row?.n ?? 0;
  }
  const cond = visibleCondition(viewer, true);
  const row = await one<{ n: number }>(
    env,
    `SELECT COUNT(*) AS n FROM articles a WHERE ${cond.sql}`,
    ...cond.bindings
  );
  return row?.n ?? 0;
}

export async function latestArticleRecord(
  env: Env,
  viewer: Viewer
): Promise<ArticleRecord | null> {
  const cond = visibleCondition(viewer, true);
  return one<ArticleRecord>(
    env,
    `SELECT ${ARTICLE_COLUMNS} FROM articles a WHERE ${cond.sql}
      ORDER BY a.created_at DESC, a.id DESC LIMIT 1`,
    ...cond.bindings
  );
}

/** Flat newest-first index used to build the archive tree. */
export async function articleIndex(
  env: Env,
  viewer: Viewer,
  limit: number
): Promise<ArticleMeta[]> {
  const cond = visibleCondition(viewer, true);
  return all<ArticleMeta>(
    env,
    `SELECT a.id, a.title, a.created_at,
            (SELECT GROUP_CONCAT(t.name, '\u001f') FROM article_tags at JOIN tags t ON t.id = at.tag_id WHERE at.article_id = a.id) AS tag_names
       FROM articles a WHERE ${cond.sql}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
    ...cond.bindings,
    limit
  );
}

// --- tags -----------------------------------------------------------------

export interface TagRow {
  id: number;
  name: string;
  default_mode: string;
  created_at: number;
  article_count: number;
}

export async function listTags(env: Env): Promise<TagRow[]> {
  return all<TagRow>(
    env,
    `SELECT t.id, t.name, t.default_mode, t.created_at,
            (SELECT COUNT(*) FROM article_tags at WHERE at.tag_id = t.id) AS article_count
       FROM tags t ORDER BY t.name`
  );
}

export async function getTag(env: Env, id: number): Promise<TagRow | null> {
  return one<TagRow>(
    env,
    `SELECT t.id, t.name, t.default_mode, t.created_at,
            (SELECT COUNT(*) FROM article_tags at WHERE at.tag_id = t.id) AS article_count
       FROM tags t WHERE t.id = ?`,
    id
  );
}

/** Find or create a tag; a new tag inherits the new-tag default readers. */
export async function ensureTag(env: Env, name: string): Promise<number> {
  const existing = await one<{ id: number }>(env, 'SELECT id FROM tags WHERE name = ?', name);
  if (existing) return existing.id;
  const mode =
    (await configGet(env, 'new_tag_default_mode')) ?? 'site';
  await run(
    env,
    'INSERT INTO tags (name, default_mode, created_at) VALUES (?, ?, ?)',
    name,
    mode,
    nowSeconds()
  );
  const created = await one<{ id: number }>(env, 'SELECT id FROM tags WHERE name = ?', name);
  const id = created!.id;
  await run(env, 'INSERT INTO tag_acl (tag_id, user_id) SELECT ?, user_id FROM new_tag_acl', id);
  await run(
    env,
    'INSERT INTO tag_level_acl (tag_id, level_id) SELECT ?, level_id FROM new_tag_level_acl',
    id
  );
  return id;
}

export const UNCATEGORIZED = '未分类';

export async function attachTags(env: Env, articleId: string, names: string[]): Promise<void> {
  // 未分类 is exclusive: alone, or it replaces every other tag
  if (!names.length || names.includes(UNCATEGORIZED)) names = [UNCATEGORIZED];
  for (const name of names) {
    const tagId = await ensureTag(env, name);
    await run(
      env,
      'INSERT OR IGNORE INTO article_tags (article_id, tag_id) VALUES (?, ?)',
      articleId,
      tagId
    );
  }
}

export async function articleTagNames(env: Env, articleId: string): Promise<string[]> {
  const rows = await all<{ name: string }>(
    env,
    `SELECT t.name FROM article_tags at JOIN tags t ON t.id = at.tag_id
      WHERE at.article_id = ? ORDER BY t.name`,
    articleId
  );
  return rows.map((r) => r.name);
}

export async function setArticleTags(env: Env, articleId: string, tagIds: number[]): Promise<void> {
  const tags = await listTags(env);
  const uncat = tags.find((t) => t.name === UNCATEGORIZED);
  let ids = tagIds.filter((id) => tags.some((t) => t.id === id));
  if (!ids.length || (uncat && ids.includes(uncat.id))) ids = uncat ? [uncat.id] : [];
  await env.DB.prepare('DELETE FROM article_tags WHERE article_id=?').bind(articleId).run();
  for (const id of ids) {
    await env.DB.prepare('INSERT OR IGNORE INTO article_tags(article_id,tag_id) VALUES(?,?)')
      .bind(articleId, id).run();
  }
}

export async function renameTag(env: Env, id: number, name: string): Promise<void> {
  await run(env, 'UPDATE tags SET name = ? WHERE id = ?', name, id);
}

export async function deleteTag(env: Env, id: number): Promise<void> {
  await run(env, 'DELETE FROM article_tags WHERE tag_id = ?', id);
  await run(env, 'DELETE FROM tag_acl WHERE tag_id = ?', id);
  await run(env, 'DELETE FROM tag_level_acl WHERE tag_id = ?', id);
  await run(env, 'DELETE FROM user_tag_prefs WHERE tag_id = ?', id);
  await run(env, 'DELETE FROM tags WHERE id = ?', id);
  const uncat = await ensureTag(env, UNCATEGORIZED);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO article_tags(article_id, tag_id)
     SELECT a.id, ? FROM articles a
     WHERE NOT EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id)`
  ).bind(uncat).run();
}

export async function getTagReaders(
  env: Env,
  tagId: number
): Promise<{ mode: string; user_ids: number[]; level_ids: number[] }> {
  const tag = await getTag(env, tagId);
  const users = await all<{ user_id: number }>(
    env, 'SELECT user_id FROM tag_acl WHERE tag_id = ?', tagId);
  const levels = await all<{ level_id: number }>(
    env, 'SELECT level_id FROM tag_level_acl WHERE tag_id = ?', tagId);
  return {
    mode: tag?.default_mode ?? 'site',
    user_ids: users.map((r) => r.user_id),
    level_ids: levels.map((r) => r.level_id),
  };
}

export async function setTagReaders(
  env: Env,
  tagId: number,
  mode: string,
  userIds: number[],
  levelIds: number[]
): Promise<void> {
  await run(env, 'UPDATE tags SET default_mode = ? WHERE id = ?', mode, tagId);
  await run(env, 'DELETE FROM tag_acl WHERE tag_id = ?', tagId);
  await run(env, 'DELETE FROM tag_level_acl WHERE tag_id = ?', tagId);
  for (const uid of userIds) {
    await run(env, 'INSERT OR IGNORE INTO tag_acl (tag_id, user_id) VALUES (?, ?)', tagId, uid);
  }
  for (const lid of levelIds) {
    await run(env, 'INSERT OR IGNORE INTO tag_level_acl (tag_id, level_id) VALUES (?, ?)', tagId, lid);
  }
}

export async function getNewTagReaders(
  env: Env
): Promise<{ mode: string; user_ids: number[]; level_ids: number[] }> {
  const mode = (await configGet(env, 'new_tag_default_mode')) ?? 'site';
  const users = await all<{ user_id: number }>(env, 'SELECT user_id FROM new_tag_acl');
  const levels = await all<{ level_id: number }>(env, 'SELECT level_id FROM new_tag_level_acl');
  return { mode, user_ids: users.map((r) => r.user_id), level_ids: levels.map((r) => r.level_id) };
}

export async function setNewTagReaders(
  env: Env,
  mode: string,
  userIds: number[],
  levelIds: number[]
): Promise<void> {
  await configSet(env, 'new_tag_default_mode', mode);
  await run(env, 'DELETE FROM new_tag_acl');
  await run(env, 'DELETE FROM new_tag_level_acl');
  for (const uid of userIds) {
    await run(env, 'INSERT OR IGNORE INTO new_tag_acl (user_id) VALUES (?)', uid);
  }
  for (const lid of levelIds) {
    await run(env, 'INSERT OR IGNORE INTO new_tag_level_acl (level_id) VALUES (?)', lid);
  }
}

/** Tags open to this viewer, with their own display choice. */
export async function listViewerTags(
  env: Env,
  viewer: Viewer
): Promise<Array<{ id: number; name: string; visible: boolean }>> {
  const rows = await listTags(env);
  if (viewer.isAdmin) {
    const prefs = viewer.userId
      ? await all<{ tag_id: number; visible: number }>(
          env, 'SELECT tag_id, visible FROM user_tag_prefs WHERE user_id = ?', viewer.userId)
      : [];
    const map = new Map(prefs.map((p) => [p.tag_id, p.visible === 1]));
    return rows.map((t) => ({ id: t.id, name: t.name, visible: map.get(t.id) ?? true }));
  }
  const uid = viewer.userId;
  const levelRow = uid
    ? await one<{ level_id: number | null }>(
        env, 'SELECT level_id FROM authorized_user WHERE id = ?', uid)
    : null;
  const levelId = levelRow?.level_id ?? 0;
  const prefs = uid
    ? await all<{ tag_id: number; visible: number }>(
        env, 'SELECT tag_id, visible FROM user_tag_prefs WHERE user_id = ?', uid)
    : [];
  const prefMap = new Map(prefs.map((p) => [p.tag_id, p.visible === 1]));
  const out: Array<{ id: number; name: string; visible: boolean }> = [];
  for (const tag of rows) {
    let open = tag.default_mode === 'site';
    if (!open && uid !== null) {
      const readers = await getTagReaders(env, tag.id);
      if (tag.default_mode === 'user_whitelist') open = readers.user_ids.includes(uid);
      else if (tag.default_mode === 'user_blacklist') open = !readers.user_ids.includes(uid);
      else if (tag.default_mode === 'level_whitelist') open = readers.level_ids.includes(levelId);
      else if (tag.default_mode === 'level_blacklist') open = !readers.level_ids.includes(levelId);
    }
    if (open) out.push({ id: tag.id, name: tag.name, visible: prefMap.get(tag.id) ?? true });
  }
  return out;
}

export async function setTagPref(
  env: Env,
  userId: number,
  tagId: number,
  visible: boolean
): Promise<void> {
  await run(
    env,
    `INSERT INTO user_tag_prefs (user_id, tag_id, visible) VALUES (?, ?, ?)
     ON CONFLICT(user_id, tag_id) DO UPDATE SET visible = excluded.visible`,
    userId,
    tagId,
    visible ? 1 : 0
  );
}

// --- article administration (administrator only, enforced by the routes) ---

export interface AdminArticleRow extends ArticleMeta {
  visibility: string;
  acl_kind: string;
  comments_enabled: number;
  acl_count: number;
  like_count: number;
  comment_count: number;
}

export async function listAdminArticles(
  env: Env,
  limit: number,
  search = ''
): Promise<AdminArticleRow[]> {
  const needle = search.trim();
  const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return all<AdminArticleRow>(
    env,
    `SELECT a.id, a.title, a.created_at, a.visibility, a.acl_kind, a.comments_enabled,
            (SELECT COUNT(*) FROM article_acl acl WHERE acl.article_id = a.id)
              + (SELECT COUNT(*) FROM article_level_acl acl WHERE acl.article_id = a.id) AS acl_count,
            (SELECT COUNT(*) FROM article_likes l WHERE l.article_id = a.id) AS like_count,
            (SELECT COUNT(*) FROM article_comments c WHERE c.article_id = a.id) AS comment_count
       FROM articles a
      WHERE (? = '' OR a.title LIKE ? ESCAPE '\\' OR a.id = ?)
      ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
    needle,
    like,
    needle,
    limit
  );
}

export async function getArticleAclUserIds(env: Env, articleId: string): Promise<number[]> {
  const rows = await all<{ user_id: number }>(
    env,
    'SELECT user_id FROM article_acl WHERE article_id = ? ORDER BY user_id',
    articleId
  );
  return rows.map((r) => r.user_id);
}

export async function getArticleAclLevelIds(env: Env, articleId: string): Promise<number[]> {
  const rows = await all<{ level_id: number }>(
    env,
    'SELECT level_id FROM article_level_acl WHERE article_id = ? ORDER BY level_id',
    articleId
  );
  return rows.map((r) => r.level_id);
}

export async function setArticleVisibility(
  env: Env,
  articleId: string,
  visibility: string,
  aclKind: 'user' | 'level',
  userIds: number[],
  levelIds: number[]
): Promise<void> {
  const statements = [
    env.DB.prepare('UPDATE articles SET visibility = ?, acl_kind = ? WHERE id = ?').bind(
      visibility,
      aclKind,
      articleId
    ),
    env.DB.prepare('DELETE FROM article_acl WHERE article_id = ?').bind(articleId),
    env.DB.prepare('DELETE FROM article_level_acl WHERE article_id = ?').bind(articleId),
    ...userIds.map((userId) =>
      env.DB.prepare('INSERT OR IGNORE INTO article_acl (article_id, user_id) VALUES (?, ?)').bind(
        articleId,
        userId
      )
    ),
    ...levelIds.map((levelId) =>
      env.DB.prepare(
        'INSERT OR IGNORE INTO article_level_acl (article_id, level_id) VALUES (?, ?)'
      ).bind(articleId, levelId)
    ),
  ];
  await env.DB.batch(statements);
}

// --- default allowed readers (policy for visibility = 'default') -----------

export async function getDefaultReaderUserIds(env: Env): Promise<number[]> {
  const rows = await all<{ user_id: number }>(
    env,
    'SELECT user_id FROM default_reader_acl ORDER BY user_id'
  );
  return rows.map((r) => r.user_id);
}

export async function getDefaultReaderLevelIds(env: Env): Promise<number[]> {
  const rows = await all<{ level_id: number }>(
    env,
    'SELECT level_id FROM default_reader_level_acl ORDER BY level_id'
  );
  return rows.map((r) => r.level_id);
}

export async function setDefaultReaders(
  env: Env,
  mode: string,
  userIds: number[],
  levelIds: number[]
): Promise<void> {
  const statements = [
    env.DB.prepare(
      `INSERT INTO system_config (key, value, updated_at)
       VALUES ('default_readers_mode', ?, unixepoch())
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).bind(mode),
    env.DB.prepare('DELETE FROM default_reader_acl'),
    env.DB.prepare('DELETE FROM default_reader_level_acl'),
    ...userIds.map((userId) =>
      env.DB.prepare('INSERT OR IGNORE INTO default_reader_acl (user_id) VALUES (?)').bind(userId)
    ),
    ...levelIds.map((levelId) =>
      env.DB.prepare('INSERT OR IGNORE INTO default_reader_level_acl (level_id) VALUES (?)').bind(
        levelId
      )
    ),
  ];
  await env.DB.batch(statements);
}

export async function insertShareLink(
  env: Env,
  link: { token_hash: string; article_id: string; created_by: number; expires_at: number | null }
): Promise<void> {
  await run(
    env,
    'INSERT INTO share_links (token_hash, article_id, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    link.token_hash, link.article_id, link.created_by, link.expires_at, nowSeconds()
  );
}

export async function getShareLink(
  env: Env,
  tokenHash: string
): Promise<{ article_id: string; expires_at: number | null } | null> {
  return one(env, 'SELECT article_id, expires_at FROM share_links WHERE token_hash = ?', tokenHash);
}

export async function deleteShareLink(env: Env, tokenHash: string): Promise<void> {
  await run(env, 'DELETE FROM share_links WHERE token_hash = ?', tokenHash);
}

/** Expired links are removed outright, not just refused. */
export interface ShareLinkRow {
  token_hash: string;
  article_id: string;
  article_title: string;
  created_by: number;
  creator_username: string;
  creator_nickname: string | null;
  expires_at: number | null;
  created_at: number;
}

export async function listShareLinks(env: Env): Promise<ShareLinkRow[]> {
  return all<ShareLinkRow>(
    env,
    `SELECT sl.token_hash, sl.article_id, a.title AS article_title,
            sl.created_by, u.username AS creator_username,
            u.nickname AS creator_nickname, sl.expires_at, sl.created_at
       FROM share_links sl
       JOIN articles a ON a.id = sl.article_id
       JOIN authorized_user u ON u.id = sl.created_by
      ORDER BY sl.created_at DESC
      LIMIT 200`
  );
}

export async function deleteExpiredShareLinks(env: Env): Promise<void> {
  await run(
    env,
    'DELETE FROM share_links WHERE expires_at IS NOT NULL AND expires_at <= ?',
    nowSeconds()
  );
}

export async function deleteArticleRecord(env: Env, id: string): Promise<void> {
  await run(env, 'DELETE FROM article_acl WHERE article_id = ?', id);
  await run(env, 'DELETE FROM article_level_acl WHERE article_id = ?', id);
  await run(env, 'DELETE FROM article_likes WHERE article_id = ?', id);
  await run(
    env,
    `DELETE FROM article_comment_likes
      WHERE comment_id IN (SELECT id FROM article_comments WHERE article_id = ?)`,
    id
  );
  await run(env, 'DELETE FROM article_comments WHERE article_id = ?', id);
  await run(env, 'DELETE FROM share_links WHERE article_id = ?', id);
  await run(env, 'DELETE FROM articles WHERE id = ?', id);
}

export async function setArticleCommentsEnabled(
  env: Env,
  articleId: string,
  enabled: boolean
): Promise<void> {
  await run(
    env,
    'UPDATE articles SET comments_enabled = ? WHERE id = ?',
    enabled ? 1 : 0,
    articleId
  );
}

// --- interactions: likes and comments (D1, served by the Worker) ---

export async function countLikes(env: Env, articleId: string): Promise<number> {
  const row = await one<{ n: number }>(
    env,
    'SELECT COUNT(*) AS n FROM article_likes WHERE article_id = ?',
    articleId
  );
  return row?.n ?? 0;
}

export async function hasLiked(env: Env, articleId: string, userId: number): Promise<boolean> {
  const row = await one<{ n: number }>(
    env,
    'SELECT COUNT(*) AS n FROM article_likes WHERE article_id = ? AND user_id = ?',
    articleId,
    userId
  );
  return (row?.n ?? 0) > 0;
}

/** Toggle one account's like; returns the new state and total. */
export async function toggleLike(
  env: Env,
  articleId: string,
  userId: number
): Promise<{ liked: boolean; likeCount: number }> {
  const inserted = await run(
    env,
    `INSERT OR IGNORE INTO article_likes (article_id, user_id, created_at) VALUES (?, ?, ?)`,
    articleId,
    userId,
    nowSeconds()
  );
  let liked = changes(inserted) === 1;
  if (!liked) {
    await run(
      env,
      'DELETE FROM article_likes WHERE article_id = ? AND user_id = ?',
      articleId,
      userId
    );
    liked = false;
  }
  return { liked, likeCount: await countLikes(env, articleId) };
}

export interface CommentRow {
  id: string;
  article_id: string;
  user_id: number;
  parent_id: string | null;
  reply_to_user_id: number | null;
  reply_to_username: string | null;
  reply_to_nickname: string | null;
  content: string;
  created_at: number;
  username: string;
  nickname: string | null;
  role: string;
  admin_granted: number;
  level_name: string | null;
  level_color: string | null;
  avatar_url: string | null;
  like_count: number;
  liked: number;
  pinned_at: number | null;
  pinned_by: number | null;
  pinned_by_granted: number | null;
}

const COMMENT_SELECT = `SELECT c.id, c.article_id, c.user_id, c.parent_id,
       c.reply_to_user_id, ru.username AS reply_to_username,
       ru.nickname AS reply_to_nickname, c.content, c.created_at, c.pinned_at, c.pinned_by,
       (SELECT admin_granted FROM authorized_user WHERE id = c.pinned_by) AS pinned_by_granted,
       u.username, u.nickname, u.role, u.admin_granted, lv.name AS level_name,
       lv.color AS level_color, u.avatar_url,
       (SELECT COUNT(*) FROM article_comment_likes cl WHERE cl.comment_id = c.id) AS like_count,
       EXISTS (SELECT 1 FROM article_comment_likes cl2
                WHERE cl2.comment_id = c.id AND cl2.user_id = ?) AS liked
  FROM article_comments c
  JOIN authorized_user u ON u.id = c.user_id
  LEFT JOIN user_levels lv ON lv.id = u.level_id
  LEFT JOIN authorized_user ru ON ru.id = c.reply_to_user_id`;

/** Top-level comments, newest first, each followed by its replies oldest
 *  first. The route nests them; one query keeps D1 round-trips flat. */
export async function listComments(
  env: Env,
  articleId: string,
  viewerId: number | null,
  topLimit: number,
  topOffset = 0
): Promise<CommentRow[]> {
  return all<CommentRow>(
    env,
    `${COMMENT_SELECT}
      WHERE c.article_id = ?
        AND (c.id IN (
              SELECT id FROM article_comments
               WHERE article_id = ? AND parent_id IS NULL
               ORDER BY pinned_at IS NULL, pinned_at DESC, created_at DESC, rowid DESC
               LIMIT ? OFFSET ?)
             OR c.parent_id IN (
              SELECT id FROM article_comments
               WHERE article_id = ? AND parent_id IS NULL
               ORDER BY pinned_at IS NULL, pinned_at DESC, created_at DESC, rowid DESC
               LIMIT ? OFFSET ?))
      ORDER BY CASE WHEN c.parent_id IS NULL THEN 0 ELSE 1 END,
               CASE WHEN c.parent_id IS NULL AND c.pinned_at IS NOT NULL THEN 0 ELSE 1 END,
               CASE WHEN c.parent_id IS NULL THEN -COALESCE(c.pinned_at, 0) ELSE 0 END,
               CASE WHEN c.parent_id IS NULL THEN -c.created_at ELSE c.created_at END,
               CASE WHEN c.parent_id IS NULL THEN -c.rowid ELSE c.rowid END`,
    viewerId ?? -1,
    articleId,
    articleId,
    topLimit,
    topOffset,
    articleId,
    topLimit,
    topOffset
  );
}

export async function countTopLevelComments(env: Env, articleId: string): Promise<number> {
  const row = await one<{ n: number }>(
    env,
    'SELECT COUNT(*) AS n FROM article_comments WHERE article_id = ? AND parent_id IS NULL',
    articleId
  );
  return row?.n ?? 0;
}

export async function countComments(env: Env, articleId: string): Promise<number> {
  const row = await one<{ n: number }>(
    env,
    'SELECT COUNT(*) AS n FROM article_comments WHERE article_id = ?',
    articleId
  );
  return row?.n ?? 0;
}

export async function insertComment(
  env: Env,
  comment: {
    id: string;
    article_id: string;
    user_id: number;
    parent_id: string | null;
    reply_to_user_id: number | null;
    content: string;
  }
): Promise<CommentRow | null> {
  await run(
    env,
    `INSERT INTO article_comments
       (id, article_id, user_id, parent_id, reply_to_user_id, content, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    comment.id,
    comment.article_id,
    comment.user_id,
    comment.parent_id,
    comment.reply_to_user_id,
    comment.content,
    nowSeconds()
  );
  return one<CommentRow>(env, `${COMMENT_SELECT} WHERE c.id = ?`, comment.user_id, comment.id);
}

export async function getComment(
  env: Env,
  id: string,
  viewerId: number | null = null
): Promise<CommentRow | null> {
  return one<CommentRow>(env, `${COMMENT_SELECT} WHERE c.id = ?`, viewerId ?? -1, id);
}

/** Delete a comment; a top-level comment takes its replies (and their
 *  likes) with it. */
export async function deleteComment(env: Env, id: string): Promise<void> {
  await run(
    env,
    `DELETE FROM article_comment_likes
      WHERE comment_id = ? OR comment_id IN (SELECT id FROM article_comments WHERE parent_id = ?)`,
    id,
    id
  );
  await run(env, 'DELETE FROM article_comments WHERE parent_id = ?', id);
  await run(env, 'DELETE FROM article_comments WHERE id = ?', id);
}

/** Pin or unpin a comment. Returns the new pinned state. */
export async function setCommentPinned(
  env: Env,
  id: string,
  articleId: string,
  pinned: boolean,
  pinnedBy: number
): Promise<boolean> {
  if (pinned) {
    // One pinned comment per article: pinning replaces the previous pin.
    await run(
      env,
      'UPDATE article_comments SET pinned_at = NULL, pinned_by = NULL WHERE article_id = ? AND pinned_at IS NOT NULL',
      articleId
    );
    await run(
      env,
      'UPDATE article_comments SET pinned_at = ?, pinned_by = ? WHERE id = ?',
      nowSeconds(),
      pinnedBy,
      id
    );
  } else {
    await run(
      env,
      'UPDATE article_comments SET pinned_at = NULL, pinned_by = NULL WHERE id = ?',
      id
    );
  }
  return pinned;
}

/** The currently pinned comment of an article, if any. */
export async function getPinnedComment(
  env: Env,
  articleId: string
): Promise<CommentRow | null> {
  return one<CommentRow>(
    env,
    `${COMMENT_SELECT} WHERE c.article_id = ? AND c.pinned_at IS NOT NULL LIMIT 1`,
    -1,
    articleId
  );
}

/** Toggle one account's like on a comment. */
export async function toggleCommentLike(
  env: Env,
  commentId: string,
  userId: number
): Promise<{ liked: boolean; likeCount: number }> {
  const inserted = await run(
    env,
    'INSERT OR IGNORE INTO article_comment_likes (comment_id, user_id, created_at) VALUES (?, ?, ?)',
    commentId,
    userId,
    nowSeconds()
  );
  let liked = changes(inserted) === 1;
  if (!liked) {
    await run(
      env,
      'DELETE FROM article_comment_likes WHERE comment_id = ? AND user_id = ?',
      commentId,
      userId
    );
    liked = false;
  }
  const row = await one<{ n: number }>(
    env,
    'SELECT COUNT(*) AS n FROM article_comment_likes WHERE comment_id = ?',
    commentId
  );
  return { liked, likeCount: row?.n ?? 0 };
}

export async function countExistingUsers(env: Env, ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const marks = ids.map(() => '?').join(', ');
  const row = await one<{ n: number }>(
    env,
    `SELECT COUNT(*) AS n FROM authorized_user WHERE id IN (${marks})`,
    ...ids
  );
  return row?.n ?? 0;
}

/** Level ids that exist; 0 (ordinary users) always counts as existing. */
export async function countExistingLevels(env: Env, ids: number[]): Promise<number> {
  const real = ids.filter((id) => id > 0);
  if (real.length === 0) return ids.length;
  const marks = real.map(() => '?').join(', ');
  const row = await one<{ n: number }>(
    env,
    `SELECT COUNT(*) AS n FROM user_levels WHERE id IN (${marks})`,
    ...real
  );
  return (row?.n ?? 0) + (ids.length - real.length);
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

export async function pruneSessionsForUser(env: Env, userId: number, keep: number): Promise<void> {
  await run(
    env,
    `DELETE FROM sessions WHERE user_id = ? AND id NOT IN (
       SELECT id FROM sessions WHERE user_id = ? ORDER BY expires_at DESC LIMIT ?)`,
    userId,
    userId,
    keep
  );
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
