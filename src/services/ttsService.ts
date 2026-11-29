import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { env } from '../config/env';
import { AppError } from '../lib/errors';

/**
 * Server-side speech synthesis with two-tier caching.
 *
 * Tier 1 — in-process LRU (Map, 200 entries): instant on the same server process.
 * Tier 2 — disk cache (tts_cache/ directory, SHA-256 keyed .mp3 files): survives
 *           restarts; shared across worker threads; doubles as an offline fallback
 *           when the Google Cloud TTS API is temporarily unreachable.
 *
 * Upgrade path: replace `readDiskCache` / `writeDiskCache` with Supabase Storage
 * calls (bucket: "tts-cache", key: `${hash}.mp3`) to share the cache across
 * horizontally-scaled instances and avoid any local disk dependency.
 *
 * Device TTS is not enough for this app: many Android phones in Bangladesh ship
 * with no Bangla voice, so `setLanguage('bn-BD')` silently falls back to an
 * English voice. Synthesising on the server gives every phone the same Bangla
 * female voice.
 *
 * Google Cloud Text-to-Speech needs its own API key — the Gemini key from AI
 * Studio does not authorise this API. Without a key the endpoint returns 503 and
 * the app keeps using the device voice.
 */

const TTS_BASE = 'https://texttospeech.googleapis.com/v1';
/// A full treatment answer (steps, organic and chemical options, precautions)
/// must fit in one request, or the app would need to stitch audio together.
const MAX_CHARS = 1800;
/// In-process LRU cap; this is a hot path so keep it small and fast.
const MEM_CACHE_LIMIT = 200;
/// Disk cache directory relative to the project root (created on first use).
const DISK_CACHE_DIR = path.join(process.cwd(), 'tts_cache');
/// Maximum number of .mp3 files to keep on disk (oldest by mtime are evicted).
const DISK_CACHE_MAX_FILES = 2000;

interface VoiceChoice {
  name: string;
  languageCode: string;
}

interface CacheEntry {
  audio: string;
  mime: string;
  voice: string;
}

const voiceByLanguage = new Map<string, VoiceChoice | null>();
const memCache = new Map<string, CacheEntry>();

function apiKey(): string {
  return (env.GOOGLE_TTS_API_KEY ?? '').trim();
}

function unavailable(): AppError {
  return new AppError(
    503,
    'tts_unavailable',
    'Text-to-speech is not configured',
    undefined,
    'কণ্ঠস্বর সেবা এখনো চালু হয়নি।',
  );
}

// ─── Disk cache helpers ───────────────────────────────────────────────────────

function ttsHash(languageCode: string, text: string): string {
  return crypto.createHash('sha256').update(`${languageCode}\0${text}`).digest('hex');
}

function ensureCacheDir(): void {
  try {
    if (!fs.existsSync(DISK_CACHE_DIR)) fs.mkdirSync(DISK_CACHE_DIR, { recursive: true });
  } catch {
    // Non-fatal: disk cache degrades to in-process only.
  }
}

function readDiskCache(hash: string): CacheEntry | null {
  const mp3Path = path.join(DISK_CACHE_DIR, `${hash}.mp3`);
  const metaPath = path.join(DISK_CACHE_DIR, `${hash}.json`);
  try {
    const audio = fs.readFileSync(mp3Path).toString('base64');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { mime: string; voice: string };
    return { audio, mime: meta.mime, voice: meta.voice };
  } catch {
    return null;
  }
}

function writeDiskCache(hash: string, entry: CacheEntry): void {
  ensureCacheDir();
  const mp3Path = path.join(DISK_CACHE_DIR, `${hash}.mp3`);
  const metaPath = path.join(DISK_CACHE_DIR, `${hash}.json`);
  try {
    fs.writeFileSync(mp3Path, Buffer.from(entry.audio, 'base64'));
    fs.writeFileSync(metaPath, JSON.stringify({ mime: entry.mime, voice: entry.voice }));
    evictDiskCacheIfNeeded();
  } catch (err) {
    console.warn('[TTS] disk cache write failed:', err instanceof Error ? err.message : err);
  }
}

