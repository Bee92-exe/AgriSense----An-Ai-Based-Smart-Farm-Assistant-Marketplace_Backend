import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { VoiceGender } from '../generated/prisma/client';
import { env } from '../config/env';
import { AppError } from '../lib/errors';

/**
 * Server-side speech synthesis with Gemini TTS and two-tier caching.
 *
 * Tier 1 — in-process LRU (Map, 40 entries): instant on the same process.
 * Tier 2 — disk cache (tts_cache/, SHA-256 keyed .wav files): survives restarts
 *           and doubles as an offline fallback when Gemini is unreachable.
 *
 * Why Gemini and not the phone's own voice: many Android phones in Bangladesh
 * ship with no Bangla voice at all, so `setLanguage('bn-BD')` silently falls
 * back to an English voice. Synthesising on the server gives every phone the
 * same Bangla voice.
 *
 * Why not Google Cloud Text-to-Speech or the `agrisense_tts/` Piper sidecar:
 * Cloud TTS needed a second key that only authorises TTS, and the sidecar ran
 * Griffin-Lim on a CPU at roughly 0.25 s per character (minutes for one
 * treatment) while being serialised behind a single lock. Both are replaced by
 * one Gemini call on the key this project already uses. The sidecar directory is
 * deliberately left in the repository so `git revert` is a complete rollback.
 *
 * Unary Gemini 3.8 TTS answers with a complete WAV (24 kHz mono 16-bit, RIFF
 * header). There is no MP3 output, which is why the payload is ~48 KB/s of
 * audio: a 500-character chunk is roughly 1.5 MB, so both cache tiers are sized
 * for that instead of for MP3s.
 */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
/// A full treatment answer (steps, organic and chemical options, precautions)
/// must fit in one request, or the app would need to stitch audio together.
const MAX_CHARS = 1800;
/// Gemini synthesises a whole paragraph in one go, but a long text in one call
/// is slower than the client's request deadline and produces a multi-megabyte
/// response. Chunks are synthesised one after another and stitched into a single
/// WAV, so the caller still receives exactly one clip.
const CHUNK_CHARS = 500;
/// In-process LRU cap. WAV payloads are ~10x an MP3 of the same speech, so 40
/// entries (~60 MB) replaces the old 200 MP3s (~40 MB) without growing the heap.
const MEM_CACHE_LIMIT = 40;
/// Disk cache directory relative to the project root (created on first use).
const DISK_CACHE_DIR = path.join(process.cwd(), 'tts_cache');
/// Maximum number of .wav files kept on disk (~1.5 MB each, so ~450 MB).
const DISK_CACHE_MAX_FILES = 300;
/// One chunk's budget. Gemini answers 500 characters in a few seconds; this only
/// exists so a stalled connection cannot outlive the request that started it.
const REQUEST_TIMEOUT_MS = 60_000;

/// Read aloud is the job Google recommends the lite model for: it answers
/// faster and cheaper than the full model for the same text. The full model is
/// the fallback when a project has no access to the lite one.
const PRIMARY_TTS_MODEL =
  (env.GEMINI_TTS_MODEL ?? '').trim() || 'gemini-3.8-flash-lite-tts';
const TTS_MODELS = [...new Set([PRIMARY_TTS_MODEL, 'gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'])];

/// Prebuilt voices, used only when the Voices API cannot be reached. Gemini
/// detects the language from the text, so one voice serves Bangla and English.
const FALLBACK_VOICES: Record<VoiceGender, string> = { FEMALE: 'Kore', MALE: 'Puck' };

interface VoiceChoice {
  name: string;
  /// The voice actually chosen. It differs from the request when the API has no
  /// voice of the requested gender, and the caller needs to know that.
  gender: VoiceGender;
}

interface CacheEntry {
  audio: string;
  mime: string;
  voice: string;
  /// The voice this clip was made in. Stored with the entry because a cache hit
  /// has to report the same thing as the synthesis that produced it — a male
  /// request served female audio from cache must say female.
  gender: VoiceGender;
}

