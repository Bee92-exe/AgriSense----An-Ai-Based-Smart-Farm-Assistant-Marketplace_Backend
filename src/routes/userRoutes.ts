import { Router } from 'express';
import multer from 'multer';
import {
  avatarUploadsDir,
  getMyProfile,
  updateAvatar,
  updateMyProfile,
} from '../controllers/userController';
import { authenticateToken } from '../middleware/authMiddleware';

const router = Router();

// The ceiling is enforced twice on purpose: multer stops an oversized body
// before it reaches memory, and the controller re-checks the size of what landed
// so a future change to this limit cannot bypass the rule.
const avatarUpload = multer({
  dest: avatarUploadsDir(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Protect all routes with authentication middleware
router.use(authenticateToken);

router.get('/me', getMyProfile);
router.put('/me', updateMyProfile);
router.post('/me/avatar', avatarUpload.single('image'), updateAvatar);

export default router;
