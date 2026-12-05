import { Router } from 'express';
import {
  createNews,
  getNews,
  getNewsImage,
  getNewsProducts,
  ingestNews,
  listNews,
  listSavedNews,
  markNewsRead,
  newsFeed,
  saveNews,
  unsaveNews,
} from '../controllers/newsController';
import { authenticateToken, requireActiveAccount, requireRole } from '../middleware/authMiddleware';

const router = Router();

// The picture is loaded by the image widget, which cannot attach our bearer
// token — and on web a cross-origin request with one would fail its preflight.
// This single route is therefore public; it only ever serves an image already
// stored on a published item, so it cannot be used to read anything else.
router.get('/:id/image/:index', getNewsImage);

// The same reason: a feed reader has no bearer token. Only published,
// unhidden stories are in it.
router.get('/feed.xml', newsFeed);

router.use(authenticateToken, requireActiveAccount);

// Authoring and ingest are declared before `/:id` so a literal path is never
// swallowed by the id parameter.
router.post('/ingest', requireRole('ADMIN'), ingestNews);
router.post('/', requireRole('ADMIN', 'EXPERT'), createNews);

router.get('/', listNews);
// Before `/:id`, so the literal path is never read as an id.
router.get('/saved', listSavedNews);
router.post('/:id/save', saveNews);
router.delete('/:id/save', unsaveNews);
router.get('/:id/products', getNewsProducts);
router.post('/:id/read', markNewsRead);
router.get('/:id', getNews);

export default router;