/** Evicts oldest files when the disk cache exceeds DISK_CACHE_MAX_FILES .mp3s. */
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
  const names = (await fs.promises.readdir(DISK_CACHE_DIR)).filter((f) => f.endsWith('.mp3'));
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
    const base = name.replace(/\.mp3$/, '');
    await fs.promises.unlink(path.join(DISK_CACHE_DIR, `${base}.mp3`)).catch(() => {});
    await fs.promises.unlink(path.join(DISK_CACHE_DIR, `${base}.json`)).catch(() => {});
  }
}

// ─── Voice selection ──────────────────────────────────────────────────────────

/**
 * Asks the API which voices exist instead of hard-coding a name, so a renamed or
 * retired voice surfaces as a clear error rather than a silent English fallback.
 */
async function pickVoice(languageCode: string, key: string): Promise<VoiceChoice> {
  const cached = voiceByLanguage.get(languageCode);
  if (cached) return cached;

  const response = await fetch(
    `${TTS_BASE}/voices?languageCode=${encodeURIComponent(languageCode)}&key=${encodeURIComponent(key)}`,
  );
  if (!response.ok) {
    const detail = await response.text();
    console.warn(`[TTS] voice lookup failed (${response.status}): ${detail.slice(0, 200)}`);
    throw unavailable();
  }

  const payload = (await response.json()) as {
    voices?: Array<{ name?: string; languageCodes?: string[]; ssmlGender?: string }>;
  };
  const voices = payload.voices ?? [];
  if (voices.length === 0) {
    console.warn(`[TTS] no voices for ${languageCode}`);
    throw unavailable();
  }

  // Female first: the Bangla voice this app promises is female.
  const chosen = voices.find((voice) => voice.ssmlGender === 'FEMALE') ?? voices[0]!;
  const choice: VoiceChoice = {
    name: chosen.name ?? '',
    languageCode: chosen.languageCodes?.[0] ?? languageCode,
  };
  voiceByLanguage.set(languageCode, choice);
  return choice;
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface SynthesizedSpeech {
  audio_base64: string;
  mime_type: string;
  voice: string;
  language: string;
  /** true when the audio was served from either memory or disk cache. */
  cached: boolean;
  /** 'memory' | 'disk' | 'api' — which tier served this response. */
  cache_tier: 'memory' | 'disk' | 'api';
}

export async function synthesizeSpeech(
  text: string,
  languageCode = 'bn-BD',
): Promise<SynthesizedSpeech> {
  const key = apiKey();
  if (!key) throw unavailable();

  const clean = text.trim();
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
  const hash = ttsHash(language, clean);

  // Tier 1: in-process memory cache
  const memHit = memCache.get(hash);
  if (memHit) {
    return {
      audio_base64: memHit.audio,
      mime_type: memHit.mime,
      voice: memHit.voice,
      language,
      cached: true,
      cache_tier: 'memory',
    };
  }

  // Tier 2: disk cache
  const diskHit = readDiskCache(hash);
  if (diskHit) {
    // Promote to memory cache
    memCache.set(hash, diskHit);
    if (memCache.size > MEM_CACHE_LIMIT) {
      const oldest = memCache.keys().next().value;
      if (oldest !== undefined) memCache.delete(oldest);
    }
    return {
      audio_base64: diskHit.audio,
      mime_type: diskHit.mime,
      voice: diskHit.voice,
      language,
      cached: true,
      cache_tier: 'disk',
    };
  }

  // Tier 3: Google Cloud TTS API
  const voice = await pickVoice(language, key);
  const response = await fetch(`${TTS_BASE}/text:synthesize?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: { text: clean },
      voice: { languageCode: voice.languageCode, name: voice.name },
      audioConfig: { audioEncoding: 'MP3', speakingRate: 0.95, pitch: 0 },
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    console.warn(`[TTS] synthesis failed (${response.status}): ${detail.slice(0, 200)}`);
    throw unavailable();
  }

  const payload = (await response.json()) as { audioContent?: string };
  if (!payload.audioContent) {
    console.warn('[TTS] response had no audioContent');
    throw unavailable();
  }

  const entry: CacheEntry = { audio: payload.audioContent, mime: 'audio/mpeg', voice: voice.name };

  // Write to both caches (non-blocking best-effort for disk)
  memCache.set(hash, entry);
  if (memCache.size > MEM_CACHE_LIMIT) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
  }
  writeDiskCache(hash, entry);

  return {
    audio_base64: entry.audio,
    mime_type: entry.mime,
    voice: entry.voice,
    language,
    cached: false,
    cache_tier: 'api',
  };
}
