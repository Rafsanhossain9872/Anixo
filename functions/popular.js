import { handleFixedHubRoute } from './_lib/seo-handler.js';

// R4 hub route: /popular — most popular anime, rendered from the D1
// catalog; falls through to the SPA shell on any failure.
export const onRequest = (context) => handleFixedHubRoute(context, 'popular');
