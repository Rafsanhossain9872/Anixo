/**
 * TenZora SEO — indexable hub pages + internal-link mesh (R4).
 *
 * THE GAP (Iteration 1 audit §2.6, structure 4/10): the site had NO
 * indexable hub pages. Genre/format/season discovery existed only as
 * /browse?genre=… query URLs, which the SEO policy correctly marks
 * noindex (duplicate-prone), and sitemap-static.xml carried just 5
 * URLs — crawlers had no crawlable genre/season/format/ranking pages,
 * and deep episode/character pages sat at the end of a thin link graph.
 *
 * WHAT THIS MODULE PROVIDES
 *   - A hub REGISTRY computed from the D1 catalog itself: genre hubs
 *     (from the R4 hub-data columns — AniList genres), season hubs and
 *     format hubs, each existing ONLY when at least MIN_HUB_TITLES
 *     useful titles back it, so no hub can ever be a thin page and the
 *     hub set grows/shrinks with the catalog automatically. Three fixed
 *     ranking hubs (/top-airing, /trending, /popular) always exist.
 *   - Server-rendered hub payloads in the R1 payload shape (own title /
 *     description targeting real search phrasing, self-canonical,
 *     indexable, BreadcrumbList + ItemList JSON-LD, and a real poster
 *     listing in bodyHtml — the R1 renderer's BodyAppender injects it
 *     before </body>, so the listing is crawler-visible raw HTML).
 *   - The internal-link MESH: series/episode/character payloads gain a
 *     bounded, relevant bodyHtml block linking to the hubs that
 *     actually exist for that title (its genres, its season, its
 *     format) — never to a hub the registry does not contain, so the
 *     mesh can never emit a dead link.
 *
 * FAIL-SOFT, identical to R1/R2: every function here either returns a
 * payload or null/empty; the handlers wrap everything in withFallback,
 * so any error (missing binding, missing R4 columns, D1 failure)
 * degrades to the untouched SPA shell. Column capability is probed
 * once per isolate: on a pre-migration database the genre hubs simply
 * do not exist and the other hubs order by the fallback keys — the
 * code deploy and the schema migration are order-tolerant.
 *
 * THRESHOLD: MIN_HUB_TITLES = 20 useful titles. A hub lists up to
 * HUB_LIST_LIMIT (48) titles; 20 real, useful, description-carrying
 * titles is a substantial listing page by any measure, and the rule is
 * uniform across genre/season/format so it can be defended and
 * re-derived from the data at any time (see R4_BUILD_REPORT.md §2 for
 * the census it was set from).
 */

import {
  SEO_SITE_URL,
  rowToEntry,
  getCatalogRevision,
} from './seo-catalog.js';
import {
  SITE_NAME,
  esc,
  getTitle,
  getImage,
  buildBrandLD,
  buildBreadcrumbLD,
  buildItemListLD,
} from './seo-render.js';

const SITE_URL = SEO_SITE_URL;
// Mirrors seo-handler.js's ROBOTS_SUFFIX (kept local: seo-handler
// imports this module, so importing it back would be a cycle).
const ROBOTS_SUFFIX = 'max-image-preview:large, max-snippet:-1, max-video-preview:-1';

export const MIN_HUB_TITLES = 20;
export const HUB_LIST_LIMIT = 48;

// The R1/R2 "useful anime" rule (catalog model isUsefulAnime) as SQL —
// the same predicate _lib/sitemap.js applies for sitemap emission, so
// a hub exists exactly when the sitemap-visible catalog backs it.
const USEFUL_SQL = `indexable = 1 AND metadata_state != 'error' AND title_canonical IS NOT NULL AND title_canonical != '' AND title_canonical != 'Untitled Anime' AND description IS NOT NULL AND length(description) >= 40`;

// ═══════════════════════════════════════════
//  HUB VOCABULARY (slugs, labels)
// ═══════════════════════════════════════════