/// Keyed by gender: the voice is resolved once per process, and a male request
/// must not be handed the female voice the first caller happened to resolve.
const voiceByGender = new Map<VoiceGender, VoiceChoice>();
const memCache = new Map<string, CacheEntry>();
/// True after the Voices API failed once, so every later request uses the
/// prebuilt pair instead of paying for a lookup that is known to fail.
let voiceLookupBroken = false;

/**
 * The keys synthesis may use, in order.
 *
 * `GEMINI_TTS_API_KEY` keeps voice generation off the quota that diagnosis and
 * the assistant spend, and the optional second key is there for a demo that
 * cannot afford to be stopped by one key's daily limit: a 429 or 403 moves on to
 * the next key instead of failing the request.
 */
function ttsKeys(): string[] {
  const keys: string[] = [];
  for (const candidate of [env.GEMINI_TTS_API_KEY, env.GEMINI_TTS_API_KEY_2]) {
    // Stripped like every other key in this codebase: a quoted value carries the
    // quotes into the header, and the request fails auth with a key that looks
    // configured.
    const key = (candidate ?? '').trim().replace(/^["']|["']$/g, '');
    if (key && !keys.includes(key)) keys.push(key);
  }

  // The shared Gemini key keeps a single-key deployment reading aloud, but it is
  // only reached when nothing dedicated is configured. Retrying it after the TTS
  // keys return 429 spends the quota reserved for diagnosis and assistant
  // answers, which is the whole reason the separate keys exist.
  if (keys.length === 0) {
    const shared = (env.GEMINI_API_KEY ?? '').trim().replace(/^["']|["']$/g, '');
    if (shared) keys.push(shared);
  }
  return keys;
}

function unavailable(detail?: string): AppError {
  if (detail) console.warn(`[TTS] ${detail}`);
  return new AppError(
    503,
    'tts_unavailable',
    'Text-to-speech is not configured',
    undefined,
    'কণ্ঠস্বর সেবা এখনো চালু হয়নি।',
  );
}

// ─── Disk cache helpers ───────────────────────────────────────────────────────

/// Bumped when the speech engine changes. It is part of the cache key together
/// with the resolved voice name, so a deployment that keeps its tts_cache/
/// directory does not serve clips made by the previous engine or speaker:
/// without this, every text already cached would keep playing the old voice
/// forever, because the key is otherwise language + text only.
/// v1 = TensorFlow bangla-tts, v2 = Piper bn_BD-google-medium, v3 = Gemini TTS.
const TTS_CACHE_VERSION = 'v3-gemini';

/**
 * The cache key must include the voice, not just the text.
 *
 * Two users asking for the same treatment in different voices would otherwise
 * collide on one key: whichever was synthesised first would be served to both,
 * forever, and the setting would look broken in a way that is very hard to
 * reproduce — it would depend on who spoke first after a cache flush.
 */
function ttsHash(languageCode: string, voice: string, text: string, gender: VoiceGender): string {
  return crypto
    .createHash('sha256')
    // The model is in the hash: changing `GEMINI_TTS_MODEL` used to keep serving
    // clips synthesised by the old one until the cache happened to evict them.
    .update(`${TTS_CACHE_VERSION}\0${PRIMARY_TTS_MODEL}\0${voice}\0${languageCode}\0${gender}\0${text}`)
    .digest('hex');
}

/**
 * A cached clip for this key, from memory then disk, or null.
 *
 * Shared by both lookups in `synthesizeSpeech`: the one made with the configured
 * voice before the voice is resolved, and the one made afterwards.
 */
function readCache(hash: string, language: string): SynthesizedSpeech | null {
  const memHit = memCache.get(hash);
  if (memHit) {
    return {
      audio_base64: memHit.audio,
      mime_type: memHit.mime,
      voice: memHit.voice,
      language,
      voice_gender: memHit.gender,
      cached: true,
      cache_tier: 'memory',
    };
  }

  const diskHit = readDiskCache(hash);
  if (diskHit) {
    remember(hash, diskHit);
    return {
      audio_base64: diskHit.audio,
      mime_type: diskHit.mime,
      voice: diskHit.voice,
      language,
      voice_gender: diskHit.gender,
      cached: true,
      cache_tier: 'disk',
    };
  }

  return null;
}

function ensureCacheDir(): void {
  try {
    if (!fs.existsSync(DISK_CACHE_DIR)) fs.mkdirSync(DISK_CACHE_DIR, { recursive: true });
  } catch {
    // Non-fatal: disk cache degrades to in-process only.
  }
}

function readDiskCache(hash: string): CacheEntry | null {
  const audioPath = path.join(DISK_CACHE_DIR, `${hash}.wav`);
  const metaPath = path.join(DISK_CACHE_DIR, `${hash}.json`);
  try {
    const audio = fs.readFileSync(audioPath).toString('base64');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      mime: string;
      voice: string;
      gender?: VoiceGender;
    };
    // An entry that does not record its voice is a miss, not a guess: serving it
    // would report a gender the audio may not have.
    if (!meta.gender) return null;
    return { audio, mime: meta.mime, voice: meta.voice, gender: meta.gender };
  } catch {
    return null;
  }
}

function writeDiskCache(hash: string, entry: CacheEntry): void {
  ensureCacheDir();
  const audioPath = path.join(DISK_CACHE_DIR, `${hash}.wav`);
  const metaPath = path.join(DISK_CACHE_DIR, `${hash}.json`);
  try {
    fs.writeFileSync(audioPath, Buffer.from(entry.audio, 'base64'));
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ mime: entry.mime, voice: entry.voice, gender: entry.gender }),
    );
    evictDiskCacheIfNeeded();
  } catch (err) {
    console.warn('[TTS] disk cache write failed:', err instanceof Error ? err.message : err);
  }
}

