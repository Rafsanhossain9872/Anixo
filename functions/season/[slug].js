import { handleSeasonRoute } from '../_lib/seo-handler.js';

// R4 hub route: /season/<season>-<year> — indexable season hub,
// rendered from the D1 catalog when the season clears the inventory
// threshold; otherwise the untouched SPA shell (see _lib/hubs.js).
export const onRequest = (context) => handleSeasonRoute(context);
