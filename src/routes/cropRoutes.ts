import { Router } from 'express';
import {
  getCalendar,
  getDistricts,
  getSeasons,
  getSoilTypes,
  recommendCrops,
  savedRecommendations,
} from '../controllers/cropController';
import { authenticateToken, requireActiveAccount } from '../middleware/authMiddleware';
import { aiLimiter } from '../middleware/rateLimit';

/** `/api/meta` — display strings only, no personalisation. */
export const metaRouter: Router = Router();
metaRouter.use(authenticateToken, requireActiveAccount);
metaRouter.get('/soil-types', getSoilTypes);
metaRouter.get('/seasons', getSeasons);
metaRouter.get('/districts', getDistricts);

/** `/api/crops` and `/api/calendar`. */
export const cropRouter: Router = Router();
cropRouter.use(authenticateToken, requireActiveAccount);
// Only the recommendation spends Gemini capacity (embedding plus generation,
// with a retry), so only it runs under the AI limiter — the same per-minute
// budget as the dedicated AI routes. The read endpoints stay on the broad
// API limiter alone.
cropRouter.post('/recommend', aiLimiter, recommendCrops);
cropRouter.get('/recommendations', savedRecommendations);

/**
 * `/api/calendar` — the app calls the calendar at the top level, so it gets its
 * own mount. Keeping it on `cropRouter` as well would have meant
 * `/api/calendar/calendar`, which is exactly the 404 this replaces.
 */
export const calendarRouter: Router = Router();
calendarRouter.use(authenticateToken, requireActiveAccount);
calendarRouter.get('/', getCalendar);