// AniList's canonical genre vocabulary (the values the hub-data
// backfill stores). A genre outside this list can never become a hub,
// even if a stray value lands in the data.
const GENRE_NAMES = [
  'Action', 'Adventure', 'Avant Garde', 'Award Winning', 'Comedy',
  'Drama', 'Ecchi', 'Erotica', 'Fantasy', 'Horror', 'Mahou Shoujo',
  'Mecha', 'Music', 'Mystery', 'Psychological', 'Romance', 'Sci-Fi',
  'Slice of Life', 'Sports', 'Supernatural', 'Suspense', 'Thriller',
];

export function genreSlug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

const GENRE_BY_SLUG = new Map(GENRE_NAMES.map((name) => [genreSlug(name), name]));
const GENRE_NAME_SET = new Set(GENRE_NAMES);

export function genreNameFromSlug(slug) {
  return GENRE_BY_SLUG.get(slug) || null;
}

export const SEASON_ORDER = ['WINTER', 'SPRING', 'SUMMER', 'FALL'];

export function seasonLabel(season, year) {
  const name = String(season || '').toLowerCase();
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${year}`;
}

export function seasonSlug(season, year) {
  return `${String(season).toLowerCase()}-${year}`;
}

/** Strictly parse a season hub slug: `winter-2027` → {season, year}. */
export function parseSeasonSlug(slug) {
  const match = /^(winter|spring|summer|fall)-(\d{4})$/.exec(String(slug || ''));
  if (!match) return null;
  const year = Number(match[2]);
  if (year < 1940 || year > 2100) return null;
  return { season: match[1].toUpperCase(), year };
}

export const FORMAT_HUBS = [
  { key: 'tv', format: 'TV', label: 'TV Anime Series', shortLabel: 'TV' },
  { key: 'movie', format: 'MOVIE', label: 'Anime Movies', shortLabel: 'Movie' },
  { key: 'ova', format: 'OVA', label: 'OVA Anime', shortLabel: 'OVA' },
  { key: 'ona', format: 'ONA', label: 'ONA Anime', shortLabel: 'ONA' },
  { key: 'special', format: 'SPECIAL', label: 'Anime Specials', shortLabel: 'Special' },
  { key: 'tv-short', format: 'TV_SHORT', label: 'TV Short Anime', shortLabel: 'TV Short' },
];

export function formatHubFromKey(key) {
  return FORMAT_HUBS.find((hub) => hub.key === key) || null;
}

export function formatKeyForFormat(format) {
  return FORMAT_HUBS.find((hub) => hub.format === format)?.key || null;
}

// ═══════════════════════════════════════════
//  COLUMN CAPABILITY PROBES (pre/post R4 migration tolerance)
// ═══════════════════════════════════════════

const capsCache = new WeakMap();

async function probeCaps(db) {
  if (capsCache.has(db)) return capsCache.get(db);
  const caps = { genres: false, popularity: false, trending: false, score: false };
  const probes = [
    ['genres', 'SELECT genres FROM anime LIMIT 0'],
    ['popularity', 'SELECT popularity FROM anime LIMIT 0'],
    ['trending', 'SELECT trending FROM anime LIMIT 0'],
    ['score', 'SELECT average_score FROM anime LIMIT 0'],
  ];
  for (const [key, sql] of probes) {
    try {
      await db.prepare(sql).all();
      caps[key] = true;
    } catch { /* column absent → capability off */ }
  }
  capsCache.set(db, caps);
  return caps;
}

// ═══════════════════════════════════════════
//  HUB REGISTRY (which hubs exist, from the data)
// ═══════════════════════════════════════════

// Registry cache: one entry per database binding, keyed by catalog
// revision — a sync bumps the revision and the registry recomputes;
// within one revision the hub set cannot change.
const registryCache = new WeakMap();

// KV registry cache (2026-12-09 read-burn audit): a cold registry
// build costs ~38k D1 rows read (format/season GROUP BYs + the
// json_each(genres) expansion), and cold-isolate churn under
// crawler load multiplied that against the 5M rows/day free read
// budget — the budget whose exhaustion fail-softed every rendered
// page to the SPA shell. The built registry is therefore stored in
// KV (ANIKO_CACHE, already bound for sitemap blobs) under
// hubreg:{revision}; a cold isolate reads it back (1 KV get, zero
// D1 beyond the 1-row revision read) and only the first isolate of
// a new revision pays the build. hubreg:latest mirrors the newest
// registry so a D1-quota event (revision unreadable) can still
// serve the last known hub set instead of none. KV is best-effort
// throughout: missing binding / miss / corrupt value / failed put
// all degrade to the previous D1-build behaviour.
const REGISTRY_KV_PREFIX = 'hubreg:';
const REGISTRY_KV_LATEST = 'hubreg:latest';

export function serializeHubRegistry(registry) {
  return JSON.stringify({
    caps: registry.caps,
    genres: [...registry.genres.entries()],
    seasons: [...registry.seasons.entries()],
    formats: [...registry.formats.entries()],
  });
}

export function deserializeHubRegistry(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object') return null;
    const { caps, genres, seasons, formats } = parsed;
    if (!caps || typeof caps !== 'object') return null;
    for (const list of [genres, seasons, formats]) {
      if (!Array.isArray(list)) return null;
      for (const pair of list) {
        if (!Array.isArray(pair) || pair.length !== 2
          || typeof pair[0] !== 'string'
          || !pair[1] || typeof pair[1] !== 'object') return null;
      }
    }
    return {
      caps: {
        genres: caps.genres === true,
        popularity: caps.popularity === true,
        trending: caps.trending === true,
        score: caps.score === true,
      },
      genres: new Map(genres),
      seasons: new Map(seasons),
      formats: new Map(formats),
    };
  } catch {
    return null;
  }
}

async function readRegistryKv(env, key) {
  const kv = env?.ANIKO_CACHE;
  if (!kv || typeof kv.get !== 'function') return null;
  try {
    return deserializeHubRegistry(await kv.get(key));
  } catch {
    return null;
  }
}

async function writeRegistryKv(env, revision, registry) {
  const kv = env?.ANIKO_CACHE;
  if (!kv || typeof kv.put !== 'function') return;
  const raw = serializeHubRegistry(registry);
  try { await kv.put(`${REGISTRY_KV_PREFIX}${revision}`, raw); } catch { /* best effort */ }
  try { await kv.put(REGISTRY_KV_LATEST, raw); } catch { /* best effort */ }
}

/**
 * Compute (or return the revision-cached) hub registry:
 *   { caps, genres: Map<slug, {name, count}>,
 *     seasons: Map<slug, {season, year, count}>,
 *     formats: Map<key, {key, format, label, count}> }
 * Only hubs backed by >= MIN_HUB_TITLES useful titles are present.
 * Throws on a missing binding / D1 failure — callers are wrapped in
 * withFallback, and the sitemap builder catches and degrades to the
 * legacy static set.
 */
export async function getHubRegistry(env) {
  const db = env?.DB;
  if (!db) throw new Error('DB binding missing');
  const revision = await getCatalogRevision(env).catch(() => null);
  const cached = registryCache.get(db);
  if (revision !== null && cached && cached.revision === revision) {
    return cached.registry;
  }
  if (revision !== null) {
    const fromKv = await readRegistryKv(env, `${REGISTRY_KV_PREFIX}${revision}`);
    if (fromKv) {
      registryCache.set(db, { revision, registry: fromKv });
      return fromKv;
    }
  } else {
    // Revision unreadable (e.g. D1 daily read quota exhausted): the
    // last known registry beats no registry — hub existence/mesh
    // links stay correct even while D1 is dark.
    const latest = await readRegistryKv(env, REGISTRY_KV_LATEST);
    if (latest) return latest;
  }
  try {
    return await buildHubRegistry(env, db, revision);
  } catch (error) {
    const latest = await readRegistryKv(env, REGISTRY_KV_LATEST);
    if (latest) return latest;
    throw error;
  }
}

async function buildHubRegistry(env, db, revision) {
  const caps = await probeCaps(db);
  const registry = { caps, genres: new Map(), seasons: new Map(), formats: new Map() };

  const formatRows = await db.prepare(
    `SELECT format, COUNT(*) AS n FROM anime WHERE ${USEFUL_SQL} AND format IS NOT NULL GROUP BY format`,
  ).all();
  for (const row of formatRows.results || []) {
    const hub = FORMAT_HUBS.find((h) => h.format === row.format);
    if (hub && Number(row.n) >= MIN_HUB_TITLES) {
      registry.formats.set(hub.key, { ...hub, count: Number(row.n) });
    }
  }

  const seasonRows = await db.prepare(
    `SELECT season, season_year, COUNT(*) AS n FROM anime WHERE ${USEFUL_SQL} AND season IS NOT NULL AND season_year IS NOT NULL GROUP BY season, season_year`,
  ).all();
  for (const row of seasonRows.results || []) {
    if (!SEASON_ORDER.includes(row.season)) continue;
    if (Number(row.n) < MIN_HUB_TITLES) continue;
    registry.seasons.set(seasonSlug(row.season, row.season_year), {
      season: row.season, year: Number(row.season_year), count: Number(row.n),
    });
  }

  if (caps.genres) {
    try {
      const genreRows = await db.prepare(
        `SELECT je.value AS genre, COUNT(*) AS n FROM anime, json_each(anime.genres) AS je WHERE ${USEFUL_SQL} AND anime.genres IS NOT NULL AND json_valid(anime.genres) GROUP BY je.value`,
      ).all();
      for (const row of genreRows.results || []) {
        // Exact canonical names only: a stray-case variant ('action')
        // must not form a hub — the listing match is case-sensitive,
        // so such a hub would render empty. AniList always emits the
        // canonical case; this guard keeps the invariant structural.
        if (!GENRE_NAME_SET.has(row.genre)) continue;
        if (Number(row.n) < MIN_HUB_TITLES) continue;
        registry.genres.set(genreSlug(row.genre), { name: row.genre, count: Number(row.n) });
      }
    } catch { /* genre hubs stay off; everything else still works */ }
  }

  if (revision !== null) {
    registryCache.set(db, { revision, registry });
    await writeRegistryKv(env, revision, registry);
  }
  return registry;
}

/** Ordered hub paths for the static sitemap set (see _lib/sitemap.js). */
export function hubSitemapPaths(registry) {
  const paths = ['/top-airing', '/trending', '/popular'];
  for (const hub of FORMAT_HUBS) {
    if (registry.formats.has(hub.key)) paths.push(`/format/${hub.key}`);
  }
  const seasons = [...registry.seasons.entries()]
    .sort((a, b) => (b[1].year - a[1].year)
      || (SEASON_ORDER.indexOf(a[1].season) - SEASON_ORDER.indexOf(b[1].season)));
  for (const [slug] of seasons) paths.push(`/season/${slug}`);
  const genres = [...registry.genres.entries()]
    .sort((a, b) => (b[1].count - a[1].count) || a[1].name.localeCompare(b[1].name));
  for (const [slug] of genres) paths.push(`/genre/${slug}`);
  return paths;
}

// ═══════════════════════════════════════════
//  HUB LISTINGS
// ═══════════════════════════════════════════

function orderClause(kind, caps) {
  const pop = caps.popularity ? '(popularity IS NULL) ASC, popularity DESC, ' : '';
  if (kind === 'airing') {
    return `ORDER BY (last_episode_updated_at IS NULL) ASC, last_episode_updated_at DESC, ${pop}episode_count DESC, canonical_id ASC`;
  }
  if (kind === 'trending' && caps.trending) {
    return `ORDER BY (trending IS NULL) ASC, trending DESC, ${pop}episode_count DESC, canonical_id ASC`;
  }
  if (kind === 'trending') {
    return `ORDER BY (last_episode_updated_at IS NULL) ASC, last_episode_updated_at DESC, ${pop}episode_count DESC, canonical_id ASC`;
  }
  return `ORDER BY ${pop}episode_count DESC, canonical_id ASC`;
}

/**
 * The listing for one hub: up to HUB_LIST_LIMIT useful entries in the
 * hub's order (popularity-first once the R4 metrics exist; the
 * episode-count proxy before the backfill — the same proxy the R1
 * character resolver already uses for "main series" ordering).
 */
export async function getHubListing(env, registry, spec) {
  const db = env?.DB;
  if (!db) throw new Error('DB binding missing');
  let where = USEFUL_SQL;
  const binds = [];
  if (spec.kind === 'genre') {
    where += ' AND genres IS NOT NULL AND json_valid(genres) AND EXISTS (SELECT 1 FROM json_each(anime.genres) AS je WHERE je.value = ?)';
    binds.push(spec.genreName);
  } else if (spec.kind === 'season') {
    where += ' AND season = ? AND season_year = ?';
    binds.push(spec.season, spec.year);
  } else if (spec.kind === 'format') {
    where += ' AND format = ?';
    binds.push(spec.format);
  }
  const { results } = await db.prepare(
    `SELECT * FROM anime WHERE ${where} ${orderClause(spec.kind, registry.caps)} LIMIT ${HUB_LIST_LIMIT}`,
  ).bind(...binds).all();
  return (results || []).map(rowToEntry).filter(Boolean);
}

// ═══════════════════════════════════════════
//  BODY HTML (listings + mesh) — everything here is escaped via esc()
// ═══════════════════════════════════════════

function cardMeta(entry) {
  const parts = [];
  const formatLabel = FORMAT_HUBS.find((h) => h.format === entry.format)?.shortLabel;
  if (formatLabel) parts.push(formatLabel);
  else if (entry.format) parts.push(entry.format);
  if (entry.seasonYear) parts.push(String(entry.seasonYear));
  if (entry.episodeCount) parts.push(`${entry.episodeCount} episode${entry.episodeCount === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

function listingGridHtml(listing) {
  const items = listing.map((entry) => {
    const title = getTitle(entry);
    const meta = cardMeta(entry);
    return `<li class="seo-hub-card"><a href="/anime/${esc(encodeURIComponent(entry.slug))}"><img src="${esc(getImage(entry))}" alt="${esc(title)} poster" loading="lazy" width="180" height="256"><span class="seo-hub-card-title">${esc(title)}</span>${meta ? `<span class="seo-hub-card-meta">${esc(meta)}</span>` : ''}</a></li>`;
  });
  return `<ul class="seo-hub-grid">\n${items.join('\n')}\n</ul>`;
}

/** Sibling-hub navigation: fixed hubs + formats + newest seasons +
 *  biggest genres, bounded, excluding the page itself. */
function siblingNavHtml(registry, currentPath) {
  const links = [];
  const push = (href, label) => { if (href !== currentPath) links.push({ href, label }); };
  push('/top-airing', 'Top Airing Anime');
  push('/trending', 'Trending Anime');
  push('/popular', 'Most Popular Anime');
  for (const hub of FORMAT_HUBS) {
    if (registry.formats.has(hub.key)) push(`/format/${hub.key}`, hub.label);
  }
  const seasons = [...registry.seasons.entries()]
    .sort((a, b) => (b[1].year - a[1].year)
      || (SEASON_ORDER.indexOf(a[1].season) - SEASON_ORDER.indexOf(b[1].season)))
    .slice(0, 8);
  for (const [slug, s] of seasons) push(`/season/${slug}`, `${seasonLabel(s.season, s.year)} Anime`);
  const genres = [...registry.genres.entries()]
    .sort((a, b) => (b[1].count - a[1].count) || a[1].name.localeCompare(b[1].name))
    .slice(0, 12);
  for (const [slug, g] of genres) push(`/genre/${slug}`, `${g.name} Anime`);
  if (!links.length) return '';
  const items = links.map((l) => `<li><a href="${esc(l.href)}">${esc(l.label)}</a></li>`);
  return `<nav class="seo-hub-nav" aria-label="More anime collections">\n<h2>More Anime Collections</h2>\n<ul>\n${items.join('\n')}\n</ul>\n</nav>`;
}

function hubBodyHtml({ path, heading, intro, listing, registry }) {
  return `\n<main class="seo-hub" data-seo-hub>\n`
    + `<nav class="seo-breadcrumb" aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li aria-current="page">${esc(heading)}</li></ol></nav>\n`
    + `<h1>${esc(heading)}</h1>\n`
    + `<p class="seo-hub-intro">${esc(intro)}</p>\n`
    + `${listingGridHtml(listing)}\n`
    + `${siblingNavHtml(registry, path)}\n</main>\n`;
}

/**
 * The sibling-hub navigation as a standalone body block — used on
 * /browse (an already-indexed static route) so crawlers can discover
 * every hub from an established page, not only from hub pages
 * themselves. '' when the registry has nothing to link.
 */
export function buildHubNavBodyHtml(registry, currentPath) {
  const nav = siblingNavHtml(registry, currentPath);
  if (!nav) return '';
  return `\n<div class="seo-mesh" data-seo-mesh>\n${nav}\n</div>\n`;
}

// ═══════════════════════════════════════════
//  HUB PAYLOADS (R1 payload shape)
// ═══════════════════════════════════════════

function topTitlesSentence(listing) {
  const names = listing.slice(0, 3).map((entry) => getTitle(entry));
  if (names.length < 2) return '';
  if (names.length === 2) return ` Featuring ${names[0]} and ${names[1]}.`;
  return ` Featuring ${names[0]}, ${names[1]} and ${names[2]}.`;
}

function hubPayload({ path, title, description, heading, intro, listing, registry, revision, indexable = true }) {
  const url = `${SITE_URL}${path}`;
  let appendHtml = '\n<!-- Tenzora SEO Engine (Pages R4) -->\n';
  appendHtml += `<script type="application/ld+json">${buildBreadcrumbLD([
    { name: 'Home', url: SITE_URL },
    { name: heading, url },
  ])}</script>\n`;
  appendHtml += `<script type="application/ld+json">${buildItemListLD(
    listing.map((entry) => ({
      name: getTitle(entry),
      url: `${SITE_URL}/anime/${encodeURIComponent(entry.slug)}`,
    })),
  )}</script>\n`;
  appendHtml += `<script type="application/ld+json">${buildBrandLD()}</script>\n`;
  appendHtml += '<!-- /Tenzora SEO Engine (Pages R4) -->\n';
  return {
    title,
    description,
    keywords: '',
    // Mirrors the R1 static-route rule: a hub URL carrying unknown
    // query parameters renders noindex (its canonical stays the clean
    // hub URL) — the path hubs stay the single indexable form, exactly
    // as seoPolicy.js enforces client-side.
    robots: `${indexable ? 'index, follow' : 'noindex, follow'}, ${ROBOTS_SUFFIX}`,
    image: `${SITE_URL}/og-image.png`,
    url,
    ogType: 'website',
    appendHtml,
    bodyHtml: hubBodyHtml({ path, heading, intro, listing, registry }),
    revision,
    cacheKeyParts: { path, ep: null, mal: false, q: indexable ? null : 'noindex' },
  };
}

async function finishHubPayload(env, registry, spec, parts) {
  const listing = await getHubListing(env, registry, spec);
  if (!listing.length) return null;
  const revision = await getCatalogRevision(env).catch(() => null);
  return hubPayload({
    ...parts,
    description: parts.description + topTitlesSentence(listing),
    listing,
    registry,
    revision,
  });
}

export async function buildGenreHubPayload(env, slug, { indexable = true } = {}) {
  const name = genreNameFromSlug(slug);
  if (!name) return null;
  const registry = await getHubRegistry(env);
  const genre = registry.genres.get(slug);
  if (!genre) return null;
  return finishHubPayload(env, registry, { kind: 'genre', genreName: name }, {
    indexable,
    path: `/genre/${slug}`,
    title: `Best ${name} Anime to Watch Online | ${SITE_NAME}`,
    heading: `Best ${name} Anime`,
    description: `Watch the best ${name} anime online on ${SITE_NAME}. Browse ${genre.count} ${name} series and movies, ranked by popularity, streaming in HD.`,
    intro: `Browse ${genre.count} ${name} anime series and movies in the ${SITE_NAME} catalog, ranked by popularity.`,
  });
}

export async function buildSeasonHubPayload(env, slug, { indexable = true } = {}) {
  const parsed = parseSeasonSlug(slug);
  if (!parsed) return null;
  const registry = await getHubRegistry(env);
  const season = registry.seasons.get(slug);
  if (!season) return null;
  const label = seasonLabel(parsed.season, parsed.year);
  return finishHubPayload(env, registry, { kind: 'season', season: parsed.season, year: parsed.year }, {
    indexable,
    path: `/season/${slug}`,
    title: `${label} Anime — Season Lineup to Watch | ${SITE_NAME}`,
    heading: `${label} Anime`,
    description: `Watch ${label} anime online on ${SITE_NAME}. Browse ${season.count} series and movies from the ${label} season, ranked by popularity, streaming in HD.`,
    intro: `Browse ${season.count} anime from the ${label} season in the ${SITE_NAME} catalog, ranked by popularity.`,
  });
}

export async function buildFormatHubPayload(env, key, { indexable = true } = {}) {
  const hub = formatHubFromKey(key);
  if (!hub) return null;
  const registry = await getHubRegistry(env);
  const format = registry.formats.get(key);
  if (!format) return null;
  return finishHubPayload(env, registry, { kind: 'format', format: hub.format }, {
    indexable,
    path: `/format/${key}`,
    title: `Best ${hub.label} to Watch Online | ${SITE_NAME}`,
    heading: hub.label,
    description: `Watch the best ${hub.label.toLowerCase()} online on ${SITE_NAME}. Browse ${format.count} titles, ranked by popularity, streaming in HD.`,
    intro: `Browse ${format.count} titles in the ${SITE_NAME} catalog, ranked by popularity.`,
  });
}

const FIXED_HUBS = {
  airing: {
    path: '/top-airing',
    title: `Top Airing Anime — Currently Airing Anime to Watch | ${SITE_NAME}`,
    heading: 'Top Airing Anime',
    description: `Watch the top airing anime online on ${SITE_NAME}. The most recently updated currently-airing series and movies, streaming in HD.`,
    intro: 'The most recently updated anime in the Tenzora catalog — the series with the freshest new episodes first.',
  },
  trending: {
    path: '/trending',
    title: `Trending Anime — What Everyone Is Watching Now | ${SITE_NAME}`,
    heading: 'Trending Anime',
    description: `See what is trending in anime right now on ${SITE_NAME}. The anime everyone is watching this week, ranked by trending score.`,
    intro: 'The anime trending right now, ranked by trending score and popularity.',
  },
  popular: {
    path: '/popular',
    title: `Most Popular Anime of All Time | ${SITE_NAME}`,
    heading: 'Most Popular Anime',
    description: `Watch the most popular anime of all time on ${SITE_NAME}. The biggest series and movies in the catalog, ranked by popularity, streaming in HD.`,
    intro: 'The most popular anime in the Tenzora catalog, ranked by how many fans track and watch them.',
  },
};

export async function buildFixedHubPayload(env, kind, { indexable = true } = {}) {
  const fixed = FIXED_HUBS[kind];
  if (!fixed) return null;
  const registry = await getHubRegistry(env);
  return finishHubPayload(env, registry, { kind }, { ...fixed, indexable });
}

// ═══════════════════════════════════════════
//  INTERNAL-LINK MESH (series / episode / character bodyHtml)
// ═══════════════════════════════════════════

const MAX_GENRE_LINKS = 3;

/**
 * The hub links that genuinely apply to one catalog entry: up to
 * MAX_GENRE_LINKS of its genres, its season, its format — each ONLY
 * when the registry says that hub exists. This is the mesh's core
 * invariant: a link is emitted only for a hub that will render.
 */
export function hubLinksForEntry(registry, entry) {
  const links = [];
  if (!registry || !entry) return links;
  if (registry.caps?.genres && Array.isArray(entry.genres)) {
    let genreLinks = 0;
    for (const name of entry.genres) {
      if (genreLinks >= MAX_GENRE_LINKS) break;
      const slug = genreSlug(name);
      if (registry.genres.has(slug)) {
        links.push({ href: `/genre/${slug}`, label: `${name} Anime` });
        genreLinks += 1;
      }
    }
  }
  if (entry.season && entry.seasonYear) {
    const slug = seasonSlug(entry.season, entry.seasonYear);
    if (registry.seasons.has(slug)) {
      links.push({ href: `/season/${slug}`, label: `${seasonLabel(entry.season, entry.seasonYear)} Anime` });
    }
  }
  const formatKey = formatKeyForFormat(entry.format);
  if (formatKey && registry.formats.has(formatKey)) {
    links.push({ href: `/format/${formatKey}`, label: registry.formats.get(formatKey).label });
  }
  return links;
}

function hubLinksNavHtml(links) {
  if (!links.length) return '';
  const items = links.map((l) => `<a href="${esc(l.href)}">${esc(l.label)}</a>`);
  return `<nav class="seo-hub-links" aria-label="Browse related collections"><span>Browse:</span> ${items.join(' · ')}</nav>`;
}

/**
 * Mesh block for a series page (hub links) or an episode page (a
 * visible breadcrumb Home → series → Episode N, plus the hub links).
 * Returns '' when there is nothing to add, so the payload stays
 * exactly as R1 built it.
 */
export function buildSeriesMeshHtml(registry, entry, { episode = null } = {}) {
  const parts = [];
  if (episode) {
    const seriesPath = `/anime/${encodeURIComponent(entry.slug)}`;
    parts.push(`<nav class="seo-breadcrumb" aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li><a href="${esc(seriesPath)}">${esc(getTitle(entry))}</a></li><li aria-current="page">Episode ${esc(episode)}</li></ol></nav>`);
  }
  const nav = hubLinksNavHtml(hubLinksForEntry(registry, entry));
  if (nav) parts.push(nav);
  if (!parts.length) return '';
  return `\n<div class="seo-mesh" data-seo-mesh>\n${parts.join('\n')}\n</div>\n`;
}

/**
 * Mesh block for a character page: the "Featured in" link back to the
 * parent anime (the brief's character → anime link) plus that anime's
 * hub links. '' when the character has no resolvable parent entry.
 */
export function buildCharacterMeshHtml(registry, character, entry) {
  if (!entry) return '';
  const seriesPath = `/anime/${encodeURIComponent(entry.slug)}`;
  const parts = [
    `<p class="seo-featured-in">Featured in: <a href="${esc(seriesPath)}">${esc(getTitle(entry))}</a></p>`,
  ];
  const nav = hubLinksNavHtml(hubLinksForEntry(registry, entry));
  if (nav) parts.push(nav);
  return `\n<div class="seo-mesh" data-seo-mesh>\n${parts.join('\n')}\n</div>\n`;
}