/** Evicts oldest files when the disk cache exceeds DISK_CACHE_MAX_FILES .wavs. */
let evictionInFlight = false;

function evictDiskCacheIfNeeded(): void {
  // The scan is one stat per cached file. Running it inline blocked the event
  // loop for every synthesis, so it is fire-and-forget and single-flight.
  if (evictionInFlight) return;
  evictionInFlight = true;
  void evictDiskCache()
    .catch(() => {
      /* non-fatal */
    })
    .finally(() => {
      evictionInFlight = false;
    });
}

async function evictDiskCache(): Promise<void> {
  const names = (await fs.promises.readdir(DISK_CACHE_DIR)).filter((f) => f.endsWith('.wav'));
  if (names.length <= DISK_CACHE_MAX_FILES) return;

  const stats = await Promise.all(
    names.map(async (name) => {
      try {
        const s = await fs.promises.stat(path.join(DISK_CACHE_DIR, name));
        return { name, mtime: s.mtimeMs };
      } catch {
        return null;
      }
    }),
  );
  const files = stats.filter((entry): entry is { name: string; mtime: number } => entry !== null);
  if (files.length <= DISK_CACHE_MAX_FILES) return;

  files.sort((a, b) => a.mtime - b.mtime);
  for (const { name } of files.slice(0, files.length - DISK_CACHE_MAX_FILES)) {
    const base = name.replace(/\.wav$/, '');
    await fs.promises.unlink(path.join(DISK_CACHE_DIR, `${base}.wav`)).catch(() => {});
    await fs.promises.unlink(path.join(DISK_CACHE_DIR, `${base}.json`)).catch(() => {});
  }
}

// ─── Voice selection ──────────────────────────────────────────────────────────

