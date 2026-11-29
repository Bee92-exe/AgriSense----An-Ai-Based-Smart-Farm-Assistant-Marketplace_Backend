import { Router } from 'express';
import multer from 'multer';
import {
  askAiHandler,
  interpretVoiceHandler,
  normalizeVoiceHandler,
  speakVoiceHandler,
  transcribeVoiceHandler,
} from '../controllers/aiController';
import { authenticateToken, requireActiveAccount, requireRole } from '../middleware/authMiddleware';
import { aiLimiter } from '../middleware/rateLimit';
import { AppError } from '../lib/errors';

const router = Router();

// AI calls cost real Gemini/TTS credits and must never be anonymous.
router.use(authenticateToken, requireActiveAccount, requireRole('FARMER'), aiLimiter);

// Audio upload: in-memory (buffer) so the bytes can be sent inline to Gemini
// without touching the filesystem. 25 MB ceiling matches Gemini's inline limit.
const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = /^audio\//;
    if (allowed.test(file.mimetype)) {
      cb(null, true);
    } else {
      // An AppError reaches the shared handler as a clean 415 instead of a 500.
      cb(new AppError(415, 'unsupported_media_type', `Unsupported file type: ${file.mimetype}`));
    }
  },
});

router.post('/ask', askAiHandler);
router.post('/interpret', interpretVoiceHandler);
router.post('/normalize', normalizeVoiceHandler);
router.post('/tts', speakVoiceHandler);

/**
 * POST /api/voice/transcribe
 * Multipart form-data: field "audio" = audio file (webm/mp4/ogg/wav/aac/mp3).
 * Optional body field: "language" = "bn" (default) | "en".
 * Returns: { success, transcript, normalized_text, replacements,
 *            dialect_region, dialect_confidence, language_hint, model }
 */
router.post('/transcribe', audioUpload.single('audio'), transcribeVoiceHandler);

export default router;
