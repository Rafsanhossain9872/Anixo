/**
 * TenZora SEO — content builders + HTMLRewriter handlers (R1).
 *
 * Ported from the original edge renderer (cf-worker/src/index.js) and
 * adapted to the catalog-model entry shape (titles{...}, image, ...) that
 * the D1 layer returns. Two tactics from the original are deliberately
 * NOT ported, per the Iteration 1 audit:
 *   1. buildMultilingualDescription() — Spanish/Indonesian/French keyword
 *      stuffing inside every meta description. Replaced by honest
 *      English descriptions built from the title + real synopsis /
 *      episode description.
 *   2. buildHreflangTags() — 19 hreflang alternates all pointing at the
 *      same URL (invalid hreflang). Dropped entirely; no localized URLs
 *      exist, so no hreflang is emitted.
 * One defect in the original is fixed rather than replicated: its brand
 * JSON-LD described the platform as being "at tenzora.top"; the ported
 * copy carries no stale domain reference.
 *
 * R5 (truthful sub/dub): language claims are STATE-DRIVEN, never
 * blanket. The only source of truth is the catalog's per-episode
 * stream flags (episode.stream_sub / stream_dub), recorded by the
 * sync worker's probe of the site's OWN playback layer — 1 means a
 * stream was confirmed to exist on TenZora; 0 / null / absent means
 * "not confirmed" and yields NO claim. Before R5 every episode title
 * claimed "English Sub/Dub" although the catalog held no availability
 * data at all (Iteration 1 audit, sub/dub 3/10). The patterns now:
 *   sub+dub confirmed → "English Sub/Dub" (the old wording, now true)
 *   sub only          → "English Sub"
 *   dub only          → "English Dub"
 *   neither confirmed → no language phrase at all (neutral title)
 * The same rule gates the sub/dub keyword variants and the series
 * description's availability sentence (which uses real confirmed
 * counts from getStreamSummary). JSON-LD carries no availability
 * fields — schema.org has no truthful sub/dub property for these
 * types, and none is invented.
 */

import { SEO_SITE_URL } from './seo-catalog.js';

export const SITE_URL = SEO_SITE_URL;
export const SITE_NAME = 'Tenzora';

// ═══════════════════════════════════════════
//  TEXT HELPERS (ported)
// ═══════════════════════════════════════════

