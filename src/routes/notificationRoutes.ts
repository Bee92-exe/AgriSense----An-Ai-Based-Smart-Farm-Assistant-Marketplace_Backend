import { Router } from 'express';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '../controllers/notificationController';
import { authenticateToken, requireActiveAccount } from '../middleware/authMiddleware';

/** `/api/notifications` — the list behind each role's bell. */
const router = Router();

router.use(authenticateToken, requireActiveAccount);

router.get('/', listNotifications);
// Before `/:id/read`, so the literal path is never read as an id.
router.post('/read-all', markAllNotificationsRead);
router.post('/:id/read', markNotificationRead);

export default router;
