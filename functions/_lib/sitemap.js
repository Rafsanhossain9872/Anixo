/**
 * TenZora SEO — dynamic sitemap serving from D1 (R2).
 *
 * Generates sitemap.xml (index), sitemap-static.xml and
 * sitemap-anime-<n>.xml at request time from the D1 catalog
 * (`tenzora-seo`), replacing the Generation-1 static snapshot files.
 *
 * The XML construction is a faithful port of the validated offline
 * generator (~/workspace/seo_project/generate_sitemaps.mjs), which itself
 * ported cf-worker/src/index.js (buildSitemapIndexXml /
 * buildStaticSitemapXml / buildCatalogSitemapXml) plus the shared
 * eligibility policy (isUsefulAnime / isUsefulEpisode, imported here from
 * ./seo-catalog.js so HTML and sitemaps keep applying ONE policy):
 *
 *   - entries are walked in canonical_id ASC order (the order the
 *     validated snapshot was generated in);
 *   - one block per entry: anime URL, its useful episode URLs, its
 *     character URLs — a character URL is emitted once globally
 *     (first occurrence wins), exactly as in the validated set;
 *   - blocks are packed into chunks of at most 45,000 URLs without
 *     splitting a block;
 *   - STRICT lastmod rule (the old tenzora.top sitemaps drew 53 Google
 *     "Invalid date" errors): a <lastmod> is emitted ONLY when a source
 *     date starts with a real calendar YYYY-MM-DD (round-trip checked);
 *     otherwise the tag is omitted entirely.
 *
 * Safety contract (same as R1): any failure — missing DB binding, D1
 * error, out-of-range chunk, non-GET/HEAD method — falls through to
 * context.next(), which serves the static snapshot files while they
 * exist and the SPA shell after they are retired. This layer can never
 * serve a broken or partial sitemap: XML is built fully in memory and
 * only returned once complete.
 */

import {
  rowToEntry,
  rowToEpisode,
  rowToCharacter,
  isUsefulAnime,
  isUsefulEpisode,
  getCatalogRevision,
} from './seo-catalog.js';
import { getHubRegistry, hubSitemapPaths } from './hubs.js';

export const SITEMAP_SITE_URL = 'https://tenzora.pages.dev';
const MAX_URLS_PER_FILE = 45_000;
// D1 allows at most 100 bound variables per statement, and the episode /
// character lookups bind one variable per anime id in the page — so a
// page is 100 anime rows. (Found by the R2 compiled proof, pass 1:
// PAGE_SIZE 250 made every chunk query throw, and the layer correctly
// fell back to the static snapshot instead of serving anything broken.)
const PAGE_SIZE = 100;
const XML_HEAD = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
const CACHE_TTL_SECONDS = 3600;

// ── Verbatim ports from generate_sitemaps.mjs ─────────────────────────

