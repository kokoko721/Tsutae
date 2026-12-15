/**
 * InfoToday — Cloudflare Workers entry point.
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
import { requireAuth } from './middleware/auth';
import { validateArticleId } from './utils/validation';
import { getStatus } from './services/config';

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

// Parameterised route: GET /api/articles/:id
routes.push({
  method: 'GET',
  segments: ['api', 'articles', ':id'],
  handler: async (ctx) => {
    await requireAuth(ctx.env, ctx.request);
    const id = validateArticleId(ctx.params.id);
    const article = await getArticleById(ctx.env, id);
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
    "img-src 'self' data: https: http:",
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
      if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(actual);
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
      // Static front end (index.html, css, js, vendor).
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return withSecurityHeaders(asset);
      // Unknown non-API path: serve the SPA document so hash routing works.
      const doc = await env.ASSETS.fetch(new Request(new URL('/index.html', url).toString(), { method: 'GET', headers: request.headers }));
      return withSecurityHeaders(doc);
    }

    if (url.pathname === '/api/health') {
      const status = await getStatus(env);
      return withSecurityHeaders(
        json({ success: true, ok: true, status, time: Math.floor(Date.now() / 1000) })
      );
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
