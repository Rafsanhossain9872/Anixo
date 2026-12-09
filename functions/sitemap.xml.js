/**
 * TenZora SEO (R2) — GET /sitemap.xml: the sitemap index, generated at
 * request time from D1. Falls through to the static snapshot on any
 * problem (see _lib/sitemap.js for the safety contract).
 */
import { handleSitemapRequest } from './_lib/sitemap.js';

export async function onRequest(context) {
  return handleSitemapRequest(context, 'index');
}
