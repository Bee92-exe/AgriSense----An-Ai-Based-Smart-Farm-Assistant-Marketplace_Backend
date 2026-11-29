import type { VoiceGender } from '@prisma/client';
import { AppError } from './errors';

/**
 * Reads a voice value out of a request body.
 *
 * Case-insensitive so a client can send whatever spelling it stores, but the
 * value must be a real string. Coercing would be a mistake here: `String(['MALE'])`
 * is `'MALE'`, so a JSON array would be accepted as a valid choice and the
 * request would be answered in a voice nobody asked for.
 *
 * Shared by the profile update and the speech endpoint so the two cannot drift
 * into accepting different spellings of the same setting.
 */
export function parseVoiceGender(raw: unknown): VoiceGender {
  if (typeof raw !== 'string') throw invalidVoice();
  const value = raw.trim().toUpperCase();
  if (value === 'FEMALE' || value === 'MALE') return value;
  throw invalidVoice();
}

/** Same parse, but `undefined` / `null` / `''` mean "not specified". */
export function parseOptionalVoiceGender(raw: unknown): VoiceGender | null {
  if (raw === undefined || raw === null || raw === '') return null;
  return parseVoiceGender(raw);
}

function invalidVoice(): AppError {
  return new AppError(
    400,
    'validation_error',
    "voice must be 'FEMALE' or 'MALE'",
    undefined,
    'কণ্ঠস্বর হয় নারী বা পুরুষ হতে হবে।',
  );
}