export function esc(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

/** Safely serialize JSON-LD — prevents </script> breakout via titles. */
export function safeJsonLd(obj) {
  return JSON.stringify(obj).replace(/<\//g, '<\\/');
}

/** Strip markup/entities and truncate at a word boundary. (Ported.) */
export function cleanDesc(text, maxLen = 300) {
  if (!text) return '';
  const clean = String(text).replace(/<[^>]*>/g, '').replace(/&[^;]+;/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.substring(0, maxLen).replace(/\s+\S*$/, '') + '…';
}

// ═══════════════════════════════════════════
//  ENTRY ACCESSORS (model shape; priority order mirrors the original)
// ═══════════════════════════════════════════

export function getTitle(entry) {
  const t = entry?.titles || {};
  return t.english || t.romaji || t.canonical || t.userPreferred || t.native || 'Unknown Anime';
}

export function getRomaji(entry) {
  const t = entry?.titles || {};
  return t.romaji || t.english || t.canonical || t.native || 'Unknown';
}

export function getImage(entry) {
  return entry?.image || `${SITE_URL}/og-image.png`;
}

// ═══════════════════════════════════════════
//  TITLES & DESCRIPTIONS
// ═══════════════════════════════════════════

// ═══════════════════════════════════════════
//  R5 STREAM-AVAILABILITY STATE
// ═══════════════════════════════════════════

/**
 * The claim state for one episode, from its stream flags. Only a
 * stored 1 confirms a stream; 0 (probed, none found), null (never
 * probed) and absent (pre-migration row) are all "not confirmed".
 */
export function episodeStreamState(episodeMeta) {
  const sub = episodeMeta?.streamSub === 1;
  const dub = episodeMeta?.streamDub === 1;
  if (sub && dub) return 'subdub';
  if (sub) return 'sub';
  if (dub) return 'dub';
  return 'unknown';
}

/** The title/description language phrase for a state ('' = no claim). */
export function streamLangPhrase(state) {
  if (state === 'subdub') return 'English Sub/Dub';
  if (state === 'sub') return 'English Sub';
  if (state === 'dub') return 'English Dub';
  return '';
}

/** Keyword availability for one episode: which language keyword
 *  variants may truthfully be emitted for it. */
export function availabilityFromEpisode(episodeMeta) {
  return {
    sub: episodeMeta?.streamSub === 1,
    dub: episodeMeta?.streamDub === 1,
  };
}

/** Keyword availability for a whole series, from its stream summary:
 *  a language's keywords are allowed only when at least one episode
 *  has that stream confirmed. A null summary (no data / legacy
 *  schema) allows NEITHER — unknown is not a claim. */
export function availabilityFromSummary(summary) {
  return {
    sub: Boolean(summary && summary.subbed > 0),
    dub: Boolean(summary && summary.dubbed > 0),
  };
}

export function buildWatchTitle(entry, ep, episodeMeta = null) {
  const phrase = streamLangPhrase(episodeStreamState(episodeMeta));
  return phrase
    ? `Watch ${getTitle(entry)} Episode ${ep} ${phrase} | ${SITE_NAME}`
    : `Watch ${getTitle(entry)} Episode ${ep} | ${SITE_NAME}`;
}

// Search-normalized comparison key for title variants — mirrors the
// catalog model's normalizeSearchText (NFKD → strip Latin combining
// marks → lowercase → non-word runs to single spaces) so containment
// checks behave the same way alias matching does. Kept local: this
// library must stay self-contained inside functions/.
function titleKey(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function buildSeriesTitle(entry) {
  // R3 payoff: when an entry carries BOTH a romaji and a distinct
  // English title, the series <title> names both — "Sousou no Frieren
  // (Frieren: Beyond Journey's End)" — the dual-naming pattern AniList
  // itself uses, so the page title matches searches in either
  // language. Containment guard: when one name already contains the
  // other (romaji "Kimetsu no Yaiba" inside english "Demon Slayer:
  // Kimetsu no Yaiba") or they normalize to the same key, the single
  // title stands.
  const primary = getTitle(entry);
  const romaji = entry?.titles?.romaji;
  const english = entry?.titles?.english;
  let display = primary;
  if (romaji && english) {
    const romajiKey = titleKey(romaji);
    const englishKey = titleKey(english);
    if (romajiKey && englishKey && romajiKey !== englishKey
      && !romajiKey.includes(englishKey) && !englishKey.includes(romajiKey)) {
      display = `${romaji} (${english})`;
    }
  }
  return `${display} | Watch Anime Online on ${SITE_NAME}`;
}

/**
 * English-only series description: the original's English core sentence
 * plus the real synopsis, without the foreign-language stuffing.
 *
 * R5: when a stream summary is supplied, a factual availability
 * sentence is inserted after the lead — built ONLY from confirmed
 * counts ("English sub confirmed for N episodes" / "English dub
 * confirmed for N episodes", joined when both exist). A summary with
 * zero confirmed streams of a language says nothing about that
 * language; a null summary (unknown) adds nothing at all. A curated
 * Hindi dub (entry.hindiDub — set only by the sync worker's
 * evidence-backed curation list) adds its own sentence; nothing else
 * may claim Hindi availability.
 */
export function buildSeriesDescription(entry, streamSummary = null) {
  const title = getTitle(entry);
  const synopsis = cleanDesc(entry?.description);
  const lead = `Watch ${title} online free in HD on ${SITE_NAME}.`;
  const parts = [lead];
  if (streamSummary && (streamSummary.subbed > 0 || streamSummary.dubbed > 0)) {
    const segments = [];
    if (streamSummary.subbed > 0) {
      segments.push(`English sub confirmed for ${streamSummary.subbed} episode${streamSummary.subbed === 1 ? '' : 's'}`);
    }
    if (streamSummary.dubbed > 0) {
      segments.push(`English dub confirmed for ${streamSummary.dubbed} episode${streamSummary.dubbed === 1 ? '' : 's'}`);
    }
    parts.push(`${segments.join(' · ')} on ${SITE_NAME}.`);
  }
  if (entry?.hindiDub === true) {
    parts.push(`Hindi dubbed version also available on ${SITE_NAME}.`);
  }
  if (synopsis) parts.push(synopsis);
  return parts.join(' ');
}

/**
 * Episode description: prefers the episode's own description (the catalog
 * carries one for many episodes and the original renderer ignored it),
 * then the series synopsis. R5: the lead carries the episode's own
 * confirmed language phrase (or none) — the same state rule as the
 * title.
 */
export function buildEpisodeDescription(entry, ep, episodeMeta) {
  const title = getTitle(entry);
  const phrase = streamLangPhrase(episodeStreamState(episodeMeta));
  const lead = `Watch ${title} Episode ${ep}${phrase ? ` ${phrase}` : ''} online free in HD on ${SITE_NAME}.`;
  const own = cleanDesc(episodeMeta?.description);
  if (own) return `${lead} ${own}`;
  const episodeTitle = episodeMeta?.title && !/^(?:episode|ep)\s*\d+$/i.test(episodeMeta.title)
    ? episodeMeta.title
    : '';
  const synopsis = cleanDesc(entry?.description);
  if (episodeTitle && synopsis) return `${lead} "${episodeTitle}" — ${synopsis}`;
  if (episodeTitle) return `${lead} "${episodeTitle}"`;
  return synopsis ? `${lead} ${synopsis}` : lead;
}

export function buildCharacterTitle(character) {
  return `${character.names?.[0] || 'Anime Character'} | Character Profile | ${SITE_NAME}`;
}

export function buildCharacterDescription(character, entry) {
  const bio = cleanDesc(character.description, 220);
  const context = entry ? ` Featured in ${getTitle(entry)}.` : '';
  return `${character.names?.[0] || 'This anime character'} character profile on ${SITE_NAME}.${context}${bio ? ` ${bio}` : ''}`;
}

export function buildCharacterKeywords(character, entry) {
  return [
    ...(character.names || []),
    'anime character',
    'character profile',
    SITE_NAME,
    entry ? getTitle(entry) : '',
  ].filter(Boolean).map(esc).join(', ');
}

// ─── Keyword generation (ported; sources are catalog title fields) ───

export function buildKeywords(entry, ep, availability = null) {
  const en = getTitle(entry);
  const rom = getRomaji(entry);
  const native = entry?.titles?.native || entry?.titles?.canonical || '';
  const syns = (entry?.titles?.synonyms || []).slice(0, 5);

  // R5: the sub/dub keyword variants are claims, so they follow the
  // same state rule as titles — emitted only for a CONFIRMED stream
  // (episode flags on episode pages, series summary on series
  // pages). availability === null means "state not supplied" and is
  // treated as unknown: neither variant is emitted.
  const kw = [
    en, rom, native,
    `${en} anime`, `watch ${en}`, `${en} online`, `${en} streaming`,
    ...(availability?.sub ? [`${en} sub`] : []),
    ...(availability?.dub ? [`${en} dub`] : []),
    ...(availability?.sub ? [`${en} english sub`] : []),
    ...(availability?.dub ? [`${en} english dub`] : []),
    `${en} 1080p`, `${en} HD`, `stream ${en}`,
    ...(availability?.sub ? [`${rom} sub`] : []),
    ...(availability?.dub ? [`${rom} dub`] : []),
    SITE_NAME, 'watch anime online', 'anime streaming', 'free anime',
    ...syns,
  ];

  if (ep) {
    kw.push(
      `${en} episode ${ep}`, `${en} ep ${ep}`, `${rom} ep ${ep}`,
      `${en} e${ep}`, `watch ${en} episode ${ep}`,
      `${en} season`, `${rom} episode ${ep}`,
    );
  }

  return kw.filter(Boolean).map(k => esc(k)).join(', ');
}

// ═══════════════════════════════════════════
//  JSON-LD SCHEMA GENERATORS (ported)
// ═══════════════════════════════════════════

/**
 * VideoObject is emitted ONLY when the catalog carries unique episode
 * metadata — never fabricate duration, upload dates, or views. (Ported
 * gating, unchanged.)
 */
export function buildVideoObjectLD(entry, ep, url, episodeMeta) {
  if (!episodeMeta?.uniqueMetadata) return null;
  const title = getTitle(entry);
  const desc = cleanDesc(episodeMeta.description) || cleanDesc(entry.description) ||
    `Watch ${title} Episode ${ep} online in HD on ${SITE_NAME}.`;
  const video = {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: episodeMeta.title && !/^(?:episode|ep)\s*\d+$/i.test(episodeMeta.title)
      ? `${title} Episode ${ep}: ${episodeMeta.title}`
      : `${title} Episode ${ep}`,
    description: desc,
    thumbnailUrl: [episodeMeta.thumbnail, getImage(entry), entry.bannerImage].filter(Boolean),
    url,
    publisher: {
      '@type': 'Organization',
      name: SITE_NAME,
      logo: { '@type': 'ImageObject', url: `${SITE_URL}/og-image.png` },
    },
    potentialAction: { '@type': 'WatchAction', target: url },
  };
  if (episodeMeta.airDate) video.uploadDate = episodeMeta.airDate;
  if (episodeMeta.duration) video.duration = `PT${episodeMeta.duration}M`;
  return safeJsonLd(video);
}

export function buildTVSeriesLD(entry, url) {
  const title = getTitle(entry);
  // R3 payoff: alternateName carries EVERY known variant — romaji,
  // native, userPreferred, english and all synonyms — deduplicated by
  // normalized key (pure case/punctuation variants collapse) and
  // excluding the name itself. Before enrichment most entries had no
  // variants at all; with R3 data this is the full multilingual set
  // search engines match against.
  const titleKeyOfTitle = titleKey(title);
  const seenKeys = new Set();
  const alternateName = [];
  for (const value of [entry.titles?.romaji, entry.titles?.native, entry.titles?.userPreferred,
    entry.titles?.english, ...(entry.titles?.synonyms || [])]) {
    if (!value) continue;
    const key = titleKey(value);
    if (!key || key === titleKeyOfTitle || seenKeys.has(key)) continue;
    seenKeys.add(key);
    alternateName.push(value);
  }
  const obj = {
    '@context': 'https://schema.org',
    '@type': entry.format === 'MOVIE' ? 'Movie' : 'TVSeries',
    name: title,
    alternateName,
    description: cleanDesc(entry.description) || `Watch ${title} on ${SITE_NAME}.`,
    image: getImage(entry),
    url,
  };
  // Genre: omitted while the catalog carries none (never emitted empty
  // or fabricated); the R4 hub-data backfill fills entry.genres from
  // AniList, and from then on the field appears with real values.
  // Studio remains omitted — the catalog still has no studio data.
  if (Array.isArray(entry.genres) && entry.genres.length) obj.genre = entry.genres;
  if (entry.episodeCount) obj.numberOfEpisodes = entry.episodeCount;
  return safeJsonLd(obj);
}

export function buildCharacterLD(character, url, entry) {
  return safeJsonLd({
    '@context': 'https://schema.org',
    '@type': 'Person',
    '@id': `${url}#character`,
    name: character.names?.[0] || 'Anime Character',
    alternateName: (character.names || []).slice(1),
    description: cleanDesc(character.description) || `Anime character profile for ${character.names?.[0] || 'this character'} on ${SITE_NAME}.`,
    image: character.image || undefined,
    url,
    worksFor: { '@id': `${SITE_URL}/#organization` },
    subjectOf: entry ? { '@type': entry.format === 'MOVIE' ? 'Movie' : 'TVSeries', name: getTitle(entry), url: `${SITE_URL}/anime/${encodeURIComponent(entry.slug || '')}` } : undefined,
  });
}

export function buildBrandLD() {
  return safeJsonLd({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'TenZora',
        alternateName: ['Tenzora'],
        url: `${SITE_URL}/`,
        logo: { '@type': 'ImageObject', url: `${SITE_URL}/logo.png` },
        image: `${SITE_URL}/og-image.png`,
        description: 'TenZora is an independent anime streaming and discovery platform.',
        knowsAbout: ['anime streaming', 'anime discovery', 'anime episodes', 'anime movies'],
        brand: { '@id': `${SITE_URL}/#brand` },
      },
      {
        '@type': 'Brand',
        '@id': `${SITE_URL}/#brand`,
        name: 'TenZora',
        url: `${SITE_URL}/`,
        logo: `${SITE_URL}/logo.png`,
      },
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'TenZora',
        alternateName: ['Tenzora'],
        url: `${SITE_URL}/`,
        publisher: { '@id': `${SITE_URL}/#organization` },
        potentialAction: {
          '@type': 'SearchAction',
          target: `${SITE_URL}/browse?search={search_term_string}`,
          'query-input': 'required name=search_term_string',
        },
      },
    ],
  });
}

export function buildBreadcrumbLD(items) {
  return safeJsonLd({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.name,
      item: item.url,
    })),
  });
}

