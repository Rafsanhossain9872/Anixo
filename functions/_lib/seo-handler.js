/**
 * TenZora SEO — Pages Function handler (R1).
 *
 * Ports the original Worker's handleSEOPage / handleStaticSEOPage to
 * Cloudflare Pages Functions:
 *   - Data comes from the D1 catalog (env.DB), not the backend API /
 *     AniList live calls the Worker made. Same catalog model semantics,
 *     no external fetches, nothing fabricated.
 *   - The "origin" is context.next() — the Pages asset pipeline (SPA
 *     shell via _redirects), not a remote fetch.
 *   - SAFETY CONTRACT: any failure at any point — missing binding, D1
 *     error, unknown slug, non-useful entry, non-HTML or non-200 origin,
 *     rewriter error — returns the untouched origin response, byte-for-
 *     byte what the site serves today. This layer can only ever improve
 *     what crawlers receive; it can never break a page.
 *   - Cache: revision-keyed Cache API, mirroring the original's intent
 *     (a changed catalog revision moves every page to a fresh key with
 *     no purge). Only successful rewrites are cached; fall-throughs and
 *     errors never are. If no revision can be established, the cache is
 *     bypassed rather than risking stale HTML.
 */

import {
  getAnimeByProvider,
  getEpisode,
  getStreamSummary,
  getCharacterByProviderId,
  lookupAnimeSlugStrict,
  lookupCharacterSlugStrict,
  getCatalogRevision,
  isUsefulAnime,
  isUsefulEpisode,
} from './seo-catalog.js';
import {
  SITE_URL,
  getTitle,
  getImage,
  buildWatchTitle,
  buildSeriesTitle,
  buildSeriesDescription,
  buildEpisodeDescription,
  buildCharacterTitle,
  buildCharacterDescription,
  buildCharacterKeywords,
  buildKeywords,
  availabilityFromEpisode,
  availabilityFromSummary,
  buildVideoObjectLD,
  buildTVSeriesLD,
  buildCharacterLD,
  buildBrandLD,
  buildBreadcrumbLD,
  buildStaticPageLd,
  inspectShell,
  TitleRewriter,
  MetaRewriter,
  CanonicalRewriter,
  HeadAppender,
  JsonLdRemover,
  MetaEnsurer,
  BodyAppender,
} from './seo-render.js';
import {
  getHubRegistry,
  buildSeriesMeshHtml,
  buildCharacterMeshHtml,
  buildHubNavBodyHtml,
  buildGenreHubPayload,
  buildSeasonHubPayload,
  buildFormatHubPayload,
  buildFixedHubPayload,
} from './hubs.js';

// Static routes — ported verbatim from the original renderer.
export const STATIC_SEO_ROUTES = Object.freeze({
  '/home': {
    canonicalPath: '/',
    title: 'Watch Free Anime Online, Stream Subbed & Dubbed HD - TenZora',
    description: 'Discover anime series, movies, and episodes on TenZora. Explore popular titles and watch subbed and dubbed anime online.',
  },
  '/browse': {
    canonicalPath: '/browse',
    title: 'Browse Anime Series and Movies - TenZora',
    description: 'Browse anime series and movies on TenZora. Discover titles by genre, format, season, and popularity.',
  },
  '/schedule': {
    canonicalPath: '/schedule',
    title: 'Anime Release Schedule - TenZora',
    description: 'Find upcoming anime episodes and airing times with the TenZora anime release schedule.',
  },
  '/dmca': {
    canonicalPath: '/dmca',
    title: 'DMCA and Copyright Policy - TenZora',
    description: 'Read the TenZora copyright policy and learn how to submit a copyright removal request.',
  },
  '/terms': {
    canonicalPath: '/terms',
    title: 'Terms of Service - TenZora',
    description: 'Read the terms of service for using TenZora anime discovery and streaming services.',
  },
});

const ROBOTS_SUFFIX = 'max-image-preview:large, max-snippet:-1, max-video-preview:-1';
const MAX_SHELL_BYTES = 512 * 1024;

// ═══════════════════════════════════════════
//  SEO PAYLOAD BUILDERS (data → everything the rewriter needs)
//  Each returns null when the route must fall through untouched.
// ═══════════════════════════════════════════