/**
 * Asks the Voices API which prebuilt voices present as the requested gender,
 * instead of hard-coding a name whose gender nobody documented: the 30 prebuilt
 * voices are listed by character ("Firm", "Bright"), not by gender, so a guess
 * here is a guess the app then repeats to the user as `voice_gender`.
 *
 * A failure is not fatal — the prebuilt pair above always synthesises speech in
 * the right language. A voice lookup that throws would turn a working feature
 * into a 503.
 */
async function pickVoice(gender: VoiceGender): Promise<VoiceChoice> {
  const cached = voiceByGender.get(gender);
  if (cached) return cached;
  if (voiceLookupBroken) return { name: FALLBACK_VOICES[gender], gender };

  const key = ttsKeys()[0];
  if (!key) throw unavailable('no Gemini key configured');

  const wanted = gender === 'MALE' ? 'male' : 'female';
  try {
    const response = await fetch(
      `${GEMINI_BASE}/voices?gender=${wanted}&type=prebuilt&page_size=5`,
      { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    if (!response.ok) {
      const detail = await response.text();
      console.warn(`[TTS] voice lookup failed (${response.status}): ${detail.slice(0, 200)}`);
      voiceLookupBroken = true;
      return { name: FALLBACK_VOICES[gender], gender };
    }
    const payload = (await response.json()) as {
      voices?: Array<{ id?: string; name?: string; gender?: string }>;
    };
    const found = payload.voices?.find((voice) => (voice.id ?? voice.name ?? '').trim() !== '');
    if (!found) {
      voiceLookupBroken = true;
      return { name: FALLBACK_VOICES[gender], gender };
    }
    // `id` is the value speechConfig accepts; `name` is the resource path
    // ("voices/Kore") on some builds, so the prefix is stripped as well.
    const name = (found.id ?? found.name ?? '').trim().replace(/^voices\//, '');
    const choice: VoiceChoice = { name: name || FALLBACK_VOICES[gender], gender };
    voiceByGender.set(gender, choice);
    return choice;
  } catch (error) {
    const reason = error instanceof Error ? error.name : 'unknown';
    console.warn(`[TTS] voice lookup unavailable (${reason}), using ${FALLBACK_VOICES[gender]}`);
    voiceLookupBroken = true;
    return { name: FALLBACK_VOICES[gender], gender };
  }
}

// ─── Text preparation ─────────────────────────────────────────────────────────

/**
 * The transcript Gemini speaks is read verbatim: it does not strip markdown, so
 * an answer that left the server as "**ধানের ব্লাস্ট**" was read aloud with the
 * asterisks. Emoji and URLs are noise in speech, and the model says them.
 *
 * Deliberately conservative: only markup that would be *spoken* is removed.
 * Bengali digits, "।" and normal punctuation stay, because they are how the
 * text sounds right.
 */
export function speechText(raw: string): string {
  let text = raw;
  text = text.replace(/```[\s\S]*?```/g, ' '); // fenced code blocks
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' '); // images
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'); // links keep their label
  // Only something that looks like a tag. `<[^>]+>` also swallowed a comparison
  // — "pH < 6 > 25" lost its operator and both numbers' relation — and a
  // treatment answer is exactly where those appear.
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, ' '); // inline HTML
  text = text.replace(/https?:\/\/\S+/g, ' ');
  text = text.replace(/[*_`~#>|]+/g, ' ');
  text = text.replace(/^[\s]*[-•]\s+/gm, ' '); // list bullets
  text = text.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

/** Splits on sentence terminators (Bangla "।" included), never mid-sentence. */
const DIGIT = /\p{Nd}/u;

function sentences(text: string): string[] {
  const out: string[] = [];
  let current = '';
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i];
    current += char;

    // A period between two digits is a decimal separator, not the end of a
    // sentence: "২.৫ মণ" split here reached the reader as "২. ৫", which is a
    // different dose. `\p{Nd}` covers Bengali digits, which `\d` does not.
    if (char === '.' && DIGIT.test(chars[i - 1] ?? '') && DIGIT.test(chars[i + 1] ?? '')) {
      continue;
    }

    if (char === '।' || char === '.' || char === '!' || char === '?' || char === '\n') {
      out.push(current);
      current = '';
    }
  }
  if (current.trim()) out.push(current);
  return out;
}

/** A single sentence longer than a chunk is broken on spaces, then hard-cut. */
function hardSplit(sentence: string): string[] {
  const pieces: string[] = [];
  let buffer = '';
  for (const word of sentence.split(' ')) {
    if (word.length > CHUNK_CHARS) {
      if (buffer) {
        pieces.push(buffer);
        buffer = '';
      }
      for (let i = 0; i < word.length; i += CHUNK_CHARS) {
        pieces.push(word.slice(i, i + CHUNK_CHARS));
      }
      continue;
    }
    if (!buffer) buffer = word;
    else if (buffer.length + 1 + word.length <= CHUNK_CHARS) buffer = `${buffer} ${word}`;
    else {
      pieces.push(buffer);
      buffer = word;
    }
  }
  if (buffer) pieces.push(buffer);
  return pieces;
}

/** Groups sentences into <= CHUNK_CHARS pieces. */
export function chunkText(text: string): string[] {
  const chunks: string[] = [];
  let buffer = '';
  for (const raw of sentences(text)) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (sentence.length > CHUNK_CHARS) {
      if (buffer) {
        chunks.push(buffer);
        buffer = '';
      }
      chunks.push(...hardSplit(sentence));
      continue;
    }
    if (!buffer) buffer = sentence;
    else if (buffer.length + 1 + sentence.length <= CHUNK_CHARS) buffer = `${buffer} ${sentence}`;
    else {
      chunks.push(buffer);
      buffer = sentence;
    }
  }
  if (buffer) chunks.push(buffer);
  return chunks.length > 0 ? chunks : [text];
}

// ─── WAV handling ─────────────────────────────────────────────────────────────

interface Pcm {
  sampleRate: number;
  channels: number;
  bits: number;
  data: Buffer;
}

/**
 * Reads the PCM payload out of a RIFF/WAVE buffer.
 *
 * The header cannot be assumed to be exactly 44 bytes: RIFF allows extra chunks
 * (LIST/INFO) between "fmt " and "data", so the chunks are walked. A buffer that
 * is not RIFF at all is treated as headerless PCM, which is what a request for
 * AUDIO_L16 would produce.
 */
function asPcm(buffer: Buffer): Pcm {
  const fallback: Pcm = { sampleRate: 24000, channels: 1, bits: 16, data: buffer };
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF') return fallback;

  let format: Pcm = { sampleRate: 24000, channels: 1, bits: 16, data: Buffer.alloc(0) };
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === 'fmt ' && size >= 16) {
      format = {
        ...format,
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        bits: buffer.readUInt16LE(start + 14),
      };
    } else if (id === 'data') {
      // A streaming writer may leave 0xFFFFFFFF here; the real length is
      // whatever actually arrived.
      const declared = size === 0xffffffff ? buffer.length - start : size;
      const available = Math.min(declared, buffer.length - start);
      return { ...format, data: buffer.subarray(start, start + available) };
    }
    offset = start + size + (size % 2);
  }
  return { ...format, data: Buffer.alloc(0) };
}

/** Wraps PCM pieces in one 44-byte RIFF header. */
function buildWav(clips: Pcm[]): Buffer {
  const first = clips[0]!;
  // One header describes every clip, so they have to agree with it. A chunk that
  // came back at another rate or width would play at the wrong speed for its
  // whole length, which sounds like a fault in the phone rather than in the clip.
  const mismatched = clips.some(
    (clip) =>
      clip.sampleRate !== first.sampleRate ||
      clip.channels !== first.channels ||
      clip.bits !== first.bits,
  );
  if (mismatched) {
    throw unavailable('Gemini returned clips in different audio formats');
  }

  const data = Buffer.concat(clips.map((clip) => clip.data));
  const blockAlign = first.channels * (first.bits / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(first.channels, 22);
  header.writeUInt32LE(first.sampleRate, 24);
  header.writeUInt32LE(first.sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(first.bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// ─── Gemini synthesis ─────────────────────────────────────────────────────────

type Attempt =
  | { ok: true; audio: Buffer; mime: string }
  | { ok: false; status: number; detail: string };

/**
 * One generateContent call. Returns the failure instead of throwing so the caller
 * can decide between the next model and the next key: a 404 means this project
 * has no access to that model, a 429 means this key is out of quota, and neither
 * is a reason to give up on the text.
 */
async function attemptSynthesis(
  text: string,
  voice: string,
  model: string,
  key: string,
): Promise<Attempt> {
  let response: Response;
  try {
    response = await fetch(
      `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            // No languageCode: there is no such instruction for these models.
            // They detect the language from the text, and the only valid voice
            // instruction here is the prebuilt voice name.
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        }),
      },
    );
  } catch (error) {
    const reason = error instanceof Error ? error.name : 'unknown';
    return { ok: false, status: 0, detail: `fetch failed (${reason})` };
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    return { ok: false, status: response.status, detail: detail.slice(0, 300) };
  }

  // A 200 whose body is cut short throws here; without this it escaped as an
  // unhandled parse error instead of a failed attempt the caller can move past.
  const payload = (await response.json().catch(() => null)) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          inlineData?: { mimeType?: string; data?: string };
          inline_data?: { mime_type?: string; data?: string };
        }>;
      };
    }>;
  };
  // Read as a failed attempt, not thrown: a malformed body on a 200 is this
  // model's problem, and the caller still has models and keys to try.
  if (!payload) {
    return { ok: false, status: response.status, detail: 'unreadable response body' };
  }

  // A shape that is present but wrong (`"parts": {}`) is not an empty list, and
  // iterating it throws. Anything that is not an array is treated as no parts.
  const rawParts = payload.candidates?.[0]?.content?.parts;
  const parts = Array.isArray(rawParts) ? rawParts : [];
  for (const part of parts) {
    const inline = part.inlineData ?? part.inline_data;
    if (inline?.data) {
      return {
        ok: true,
        audio: Buffer.from(inline.data, 'base64'),
        // REST answers with camelCase; some responses and SDK mirrors use
        // snake_case. Either way the bytes are a complete WAV.
        mime:
          (inline as { mimeType?: string }).mimeType ??
          (inline as { mime_type?: string }).mime_type ??
          'audio/wav',
      };
    }
  }
  return { ok: false, status: 422, detail: 'no audio in response' };
}

