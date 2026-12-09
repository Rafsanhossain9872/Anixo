/**
 * TenZora SEO (R2) — GET /sitemap-static.xml: static + hub routes, served
 * from the sync worker's precomputed KV blobs. Falls through to the static snapshot on
 * any problem (see _lib/sitemap.js for the safety contract).
 */
import { handleSitemapRequest } from './_lib/sitemap.js';

export async function onRequest(context) {
  return handleSitemapRequest(context, 'static');
}