function seriesPayload(entry, { episode = null, episodeMeta = null, streamSummary = null, cacheKeyParts = null, bodyHtml = '' } = {}) {
  const seriesPath = `/anime/${encodeURIComponent(entry.slug)}`;
  const seriesUrl = `${SITE_URL}${seriesPath}`;
  const indexableEpisode = Boolean(episode && isUsefulEpisode(episodeMeta));
  // Robots logic mirrors the original expression exactly: an episode was
  // requested but is not indexable → noindex; everything else → index.
  const robots = `${indexableEpisode || !episode ? 'index, follow' : 'noindex, follow'}, ${ROBOTS_SUFFIX}`;
  const canonicalUrl = indexableEpisode ? `${seriesUrl}/episode/${episode}` : seriesUrl;
  // R5: the watch title/description draw their language phrase from
  // THIS episode's confirmed stream flags; series keywords and the
  // series description's availability sentence draw from the anime's
  // confirmed-count summary. Unknown state → no claim anywhere.
  const title = indexableEpisode ? buildWatchTitle(entry, episode, episodeMeta) : buildSeriesTitle(entry);
  const description = indexableEpisode
    ? buildEpisodeDescription(entry, episode, episodeMeta)
    : buildSeriesDescription(entry, streamSummary);

  let appendHtml = '\n<!-- Tenzora SEO Engine (Pages R1) -->\n';
  const videoObject = indexableEpisode
    ? buildVideoObjectLD(entry, episode, canonicalUrl, episodeMeta)
    : null;
  if (videoObject) appendHtml += `<script type="application/ld+json">${videoObject}</script>\n`;
  appendHtml += `<script type="application/ld+json">${buildTVSeriesLD(entry, canonicalUrl)}</script>\n`;
  appendHtml += `<script type="application/ld+json">${buildBreadcrumbLD([
    { name: 'Home', url: SITE_URL },
    { name: getTitle(entry), url: seriesUrl },
    ...(indexableEpisode ? [{ name: `Episode ${episode}`, url: canonicalUrl }] : []),
  ])}</script>\n`;
  appendHtml += `<script type="application/ld+json">${buildBrandLD()}</script>\n`;
  appendHtml += '<!-- /Tenzora SEO Engine (Pages R1) -->\n';

  return {
    title,
    description,
    keywords: buildKeywords(
      entry,
      indexableEpisode ? episode : null,
      indexableEpisode ? availabilityFromEpisode(episodeMeta) : availabilityFromSummary(streamSummary),
    ),
    robots,
    image: getImage(entry),
    url: canonicalUrl,
    ogType: indexableEpisode ? 'video.episode' : 'website',
    appendHtml,
    // R4 link mesh — present only when the mesh builder produced links;
    // absent, the payload is exactly the R1–R3 shape.
    ...(bodyHtml ? { bodyHtml } : {}),
    revision: entry.revision ?? null,
    cacheKeyParts,
  };
}

/**
 * Validate an episode selector the way the original did:
 *   null/undefined → no episode requested (series rendering);
 *   non-digits     → undefined (malformed; caller falls through);
 *   digits         → the number, or null when out of range (the original
 *                    degraded out-of-range values to series rendering
 *                    rather than erroring).
 */
function validEpisode(raw) {
  if (raw === null || raw === undefined) return null;
  if (!/^\d+$/.test(String(raw))) return undefined;
  const n = Number.parseInt(raw, 10);
  return n > 0 && n <= 100000 ? n : null;
}

