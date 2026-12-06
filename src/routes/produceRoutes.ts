import { Router } from 'express';
import multer from 'multer';
import {
  adminRemoveLot,
  createLot,
  getAuction,
  getAuctionHistory,
  getMyLots,
  getSales,
  getSalesSummary,
  placeBid,
  updateLot,
  uploadLotImage,
  withdrawLot,
} from '../controllers/produceController';
import { authenticateToken, requireActiveAccount, requireRole } from '../middleware/authMiddleware';

/**
 * `/api/produce` — the farmer-to-vendor crop auction.
 *
 * Reading the auction is open to any approved account: a farmer wants to see
 * what a maund of rice is fetching. Writing is split by role at the route, so a
 * vendor cannot list and a farmer cannot bid even if a controller forgets.
 */
const router = Router();

router.use(authenticateToken, requireActiveAccount);

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 2, fieldSize: 512, parts: 4 },
});

router.get('/auction', getAuction);
// Ahead of nothing in particular, but it must be declared: `/auction` would
// otherwise swallow the suffix if a parameterised route were ever added.
router.get('/auction/history', getAuctionHistory);
router.get('/sales', getSales);
// Both roles: a farmer's earnings and a shop's auction spend are the same sum.
router.get('/summary', getSalesSummary);

router.get('/lots', requireRole('FARMER'), getMyLots);
router.post('/lots', requireRole('FARMER'), createLot);
router.put('/lots/:id', requireRole('FARMER'), updateLot);
router.delete('/lots/:id', requireRole('FARMER'), withdrawLot);
router.post('/lots/:id/image', requireRole('FARMER'), photoUpload.single('image'), uploadLotImage);

router.post('/lots/:id/bids', requireRole('VENDOR'), placeBid);

router.delete('/admin/lots/:id', requireRole('ADMIN'), adminRemoveLot);

export default router;
