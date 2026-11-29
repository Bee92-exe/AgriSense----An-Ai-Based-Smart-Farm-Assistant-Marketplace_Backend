import { Request, Response } from 'express';
import type { VoiceGender } from '@prisma/client';
import { AppError } from '../lib/errors';
import { AuthRequest } from '../middleware/authMiddleware';
import { detectRegion, normalizeDialect } from '../services/dialectService';
import { answerVoiceQueryWithRAG } from '../services/ragService';
import { transcribeAudio, MAX_AUDIO_BYTES } from '../services/transcribeService';
import { synthesizeSpeech } from '../services/ttsService';

function queryFrom(req: Request): string {
  const value = req.body.query ?? req.body.question ?? req.body.transcript;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AppError(400, 'validation_error', 'Query is required', undefined, 'প্রশ্ন লিখুন।');
  }
  if (value.length > 500) {
    throw new AppError(400, 'validation_error', 'Query is too long', undefined, 'প্রশ্নটি ৫০০ অক্ষরের মধ্যে রাখুন।');
  }
  return value.trim();
}

/**
 * Every voice response carries what the dialect layer did, so the app (and an
 * agronomist reviewing the starter map) can see the normalisation rather than
 * having to guess why a query matched.
 */
function dialectMeta(transcript: string) {
  const normalized = normalizeDialect(transcript);
  const detection = detectRegion(transcript);
  return {
    normalized_text: normalized.text,
    replacements: normalized.replacements,
    dialect_region: detection.region,
    dialect_confidence: detection.confidence,
  };
}

// ─── Navigation intent table ──────────────────────────────────────────────────
//
// Each rule carries a list of keyword groups (ANY token in a group → match).
// The rule with the most keyword hits wins. This is more robust than sequential
// `.includes()` checks, and it degrades gracefully when the transcript is noisy.
//
// 'weight' controls tie-breaking when two rules have the same hit count.

interface IntentRule {
  intent: 'navigate' | 'get_weather' | 'ask';
  destination?: string;
  /** Groups of synonymous keywords; any single group match counts as one hit. */
  keywordGroups: ReadonlyArray<ReadonlyArray<string>>;
  weight: number;
  /**
   * If the transcript contains any of these, the rule is skipped. Used where a
   * generic word ("রিপোর্ট") belongs to another intent's subject ("আবহাওয়ার").
   */
  skipWhenPresent?: ReadonlyArray<string>;
}

const INTENT_RULES: ReadonlyArray<IntentRule> = [
  {
    intent: 'navigate',
    destination: 'haat_bazar',
    weight: 1,
    keywordGroups: [
      ['বাজার', 'হাট', 'হাটবাজার'],
      ['পণ্য', 'পন্য', 'জিনিস', 'মাল'],
      ['দোকান', 'বিক্রি', 'কেনা', 'কিনব', 'কিনতে'],
      ['দাম', 'মূল্য', 'রেট'],
      ['কৃষি বাজার', 'এগ্রো'],
    ],
  },
  {
    intent: 'get_weather',
    destination: 'weather',
    weight: 1,
    keywordGroups: [
      ['আবহাওয়া', 'মৌসুম'],
      ['বৃষ্টি', 'বর্ষা', 'বন্যা', 'খরা'],
      ['তাপমাত্রা', 'গরম', 'ঠান্ডা'],
      ['বাতাস', 'ঝড়', 'টর্নেডো'],
      ['রোদ', 'মেঘ', 'কুয়াশা'],
    ],
  },
  {
    intent: 'navigate',
    destination: 'diagnosis',
    weight: 2,     // higher weight: scan intent is clearer than weather
    // Only an explicit request to scan navigates. Topical words like "পাতা",
    // "গাছ" and "রোগ" were in this list, so a question such as
    // "ধানের পাতা হলুদ হচ্ছে কেন" was routed to the scanner instead of answered.
    keywordGroups: [
      ['স্ক্যান', 'স্ক্যানিং', 'রোগ নির্ণয়'],
      ['ছবি', 'ফটো', 'ফোটো'],
      ['ক্যামেরা', 'ক্যাম'],
    ],
  },
  {
    intent: 'navigate',
    destination: 'history',
    weight: 1,
    // Bare "তথ্য" (information) and "আগের" (previous) are ordinary words in a
    // question, so "ধান চাষের তথ্য দিন" opened history instead of being
    // answered. Only an explicit request for past results navigates.
    // "আবহাওয়ার রিপোর্ট দেখাও" is a weather request that happens to contain a
    // report phrase. A weather word means the subject is weather, not past scans.
    skipWhenPresent: ['আবহাওয়া', 'বৃষ্টি', 'তাপমাত্রা', 'রোদ', 'মেঘ', 'বাতাস'],
    keywordGroups: [
      ['ইতিহাস', 'হিস্ট্রি'],
      ['আগের ফলাফল', 'পূর্বের ফলাফল', 'আগের রিপোর্ট', 'আগের রেকর্ড'],
      ['ফলাফল দেখাও', 'রিপোর্ট দেখাও', 'ডায়াগনসিস'],
    ],
  },
  {
    intent: 'navigate',
    destination: 'orders',
    weight: 1,
    keywordGroups: [
      ['অর্ডার', 'অর্ডারি'],
      ['কেনাকাটা', 'শপিং'],
      ['পার্সেল', 'ডেলিভারি'],
      ['ব্যাগ', 'কার্ট'],
    ],
  },
];

