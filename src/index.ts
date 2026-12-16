/**
 * Tsutae — Cloudflare Workers entry point.
 *
 * Routing is explicit (no framework): every /api/* and /auth/* path below is
 * handled by the Worker, everything else is served from the static asset
 * binding. All protection is enforced server side.
 */

import type { Env, RouteContext } from './types';
import { ApiError, errorResponse, errors, json } from './utils/response';
import { authRoutes } from './routes/auth';
import { setupRoutes } from './routes/setup';
import { uploadRoutes } from './routes/upload';
import { articleRoutes } from './routes/articles';
import { settingsRoutes } from './routes/settings';
import { getArticleById } from './services/article';
import { requireAuthOrPublicAccess, viewerOf } from './middleware/auth';
import { adminRoutes } from './routes/admin';
import { interactionRoutes } from './routes/interactions';
import { validateArticleId } from './utils/validation';
import { getStatus } from './services/config';
import { optionalSession } from './services/session';

type Handler = (ctx: RouteContext) => Promise<Response>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

const routes: Route[] = [];

function register(table: Record<string, Handler>): void {
  for (const [key, handler] of Object.entries(table)) {
    const [method, path] = key.split(' ') as [string, string];
    routes.push({ method, segments: path.split('/').filter(Boolean), handler });
  }
}

register(authRoutes);
register(setupRoutes);
register(uploadRoutes);
register(articleRoutes);
register(settingsRoutes);
register(adminRoutes);
register(interactionRoutes);

// Parameterised route: GET /api/articles/:id
routes.push({
  method: 'GET',
  segments: ['api', 'articles', ':id'],
  handler: async (ctx) => {
    const viewer = viewerOf(await requireAuthOrPublicAccess(ctx.env, ctx.request));
    const id = validateArticleId(ctx.params.id);
    const article = await getArticleById(ctx.env, viewer, id);
    if (!article) throw errors.notFound('Article not found');
    return json({ success: true, article });
  },
});

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  // Private, login-gated site: keep it out of search engines the correct way
  // (a robots.txt "noindex" line is not a standard directive).
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  // The page has no inline scripts/styles; article HTML is sanitized by DOMPurify.
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: https:",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; '),
};

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) headers.set(key, value);
  }
  // HSTS only makes sense on the real HTTPS deployment.
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const BOOT_AVATAR_MARKER = '<!--tsutae-boot-avatar-->';

/** The picture itself is served by GET /api/avatar; this only decides
 *  whether the loading screen has one. */
function bootAvatarTag(avatarUrl: string | null | undefined): string {
  return avatarUrl ? '<img class="boot-avatar" src="/api/avatar" alt="" width="80" height="80">' : '';
}

/**
 * Serve the SPA document with the loading screen already personalised.
 *
 * The avatar has to be in the first paint: waiting for /api/bootstrap would
 * mean showing bare dots and then popping a picture in. The session cookie
 * is the only thing consulted, a signed-out request gets the plain document,
 * and the result is never cached, so signing out cannot leave a stale face
 * behind. Any failure here falls back to the document as built.
 */
async function serveDocument(env: Env, request: Request, url: URL): Promise<Response> {
  const asset = await env.ASSETS.fetch(
    new Request(new URL('/index.html', url).toString(), { method: 'GET', headers: request.headers })
  );
  if (!asset.ok || request.method !== 'GET') return asset;

  let tag = '';
  try {
    const session = await optionalSession(env, request);
    tag = bootAvatarTag(session?.user.avatar_url);
  } catch {
    tag = '';
  }

  const html = (await asset.text()).replace(BOOT_AVATAR_MARKER, tag);
  const headers = new Headers(asset.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.delete('ETag');
  headers.delete('Content-Length');
  headers.delete('Last-Modified');
  return new Response(html, { status: 200, headers });
}

function match(pathname: string, method: string): { handler: Handler; params: Record<string, string> } | null {
  const parts = pathname.split('/').filter(Boolean);
  for (const route of routes) {
    if (route.method !== method) continue;
    if (route.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < route.segments.length; i += 1) {
      const seg = route.segments[i] as string;
      const actual = parts[i] as string;
      if (seg.startsWith(':')) {
        try {
          params[seg.slice(1)] = decodeURIComponent(actual);
        } catch {
          return null; // malformed percent-encoding: no route, not a 500
        }
      }
      else if (seg !== actual) {
        ok = false;
        break;
      }
    }
    if (ok) return { handler: route.handler, params };
  }
  return null;
}

/** Path exists but with the wrong verb -> 405 rather than a confusing 404. */
function methodNotAllowed(pathname: string, method: string): boolean {
  const parts = pathname.split('/').filter(Boolean);
  return routes.some(
    (r) => r.method !== method && r.segments.length === parts.length &&
      r.segments.every((seg, i) => seg.startsWith(':') || seg === parts[i])
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isApi =
      url.pathname === '/api' ||
      url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/auth/');

    if (!isApi) {
      // The document itself goes through serveDocument, which puts the
      // signed-in avatar on the loading screen before first paint.
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return withSecurityHeaders(await serveDocument(env, request, url));
      }
      // Static front end (css, js, vendor).
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) {
        // Workers Assets serves .ico as text/html, which browsers reject
        // as a favicon; correct the type for the icon.
        if (url.pathname === '/favicon.ico') {
          const headers = new Headers(asset.headers);
          headers.set('Content-Type', 'image/x-icon');
          return withSecurityHeaders(new Response(asset.body, { status: asset.status, headers }));
        }
        return withSecurityHeaders(asset);
      }
      // Unknown non-API path: serve the SPA document so hash routing works.
      return withSecurityHeaders(await serveDocument(env, request, url));
    }

    if (url.pathname === '/api/health') {
      const status = await getStatus(env);
      return withSecurityHeaders(
        json({ success: true, ok: true, status, time: Math.floor(Date.now() / 1000) })
      );
    }

    // CSRF depth: browsers send Origin on cross-site writes; a mismatch
    // with our own origin is never a legitimate browser request. Non-
    // browser clients (the publishing API) send no Origin and pass.
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) {
        return withSecurityHeaders(errorResponse(errors.forbidden('Cross-origin request rejected')));
      }
      const secFetchSite = request.headers.get('Sec-Fetch-Site');
      if (secFetchSite === 'cross-site') {
        return withSecurityHeaders(errorResponse(errors.forbidden('Cross-site request rejected')));
      }
    }

    const found = match(url.pathname, request.method);
    if (!found) {
      const err = methodNotAllowed(url.pathname, request.method)
        ? errors.methodNotAllowed(`${request.method} is not allowed on ${url.pathname}`)
        : errors.notFound(`No route for ${request.method} ${url.pathname}`);
      return withSecurityHeaders(errorResponse(err));
    }

    try {
      const response = await found.handler({ env, url, request, params: found.params });
      return withSecurityHeaders(response);
    } catch (error) {
      if (error instanceof ApiError) return withSecurityHeaders(errorResponse(error));
      // Never print secrets or request bodies; only the failure shape.
      console.error(
        JSON.stringify({
          level: 'error',
          path: url.pathname,
          method: request.method,
          message: error instanceof Error ? error.message : 'unknown_error',
        })
      );
      ctx.waitUntil(Promise.resolve());
      return withSecurityHeaders(errorResponse(error));
    }
  },
} satisfies ExportedHandler<Env>;
