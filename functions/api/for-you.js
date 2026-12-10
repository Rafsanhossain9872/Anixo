// POST /api/for-you — personalized "For You" row (Phase 1, 2026-12-10).
// Serves from the KV blob precomputed daily by tenzora-seo-sync from
// the SEO D1 catalog: O(1) KV read, zero D1, zero AI cost, immune to
// Render sleep. Fail-soft: any problem returns an empty list and the
// homepage simply hides the row — never an error page.
//
// Body: { watchlist: [{ id, status, score }] } (guests: empty/absent)

const RECO_KV_KEY = 'reco:pools:v1';

function qualityScore(card) {
  const score = card.averageScore ?? 55;
  const pop = Math.log10((card.popularity ?? 0) + 10);
  return score * 2 + pop * 6;
}

// Keep in sync with sync_worker/src/recommend.mjs rankForUser.
function rankForUser(pools, watchlist = [], limit = 16) {
  const affinity = {};
  const exclude = new Set();
  for (const item of watchlist || []) {
    const id = parseInt(item?.id, 10);
    if (!Number.isFinite(id)) continue;
    exclude.add(id);
    const genres = pools.genreById?.[id] || [];
    let weight = 0;
    if (item.status === 'Completed' || item.status === 'Watching') {
      weight = item.score ? (item.score - 5) / 5 : 0.6;
    } else if (item.status === 'Dropped') {
      weight = -1;
    }
    for (const g of genres) affinity[g] = (affinity[g] || 0) + weight;
  }
  const candidates = new Map();
  const addPool = (list, boost) => {
    for (const card of list || []) {
      if (exclude.has(card.id)) continue;
      const prev = candidates.get(card.id);
      if (!prev || boost > prev.boost) candidates.set(card.id, { card, boost });
    }
  };
  addPool(pools.popular, 0);
  addPool(pools.recent, 8);
  const topGenres = Object.entries(affinity).filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([g]) => g);
  for (const g of topGenres) addPool(pools.genrePools?.[g], 0);
  const scored = [...candidates.values()].map(({ card, boost }) => {
    let taste = 0;
    for (const g of card.genres) taste += affinity[g] || 0;
    return { card, total: qualityScore(card) + taste * 18 + boost };
  });
  scored.sort((a, b) => b.total - a.total);
  return scored.slice(0, limit).map(s => s.card);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=300' },
  });
}

export async function onRequestPost({ request, env }) {
  try {
    if (!env.ANIKO_CACHE) return json({ success: true, recommendations: [] });
    const raw = await env.ANIKO_CACHE.get(RECO_KV_KEY);
    if (!raw) return json({ success: true, recommendations: [] });
    const pools = JSON.parse(raw);
    let watchlist = [];
    try {
      const body = await request.json();
      if (Array.isArray(body?.watchlist)) watchlist = body.watchlist.slice(0, 500);
    } catch { /* empty body = guest */ }
    return json({ success: true, recommendations: rankForUser(pools, watchlist) });
  } catch {
    return json({ success: true, recommendations: [] });
  }
}