/** ItemList JSON-LD for hub listings (R4): the listed anime in display
 *  order, each pointing at its canonical series URL. */
export function buildItemListLD(items) {
  return safeJsonLd({
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    numberOfItems: items.length,
    itemListElement: items.map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.name,
      url: item.url,
    })),
  });
}

export function buildStaticPageLd(route, canonicalUrl, indexable) {
  return safeJsonLd({
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    name: route.title,
    description: route.description,
    isPartOf: { '@id': `${SITE_URL}/#website` },
    about: { '@id': `${SITE_URL}/#organization` },
    ...(indexable ? {} : { robots: 'noindex, follow' }),
  });
}

// ═══════════════════════════════════════════
//  HTMLREWRITER HANDLER CLASSES (ported)
// ═══════════════════════════════════════════

/** Replaces the <title> inner text (as text, never markup). */
export class TitleRewriter {
  constructor(newTitle) { this.t = newTitle; }
  element(el) { el.setInnerContent(this.t); }
}

/** Overwrites existing <meta> tag content for description, OG, Twitter. */
export class MetaRewriter {
  constructor(overrides) { this.o = overrides; }
  element(el) {
    const name = el.getAttribute('name');
    const prop = el.getAttribute('property');

    if (name === 'description' && this.o.description)
      el.setAttribute('content', this.o.description);
    if (name === 'title' && this.o.title)
      el.setAttribute('content', this.o.title);
    if (name === 'keywords' && this.o.keywords)
      el.setAttribute('content', this.o.keywords);
    if (name === 'robots' && this.o.robots)
      el.setAttribute('content', this.o.robots);

    if (prop === 'og:title' && this.o.title)
      el.setAttribute('content', this.o.title);
    if (prop === 'og:description' && this.o.description)
      el.setAttribute('content', this.o.description);
    if (prop === 'og:image' && this.o.image)
      el.setAttribute('content', this.o.image);
    if (prop === 'og:url' && this.o.url)
      el.setAttribute('content', this.o.url);
    if (prop === 'og:type' && this.o.ogType)
      el.setAttribute('content', this.o.ogType);

    const key = name || prop;
    if (key === 'twitter:title' && this.o.title)
      el.setAttribute('content', this.o.title);
    if (key === 'twitter:description' && this.o.description)
      el.setAttribute('content', this.o.description);
    if (key === 'twitter:image' && this.o.image)
      el.setAttribute('content', this.o.image);
    if (key === 'twitter:url' && this.o.url)
      el.setAttribute('content', this.o.url);
  }
}