async function buildEntryPayload(env, entry, rawEpisode, cacheKeyParts) {
  if (!entry || !isUsefulAnime(entry)) return null;
  const episode = validEpisode(rawEpisode);
  if (episode === undefined) return null; // malformed selector → fall through
  let episodeMeta = null;
  if (episode) episodeMeta = await getEpisode(env, entry.canonicalId, episode);
  // R5: per-anime confirmed stream counts for series-level claims.
  // One aggregate query, fail-soft: null (missing binding, legacy
  // schema without the R5 columns, any D1 error) reads as "unknown"
  // and the series page simply makes no language claim.
  const streamSummary = await getStreamSummary(env, entry.canonicalId).catch(() => null);
  // R4 link mesh: computed against the hub registry so only hubs that
  // exist are ever linked. Any failure leaves bodyHtml empty and the
  // payload degrades to the exact R1–R3 shape — the mesh can never
  // break or block a page.
  let bodyHtml = '';
  try {
    const registry = await getHubRegistry(env);
    const indexableEpisode = Boolean(episode && isUsefulEpisode(episodeMeta));
    bodyHtml = buildSeriesMeshHtml(registry, entry, {
      episode: indexableEpisode ? episode : null,
    });
  } catch { bodyHtml = ''; }
  return seriesPayload(entry, { episode, episodeMeta, streamSummary, cacheKeyParts, bodyHtml });
}

function characterPayload(character, entry, requestPath, bodyHtml = '') {
  const canonicalPath = `/character/${encodeURIComponent(character.slug)}`;
  const canonicalUrl = `${SITE_URL}${canonicalPath}`;
  let appendHtml = '\n<!-- Tenzora SEO Engine (Pages R1) -->\n';
  appendHtml += `<script type="application/ld+json">${buildCharacterLD(character, canonicalUrl, entry)}</script>\n`;
  appendHtml += `<script type="application/ld+json">${buildBreadcrumbLD([
    { name: 'Home', url: SITE_URL },
    { name: character.names?.[0] || 'Character', url: canonicalUrl },
  ])}</script>\n`;
  appendHtml += `<script type="application/ld+json">${buildBrandLD()}</script>\n`;
  appendHtml += '<!-- /Tenzora SEO Engine (Pages R1) -->\n';

  return {
    title: buildCharacterTitle(character),
    description: buildCharacterDescription(character, entry),
    keywords: buildCharacterKeywords(character, entry),
    robots: `index, follow, ${ROBOTS_SUFFIX}`,
    image: character.image || (entry ? getImage(entry) : `${SITE_URL}/og-image.png`),
    url: canonicalUrl,
    ogType: 'website',
    appendHtml,
    // R4 link mesh ("Featured in" + the parent anime's hub links) —
    // same degradation rule as the series payload.
    ...(bodyHtml ? { bodyHtml } : {}),
    revision: entry?.revision ?? null,
    cacheKeyParts: { path: requestPath, ep: null, mal: false },
  };
}

function staticPayload(route, url, bodyHtml = '') {
  // Mirror the original: any query parameter other than known tracking
  // parameters makes the static page noindex (its canonical stays clean).
  const indexable = ![...url.searchParams.keys()]
    .some(key => !/^(?:utm_.+|fbclid|gclid|msclkid)$/u.test(key));
  const canonicalUrl = `${SITE_URL}${route.canonicalPath}`;
  let appendHtml = '\n<!-- Tenzora SEO Engine (Pages R1) -->\n';
  appendHtml += `<script type="application/ld+json">${buildBrandLD()}</script>\n`;
  appendHtml += `<script type="application/ld+json">${buildStaticPageLd(route, canonicalUrl, indexable)}</script>\n`;
  appendHtml += '<!-- /Tenzora SEO Engine (Pages R1) -->\n';
  return {
    title: route.title,
    description: route.description,
    keywords: '',
    robots: `${indexable ? 'index, follow' : 'noindex, follow'}, ${ROBOTS_SUFFIX}`,
    image: `${SITE_URL}/og-image.png`,
    url: canonicalUrl,
    ogType: 'website',
    appendHtml,
    // R4: only /browse carries a body block (the hub collections nav);
    // every other static payload is exactly the R1 shape.
    ...(bodyHtml ? { bodyHtml } : {}),
    revision: null, // static payloads are not cached (mirrors the original)
    cacheKeyParts: null,
  };
}

/**
 * Real-404 payload for a slug the catalog definitively does not have
 * (soft-404 fix): HTTP 404 + noindex, SPA shell body so humans still
 * get the app's NotFound page after hydration. Only built from a
 * strict lookup (ok:true, no row) — D1 errors still fail soft.
 */
