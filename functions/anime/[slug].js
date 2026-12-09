import { handleAnimeRoute } from '../_lib/seo-handler.js';

// /anime/<slug> — and /anime/<anilist-id> (numeric slugs resolve by
// provider id, mirroring the original renderer's route matching).
export const onRequest = (context) => handleAnimeRoute(context);
