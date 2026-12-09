import { handleFormatRoute } from '../_lib/seo-handler.js';

// R4 hub route: /format/<tv|movie|ova|ona|special|tv-short> — indexable
// format hub, rendered from the D1 catalog when the format clears the
// inventory threshold; otherwise the untouched SPA shell.
export const onRequest = (context) => handleFormatRoute(context);
