import { handleCharacterRoute } from '../_lib/seo-handler.js';

// /character/<slug> — and /character/<character-id> (numeric values
// resolve by provider id from D1; the original called AniList live).
export const onRequest = (context) => handleCharacterRoute(context);
