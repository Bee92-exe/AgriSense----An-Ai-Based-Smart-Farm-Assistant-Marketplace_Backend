import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import { env } from '../config/env';
import { ragHealthHandler, ragQueryHandler } from '../controllers/ragController';
import { authenticateToken, requireActiveAccount } from '../middleware/authMiddleware';
import { aiLimiter } from '../middleware/rateLimit';

const router = Router();

/**
 * Allows either:
 *  1. Server-to-server chatbot calls with `x-rag-api-key` matching `RAG_API_KEY`, or
 *  2. Standard authenticated active AgriSense user sessions (Bearer JWT).
 */
function authenticateRagCaller(req: Request, res: Response, next: NextFunction): void {
  const configuredKey = env.RAG_API_KEY?.trim();
  const providedKey = req.header('x-rag-api-key')?.trim();

  if (configuredKey && providedKey) {
    const a = Buffer.from(configuredKey, 'utf8');
    const b = Buffer.from(providedKey, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      next();
      return;
    }
  }

  void authenticateToken(req, res, (err?: unknown) => {
    if (err) {
      next(err);
      return;
    }
    requireActiveAccount(req, res, next);
  });
}

router.get('/health', ragHealthHandler);
router.post('/query', aiLimiter, authenticateRagCaller, ragQueryHandler);

export default router;
