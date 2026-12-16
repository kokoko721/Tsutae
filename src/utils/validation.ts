/**
 * Input validation & parsing helpers.
 * Everything that crosses a trust boundary (HTTP body, query, cookie) goes here.
 */

import { ApiError, errors } from './response';
import { isTheme, isValidTimezone } from './time';

export const TITLE_MAX_LENGTH = 300;
export const NICKNAME_MAX_LENGTH = 30;
export const CONTENT_MAX_LENGTH = 1_000_000;
export const ARTICLE_ID_PATTERN = /^[a-z0-9]{6,40}$/;
const TOTP_CODE_PATTERN = /^[0-9]{6}$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a JSON body that has already been size-checked. */
export async function readJsonBody(
  request: Request,
  maxBytes: number
): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('Content-Type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw errors.unsupportedMediaType(
      `Content-Type must be application/json, received: ${contentType || 'none'}`
    );
  }

  const declared = request.headers.get('Content-Length');
  if (declared) {
    const length = Number.parseInt(declared, 10);
    if (Number.isFinite(length) && length > maxBytes) {
      throw errors.tooLarge(`Request body exceeds ${maxBytes} bytes`);
    }
  }

  // Stream with a hard cap: a chunked body without Content-Length must not
  // be buffered whole before the size check runs.
  let buffer: ArrayBuffer;
  try {
    if (!request.body) throw errors.unprocessable('Request body must not be empty');
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (Date.now() > deadline) {
        await reader.cancel().catch(() => undefined);
        throw errors.badRequest('Timed out reading request body');
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw errors.tooLarge(`Request body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    buffer = merged.buffer;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw errors.unprocessable('Could not read request body');
  }

  if (buffer.byteLength === 0) throw errors.unprocessable('Request body must not be empty');
  if (buffer.byteLength > maxBytes) {
    throw errors.tooLarge(`Request body exceeds ${maxBytes} bytes`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer));
  } catch {
    throw errors.unprocessable('Request body is not valid JSON');
  }
  if (!isPlainObject(parsed)) {
    throw errors.unprocessable('Request body must be a JSON object');
  }
  return parsed;
}

export function requireString(
  body: Record<string, unknown>,
  field: string,
  bounds: { min: number; max: number }
): string {
  const raw = body[field];
  if (typeof raw !== 'string') {
    throw errors.unprocessable(`Field "${field}" must be a string`);
  }
  if (raw.includes('\u0000')) {
    throw errors.unprocessable(`Field "${field}" contains illegal characters`);
  }
  const trimmed = raw.trim();
  if (trimmed.length < bounds.min) {
    throw errors.unprocessable(`Field "${field}" must not be empty`);
  }
  if (trimmed.length > bounds.max) {
    throw errors.unprocessable(`Field "${field}" exceeds ${bounds.max} characters`);
  }
  return trimmed;
}

export function optionalString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number
): string | undefined {
  const raw = body[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw errors.unprocessable(`Field "${field}" must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLength) {
    throw errors.unprocessable(`Field "${field}" exceeds ${maxLength} characters`);
  }
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Display nickname: 1-30 visible characters, no control characters. */
export function validateNickname(value: unknown): string {
  if (typeof value !== 'string') {
    throw errors.unprocessable('Field "nickname" must be a string');
  }
  const nickname = value.replace(/\s+/g, ' ').trim();
  if ([...nickname].length < 1) {
    throw errors.unprocessable('Field "nickname" must not be empty');
  }
  if ([...nickname].length > NICKNAME_MAX_LENGTH) {
    throw errors.unprocessable(`Field "nickname" exceeds ${NICKNAME_MAX_LENGTH} characters`);
  }
  if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(nickname)) {
    throw errors.unprocessable('Field "nickname" contains illegal characters');
  }
  return nickname;
}

export function validateBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw errors.unprocessable(`Field "${field}" must be a boolean`);
  }
  return value;
}

export function validateVisibility(value: unknown): 'default' | 'whitelist' | 'blacklist' {
  if (value === 'default' || value === 'whitelist' || value === 'blacklist') return value;
  throw errors.unprocessable('visibility must be one of: default, whitelist, blacklist');
}

export function validateAclKind(value: unknown): 'user' | 'level' {
  if (value === 'user' || value === 'level') return value;
  throw errors.unprocessable('acl_kind must be one of: user, level');
}

export type DefaultReadersMode =
  | 'site'
  | 'user_whitelist'
  | 'user_blacklist'
  | 'level_whitelist'
  | 'level_blacklist';

export function validateDefaultReadersMode(value: unknown): DefaultReadersMode {
  if (
    value === 'site' ||
    value === 'user_whitelist' ||
    value === 'user_blacklist' ||
    value === 'level_whitelist' ||
    value === 'level_blacklist'
  ) {
    return value;
  }
  throw errors.unprocessable(
    'mode must be one of: site, user_whitelist, user_blacklist, level_whitelist, level_blacklist'
  );
}

