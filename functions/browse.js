import { handleStaticRoute } from './_lib/seo-handler.js';

// Static SEO route: /browse (ported from the original renderer's table).
export const onRequest = (context) => handleStaticRoute(context);
