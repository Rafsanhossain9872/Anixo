/**
 * TenZora SEO (R2) — GET /sitemap-anime-<n>.xml: catalog chunk <n>
 * (45,000 URLs per file), generated at request time from D1. The chunk
 * count grows with the catalog — no new route file is ever needed.
 * Out-of-range or malformed <n> falls through to the static snapshot
 * (see _lib/sitemap.js for the safety contract).
 */
import { handleSitemapRequest } from './_lib/sitemap.js';

export async function onRequest(context) {
  return handleSitemapRequest(context, 'chunk');
}
