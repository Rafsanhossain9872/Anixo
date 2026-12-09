/**
 * TenZora SEO — dynamic sitemap serving from precomputed KV blobs.
 *
 * HISTORY: this module used to generate sitemap.xml (index),
 * sitemap-static.xml and sitemap-anime-<n>.xml at request time by
 * walking the whole D1 catalog (~94 pages x 3 SELECT * queries +
 * XML build per request). Live battery 2026-12-09 proved that
 * intermittently exceeds the free-tier CPU budget — 503 Error 1102
 * "Worker exceeded resource limits", successful generations
 * 13-28 s, and a CPU kill bypasses the try/catch fall-through, so
 * Googlebot could be served 503s on a cold colo or revision bump.
 *
 * NOW: the sync worker precomputes the documents on every catalog
 * revision change and stores them in KV (ANIKO_CACHE) as
 *   sm:{revision}:index | sm:{revision}:static | sm:{revision}:chunk-{n}
 *   sm:meta -> JSON { revision, prevRevision, chunkCount, ... }
 * (see sync_worker/src/sitemap.mjs — same block semantics, packing
 * and strict-lastmod rule as the validated generator). This handler
 * is a thin reader: one meta get + one blob get, revision-keyed
 * edge cache in front. Serving is O(1); there is no catalog walk
 * and no CPU-limit surface left on sitemap routes.
 *
 * Safety contract (unchanged): any failure — missing KV binding,
 * missing/malformed meta, missing blob, out-of-range chunk,
 * non-GET/HEAD method — falls through to context.next(), which
 * serves the static snapshot files. A blob miss for the current
 * revision (KV propagation lag) retries the previous revision
 * before falling through: stale-but-valid beats a 503, always.
 */

export const SITEMAP_SITE_URL = 'https://tenzora.pages.dev';
const CACHE_TTL_SECONDS = 3600;
const META_KEY = 'sm:meta';

function xmlResponse(xml, revision) {
  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml',
      'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
      'X-Sitemap-Engine': 'Tenzora/1.0',
      ...(revision ? { 'X-Sitemap-Revision': revision } : {}),
    },
  });
}

function parseMeta(raw) {
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw);
    if (!meta || !/^\d+$/.test(String(meta.revision ?? ''))) return null;
    const chunkCount = Number(meta.chunkCount);
    if (!Number.isSafeInteger(chunkCount) || chunkCount < 1) return null;
    return {
      revision: String(meta.revision),
      prevRevision: /^\d+$/.test(String(meta.prevRevision ?? '')) ? String(meta.prevRevision) : null,
      chunkCount,
    };
  } catch {
    return null;
  }
}

/**
 * kind: 'index' | 'static' | 'chunk' (chunk uses context.params.n).
 * Falls through to context.next() on ANY problem — the static
 * snapshot is always the floor.
 */
export async function handleSitemapRequest(context, kind) {
  const { request, env } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') return context.next();
  const kv = env?.ANIKO_CACHE;
  if (!kv || typeof kv.get !== 'function') return context.next();

  let suffix = null;
  let chunkN = null;
  if (kind === 'index') suffix = 'index';
  else if (kind === 'static') suffix = 'static';
  else if (kind === 'chunk') {
    const raw = String(context.params?.n ?? '');
    if (!/^\d+$/.test(raw)) return context.next();
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 1 || String(n) !== raw) return context.next();
    chunkN = n; // range-checked against meta.chunkCount below
    suffix = `chunk-${n}`;
  } else {
    return context.next();
  }

  let meta = null;
  try {
    meta = parseMeta(await kv.get(META_KEY));
  } catch {
    meta = null;
  }
  if (!meta) return context.next();
  if (chunkN !== null && chunkN > meta.chunkCount) return context.next();

  // Revision-keyed edge cache (same pattern as before): a catalog
  // sync moves every sitemap to a fresh key, so no purge is ever
  // needed. Cache failures are fail-soft.
  let cache = null;
  let cacheKey = null;
  if (typeof caches !== 'undefined') {
    try {
      cache = caches.default;
      const keyUrl = new URL(request.url);
      keyUrl.searchParams.set('__smrev', meta.revision);
      cacheKey = new Request(keyUrl.toString(), { method: 'GET' });
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {
      cache = null;
      cacheKey = null;
    }
  }

  let xml = null;
  let servedRevision = meta.revision;
  try {
    xml = await kv.get(`sm:${meta.revision}:${suffix}`);
    if (!xml && meta.prevRevision) {
      // KV propagation lag or a partially-visible generation: the
      // previous complete generation is still a valid sitemap.
      xml = await kv.get(`sm:${meta.prevRevision}:${suffix}`);
      if (xml) servedRevision = meta.prevRevision;
    }
  } catch (error) {
    console.warn(`[SEO] sitemap blob read failed (${kind}): ${error.message}`);
    return context.next();
  }
  if (!xml) return context.next();

  const response = xmlResponse(xml, servedRevision);
  if (cache && cacheKey && servedRevision === meta.revision) {
    try {
      context.waitUntil(cache.put(cacheKey, response.clone()));
    } catch {
      /* cache is best-effort only */
    }
  }
  return response;
}