/** Overwrites the existing canonical <link>. */
export class CanonicalRewriter {
  constructor(url) { this.url = url; }
  element(el) {
    if (el.getAttribute('rel') === 'canonical') {
      el.setAttribute('href', this.url);
    }
  }
}

/** Appends new HTML tags just before </head>. */
export class HeadAppender {
  constructor(html) { this.html = html; this.done = false; }
  element(el) {
    if (!this.done) {
      el.append(this.html, { html: true });
      this.done = true;
    }
  }
}

/**
 * Appends server-rendered body HTML (R4: hub listings and the
 * internal-link mesh) just before </body>. Registered ONLY when a
 * payload carries bodyHtml, so R1–R3 payloads rewrite byte-identically
 * to before. The SPA shell always has a <body>; if it ever did not,
 * the handler simply never fires and the page degrades to the head-only
 * render — never an error.
 */
export class BodyAppender {
  constructor(html) { this.html = html; this.done = false; }
  element(el) {
    if (!this.done) {
      el.append(this.html, { html: true });
      this.done = true;
    }
  }
}

/** Removes old JSON-LD scripts so fresh, page-specific ones are injected. */
export class JsonLdRemover {
  element(el) {
    if (el.getAttribute('type') === 'application/ld+json') {
      el.remove();
    }
  }
}

