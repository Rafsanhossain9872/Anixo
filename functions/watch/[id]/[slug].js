import { handleWatchRoute } from '../../_lib/seo-handler.js';

// Legacy /watch/<anilist-id>/<slug> route.
export const onRequest = (context) => handleWatchRoute(context);
