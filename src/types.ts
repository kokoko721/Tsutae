/** Shared types for the InfoToday Worker. */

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

export interface AuthorizedUser {
  id: number;
  github_id: string;
  username: string;
  avatar_url: string | null;
  created_at: number;
}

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
  created_at: number;
}

export interface ArticleMeta {
  id: string;
  title: string;
  created_at: number;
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