/**
 * Ensures the standard tags exist even if a future shell drops one:
 * the original renderer relied on the shell owning every tag (MetaRewriter
 * only overwrites). Tags already present are left to the rewriters above;
 * this appender adds ONLY the missing ones, so nothing is ever duplicated.
 */
export class MetaEnsurer {
  constructor(overrides, present) { this.o = overrides; this.present = present; this.done = false; }
  element(el) {
    if (this.done) return;
    this.done = true;
    const o = this.o;
    const p = this.present;
    let html = '';
    if (!p.description && o.description) html += `<meta name="description" content="${esc(o.description)}" />\n`;
    if (!p.keywords && o.keywords) html += `<meta name="keywords" content="${o.keywords}" />\n`;
    if (!p.robots && o.robots) html += `<meta name="robots" content="${esc(o.robots)}" />\n`;
    if (!p.canonical && o.url) html += `<link rel="canonical" href="${esc(o.url)}" />\n`;
    if (!p.ogTitle && o.title) html += `<meta property="og:title" content="${esc(o.title)}" />\n`;
    if (!p.ogDescription && o.description) html += `<meta property="og:description" content="${esc(o.description)}" />\n`;
    if (!p.ogUrl && o.url) html += `<meta property="og:url" content="${esc(o.url)}" />\n`;
    if (!p.ogImage && o.image) html += `<meta property="og:image" content="${esc(o.image)}" />\n`;
    if (!p.ogType && o.ogType) html += `<meta property="og:type" content="${esc(o.ogType)}" />\n`;
    if (!p.twitterTitle && o.title) html += `<meta name="twitter:title" content="${esc(o.title)}" />\n`;
    if (!p.twitterDescription && o.description) html += `<meta name="twitter:description" content="${esc(o.description)}" />\n`;
    if (!p.twitterUrl && o.url) html += `<meta name="twitter:url" content="${esc(o.url)}" />\n`;
    if (!p.twitterImage && o.image) html += `<meta name="twitter:image" content="${esc(o.image)}" />\n`;
    if (html) el.append(html, { html: true });
  }
}

