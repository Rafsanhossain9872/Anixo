import { handleWatchRoute } from '../_lib/seo-handler.js';

// Legacy /watch/<anilist-id> route (canonicalises to /anime/<slug>).
export const onRequest = (context) => handleWatchRoute(context);