/**
 * Synthesises one chunk, walking the key list and the model list.
 *
 * A key that reports quota or permission trouble (429/403) is skipped in favour
 * of the next key; anything else is about this model or this request and moves
 * on to the next model on the same key.
 */
async function synthesizeChunk(text: string, voice: string): Promise<Buffer> {
  const keys = ttsKeys();
  if (keys.length === 0) throw unavailable('no Gemini key configured');

  let last = 'no attempt was made';
  for (const key of keys) {
    let keyExhausted = false;
    let quotaHit = false;
    for (const model of TTS_MODELS) {
      const attempt = await attemptSynthesis(text, voice, model, key);
      if (attempt.ok) return attempt.audio;
      last = `${model} -> ${attempt.status} ${attempt.detail}`;

      // A rejected key is done for every model. A rate-limited model is not: the
      // limits are per model, so the next one may still have room.
      if (attempt.status === 403) {
        keyExhausted = true;
        break;
      }
      if (attempt.status === 429) {
        quotaHit = true;
        continue;
      }
      // Anything else — an empty reply included — is about this model and this
      // text, so the next model gets a turn. Throwing here skipped the rest of
      // the list and answered 422, which the app does not treat as "fall back to
      // the device voice".
    }
    if (quotaHit) keyExhausted = true;
    if (!keyExhausted) break;
    console.warn('[TTS] key out of quota, trying the next one');
  }

  throw unavailable(last);
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface SynthesizedSpeech {
  audio_base64: string;
  mime_type: string;
  voice: string;
  language: string;
  /** The voice actually used, after any fallback. Echoed so the app can show it. */
  voice_gender: VoiceGender;
  /** true when the audio was served from either memory or disk cache. */
  cached: boolean;
  /** 'memory' | 'disk' | 'api' — which tier served this response. */
  cache_tier: 'memory' | 'disk' | 'api';
}

function remember(hash: string, entry: CacheEntry): void {
  memCache.set(hash, entry);
  if (memCache.size > MEM_CACHE_LIMIT) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
  }
}

