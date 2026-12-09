/**
 * TenZora SEO (R2) — GET /sitemap-static.xml: the five static routes,
 * generated at request time. Falls through to the static snapshot on
 * any problem (see _lib/sitemap.js for the safety contract).
 */
import { handleSitemapRequest } from './_lib/sitemap.js';

export async function onRequest(context) {
  return handleSitemapRequest(context, 'static');
}