interface IntentMatch {
  intent: 'navigate' | 'get_weather' | 'ask';
  destination?: string;
  confidence: number;
  hit_count: number;
}

/**
 * Scores each intent rule against the normalised transcript and returns the
 * best match, or null when no rule meets the minimum hit threshold.
 */
function matchIntent(normalizedText: string): IntentMatch | null {
  const lower = normalizedText.toLowerCase();
  let best: IntentMatch | null = null;

  for (const rule of INTENT_RULES) {
    if (rule.skipWhenPresent?.some((word) => lower.includes(word))) continue;
    let hitCount = 0;
    for (const group of rule.keywordGroups) {
      if (group.some((kw) => lower.includes(kw))) hitCount++;
    }
    if (hitCount === 0) continue;

    const totalGroups = rule.keywordGroups.length;
    // Confidence = fraction of groups matched, weighted by rule.weight.
    const rawConf = hitCount / totalGroups;
    const weightedConf = Math.min(0.99, rawConf * rule.weight);
    const conf = Math.min(0.99, 0.70 + weightedConf * 0.29); // scale to [0.70, 0.99]

    if (!best || hitCount > best.hit_count || (hitCount === best.hit_count && conf > best.confidence)) {
      best = {
        intent: rule.intent,
        destination: rule.destination,
        confidence: +conf.toFixed(2),
        hit_count: hitCount,
      };
    }
  }

  // Require at least 1 keyword group match to claim a navigation intent.
  return best && best.hit_count >= 1 ? best : null;
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

export const askAiHandler = async (req: Request, res: Response): Promise<void> => {
  const query = queryFrom(req);
  const meta = dialectMeta(query);
  // Retrieval runs on the normalised text: dialect spellings are not in the
  // corpus, so searching them directly would miss the protocol.
  const result = await answerVoiceQueryWithRAG(meta.normalized_text);

  res.json({
    success: true,
    transcript: query,
    ...meta,
    found: result.found ?? false,
    answer_text: result.reply,
    reply: result.reply,
    intent: result.intent,
    sources: result.sources ?? [],
    offer_expert: result.offer_expert ?? false,
  });
};

export const interpretVoiceHandler = async (req: Request, res: Response): Promise<void> => {
  const transcript = typeof req.body.transcript === 'string' ? req.body.transcript : '';
  const meta = dialectMeta(transcript);
  const clean = meta.normalized_text.trim();

  if (!clean) {
    res.json({
      success: true,
      intent: 'unknown',
      transcript: '',
      ...meta,
      confidence: 0,
      found: false,
      offer_expert: false,
    });
    return;
  }

  // Navigation is intentionally deterministic and costs no model call.
  const navMatch = matchIntent(clean);
  if (navMatch) {
    res.json({
      success: true,
      intent: navMatch.intent,
      destination: navMatch.destination,
      confidence: navMatch.confidence,
      transcript,
      ...meta,
      found: true,
      offer_expert: false,
    });
    return;
  }

  // Fall through to RAG for agronomic questions.
  const result = await answerVoiceQueryWithRAG(clean);
  res.json({
    success: true,
    intent: 'ask',
    transcript,
    ...meta,
    confidence: 0.92,
    answer: result.reply,
    found: result.found ?? false,
    sources: result.sources ?? [],
    offer_expert: result.offer_expert ?? false,
  });
};

/** Exposes the dialect layer on its own, so it can be checked without a model call. */
export const normalizeVoiceHandler = async (req: Request, res: Response): Promise<void> => {
  const transcript = typeof req.body.transcript === 'string' ? req.body.transcript : '';
  if (!transcript.trim()) {
    throw new AppError(400, 'validation_error', 'Transcript is required', undefined, 'কথার লেখা দিন।');
  }
  res.json({ success: true, transcript, ...dialectMeta(transcript) });
};

/**
 * Reads an optional voice override from the body.
 *
 * The stored preference is the default, but a request may name a voice: the
 * settings screen has to let someone hear a voice before committing to it, and
 * that preview must not require saving first. Anything unrecognised is rejected
 * rather than ignored — silently answering in the other voice would look like
 * the setting did not save.
 */
function requestedGender(raw: unknown): VoiceGender | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim().toUpperCase();
  if (value === 'FEMALE' || value === 'MALE') return value;
  throw new AppError(
    400,
    'validation_error',
    "voice must be 'FEMALE' or 'MALE'",
    undefined,
    'কণ্ঠস্বর হয় নারী বা পুরুষ হতে হবে।',
  );
}