function escXml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function strictDate(candidate) {
  if (typeof candidate !== 'string') return null;
  const text = candidate.trim();
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const roundTrip = new Date(Date.UTC(year, month - 1, day));
  if (roundTrip.getUTCFullYear() !== year || roundTrip.getUTCMonth() !== month - 1 || roundTrip.getUTCDate() !== day) return null;
  if (text.length > 10 && Number.isNaN(new Date(text).getTime())) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function lastmodTag(...candidates) {
  for (const candidate of candidates) {
    const date = strictDate(candidate);
    if (date) return `\n    <lastmod>${date}</lastmod>`;
  }
  return '';
}

function urlEntry(loc, lastmod, changefreq, priority) {
  return `  <url>\n    <loc>${escXml(loc)}</loc>${lastmod}\n    <changefreq>${changefreq}</changefreq>\n    <priority>${priority}</priority>\n  </url>\n`;
}

// ── D1 walk ───────────────────────────────────────────────────────────

function usableDb(env) {
  const db = env?.DB;
  return db && typeof db.prepare === 'function' ? db : null;
}

function placeholders(count) {
  return Array.from({ length: count }, (_, i) => `?${i + 1}`).join(',');
}

/**
 * Yield one URL block (array of <url> strings) per useful catalog entry,
 * in canonical_id ASC order — the validated generator's block semantics.
 * Episodes/characters are fetched per page of anime rows, grouped in
 * memory; character insertion order is D1 rowid order within an anime
 * (the order the catalog was loaded in), matching the source arrays.
 */
async function* iterateBlocks(db, now) {
  const emittedCharacterSlugs = new Set();
  let offset = 0;
  for (;;) {
    const { results: animeRows } = await db.prepare(
      'SELECT * FROM anime ORDER BY canonical_id ASC LIMIT ?1 OFFSET ?2',
    ).bind(PAGE_SIZE, offset).all();
    if (!animeRows?.length) return;
    offset += animeRows.length;

    const ids = animeRows.map((row) => row.canonical_id);
    const marks = placeholders(ids.length);
    const { results: episodeRows } = await db.prepare(
      `SELECT * FROM episode WHERE canonical_id IN (${marks}) ORDER BY canonical_id ASC, number ASC`,
    ).bind(...ids).all();
    const { results: characterRows } = await db.prepare(
      `SELECT * FROM anime_character WHERE canonical_id IN (${marks}) ORDER BY canonical_id ASC, rowid ASC`,
    ).bind(...ids).all();

    const episodesByAnime = new Map();
    for (const row of episodeRows || []) {
      const list = episodesByAnime.get(row.canonical_id) || [];
      list.push(rowToEpisode(row));
      episodesByAnime.set(row.canonical_id, list);
    }
    const charactersByAnime = new Map();
    for (const row of characterRows || []) {
      const list = charactersByAnime.get(row.canonical_id) || [];
      list.push(rowToCharacter(row));
      charactersByAnime.set(row.canonical_id, list);
    }

    for (const row of animeRows) {
      const entry = rowToEntry(row);
      if (!entry) continue;
      // rowToEntry intentionally omits the bookkeeping dates; the
      // sitemap lastmod rules need them, so re-attach from the raw row.
      entry.lastEpisodeUpdatedAt = row.last_episode_updated_at || null;
      entry.updatedAt = row.updated_at || null;
      entry.lastFetchedAt = row.last_fetched_at || null;
      entry.episodes = episodesByAnime.get(row.canonical_id) || [];
      entry.characters = charactersByAnime.get(row.canonical_id) || [];

      if (!isUsefulAnime(entry) || !entry.slug) continue;
      const parts = [];
      const detailLoc = `${SITEMAP_SITE_URL}/anime/${encodeURIComponent(entry.slug)}`;
      const detailLastmod = lastmodTag(entry.lastEpisodeUpdatedAt, entry.updatedAt, entry.lastFetchedAt);
      parts.push(urlEntry(detailLoc, detailLastmod, 'weekly', '0.9'));
      for (const episode of entry.episodes.filter((item) => isUsefulEpisode(item, now))) {
        const loc = `${SITEMAP_SITE_URL}/anime/${encodeURIComponent(entry.slug)}/episode/${episode.number}`;
        const lastmod = lastmodTag(episode.updatedAt, episode.airDate, entry.lastEpisodeUpdatedAt, entry.updatedAt, entry.lastFetchedAt);
        parts.push(urlEntry(loc, lastmod, 'monthly', '0.8'));
      }
      for (const character of entry.characters.filter((item) => item.slug && item.names?.length)) {
        if (emittedCharacterSlugs.has(character.slug)) continue;
        emittedCharacterSlugs.add(character.slug);
        const loc = `${SITEMAP_SITE_URL}/character/${encodeURIComponent(character.slug)}`;
        parts.push(urlEntry(loc, detailLastmod, 'monthly', '0.7'));
      }
      yield parts;
    }
  }
}

/**
 * Walk all blocks once, packing them into 45,000-URL chunks exactly like
 * the validated generator. Returns { chunkCount } always; when
 * `targetChunk` (1-based) is given, also returns that chunk's XML
 * (or null when the target is out of range).
 */
async function walkChunks(db, { now, targetChunk = 0 } = {}) {
  let chunkCount = 0;
  let currentCount = 0;
  let currentParts = null; // non-null only while collecting the target chunk
  let targetXml = null;

  const closeChunk = () => {
    chunkCount += 1;
    if (chunkCount === targetChunk && currentParts) {
      targetXml = `${XML_HEAD}${currentParts.join('')}</urlset>`;
    }
    currentParts = null;
    currentCount = 0;
  };

  for await (const parts of iterateBlocks(db, now)) {
    if (currentCount > 0 && currentCount + parts.length > MAX_URLS_PER_FILE) closeChunk();
    if (chunkCount + 1 === targetChunk) {
      if (!currentParts) currentParts = [];
      currentParts.push(...parts);
    }
    currentCount += parts.length;
  }
  if (currentCount > 0) closeChunk();
  return { chunkCount, targetXml };
}

// ── Document builders ─────────────────────────────────────────────────

/**
 * The static set: the 5 legacy pages, then the R4 hub paths (in
 * hubSitemapPaths order). R4 DELIBERATELY re-baselines this document
 * (see R4_BUILD_REPORT.md §4 for the full URL list): the hub paths are
 * computed from the live registry, so the function-served document and
 * the shipped static fallback agree exactly when both are generated
 * from the same catalog state — and the offline generator
 * (generate_sitemaps.mjs) reproduces this same set from the catalog
 * JSON for the static file.
 */
export function buildStaticSitemapXml(today, hubPaths = []) {
  const staticPages = ['/', '/browse', '/schedule', '/dmca', '/terms', ...hubPaths];
  return `${XML_HEAD}${staticPages.map((path) => urlEntry(`${SITEMAP_SITE_URL}${path}`, `\n    <lastmod>${today}</lastmod>`, 'daily', '0.8')).join('')}</urlset>`;
}

export function buildSitemapIndexXml(chunkCount, today) {
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
  xml += `  <sitemap>\n    <loc>${SITEMAP_SITE_URL}/sitemap-static.xml</loc>\n    <lastmod>${today}</lastmod>\n  </sitemap>\n`;
  for (let i = 1; i <= chunkCount; i += 1) {
    xml += `  <sitemap>\n    <loc>${SITEMAP_SITE_URL}/sitemap-anime-${i}.xml</loc>\n    <lastmod>${today}</lastmod>\n  </sitemap>\n`;
  }
  xml += `</sitemapindex>`;
  return xml;
}

// ── Request handling (shared by the three route files) ───────────────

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

/**
 * kind: 'index' | 'static' | 'chunk' (chunk uses context.params.n).
 * Falls through to context.next() on ANY problem — the static snapshot
 * (or the SPA shell, once the snapshot is retired) is always the floor.
 */
export async function handleSitemapRequest(context, kind) {
  const { request, env } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') return context.next();
  const db = usableDb(env);
  if (!db) return context.next();

  const revision = await getCatalogRevision(env).catch(() => null);

  // Revision-keyed edge cache (same pattern as R1): a catalog sync moves
  // every sitemap to a fresh key, so no purge is ever needed. Cache
  // failures are fail-soft — render fresh rather than risk stale output.
  let cache = null;
  let cacheKey = null;
  if (revision && typeof caches !== 'undefined') {
    try {
      cache = caches.default;
      const keyUrl = new URL(request.url);
      keyUrl.searchParams.set('__smrev', revision);
      cacheKey = new Request(keyUrl.toString(), { method: 'GET' });
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {
      cache = null;
      cacheKey = null;
    }
  }

  let xml = null;
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().split('T')[0];
    if (kind === 'static') {
      // Hub paths come from the live registry; if the registry cannot
      // be computed the document degrades to the legacy 5-URL set
      // rather than failing — the same fail-soft rule as everywhere.
      let hubPaths = [];
      try {
        hubPaths = hubSitemapPaths(await getHubRegistry(env));
      } catch { hubPaths = []; }
      xml = buildStaticSitemapXml(today, hubPaths);
    } else if (kind === 'index') {
      const { chunkCount } = await walkChunks(db, { now });
      if (chunkCount < 1) return context.next();
      xml = buildSitemapIndexXml(chunkCount, today);
    } else if (kind === 'chunk') {
      const raw = String(context.params?.n ?? '');
      if (!/^\d+$/.test(raw)) return context.next();
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 1 || String(n) !== raw) return context.next();
      const { targetXml } = await walkChunks(db, { now, targetChunk: n });
      if (!targetXml) return context.next();
      xml = targetXml;
    } else {
      return context.next();
    }
  } catch (error) {
    console.warn(`[SEO] sitemap generation failed (${kind}): ${error.message}`);
    return context.next();
  }

  const response = xmlResponse(xml, revision);
  if (cache && cacheKey) {
    try {
      context.waitUntil(cache.put(cacheKey, response.clone()));
    } catch {
      /* cache is best-effort only */
    }
  }
  return response;
}