function notFoundPayload(pathname) {
  return {
    status: 404,
    title: 'Page Not Found - TenZora',
    description: 'The page you are looking for does not exist on TenZora.',
    keywords: '',
    robots: 'noindex, follow',
    image: `${SITE_URL}/og-image.png`,
    url: `${SITE_URL}${pathname}`,
    ogType: 'website',
    appendHtml: '',
    revision: null,
    cacheKeyParts: null,
  };
}

// ═══════════════════════════════════════════
//  RENDER + FALLBACK MACHINERY
// ═══════════════════════════════════════════

function responseHeaders(originRes, payload, revision) {
  const headers = new Headers(originRes.headers);
  headers.delete('content-length');
  headers.delete('etag');
  headers.delete('content-encoding');
  headers.set('Content-Type', 'text/html; charset=UTF-8');
  // Outer caches must not hold the decorated page: the internal Cache API
  // entry is revision-keyed and is the only cached copy (mirrors the
  // original's reasoning).
  headers.set('Cache-Control', 'no-store');
  headers.set('CDN-Cache-Control', 'no-store');
  headers.set('X-SEO-Engine', 'Tenzora/3.0');
  if (revision !== null && revision !== undefined) headers.set('X-SEO-Revision', String(revision));
  return headers;
}

async function renderSeo(context, payload, nextOnce) {
  const { request } = context;

  // 1. Revision-keyed cache read (GET only, payloads that opted in).
  let cacheKey = null;
  if (payload.cacheKeyParts && request.method === 'GET') {
    const revision = payload.revision ?? await getCatalogRevision(context.env).catch(() => null);
    if (revision !== null && revision !== undefined && /^\d+$/u.test(String(revision))) {
      // Key mirrors the original: request path + revision + raw episode
      // selector + mal flag. The path is the REQUEST path (not the
      // canonical path), so e.g. a noindex episode variant can never
      // collide with the series page's cache entry.
      const parts = payload.cacheKeyParts;
      const ep = parts.ep ? `&ep=${encodeURIComponent(parts.ep)}` : '';
      const mal = parts.mal ? '&mal=true' : '';
      // R4: hub payloads set q='noindex' for query-tainted URLs so a
      // noindex variant can never share the clean URL's cache entry
      // (or vice versa). R1–R3 payloads never set it — keys unchanged.
      const q = parts.q ? `&q=${encodeURIComponent(parts.q)}` : '';
      cacheKey = `${SITE_URL}/cache/seo-page${parts.path}?revision=${encodeURIComponent(revision)}${ep}${mal}${q}`;
      try {
        const cached = await caches.default.match(cacheKey);
        if (cached) return cached;
      } catch { /* cache unavailable → render fresh */ }
    }
  }

  // 2. Fetch the origin (SPA shell) exactly once.
  const originRes = await nextOnce();
  if (!originRes || originRes.status !== 200) return originRes;
  const contentType = originRes.headers.get('content-type') || '';
  if (!contentType.includes('text/html')) return originRes;
  const declaredLength = Number(originRes.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_SHELL_BYTES) return originRes;

  // 3. Buffer the shell (it is ~9 KB; a size guard above refuses anything
  //    unexpectedly large). Buffering lets us know which tags exist before
  //    the single rewriting pass, and makes the fallback trivially safe.
  let shellHtml;
  try {
    shellHtml = await originRes.text();
  } catch {
    return originRes;
  }
  if (!shellHtml || shellHtml.length > MAX_SHELL_BYTES || !/<head[\s>]/i.test(shellHtml)) {
    return new Response(shellHtml, { status: originRes.status, headers: originRes.headers });
  }

  // 4. Rewrite. Any failure → the buffered shell, untouched.
  let rewrittenBody;
  try {
    const present = inspectShell(shellHtml);
    const overrides = {
      title: payload.title,
      description: payload.description,
      keywords: payload.keywords,
      robots: payload.robots,
      image: payload.image,
      url: payload.url,
      ogType: payload.ogType,
    };
    const shellResponse = new Response(shellHtml, {
      status: payload.status || 200,
      headers: { 'Content-Type': 'text/html; charset=UTF-8' },
    });
    const rewriter = new HTMLRewriter()
      .on('title', new TitleRewriter(payload.title))
      .on('meta', new MetaRewriter(overrides))
      .on('link', new CanonicalRewriter(payload.url))
      .on('script[type="application/ld+json"]', new JsonLdRemover())
      .on('head', new HeadAppender(payload.appendHtml))
      .on('head', new MetaEnsurer(overrides, present));
    // R4: only payloads that carry body HTML (hubs + mesh) register the
    // body appender; every R1–R3 payload rewrites exactly as before.
    if (payload.bodyHtml) rewriter.on('body', new BodyAppender(payload.bodyHtml));
    const transformed = rewriter.transform(shellResponse);
    rewrittenBody = transformed.body;
  } catch (error) {
    console.warn(`[SEO] Rewrite failed, serving raw shell: ${error.message}`);
    return new Response(shellHtml, { status: 200, headers: originRes.headers });
  }

  // 5. Respond, and populate the revision-keyed cache (never on error:
  //    reaching this point means the rewrite succeeded).
  const headers = responseHeaders(originRes, payload, payload.revision);
  if (cacheKey && context.waitUntil) {
    try {
      const [userBody, cacheBody] = rewrittenBody.tee();
      context.waitUntil(
        caches.default.put(cacheKey, new Response(cacheBody, { status: 200, headers }))
          .catch(() => {}),
      );
      return new Response(userBody, { status: payload.status || 200, headers });
    } catch { /* tee unavailable → fall through to the plain response */ }
  }
  return new Response(rewrittenBody, { status: payload.status || 200, headers });
}

