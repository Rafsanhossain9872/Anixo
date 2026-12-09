import { handleFixedHubRoute } from './_lib/seo-handler.js';

// R4 hub route: /top-airing — most recently updated anime, rendered
// from the D1 catalog; falls through to the SPA shell on any failure.
export const onRequest = (context) => handleFixedHubRoute(context, 'airing');
