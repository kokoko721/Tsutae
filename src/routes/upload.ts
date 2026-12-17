/**
 * POST /api/upload — the blog publishing endpoint (spec 7).
 *
 * What a publisher needs to know: the URL, the TOTP secret and this JSON shape.
 * Nothing about R2 / D1 / the site internals is exposed, and no web session is
 * required (upload auth and web login are independent).
 *
 * Order of operations is deliberate:
 *   HTTPS -> transport gates -> payload parsed & validated -> TOTP spent -> stored
 * so a bad request never consumes the publisher's 30 second time window.
 */

import type { Env } from '../types';
import { errors, json, maxUploadBytes } from '../utils/response';
import {
  CONTENT_MAX_LENGTH,
  TITLE_MAX_LENGTH,
  readJsonBody,
  requireString,
} from '../utils/validation';
import {
  authenticateTotp,
  gateUploadRequest,
  requireInitialized,
} from '../middleware/auth';
import { createArticle } from '../services/article';

export interface UploadRouteCtx {
  env: Env;
  request: Request;
  url: URL;
}

/** TLS only. Local `wrangler dev` over http://127.0.0.1 is exempted. */
function assertHttps(request: Request): void {
  const target = new URL(request.url);
  // Never trust X-Forwarded-Proto: a client can send it. Cloudflare
  // terminates TLS and the Worker sees the real scheme in the URL.
  const proto = target.protocol.replace(':', '');
  const host = target.hostname;
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (proto !== 'https' && !isLocal) {
    throw errors.forbidden('This endpoint only accepts HTTPS requests');
  }
}

/** Only these fields are accepted; unknown keys fail loudly rather than silently. */
const ALLOWED_FIELDS = new Set(['title', 'content', 'tags']);

function validateUploadPayload(
  body: Record<string, unknown>
): { title: string; content: string; tags: string[] } {
  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(key)) {
      throw errors.unprocessable(
        `Unknown field "${key}". The upload body accepts only: title, content, tags`
      );
    }
  }
  const tags: string[] = [];
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || body.tags.length > 20) {
      throw errors.unprocessable('tags must be an array of at most 20 tag names');
    }
    for (const raw of body.tags) {
      if (typeof raw !== 'string') throw errors.unprocessable('each tag must be a string');
      const name = raw.trim().replace(/\s+/g, ' ');
      if (!name || [...name].length > 30 || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(name)) {
        throw errors.unprocessable(`Invalid tag name: ${raw}`);
      }
      if (!tags.includes(name)) tags.push(name);
    }
  }
  return {
    title: requireString(body, 'title', { min: 1, max: TITLE_MAX_LENGTH }),
    content: requireString(body, 'content', { min: 1, max: CONTENT_MAX_LENGTH }),
    tags,
  };
}

export async function postUpload(ctx: UploadRouteCtx): Promise<Response> {
  const { env, request } = ctx;

  assertHttps(request);
  await requireInitialized(env);
  await gateUploadRequest(env, request);

  const body = await readJsonBody(request, maxUploadBytes(env));
  const payload = validateUploadPayload(body);

  // Everything about this request is valid: now (and only now) spend the step.
  await authenticateTotp(env, request);

  const article = await createArticle(env, payload);

  return json({
    success: true,
    message: 'Article uploaded successfully',
    article_id: article.id,
    created_at: article.createdAt,
  });
}

/** GET /api/upload — capability probe / integration self test (no write). */
export async function getUploadInfo(ctx: UploadRouteCtx): Promise<Response> {
  const { env } = ctx;
  await requireInitialized(env);
  return json({
    endpoint: 'POST /api/upload',
    auth: 'TOTP (RFC 6238, SHA1, 6 digits, 30s period) sent as the X-TOTP-Code header',
    content_type: 'application/json',
    max_body_bytes: maxUploadBytes(env),
    fields: {
      title: `string, required, 1-${TITLE_MAX_LENGTH} characters`,
      content: `string, required, Markdown, up to ${CONTENT_MAX_LENGTH} characters`,
    },
    success_response: {
      success: true,
      message: 'Article uploaded successfully',
      article_id: 'string',
      created_at: 'unix seconds (UTC)',
    },
    errors: {
      '401': 'missing or invalid TOTP code',
      '403': 'site not initialized, or the request did not arrive over HTTPS',
      '409': 'the TOTP time step was already used (replay protection)',
      '413': 'request body too large',
      '415': 'Content-Type is not application/json',
      '422': 'malformed JSON, blank title/content, or unknown fields',
      '429': 'rate limited, or cooling down after repeated invalid codes',
    },
    notes: [
      'One successful upload per 30 second TOTP time step.',
      'Requests that fail validation do not consume the time step.',
      'The TOTP code must be sent in the X-TOTP-Code header, never in the URL.',
    ],
  });
}

export const uploadRoutes: Record<string, (ctx: UploadRouteCtx) => Promise<Response>> = {
  'POST /api/upload': postUpload,
  'GET /api/upload': getUploadInfo,
};