/** Bangla (or English) speech for a line of text, synthesised on the server. */
export const speakVoiceHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  const text = req.body.text ?? req.body.reply ?? req.body.answer_text;
  if (typeof text !== 'string' || !text.trim()) {
    throw new AppError(400, 'validation_error', 'Text is required', undefined, 'পড়ার জন্য লেখা দিন।');
  }
  const language = typeof req.body.language === 'string' ? req.body.language : 'bn';
  const override = requestedGender(req.body.voice ?? req.body.voiceGender ?? req.body.voice_gender);
  // authenticateToken already loaded the row, so the stored preference costs
  // nothing here; falling back to FEMALE only matters for a user row that
  // somehow predates the column.
  const gender: VoiceGender = override ?? req.user?.voiceGender ?? 'FEMALE';
  const speech = await synthesizeSpeech(text, language === 'en' ? 'en-US' : 'bn-BD', gender);
  // Lower-case on the wire, matching every other profile field the app reads.
  res.status(200).json({ success: true, ...speech, voice_gender: speech.voice_gender.toLowerCase() });
};

/**
 * POST /api/voice/transcribe
 *
 * Accepts a multipart audio file and returns a Bangla transcript via Gemini
 * audio understanding. Intended for regional dialects where Android on-device
 * ASR fails.
 *
 * Request fields:
 *   - audio (file, required): the audio recording (webm/mp4/ogg/wav/aac/mp3).
 *   - language (string, optional): 'bn' (default) or 'en'.
 *
 * Response:
 *   { success, transcript, normalized_text, replacements, dialect_region,
 *     dialect_confidence, language_hint, model }
 */
export const transcribeVoiceHandler = async (req: Request, res: Response): Promise<void> => {
  const file = req.file;
  if (!file) {
    throw new AppError(400, 'validation_error', 'No audio file uploaded', undefined, 'কোনো অডিও ফাইল আপলোড করা হয়নি।');
  }

  if (file.size > MAX_AUDIO_BYTES) {
    throw new AppError(413, 'audio_too_large', 'Audio file must be at most 25 MB', undefined, 'অডিও ফাইলটি ২৫ মেগাবাইটের বেশি হওয়া উচিত নয়।');
  }

  const languageHint = typeof req.body.language === 'string' && req.body.language === 'en' ? 'en' : 'bn';
  const mimeType = file.mimetype || 'audio/webm';

  const sttResult = await transcribeAudio(file.buffer, mimeType, languageHint);
  const meta = dialectMeta(sttResult.transcript);

  res.status(200).json({
    success: true,
    transcript: sttResult.transcript,
    ...meta,
    language_hint: sttResult.language_hint,
    model: sttResult.model,
  });
};
