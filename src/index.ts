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
import { CONFIG_KEYS, getPublicAccess, getStatus } from './services/config';
import * as q from './database/queries';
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

function withSecurityHeaders(response: Response, indexable = false): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) headers.set(key, value);
  }
  if (indexable) headers.delete('X-Robots-Tag');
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
interface DocumentMeta {
  title: string;
  description: string;
  canonical: string;
  siteName: string;
  indexable: boolean;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function serveDocument(
  env: Env,
  request: Request,
  url: URL,
  meta?: DocumentMeta
): Promise<Response> {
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

  let html = (await asset.text()).replace(BOOT_AVATAR_MARKER, tag);
  if (meta) {
    const robots = meta.indexable ? 'index, follow' : 'noindex, nofollow';
    const tags = [
      `<meta name="robots" content="${robots}">`,
      `<meta name="description" content="${escapeHtml(meta.description)}">`,
      `<link rel="canonical" href="${escapeHtml(meta.canonical)}">`,
      `<meta property="og:type" content="article">`,
      `<meta property="og:site_name" content="${escapeHtml(meta.siteName)}">`,
      `<meta property="og:title" content="${escapeHtml(meta.title)}">`,
      `<meta property="og:description" content="${escapeHtml(meta.description)}">`,
      `<meta property="og:url" content="${escapeHtml(meta.canonical)}">`,
      `<meta property="og:image" content="${escapeHtml(new URL('/assets/logo-banner.png', url).toString())}">`,
      `<meta name="twitter:card" content="summary_large_image">`,
      `<meta name="twitter:title" content="${escapeHtml(meta.title)}">`,
      `<meta name="twitter:description" content="${escapeHtml(meta.description)}">`,
    ].join('\n');
    html = html
      .replace('<meta name="robots" content="noindex, nofollow">', tags)
      .replace('<title>Tsutae</title>', `<title>${escapeHtml(meta.title)}</title>`);
  }
  const headers = new Headers(asset.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.delete('ETag');
  headers.delete('Content-Length');
  headers.delete('Last-Modified');
  return new Response(html, { status: 200, headers });
}

// --------------------------------------------------------------------------
// discovery layer: real article URLs, share cards, sitemap, robots.
// Only articles a signed-out visitor can read are discoverable; while
// public access is off everything stays noindex and the sitemap is empty.
// --------------------------------------------------------------------------

async function discoveryState(env: Env): Promise<{
  publicAccess: boolean;
  siteName: string;
  articles: Array<{ id: string; title: string; created_at: number }>;
}> {
  const publicAccess = (await getStatus(env)) === 'INITIALIZED' && (await getPublicAccess(env));
  const siteName = publicAccess
    ? ((await q.configGet(env, CONFIG_KEYS.siteName)) ?? 'Tsutae')
    : 'Tsutae';
  const articles = publicAccess ? await q.listPublicArticles(env) : [];
  return { publicAccess, siteName, articles };
}

function robotsTxt(url: URL, publicAccess: boolean): Response {
  const body = publicAccess
    ? [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        'Disallow: /auth/',
        '',
        `Sitemap: ${new URL('/sitemap.xml', url).toString()}`,
        '',
      ].join('\n')
    : 'User-agent: *\nDisallow: /\n';
  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
  });
}

function sitemapXml(
  url: URL,
  articles: Array<{ id: string; created_at: number }>
): Response {
  const entries = articles
    .map((article) => {
      const loc = escapeHtml(new URL(`/a/${article.id}`, url).toString());
      const lastmod = new Date(article.created_at * 1000).toISOString().slice(0, 10);
      return `  <url><loc>${loc}</loc><lastmod>${lastmod}</lastmod></url>`;
    })
    .join('\n');
  const body =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    (entries ? `${entries}\n` : '') +
    '</urlset>\n';
  return new Response(body, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
  });
}

/** Plain-text summary from the Markdown body for share cards. */
async function articleSummary(env: Env, objectKey: string): Promise<string> {
  try {
    const object = await env.ARTICLES_BUCKET.get(objectKey);
    if (!object) return '';
    const text = await object.text();
    return text
      .replace(/^#.*$/gm, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[#>*`_~-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
  } catch {
    return '';
  }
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
      if (url.pathname === '/robots.txt' || url.pathname === '/sitemap.xml') {
        const state = await discoveryState(env);
        return withSecurityHeaders(
          url.pathname === '/robots.txt'
            ? robotsTxt(url, state.publicAccess)
            : sitemapXml(url, state.articles),
          state.publicAccess
        );
      }
      // Real article URL: /a/<id> serves the same document, with share-card
      // meta injected when the article is publicly readable.
      const articlePath = /^\/a\/([A-Za-z0-9_-]{6,40})$/.exec(url.pathname);
      if (articlePath) {
        const state = await discoveryState(env);
        const listed = state.articles.find((a) => a.id === articlePath[1]);
        let meta: DocumentMeta | undefined;
        if (listed) {
          const record = await q.getArticleRecord(env, listed.id);
          meta = {
            title: listed.title,
            description: record ? await articleSummary(env, record.object_key) : '',
            canonical: new URL(`/a/${listed.id}`, url).toString(),
            siteName: state.siteName,
            indexable: true,
          };
        }
        return withSecurityHeaders(
          await serveDocument(env, request, url, meta),
          Boolean(meta)
        );
      }
      // The document itself goes through serveDocument, which puts the
      // signed-in avatar on the loading screen before first paint.
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const state = await discoveryState(env);
        const meta: DocumentMeta | undefined = state.publicAccess
          ? {
              title: state.siteName,
              description: state.siteName,
              canonical: new URL('/', url).toString(),
              siteName: state.siteName,
              indexable: true,
            }
          : undefined;
        return withSecurityHeaders(
          await serveDocument(env, request, url, meta),
          state.publicAccess
        );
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