/** Level ids for a level black/white list; 0 means ordinary users. */
export function validateLevelIds(value: unknown): number[] {
  if (!Array.isArray(value)) {
    throw errors.unprocessable('Field "level_ids" must be an array');
  }
  if (value.length > 500) {
    throw errors.unprocessable('Field "level_ids" exceeds 500 entries');
  }
  const ids = new Set<number>();
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
      throw errors.unprocessable('Field "level_ids" must contain non-negative integer ids');
    }
    ids.add(item);
  }
  return [...ids];
}

/** Account ids for an article black/white list: unique positive integers. */
export function validateUserIds(value: unknown): number[] {
  if (!Array.isArray(value)) {
    throw errors.unprocessable('Field "user_ids" must be an array');
  }
  if (value.length > 500) {
    throw errors.unprocessable('Field "user_ids" exceeds 500 entries');
  }
  const ids = new Set<number>();
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1) {
      throw errors.unprocessable('Field "user_ids" must contain positive integer ids');
    }
    ids.add(item);
  }
  return [...ids];
}

/** Ban length in days, or null for a permanent ban. */
export function validateBanDays(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3650) {
    return value;
  }
  throw errors.unprocessable('Field "days" must be an integer between 1 and 3650, or null for permanent');
}

export const COMMENT_MAX_LENGTH = 1000;

export function validateComment(value: unknown): string {
  if (typeof value !== 'string') {
    throw errors.unprocessable('Field "content" must be a string');
  }
  const content = value.replace(/\r\n/g, '\n').trim();
  if ([...content].length < 1) {
    throw errors.unprocessable('Field "content" must not be empty');
  }
  if ([...content].length > COMMENT_MAX_LENGTH) {
    throw errors.unprocessable(`Field "content" exceeds ${COMMENT_MAX_LENGTH} characters`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(content)) {
    throw errors.unprocessable('Field "content" contains illegal characters');
  }
  return content;
}

export const LEVEL_COLORS = ['green', 'blue', 'red', 'pink'] as const;

export function validateLevelName(value: unknown): string {
  if (typeof value !== 'string') {
    throw errors.unprocessable('Field "name" must be a string');
  }
  const name = value.replace(/\s+/g, ' ').trim();
  if ([...name].length < 1 || [...name].length > 12) {
    throw errors.unprocessable('Field "name" must be 1-12 characters');
  }
  if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(name)) {
    throw errors.unprocessable('Field "name" contains illegal characters');
  }
  return name;
}

export function validateLevelColor(value: unknown): string {
  if (typeof value !== 'string' || !(LEVEL_COLORS as readonly string[]).includes(value)) {
    throw errors.unprocessable('Field "color" must be one of green, blue, red, pink');
  }
  return value;
}

/** Normalise a user supplied TOTP code (some clients pad with spaces). */
export function parseTotpCode(value: string | null): string {
  if (!value) throw errors.unauthorized('Missing TOTP code header');
  const code = value.replace(/[\s-]/g, '');
  if (!TOTP_CODE_PATTERN.test(code)) {
    throw errors.unauthorized('TOTP code must be exactly 6 digits');
  }
  return code;
}

export function parsePositiveInt(
  raw: string | null,
  fallback: number,
  bounds: { min: number; max: number }
): number {
  if (raw === null || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw errors.badRequest(`Expected an integer, received: ${raw}`);
  }
  return Math.min(bounds.max, Math.max(bounds.min, parsed));
}

export function validateTimezone(value: unknown): string {
  if (!isValidTimezone(value)) {
    throw errors.unprocessable(
      'timezone must be an IANA time zone name, e.g. Asia/Shanghai'
    );
  }
  return value;
}

export function validateTheme(value: unknown): ThemeAlias {
  if (!isTheme(value)) {
    throw errors.unprocessable('theme must be one of: light, dark, system');
  }
  return value;
}

export type ThemeAlias = 'light' | 'dark' | 'system';

export const LANGUAGES = ['zh-Hans', 'zh-Hant', 'ja', 'ko', 'en', 'es'] as const;
export type Language = (typeof LANGUAGES)[number];

export function validateLanguage(value: unknown): Language {
  if (typeof value !== 'string' || !(LANGUAGES as readonly string[]).includes(value)) {
    throw errors.unprocessable(`language must be one of: ${LANGUAGES.join(', ')}`);
  }
  return value as Language;
}

export function validateArticleId(value: string | undefined): string {
  if (!value || !ARTICLE_ID_PATTERN.test(value)) {
    throw errors.badRequest('Malformed article id');
  }
  return value;
}

/**
 * Guard against the forbidden "TOTP in the query string" pattern (spec 7 rule 10).
 * We reject loudly instead of silently ignoring, so integrations get fixed.
 */
export function assertNoAuthInQuery(url: URL): void {
  const forbidden = ['totp', 'code', 'otp', 'x-totp-code', 'token', 'secret'];
  for (const key of url.searchParams.keys()) {
    if (forbidden.includes(key.toLowerCase())) {
      throw errors.unprocessable(
        'TOTP codes must be sent in the X-TOTP-Code header, never in the URL query string'
      );
    }
  }
}

/** Basic hardening for stored titles (rendered as text, never as HTML). */
export function sanitizeTitle(input: string): string {
  return input
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .slice(0, TITLE_MAX_LENGTH);
}
