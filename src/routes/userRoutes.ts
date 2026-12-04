import { Router } from 'express';
import multer from 'multer';
import { getMyProfile, updateAvatar, updateMyProfile } from '../controllers/userController';
import { authenticateToken } from '../middleware/authMiddleware';

const router = Router();

// Memory, not disk: the bytes go straight to object storage (and to the local
// fallback file), so multer's temp file would only be another thing to clean up
// on the error paths. The ceiling is enforced twice on purpose — multer stops an
// oversized body before it is buffered, and the controller re-checks the size of
// what arrived so a future change to this limit cannot bypass the rule.
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
    // Bound the text fields as well: `fileSize` only caps the file, so without
    // these a signed-in user could send thousands of parts to an endpoint that
    // holds the whole request in memory.
    fields: 4,
    fieldSize: 1024,
    parts: 8,
  },
});

// Protect all routes with authentication middleware
router.use(authenticateToken);

router.get('/me', getMyProfile);
router.put('/me', updateMyProfile);
router.post('/me/avatar', avatarUpload.single('image'), updateAvatar);

export default router;
