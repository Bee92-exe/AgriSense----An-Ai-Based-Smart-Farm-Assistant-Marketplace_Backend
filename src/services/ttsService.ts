import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { VoiceGender } from '@prisma/client';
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
/// The local sidecar runs Griffin-Lim on a CPU at roughly 0.25 s per character,
/// so a full 1800-character treatment needs minutes. Timing out here is not a
/// slow answer: it is the app falling back to a voice that cannot read Bangla at
/// all, so the budget covers the worst case the endpoint accepts.
const LOCAL_TIMEOUT_MS = 600_000;
/// Google answers a short synthesis in well under a second; this only exists so
/// a stalled connection cannot outlive the request that started it.
const GOOGLE_TIMEOUT_MS = 30_000;

interface VoiceChoice {
  name: string;
  languageCode: string;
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

/// Keyed by `${languageCode}:${gender}`. Keying on language alone would hand a
/// male preference the female voice the first caller happened to resolve.
const voiceByLanguage = new Map<string, VoiceChoice | null>();
const memCache = new Map<string, CacheEntry>();
/// True while one sidecar synthesis is running; see synthesizeWithSidecar.
let sidecarBusy = false;

function apiKey(): string {
  return (env.GOOGLE_TTS_API_KEY ?? '').trim();
}

/// An empty value disables the sidecar, which is how a deployment without the
/// Python service (or without its weights) skips it entirely.
function sidecarUrl(): string {
  return (env.BANGLA_TTS_URL ?? '').trim().replace(/\/+$/, '');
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

/// Bumped when the speech engine changes. It is part of the cache key together
/// with TTS_VOICE_TAG, so a deployment that keeps its tts_cache/ directory does
/// not serve clips made by the previous engine or a different speaker: without
/// this, every text already cached would keep playing the old voice forever,
/// because the key is otherwise language + text only.
/// v1 = TensorFlow bangla-tts, v2 = Piper bn_BD-google-medium.
const TTS_CACHE_VERSION = 'v2-piper';

/**
 * The cache key must include the voice, not just the text.
 *
 * Two users asking for the same treatment in different voices would otherwise
 * collide on one key: whichever was synthesised first would be served to both,
 * forever, and the setting would look broken in a way that is very hard to
 * reproduce — it would depend on who spoke first after a cache flush.
 */
function ttsHash(languageCode: string, text: string, gender: VoiceGender): string {
  return crypto
    .createHash('sha256')
    .update(`${TTS_CACHE_VERSION}\0${env.TTS_VOICE_TAG}\0${languageCode}\0${gender}\0${text}`)
    .digest('hex');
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
  const mp3Path = path.join(DISK_CACHE_DIR, `${hash}.mp3`);
  const metaPath = path.join(DISK_CACHE_DIR, `${hash}.json`);
  try {
    fs.writeFileSync(mp3Path, Buffer.from(entry.audio, 'base64'));
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ mime: entry.mime, voice: entry.voice, gender: entry.gender }),
    );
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
 *
 * The requested gender is honoured when the API offers one; if it does not, the
 * female voice is used rather than failing. A male preference answered in a
 * female voice is a disappointment; a 503 is a broken app.
 */
async function pickVoice(
  languageCode: string,
  key: string,
  gender: VoiceGender,
): Promise<VoiceChoice> {
  const cacheKey = `${languageCode}:${gender}`;
  const cached = voiceByLanguage.get(cacheKey);
  if (cached) return cached;

  const response = await fetch(
    `${TTS_BASE}/voices?languageCode=${encodeURIComponent(languageCode)}&key=${encodeURIComponent(key)}`,
    { signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) },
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

  // Female stays the fallback: it is the voice this app has always promised, so
  // an unlabelled voice is safer presented as female than as male.
  const chosen =
    voices.find((voice) => voice.ssmlGender === gender) ??
    voices.find((voice) => voice.ssmlGender === 'FEMALE') ??
    voices[0]!;
  const resolved: VoiceGender = chosen.ssmlGender === 'MALE' ? 'MALE' : 'FEMALE';
  const choice: VoiceChoice = {
    name: chosen.name ?? '',
    languageCode: chosen.languageCodes?.[0] ?? languageCode,
    gender: resolved,
  };
  voiceByLanguage.set(cacheKey, choice);
  return choice;
}

// ─── Local sidecar ────────────────────────────────────────────────────────────

/**
 * Asks the local bangla-tts service for speech. Returns null instead of throwing
 * so a missing or unhealthy sidecar degrades to Google rather than failing the
 * request. Bangla only: the sidecar has no English model.
 */
async function synthesizeWithSidecar(
  text: string,
  language: string,
  gender: VoiceGender,
): Promise<CacheEntry | null> {
  const base = sidecarUrl();
  if (!base || language !== 'bn-BD') return null;

  // The sidecar serialises inference behind a single lock, so a second request
  // would spend its entire budget waiting and then time out — holding a socket
  // and a client for ten minutes to return nothing. Let it fall through to the
  // cloud voice instead of queueing behind the first.
  if (sidecarBusy) {
    console.info('[TTS] sidecar busy, using the cloud voice for this request');
    return null;
  }
  sidecarBusy = true;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOCAL_TIMEOUT_MS);
  try {
    const response = await fetch(`${base}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The gender travels, not a speaker ID: the sidecar is the only thing that
      // knows this model's speaker layout, so swapping the voice model stays a
      // sidecar change instead of a backend one.
      body: JSON.stringify({ text, gender }),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`[TTS] sidecar returned ${response.status}`);
      return null;
    }
    const payload = (await response.json()) as {
      audio_base64?: string;
      mime_type?: string;
      voice?: string;
      gender?: string;
      elapsed_seconds?: number;
    };
    if (!payload.audio_base64) {
      console.warn('[TTS] sidecar response had no audio');
      return null;
    }
    console.info(
      `[TTS] sidecar synthesised ${text.length} chars in ${payload.elapsed_seconds ?? '?'}s`,
    );
    // The sidecar echoes the voice it used. When it says nothing, assume FEMALE
    // rather than the requested gender: a sidecar older than the gender support
    // ignores the field and always renders speaker 15. Assuming the request
    // would label female audio as male, and then cache that label.
    const reported = typeof payload.gender === 'string' ? payload.gender.trim().toUpperCase() : '';
    const served: VoiceGender = reported === 'MALE' ? 'MALE' : 'FEMALE';
    return {
      audio: payload.audio_base64,
      mime: payload.mime_type ?? 'audio/wav',
      voice: payload.voice ?? 'bangla-tts',
      gender: served,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.name : 'unknown';
    console.warn(`[TTS] sidecar unavailable (${reason})`);
    return null;
  } finally {
    sidecarBusy = false;
    clearTimeout(timer);
  }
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
  /** 'memory' | 'disk' | 'sidecar' | 'api' — which tier served this response. */
  cache_tier: 'memory' | 'disk' | 'sidecar' | 'api';
}

export async function synthesizeSpeech(
  text: string,
  languageCode = 'bn-BD',
  voiceGender: VoiceGender = 'FEMALE',
): Promise<SynthesizedSpeech> {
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
  const hash = ttsHash(language, clean, voiceGender);

  // Tier 1: in-process memory cache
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
      voice_gender: diskHit.gender,
      cached: true,
      cache_tier: 'disk',
    };
  }

  // Tier 3a: local sidecar. No API key needed, so it also covers deployments
  // that cannot use Google at all.
  const local = await synthesizeWithSidecar(clean, language, voiceGender);
  if (local) {
    memCache.set(hash, local);
    if (memCache.size > MEM_CACHE_LIMIT) {
      const oldest = memCache.keys().next().value;
      if (oldest !== undefined) memCache.delete(oldest);
    }
    writeDiskCache(hash, local);
    return {
      audio_base64: local.audio,
      mime_type: local.mime,
      voice: local.voice,
      language,
      voice_gender: local.gender,
      cached: false,
      cache_tier: 'sidecar',
    };
  }

  // Tier 3b: Google Cloud TTS API
  const key = apiKey();
  if (!key) throw unavailable();
  const voice = await pickVoice(language, key, voiceGender);
  const response = await fetch(`${TTS_BASE}/text:synthesize?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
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

  const entry: CacheEntry = {
    audio: payload.audioContent,
    mime: 'audio/mpeg',
    voice: voice.name,
    gender: voice.gender,
  };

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
    voice_gender: entry.gender,
    cached: false,
    cache_tier: 'api',
  };
}
