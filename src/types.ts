/** Shared types for the Tsutae Worker. */

export interface Env {
  /** Cloudflare D1 — authoritative state store. */
  DB: D1Database;
  /** Private Cloudflare R2 bucket holding raw Markdown files. */
  ARTICLES_BUCKET: R2Bucket;
  /** Cloudflare KV — optional setup password only (never authoritative). */
  CONFIG_KV: KVNamespace;
  /** Static assets binding (the front end). */
  ASSETS: Fetcher;
  /** Optional native Cloudflare Rate Limiting binding. */
  UPLOAD_RATE_LIMITER?: RateLimit;

  // ---- non secret environment variables ----
  GITHUB_OAUTH_CLIENT_ID: string;
  GITHUB_OAUTH_CLIENT_SECRET: string;
  /** Label used in the otpauth:// URI / authenticator entry. */
  ISSUER_LABEL?: string;
  GITHUB_OAUTH_SCOPE?: string;
  MAX_UPLOAD_BYTES?: string;
  SESSION_TTL_SECONDS?: string;
  SETUP_SESSION_TTL_SECONDS?: string;
  APP_BASE_URL?: string;
  UPLOAD_RATE_LIMIT?: string;
  LOGIN_RATE_LIMIT?: string;
  SETUP_RATE_LIMIT?: string;
  UPLOAD_TOTP_FAIL_LIMIT?: string;

  // ---- Workers Secrets ----
  /** base64 of 32 random bytes — AES-256-GCM master key. */
  ENCRYPTION_KEY: string;
}

export type SetupStatus = 'UNINITIALIZED' | 'INITIALIZING' | 'INITIALIZED';
export type ThemeMode = 'light' | 'dark' | 'system';
/** Permission role. 'admin' is the built-in administrator level (gold seal);
 *  everyone else is 'user' and may carry a custom level badge. */
export type UserRole = 'admin' | 'user';

/** Seal colours a custom user level can use. */
export type LevelColor = 'green' | 'blue' | 'red' | 'pink';

export interface UserLevel {
  id: number;
  name: string;
  color: LevelColor;
  user_count: number;
  created_at: number;
}

export interface AuthorizedUser {
  id: number;
  github_id: string;
  username: string;
  /** Display name; may repeat across accounts, never an identity. */
  nickname: string | null;
  role: UserRole;
  /** 1 = authorized manager promoted by an administrator (revocable);
   *  the setup-bound owner administrator has 0 and cannot be demoted. */
  admin_granted: number;
  /** Custom level badge, assigned by the administrator; null = ordinary. */
  level_id: number | null;
  level_name: string | null;
  level_color: LevelColor | null;
  avatar_url: string | null;
  /** Own theme/timezone overrides; null follows the site setting. */
  pref_theme: string | null;
  pref_timezone: string | null;
  pref_language: string | null;
  banned_until: number | null;
  ban_permanent: number;
  created_at: number;
}

/** Per-article visibility. 'default' follows the site-wide rule. */
export type ArticleVisibility = 'default' | 'whitelist' | 'blacklist';

export interface SessionRow {
  id: string;
  user_id: number;
  expires_at: number;
  created_at: number;
}

export interface SecurityConfigRow {
  id: number;
  encrypted_totp_secret: string;
  totp_verified: number;
  last_used_totp_step: number | null;
  updated_at: number;
}

export interface ArticleRecord {
  id: string;
  title: string;
  object_key: string;
  visibility: ArticleVisibility;
  acl_kind: 'user' | 'level';
  comments_enabled: number;
  created_at: number;
}

export interface ArticleMeta {
  id: string;
  title: string;
  created_at: number;
  tags?: string[];
}

export interface ArticleWithContent extends ArticleMeta {
  content: string;
}

export interface GithubProfile {
  github_id: string;
  username: string;
  avatar_url: string | null;
}

export interface ArchiveItem {
  id: string;
  time: string;
  title: string;
  created_at: number;
}
export interface ArchiveDay {
  day: number;
  items: ArchiveItem[];
}
export interface ArchiveMonth {
  month: number;
  days: ArchiveDay[];
}
export interface ArchiveYear {
  year: number;
  months: ArchiveMonth[];
}

export interface ArchiveResponse {
  timezone: string;
  total: number;
  years: ArchiveYear[];
}

export interface RouteContext {
  env: Env;
  url: URL;
  request: Request;
  params: Record<string, string>;
}
