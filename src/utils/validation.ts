/**
 * Input validation & parsing helpers.
 * Everything that crosses a trust boundary (HTTP body, query, cookie) goes here.
 */

import { ApiError, errors } from './response';
import { isTheme, isValidTimezone } from './time';

export const TITLE_MAX_LENGTH = 300;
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

  let buffer: ArrayBuffer;
  try {
    const read = request.arrayBuffer();
    buffer = await Promise.race([
      read,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(errors.badRequest('Timed out reading request body')), 10_000)
      ),
    ]);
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
