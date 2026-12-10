/**
 * TenZora SEO — D1 catalog access for the Pages Function SEO renderer (R1).
 *
 * This module reconstructs catalog entries from the D1 database
 * `tenzora-seo` in exactly the shape defined by the shared catalog model
 * (backend-core/src/models/seoCatalogModel.mjs): titles{...}, providerIds{...},
 * episodes[], characters[]. The eligibility policy (isUsefulAnime /
 * isUsefulEpisode / getEpisode) is ported 1:1 from that model so the HTML
 * layer and the sitemap layer keep applying ONE policy, as the model intends.
 *
 * Every function here fails soft: a missing binding, a failed query, or a
 * malformed row yields null / empty results, never a throw that could reach
 * the page response. Callers treat null as "fall through to the SPA".
 */

export const SEO_SITE_URL = 'https://tenzora.pages.dev';

function parseJsonArray(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Rebuild a model-shaped catalog entry from a D1 `anime` row. */
export function rowToEntry(row) {
  if (!row) return null;
  return {
    canonicalId: row.canonical_id,
    slug: row.slug,
    titles: {
      canonical: row.title_canonical || null,
      english: row.title_english || null,
      romaji: row.title_romaji || null,
      native: row.title_native || null,
      userPreferred: row.title_user_preferred || null,
      synonyms: parseJsonArray(row.titles_synonyms),
      localized: parseJsonObject(row.titles_localized),
    },
    searchAliases: parseJsonArray(row.search_aliases),
    providerIds: {
      anilist: row.provider_anilist || null,
      mal: row.provider_mal || null,
      kitsu: row.provider_kitsu || null,
      aniZip: row.provider_anizip || null,
    },
    format: row.format || 'TV',
    season: row.season || null,
    seasonNumber: row.season_number ?? null,
    seasonYear: row.season_year ?? null,
    // R4 hub data — present only when the query selected the R4 columns
    // (they exist only after the R4 schema migration). On legacy rows
    // the properties stay undefined and every consumer degrades:
    // no genre links are emitted and hub ordering falls back.
    ...(row.genres !== undefined ? {
      genres: parseJsonArray(row.genres),
      popularity: row.popularity ?? null,
      averageScore: row.average_score ?? null,
      trending: row.trending ?? null,
    } : {}),
    // R5 curated Hindi-dub flag — present only after the R5 schema
    // migration. true ONLY when the sync worker's curated list
    // (sync_worker/src/hindidub.mjs) verified a Hindi dub that this
    // site actually serves; absent/false = no Hindi claim, ever.
    ...(row.hindi_dub !== undefined ? {
      hindiDub: row.hindi_dub === 1,
    } : {}),
    part: row.part ?? null,
    description: row.description || null,
    image: row.image || null,
    bannerImage: row.banner_image || null,
    episodeCount: row.episode_count ?? null,
    metadataState: row.metadata_state || 'partial',
    indexable: row.indexable !== 0,
    revision: row.revision ?? null,
    episodes: [],
    characters: [],
  };
}

/** Rebuild a model-shaped episode from a D1 `episode` row. */
export function rowToEpisode(row) {
  if (!row) return null;
  return {
    number: Number(row.number),
    title: row.title || null,
    description: row.description || null,
    thumbnail: row.thumbnail || '',
    duration: row.duration ?? null,
    airDate: row.air_date || null,
    available: row.available !== 0,
    uniqueMetadata: row.unique_metadata === 1,
    // R5 stream-availability flags — present only when the query
    // selected the R5 columns (they exist only after the R5 schema
    // migration). Tri-state per flag: 1 = stream confirmed on the
    // site's own playback layer, 0 = probed and none found, null /
    // absent = never probed ("unknown"). Consumers may ASSERT only
    // the 1 state; 0 and null both render as no claim.
    ...(row.stream_sub !== undefined ? {
      streamSub: row.stream_sub ?? null,
      streamDub: row.stream_dub ?? null,
      streamCheckedAt: row.stream_checked_at ?? null,
    } : {}),
    updatedAt: row.updated_at || null,
  };
}

/** Rebuild a model-shaped character from a D1 `anime_character` row. */
export function rowToCharacter(row) {
  if (!row) return null;
  const names = parseJsonArray(row.names);
  if (row.name && !names.includes(row.name)) names.unshift(row.name);
  return {
    id: row.provider_id || null,
    slug: row.slug,
    names,
    aliases: parseJsonArray(row.aliases),
    image: row.image || null,
  };
}

// ════════════════════════════════════════════════════════════════════
//  Eligibility policy — ported 1:1 from seoCatalogModel.mjs.
//  One policy is used by both HTML and sitemaps. Generic episode labels
//  and provider counts alone are not useful episode landing content.
// ════════════════════════════════════════════════════════════════════

export function isUsefulAnime(entry) {
  return Boolean(entry?.indexable && entry.metadataState !== 'error' && entry.titles?.canonical
    && entry.titles.canonical !== 'Untitled Anime' && entry.description?.length >= 40);
}

export function isUsefulEpisode(episode, now = Date.now()) {
  if (!episode?.available || !Number.isInteger(Number(episode.number)) || Number(episode.number) < 1) return false;
  if (episode.airDate && new Date(episode.airDate).getTime() > now) return false;
  return Boolean((episode.title && !/^(?:episode|ep)\s*\d+$/i.test(episode.title)) || episode.description?.length >= 40);
}

// ════════════════════════════════════════════════════════════════════
//  Queries. All return null on any failure — the renderer falls back
//  to the untouched SPA shell, exactly as if this layer did not exist.
// ════════════════════════════════════════════════════════════════════

function usableDb(env) {
  const db = env?.DB;
  return db && typeof db.prepare === 'function' ? db : null;
}

/**
 * Strict slug lookup for soft-404 handling: distinguishes "catalog
 * definitively has no such slug" (ok:true, entry:null → real 404)
 * from "lookup could not run" (ok:false → fail-soft SPA shell, never
 * a 404 for a page that may exist).
 */
export async function lookupAnimeSlugStrict(env, slug) {
  const db = usableDb(env);
  if (!db || !slug || slug.length > 120) return { ok: false, entry: null };
  try {
    const row = await db.prepare('SELECT * FROM anime WHERE slug = ?1').bind(slug).first();
    return { ok: true, entry: rowToEntry(row) };
  } catch (error) {
    console.warn(`[SEO] D1 strict slug lookup failed: ${error.message}`);
    return { ok: false, entry: null };
  }
}

export async function lookupCharacterSlugStrict(env, slug) {
  const db = usableDb(env);
  if (!db || !slug || slug.length > 120) return { ok: false, resolved: null };
  try {
    const row = await db.prepare(
      `${CHARACTER_SELECT} WHERE c.slug = ?1 ORDER BY a.episode_count DESC, a.canonical_id ASC LIMIT 1`,
    ).bind(slug).first();
    return { ok: true, resolved: splitCharacterRow(row) };
  } catch (error) {
    console.warn(`[SEO] D1 strict character lookup failed: ${error.message}`);
    return { ok: false, resolved: null };
  }
}

export async function getAnimeBySlug(env, slug) {
  const db = usableDb(env);
  if (!db || !slug || slug.length > 120) return null;
  try {
    const row = await db.prepare('SELECT * FROM anime WHERE slug = ?1').bind(slug).first();
    return rowToEntry(row);
  } catch (error) {
    console.warn(`[SEO] D1 slug lookup failed: ${error.message}`);
    return null;
  }
}

export async function getAnimeByProvider(env, provider, id) {
  const db = usableDb(env);
  if (!db || !/^\d{1,12}$/.test(String(id || ''))) return null;
  const column = provider === 'mal' ? 'provider_mal' : 'provider_anilist';
  try {
    const row = await db.prepare(`SELECT * FROM anime WHERE ${column} = ?1`).bind(String(id)).first();
    return rowToEntry(row);
  } catch (error) {
    console.warn(`[SEO] D1 provider lookup failed: ${error.message}`);
    return null;
  }
}

export async function getEpisode(env, canonicalId, number) {
  const db = usableDb(env);
  if (!db || !canonicalId) return null;
  try {
    const row = await db.prepare(
      'SELECT * FROM episode WHERE canonical_id = ?1 AND number = ?2',
    ).bind(canonicalId, Number(number)).first();
    return rowToEpisode(row);
  } catch (error) {
    console.warn(`[SEO] D1 episode lookup failed: ${error.message}`);
    return null;
  }
}

const CHARACTER_SELECT = `
  SELECT c.slug AS c_slug, c.name AS c_name, c.names AS c_names,
         c.aliases AS c_aliases, c.provider_id AS c_provider_id, c.image AS c_image,
         a.canonical_id, a.slug, a.title_canonical, a.title_english, a.title_romaji,
         a.title_native, a.title_user_preferred, a.titles_synonyms, a.titles_localized,
         a.search_aliases, a.character_aliases, a.provider_anilist, a.provider_mal,
         a.provider_kitsu, a.provider_anizip, a.format, a.season, a.season_number,
         a.season_year, a.part, a.description, a.image, a.banner_image, a.episode_count,
         a.metadata_state, a.indexable, a.revision, a.last_fetched_at,
         a.last_episode_updated_at, a.content_updated_at, a.updated_at
  FROM anime_character c
  JOIN anime a ON a.canonical_id = c.canonical_id`;

/**
 * A character slug can appear under several anime (e.g. "Narrator").
 * The join is ordered deterministically — most episodes first, then
 * canonical id — so the chosen "featured in" context is stable across
 * requests and cache entries.
 */
export async function getCharacterBySlug(env, slug) {
  const db = usableDb(env);
  if (!db || !slug || slug.length > 120) return null;
  try {
    const row = await db.prepare(
      `${CHARACTER_SELECT} WHERE c.slug = ?1 ORDER BY a.episode_count DESC, a.canonical_id ASC LIMIT 1`,
    ).bind(slug).first();
    return splitCharacterRow(row);
  } catch (error) {
    console.warn(`[SEO] D1 character lookup failed: ${error.message}`);
    return null;
  }
}

export async function getCharacterByProviderId(env, id) {
  const db = usableDb(env);
  if (!db || !/^\d{1,12}$/.test(String(id || ''))) return null;
  try {
    const row = await db.prepare(
      `${CHARACTER_SELECT} WHERE c.provider_id = ?1 ORDER BY a.episode_count DESC, a.canonical_id ASC LIMIT 1`,
    ).bind(String(id)).first();
    return splitCharacterRow(row);
  } catch (error) {
    console.warn(`[SEO] D1 character id lookup failed: ${error.message}`);
    return null;
  }
}

function splitCharacterRow(row) {
  if (!row) return null;
  const character = rowToCharacter({
    slug: row.c_slug,
    name: row.c_name,
    names: row.c_names,
    aliases: row.c_aliases,
    provider_id: row.c_provider_id,
    image: row.c_image,
  });
  if (!character || !character.names.length) return null;
  return { character, entry: rowToEntry(row) };
}

/**
 * R5 per-anime stream-availability summary, aggregated from the
 * episode flags: how many listed episodes exist, how many have a
 * CONFIRMED sub / dub stream on the site's own playback layer, and
 * how many have ever been probed. Returns null on any failure —
 * including a pre-migration database without the R5 columns — which
 * callers read as "unknown": series metadata then makes no language
 * claim at all.
 */
export async function getStreamSummary(env, canonicalId) {
  const db = usableDb(env);
  if (!db || !canonicalId) return null;
  try {
    const row = await db.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN stream_sub = 1 THEN 1 ELSE 0 END), 0) AS subbed,
              COALESCE(SUM(CASE WHEN stream_dub = 1 THEN 1 ELSE 0 END), 0) AS dubbed,
              COALESCE(SUM(CASE WHEN stream_checked_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS probed
       FROM episode WHERE canonical_id = ?1`,
    ).bind(canonicalId).first();
    if (!row) return null;
    return {
      total: Number(row.total) || 0,
      subbed: Number(row.subbed) || 0,
      dubbed: Number(row.dubbed) || 0,
      probed: Number(row.probed) || 0,
    };
  } catch (error) {
    console.warn(`[SEO] D1 stream summary failed: ${error.message}`);
    return null;
  }
}

/** Global catalog revision from catalog_state (cache-key ingredient). */
export async function getCatalogRevision(env) {
  const db = usableDb(env);
  if (!db) return null;
  try {
    const row = await db.prepare("SELECT revision FROM catalog_state WHERE key = 'global'").first();
    const revision = row?.revision;
    return revision === null || revision === undefined || !/^\d+$/u.test(String(revision))
      ? null
      : String(revision);
  } catch {
    return null;
  }
}
