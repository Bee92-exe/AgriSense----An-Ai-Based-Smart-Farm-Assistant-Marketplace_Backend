import { Router } from 'express';
import {
  getSchedule,
  getSettings,
  listAuction,
  listContent,
  listLogs,
  listOrders,
  listProducts,
  listSources,
  listUsers,
  listVendors,
  overview,
  rejectVendor,
  removeSource,
  resetUserPassword,
  runCollectionNow,
  saveSettings,
  saveSource,
  setContentHidden,
  setProductHidden,
  setSchedule,
  setSourceActive,
  setUserStatus,
  suspendVendor,
  verifyVendor,
} from '../controllers/adminController';
import {
  authenticateToken,
  requireActiveAccount,
  requireRole,
} from '../middleware/authMiddleware';
import { validateBody } from '../middleware/validate';
import {
  adminResetPasswordSchema,
  adminUserStatusSchema,
  reasonSchema,
} from '../validation/admin';

const router = Router();

// Admin routes are never reachable by a pending, suspended or removed account.
router.use(authenticateToken, requireActiveAccount, requireRole('ADMIN'));

router.get('/overview', overview);
router.get('/vendors', listVendors);
router.post('/vendors/:id/verify', verifyVendor);
router.post('/vendors/:id/reject', validateBody(reasonSchema), rejectVendor);
router.post('/vendors/:id/suspend', validateBody(reasonSchema), suspendVendor);
router.get('/users', listUsers);
router.patch('/users/:id/status', validateBody(adminUserStatusSchema), setUserStatus);
// A reissued password is the only recovery path now that the reset flow fails
// closed, so it is an explicit, audited admin action.
router.post(
  '/users/:id/reset-password',
  validateBody(adminResetPasswordSchema),
  resetUserPassword,
);
router.get('/logs', listLogs);
router.get('/orders', listOrders);
router.get('/auction', listAuction);
router.get('/products', listProducts);
router.patch('/products/:id/hidden', setProductHidden);

// News moderation and the collector's controls. Orders are added by the staff
// console work in a separate change and are deliberately absent here.
router.get('/content', listContent);
router.patch('/content/:id/hidden', setContentHidden);
router.get('/sources', listSources);
router.post('/sources', saveSource);
router.patch('/sources/:id/active', setSourceActive);
router.delete('/sources/:id', removeSource);
router.get('/schedule', getSchedule);
router.put('/schedule', setSchedule);
router.post('/collect', runCollectionNow);
router.get('/settings', getSettings);
router.put('/settings', saveSettings);

export default router;