export async function synthesizeSpeech(
  text: string,
  languageCode = 'bn-BD',
  voiceGender: VoiceGender = 'FEMALE',
): Promise<SynthesizedSpeech> {
  // Capped before `speechText` runs. That pass scans the string repeatedly to
  // strip markup, so a body far over the limit held the event loop before the
  // check that rejects it. The slack allows for the markup a real answer carries.
  if (text.length > MAX_CHARS * 4) {
    throw new AppError(
      400,
      'validation_error',
      `Text must be at most ${MAX_CHARS} characters`,
      undefined,
      `লেখাটি ${MAX_CHARS} অক্ষরের মধ্যে রাখুন।`,
    );
  }

  const clean = speechText(text);
  if (!clean) {
    throw new AppError(400, 'validation_error', 'Text is required', undefined, 'পড়ার জন্য লেখা দিন।');
  }
  if (clean.length > MAX_CHARS) {
    throw new AppError(
      400,
      'validation_error',
      `Text must be at most ${MAX_CHARS} characters`,
      undefined,
      `লেখাটি ${MAX_CHARS} অক্ষরের মধ্যে রাখুন।`,
    );
  }

  const language = languageCode.startsWith('en') ? 'en-US' : 'bn-BD';

  // The voice is part of the key, so the cache cannot answer a male request
  // with the female clip that happened to be synthesised first.
  let voice: VoiceChoice;
  try {
    voice = await pickVoice(voiceGender);
  } catch (error) {
    // The lookup needs a key and a network call, so after a restart with no
    // connection it throws. A clip already on disk, synthesised with the
    // configured voice while the lookup was unavailable, can still be replayed.
    //
    // Only on failure: consulting this first would hand a farmer the fallback
    // voice for text that had been read aloud in the voice they selected.
    const preset = { name: FALLBACK_VOICES[voiceGender], gender: voiceGender };
    const offlineHit = readCache(ttsHash(language, preset.name, clean, preset.gender), language);
    if (offlineHit) return offlineHit;
    throw error;
  }

  const hash = ttsHash(language, voice.name, clean, voice.gender);

  const hit = readCache(hash, language);
  if (hit) return hit;

  // Tier 3: Gemini. Every chunk is synthesised in order and stitched into one
  // WAV, so the response stays a single clip for a full treatment answer.
  const pieces: Pcm[] = [];
  for (const chunk of chunkText(clean)) {
    pieces.push(asPcm(await synthesizeChunk(chunk, voice.name)));
  }
  // Any silent chunk, not just all of them: a clip missing its second half was
  // cached and served as a complete answer.
  if (pieces.some((piece) => piece.data.length === 0)) {
    throw unavailable('Gemini returned audio with no samples');
  }

  const entry: CacheEntry = {
    audio: buildWav(pieces).toString('base64'),
    mime: 'audio/wav',
    voice: voice.name,
    gender: voice.gender,
  };

  remember(hash, entry);
  writeDiskCache(hash, entry);

  return {
    audio_base64: entry.audio,
    mime_type: entry.mime,
    voice: entry.voice,
    language,
    voice_gender: entry.gender,
    cached: false,
    cache_tier: 'api',
  };
}
