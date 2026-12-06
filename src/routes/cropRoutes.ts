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
import { cropAdviceLimiter } from '../middleware/rateLimit';
import { validateBody } from '../middleware/validate';
import { recommendCropsSchema } from '../validation/crop';

/** `/api/meta` — display strings only, no personalisation. */
export const metaRouter: Router = Router();
metaRouter.use(authenticateToken, requireActiveAccount);
metaRouter.get('/soil-types', getSoilTypes);
metaRouter.get('/seasons', getSeasons);
metaRouter.get('/districts', getDistricts);

/** `/api/crops` and `/api/calendar`. */
export const cropRouter: Router = Router();
// Auth is per route, not router-wide, so the limiter can run first on the
// recommendation: token verification reads the account from Postgres on
// every request, and an over-budget caller must be refused with a 429
// before that lookup, the way aiRoutes orders it. The read endpoint keeps
// the broad API limiter alone and needs no Gemini budget.
cropRouter.post(
  '/recommend',
  cropAdviceLimiter,
  authenticateToken,
  requireActiveAccount,
  validateBody(recommendCropsSchema),
  recommendCrops,
);
cropRouter.get(
  '/recommendations',
  authenticateToken,
  requireActiveAccount,
  savedRecommendations,
);

/**
 * `/api/calendar` — the app calls the calendar at the top level, so it gets its
 * own mount. Keeping it on `cropRouter` as well would have meant
 * `/api/calendar/calendar`, which is exactly the 404 this replaces.
 */
export const calendarRouter: Router = Router();
calendarRouter.use(authenticateToken, requireActiveAccount);
calendarRouter.get('/', getCalendar);
