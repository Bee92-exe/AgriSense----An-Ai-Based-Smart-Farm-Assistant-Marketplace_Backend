import { Router } from 'express';
import { completeCall, createCall, listMyCalls } from '../controllers/callController';
import { authenticateToken, requireActiveAccount } from '../middleware/authMiddleware';

/** `/api/calls` — the callback queue behind the call buttons. */
const router = Router();

router.use(authenticateToken, requireActiveAccount);

router.get('/mine', listMyCalls);
router.post('/', createCall);
router.post('/:id/done', completeCall);

export default router;
