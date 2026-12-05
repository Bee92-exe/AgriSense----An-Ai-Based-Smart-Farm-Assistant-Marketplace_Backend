import { Router } from 'express';
import multer from 'multer';
import {
  addProduct,
  deleteProduct,
  getVendorBusiness,
  getVendorDesk,
  getVendorOrders,
  getVendorProducts,
  getVendorStats,
  recordVendorVisit,
  requestCustomerCall,
  saveCustomerNote,
  setFollowUp,
  uploadProductImage,
  updateOrderStatus,
  updateProduct,
} from '../controllers/vendorController';
import { authenticateToken, requireActiveAccount, requireRole } from '../middleware/authMiddleware';
import { validateBody } from '../middleware/validate';
import { emptyProductPhotoBody } from '../validation/vendor';

/** `/api/vendor` — the signed-in shop's own console. */
const router = Router();

// Pending vendors can sign in, but cannot operate a shop until approved. The
// role gate is here as well as in the controllers: without it any authenticated
// account reached these handlers and only some of them re-checked.
router.use(authenticateToken, requireActiveAccount, requireRole('VENDOR'));

// A listing photo is read into memory and handed straight to object storage, so
// multer never writes a temp file. The size ceilings are enforced here *and* in
// the controller, so a future change to one cannot silently bypass the other.
const productPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
    fields: 4,
    fieldSize: 1024,
    parts: 8,
  },
});

router.get('/desk', getVendorDesk);
router.get('/stats', getVendorStats);
router.get('/business', getVendorBusiness);

router.get('/products', getVendorProducts);
router.post('/products', addProduct);
// Before `/products/:id` would matter if a POST route existed there; keeping the
// upload beside the collection makes the path impossible to shadow.
router.post(
  '/products/image',
  productPhotoUpload.single('image'),
  // Runs after multer, which is what turns the multipart parts into req.body:
  // before it there is nothing to validate.
  validateBody(emptyProductPhotoBody),
  uploadProductImage,
);
router.put('/products/:id', updateProduct);
router.delete('/products/:id', deleteProduct);

router.get('/orders', getVendorOrders);
router.put('/orders/:id/status', updateOrderStatus);

router.post('/customers/:customerId/call', requestCustomerCall);
router.put('/customers/:customerId/note', saveCustomerNote);
router.put('/customers/:customerId/follow-up', setFollowUp);

/** `/api/vendors` — farmer-facing, so it must not sit behind the vendor gate. */
export const publicVendorRouter: Router = Router();
publicVendorRouter.use(authenticateToken, requireActiveAccount);
publicVendorRouter.post('/:id/visit', recordVendorVisit);

export default router;
