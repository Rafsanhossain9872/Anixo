import { handleGenreRoute } from '../_lib/seo-handler.js';

// R4 hub route: /genre/<slug> — indexable genre hub, rendered from the
// D1 catalog when the genre clears the inventory threshold; otherwise
// the untouched SPA shell (see _lib/hubs.js).
export const onRequest = (context) => handleGenreRoute(context);
