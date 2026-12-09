import { handleEpisodeRoute } from '../../../_lib/seo-handler.js';

// /anime/<slug>/episode/<n>
export const onRequest = (context) => handleEpisodeRoute(context);
