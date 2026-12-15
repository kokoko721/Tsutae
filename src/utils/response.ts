/** JSON response helpers and the single typed error type used by the API. */

import type { Env } from '../types';

export const API_VERSION = '1.0.0';

/** Application error carrying an HTTP status and a machine readable code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

// Statuses recommended by the spec: 401 403 409 413 422 429 500 (+ 400/404/405/415/428).
export const errors = {
  badRequest: (message = 'Bad request', code = 'BAD_REQUEST') =>
    new ApiError(400, code, message),
  unauthorized: (message = 'Authentication required', code = 'UNAUTHORIZED') =>
    new ApiError(401, code, message),
  forbidden: (message = 'Forbidden', code = 'FORBIDDEN') =>
    new ApiError(403, code, message),
  notFound: (message = 'Not found', code = 'NOT_FOUND') =>
    new ApiError(404, code, message),
  methodNotAllowed: (message = 'Method not allowed', code = 'METHOD_NOT_ALLOWED') =>
    new ApiError(405, code, message),
  unsupportedMediaType: (message = 'Content-Type must be application/json', code = 'UNSUPPORTED_MEDIA_TYPE') =>
    new ApiError(415, code, message),
  conflict: (message = 'Request conflict or replay detected', code = 'CONFLICT') =>
    new ApiError(409, code, message),
  tooLarge: (message = 'Request body too large', code = 'PAYLOAD_TOO_LARGE') =>
    new ApiError(413, code, message),
  unprocessable: (message = 'Invalid request payload', code = 'UNPROCESSABLE_ENTITY') =>
    new ApiError(422, code, message),
  /** Cool-down after repeated bad codes — reported as 429 to stay in the
   *  status-code set recommended by the spec, with a distinct error code. */
  locked: (message = 'Too many failed attempts, temporarily locked', code = 'TEMPORARILY_LOCKED') =>
    new ApiError(429, code, message),
  tooManyRequests: (message = 'Rate limit exceeded, retry later', code = 'RATE_LIMITED') =>
    new ApiError(429, 'RATE_LIMITED', message),
  internal: (message = 'Internal server error', code = 'INTERNAL_ERROR') =>
    new ApiError(500, code, message),
};

/**
 * Build response headers. `cookies` MUST be emitted as one Set-Cookie header per
 * cookie: joining them with a comma into a single header is invalid HTTP and
 * makes browsers keep only the first cookie (and mis-parse the rest as
 * attributes), which would silently break login.
 */
function buildHeaders(
  base: Record<string, string>,
  headers?: Record<string, string>,
  cookies?: string[]
): Headers {
  const out = new Headers({ ...base, ...headers });
  for (const cookie of cookies ?? []) {
    if (cookie) out.append('Set-Cookie', cookie);
  }
  return out;
}

export interface ResponseInitEx {
  status?: number;
  headers?: Record<string, string>;
  /** One entry per Set-Cookie header. */
  cookies?: string[];
}

export function json(data: unknown, init: ResponseInitEx = {}): Response {
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers: buildHeaders(
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
      init.headers,
      init.cookies
    ),
  });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof ApiError) {
    return json(
      { success: false, error: { code: error.code, message: error.message, ...error.details } },
      { status: error.status }
    );
  }
  // Never leak stack traces / internals.
  return json(
    { success: false, error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } },
    { status: 500 }
  );
}

export function redirect(
  location: string,
  status = 302,
  init: ResponseInitEx = {}
): Response {
  return new Response(null, {
    status,
    headers: buildHeaders({ Location: location }, init.headers, init.cookies),
  });
}

/** Numerical config helper: env var -> clamped integer. */
export function intFromEnv(
  raw: string | undefined,
  fallback: number,
  bounds: { min: number; max: number }
): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(bounds.max, Math.max(bounds.min, parsed));
}

export function maxUploadBytes(env: Env): number {
  return intFromEnv(env.MAX_UPLOAD_BYTES, 1_048_576, { min: 1024, max: 8_000_000 });
}

export function sessionTtl(env: Env): number {
  return intFromEnv(env.SESSION_TTL_SECONDS, 30 * 24 * 3600, { min: 300, max: 365 * 24 * 3600 });
}

export function setupSessionTtl(env: Env): number {
  return intFromEnv(env.SETUP_SESSION_TTL_SECONDS, 3600, { min: 300, max: 4 * 3600 });
}