/**
 * Wrap a payload builder with the safety contract: build (data work,
 * before next() is ever called) → render → on ANY unexpected failure,
 * the untouched origin response.
 */
export async function withFallback(context, buildPayload) {
  let nextPromise = null;
  const nextOnce = () => {
    if (!nextPromise) {
      nextPromise = Promise.resolve().then(() => context.next());
    }
    return nextPromise;
  };
  try {
    const payload = await buildPayload();
    if (!payload) return nextOnce();
    return await renderSeo(context, payload, nextOnce);
  } catch (error) {
    console.warn(`[SEO] Fallthrough to SPA: ${error?.message || error}`);
    return nextOnce();
  }
}

function isGetLike(request) {
  return request.method === 'GET' || request.method === 'HEAD';
}

// ═══════════════════════════════════════════
//  ROUTE HANDLERS (called by the thin route files)
// ═══════════════════════════════════════════

export async function handleAnimeRoute(context) {
  if (!isGetLike(context.request)) return context.next();
  const slug = context.params?.slug;
  return withFallback(context, async () => {
    if (!slug) return null;
    const { pathname } = new URL(context.request.url);
    // Numeric ids may be valid AniList titles not yet catalogued —
    // never 404 those. A non-numeric slug the catalog definitively
    // lacks is a real 404 (soft-404 fix); lookup failure fails soft.
    if (/^\d{1,12}$/.test(slug)) {
      const entry = await getAnimeByProvider(context.env, 'anilist', slug);
      return buildEntryPayload(context.env, entry, null, { path: pathname, ep: null, mal: false });
    }
    const { ok, entry } = await lookupAnimeSlugStrict(context.env, slug);
    if (ok && !entry) return notFoundPayload(pathname);
    return buildEntryPayload(context.env, entry, null, { path: pathname, ep: null, mal: false });
  });
}

export async function handleEpisodeRoute(context) {
  if (!isGetLike(context.request)) return context.next();
  const { slug, episode } = context.params || {};
  return withFallback(context, async () => {
    if (!slug || episode === undefined) return null;
    if (!/^\d+$/.test(String(episode))) return null; // not an episode URL the SPA knows either → shell
    const { pathname } = new URL(context.request.url);
    const { ok, entry } = await lookupAnimeSlugStrict(context.env, slug);
    if (ok && !entry) return notFoundPayload(pathname);
    return buildEntryPayload(context.env, entry, episode, { path: pathname, ep: String(episode), mal: false });
  });
}