/**
 * Detects which standard tags the shell actually carries, from its raw
 * HTML text. (The handler buffers the ~9 KB shell before rewriting, so
 * presence is known before the single HTMLRewriter pass begins — an
 * in-stream inspector could not work: the <head> handler fires before
 * its children are seen.) The current shell, for example, ships WITHOUT
 * any meta description / og:description / twitter:description / keywords
 * tag — the original worker's overwrite-only rewriter silently left
 * descriptions unset on every page it ever "decorated".
 */
export function inspectShell(html) {
  const has = (re) => re.test(html);
  return {
    description: has(/<meta[^>]+name=["']description["']/i),
    keywords: has(/<meta[^>]+name=["']keywords["']/i),
    robots: has(/<meta[^>]+name=["']robots["']/i),
    canonical: has(/<link[^>]+rel=["']canonical["']/i),
    ogTitle: has(/<meta[^>]+property=["']og:title["']/i),
    ogDescription: has(/<meta[^>]+property=["']og:description["']/i),
    ogUrl: has(/<meta[^>]+property=["']og:url["']/i),
    ogImage: has(/<meta[^>]+property=["']og:image["']/i),
    ogType: has(/<meta[^>]+property=["']og:type["']/i),
    twitterTitle: has(/<meta[^>]+(?:name|property)=["']twitter:title["']/i),
    twitterDescription: has(/<meta[^>]+(?:name|property)=["']twitter:description["']/i),
    twitterUrl: has(/<meta[^>]+(?:name|property)=["']twitter:url["']/i),
    twitterImage: has(/<meta[^>]+(?:name|property)=["']twitter:image["']/i),
  };
}
