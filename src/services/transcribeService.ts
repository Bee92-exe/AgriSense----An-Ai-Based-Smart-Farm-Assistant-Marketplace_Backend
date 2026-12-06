import { env } from '../config/env';
import { AppError } from '../lib/errors';
import { VISION_MODEL } from './rag/gemini';

/**
 * Server-side audio-to-text transcription via Gemini multimodal API.
 *
 * Why server-side STT?
 *   Android on-device ASR frequently fails on Bangladeshi regional dialects
 *   (Chittagong, Sylhet, Barishal, Rangpur) because Google's on-device language
 *   packs are trained on standard Bangla. Sending audio to Gemini and asking it
 *   to transcribe gives significantly better results for farming vocabulary.
 *
 * Supported formats: audio/webm, audio/mp4, audio/ogg, audio/wav, audio/aac,
 *   audio/mpeg (mp3), audio/flac, audio/x-m4a.
 * Limit: 25 MB per file (Gemini inline audio cap), enforced at the route level.
 */

// Reuse the multimodal model the rest of the app already talks to. The previous
// constant pointed at gemini-2.0-flash, which Google retired, so every
// transcription request ended in the upstream-error path.
const GEMINI_STT_MODEL = VISION_MODEL;
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

/// A voice command is a short clip, but transcription still has to read the
/// whole thing before it answers, and a 15-second utterance takes longer than a
/// text prompt. Without a ceiling a stalled request holds the upload until the
/// client gives up, and the audio file with it; too tight a ceiling fails a
/// perfectly normal command.
const GEMINI_TIMEOUT_MS = 30_000;

/** MIME types that Gemini's audio understanding accepts inline. */
const SUPPORTED_AUDIO_MIME: ReadonlySet<string> = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/x-wav',
  'audio/aac',
  'audio/mpeg',
  'audio/mp3',
  'audio/flac',
  'audio/x-m4a',
  'audio/m4a',
]);

/** Maximum audio file size accepted (25 MB — Gemini inline limit). */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export interface TranscribeResult {
  transcript: string;
  language_hint: string;
  model: string;
}

/// Voice commands may spend a key of their own, so a busy read-aloud feature
/// cannot use up the transcription quota. Empty reuses GEMINI_API_KEY.
function getGeminiKey(): string {
  // Stripped before the emptiness test: a value of `""` — two quote characters,
  // which is what a `.env` line ends up as — is truthy, and the stripped empty
  // string then went out as the key and every transcription failed auth.
  const dedicated = (env.GEMINI_STT_API_KEY ?? '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (dedicated) return dedicated;
  return ((env.GEMINI_API_KEY as string | undefined) ?? process.env.GEMINI_API_KEY ?? '')
    .trim()
    .replace(/^["']|["']$/g, '');
}

function sttUnavailable(): AppError {
  return new AppError(
    503,
    'stt_unavailable',
    'Speech-to-text is not configured (missing GEMINI_API_KEY)',
    undefined,
    'কণ্ঠস্বর শনাক্তকরণ সেবা এখনো চালু হয়নি।',
  );
}

/**
 * Transcribes an audio buffer using Gemini's multimodal understanding.
 *
 * The prompt explicitly asks Gemini to:
 *   - Transcribe in the original language (Bangla or English).
 *   - Preserve farming vocabulary exactly (crop names, disease names, chemical
 *     names) rather than normalising to a "standard" spelling.
 *   - Return only the transcription, with no commentary.
 */
export async function transcribeAudio(
  audioBuffer: Buffer,
  mimeType: string,
  languageHint = 'bn',
): Promise<TranscribeResult> {
  const key = getGeminiKey();
  if (!key) throw sttUnavailable();

  const normalizedMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!SUPPORTED_AUDIO_MIME.has(normalizedMime)) {
    throw new AppError(
      415,
      'unsupported_audio_format',
      `Unsupported audio format: ${normalizedMime}`,
      undefined,
      `এই ফরম্যাটের অডিও সমর্থিত নয়: ${normalizedMime}`,
    );
  }

  if (audioBuffer.length > MAX_AUDIO_BYTES) {
    throw new AppError(
      413,
      'audio_too_large',
      `Audio file must be at most ${MAX_AUDIO_BYTES / 1024 / 1024} MB`,
      undefined,
      `অডিও ফাইলটি ২৫ মেগাবাইটের বেশি হওয়া উচিত নয়।`,
    );
  }

  const base64Audio = audioBuffer.toString('base64');
  const langLabel = languageHint === 'en' ? 'English' : 'Bangla (Bengali)';

  const prompt =
    `You are transcribing a voice message from a Bangladeshi farmer. ` +
    `The farmer may speak in a regional dialect (Chittagong, Sylhet, Barishal, Rangpur, Mymensingh). ` +
    `Transcribe the audio exactly as spoken in ${langLabel}. ` +
    `Do NOT translate. Do NOT summarise. Do NOT add any commentary. ` +
    `Preserve crop names (ধান, আলু, টমেটো, সরিষা, ভুট্টা, গম, পাট), ` +
    `disease names (ব্লাস্ট, টুংরো, ঢলে পড়া), ` +
    `and chemical names (ম্যানকোজেব, কার্বেন্ডাজিম) exactly. ` +
    `Output only the transcription text.`;

  const requestBody = {
    contents: [
      {
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: normalizedMime,
              data: base64Audio,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: 2048,
    },
  };

  const url = `${GEMINI_API_BASE}/models/${GEMINI_STT_MODEL}:generateContent?key=${encodeURIComponent(key)}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });
  } catch (error) {
    // A deadline, a DNS failure and a dropped socket are the same thing to the
    // caller: nothing was transcribed. Without this they reach the global
    // handler as a 500 with no Bangla message and no retryable code.
    const reason = error instanceof Error ? error.name : 'unknown';
    console.warn(`[STT] Gemini request failed (${reason})`);
    throw new AppError(
      502,
      'stt_error',
      'Audio transcription failed',
      undefined,
      'কণ্ঠস্বর শনাক্তকরণে সমস্যা হয়েছে।',
    );
  }

  if (!response.ok) {
    const detail = await response.text();
    console.warn(`[STT] Gemini transcription failed (${response.status}): ${detail.slice(0, 300)}`);
    throw new AppError(
      502,
      'stt_error',
      'Audio transcription failed',
      undefined,
      'কণ্ঠস্বর শনাক্তকরণে সমস্যা হয়েছে।',
    );
  }

  const payload = (await response.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
      finishReason?: string;
    }>;
  };

  const candidate = payload.candidates?.[0];

  // A truncated candidate still carries text. Returning it as success would hand
  // the farmer half a sentence and route it as a complete command.
  if (candidate?.finishReason === 'MAX_TOKENS') {
    throw new AppError(
      502,
      'stt_incomplete',
      'Audio transcription was truncated',
      undefined,
      'অডিওর কথা সম্পূর্ণ শনাক্ত করা যায়নি। আবার চেষ্টা করুন।',
    );
  }

  const transcript =
    candidate?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('')
      .trim() ?? '';

  if (!transcript) {
    throw new AppError(
      422,
      'stt_no_speech',
      'No speech detected in audio',
      undefined,
      'অডিওতে কোনো কথা শনাক্ত হয়নি।',
    );
  }

  return {
    transcript,
    language_hint: languageHint,
    model: GEMINI_STT_MODEL,
  };
}