export async function handleCharacterRoute(context) {
  if (!isGetLike(context.request)) return context.next();
  const slug = context.params?.slug;
  return withFallback(context, async () => {
    if (!slug) return null;
    let resolved;
    if (/^\d{1,12}$/.test(slug)) {
      resolved = await getCharacterByProviderId(context.env, slug);
    } else {
      const strict = await lookupCharacterSlugStrict(context.env, slug);
      if (strict.ok && !strict.resolved) {
        return notFoundPayload(new URL(context.request.url).pathname);
      }
      resolved = strict.resolved;
    }
    if (!resolved) return null;
    // R4 link mesh — same degradation rule as buildEntryPayload.
    let bodyHtml = '';
    try {
      const registry = await getHubRegistry(context.env);
      bodyHtml = buildCharacterMeshHtml(registry, resolved.character, resolved.entry);
    } catch { bodyHtml = ''; }
    return characterPayload(
      resolved.character, resolved.entry, new URL(context.request.url).pathname, bodyHtml,
    );
  });
}

export async function handleWatchRoute(context) {
  if (!isGetLike(context.request)) return context.next();
  const id = context.params?.id;
  return withFallback(context, async () => {
    if (!id || !/^\d{1,12}$/.test(String(id))) return null;
    const url = new URL(context.request.url);
    const mal = url.searchParams.get('mal') === 'true';
    const entry = await getAnimeByProvider(context.env, mal ? 'mal' : 'anilist', id);
    // The original read ?ep= with parseInt: junk values degraded to "no
    // episode" (series rendering) instead of breaking the route.
    const epParam = url.searchParams.get('ep');
    const rawEpisode = epParam !== null && /^\d+$/.test(epParam) ? epParam : null;
    return buildEntryPayload(context.env, entry, rawEpisode, {
      path: url.pathname, ep: rawEpisode, mal,
    });
  });
}

export async function handleStaticRoute(context) {
  if (!isGetLike(context.request)) return context.next();
  const url = new URL(context.request.url);
  const route = STATIC_SEO_ROUTES[url.pathname];
  if (!route) return context.next();
  return withFallback(context, async () => {
    // R4: /browse is the discovery page — give crawlers the hub
    // collections nav in its server-rendered body. Any failure leaves
    // the R1 payload untouched.
    let bodyHtml = '';
    if (url.pathname === '/browse') {
      try {
        const registry = await getHubRegistry(context.env);
        bodyHtml = buildHubNavBodyHtml(registry, '/browse');
      } catch { bodyHtml = ''; }
    }
    return staticPayload(route, url, bodyHtml);
  });
}

/**
 * The hub indexability rule, identical to staticPayload's: known
 * tracking parameters are tolerated; any other query parameter makes
 * the rendered hub noindex (canonical stays the clean hub URL).
 */
function hubIndexable(url) {
  return ![...url.searchParams.keys()]
    .some((key) => !/^(?:utm_.+|fbclid|gclid|msclkid)$/u.test(key));
}

// ═══════════════════════════════════════════
//  R4 HUB ROUTE HANDLERS
//  Every builder returns null when the hub does not exist for the
//  current catalog (unknown slug, below the inventory threshold, or
//  the R4 data columns are absent) — withFallback then serves the
//  untouched SPA shell, exactly like an unknown anime slug.
// ═══════════════════════════════════════════

export async function handleGenreRoute(context) {
  if (!isGetLike(context.request)) return context.next();
  const slug = context.params?.slug;
  return withFallback(context, async () => {
    if (!slug) return null;
    return buildGenreHubPayload(context.env, slug, { indexable: hubIndexable(new URL(context.request.url)) });
  });
}

export async function handleSeasonRoute(context) {
  if (!isGetLike(context.request)) return context.next();
  const slug = context.params?.slug;
  return withFallback(context, async () => {
    if (!slug) return null;
    return buildSeasonHubPayload(context.env, slug, { indexable: hubIndexable(new URL(context.request.url)) });
  });
}

export async function handleFormatRoute(context) {
  if (!isGetLike(context.request)) return context.next();
  const slug = context.params?.slug;
  return withFallback(context, async () => {
    if (!slug) return null;
    return buildFormatHubPayload(context.env, slug, { indexable: hubIndexable(new URL(context.request.url)) });
  });
}

export async function handleFixedHubRoute(context, kind) {
  if (!isGetLike(context.request)) return context.next();
  return withFallback(context, async () => buildFixedHubPayload(
    context.env, kind, { indexable: hubIndexable(new URL(context.request.url)) },
  ));
}
