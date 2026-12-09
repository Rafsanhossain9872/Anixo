/**
 * TenZora SEO (R2) — GET /sitemap.xml: the sitemap index, served from the
 * sync worker's precomputed KV blobs (see _lib/sitemap.js). Falls through to the static snapshot on any
 * problem (see _lib/sitemap.js for the safety contract).
 */
import { handleSitemapRequest } from './_lib/sitemap.js';

export async function onRequest(context) {
  return handleSitemapRequest(context, 'index');
}
