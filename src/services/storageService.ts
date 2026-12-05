import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { env } from '../config/env';
import { AppError } from '../lib/errors';

export interface UploadResult {
  /** A short-lived URL for the current response; never persist this value. */
  url: string | null;
  /** The durable object reference that belongs in Diagnosis.imageUrl. */
  storagePath: string;
  isRemote: boolean;
  filename: string;
}

const SIGNED_URL_TTL_SECONDS = 10 * 60;

/** Uploads must carry a real image type: the bucket rejects octet-stream. */
const MIME_BY_EXTENSION: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

/**
 * The client sends the photo as `application/octet-stream` (Dart's multipart
 * file carries no per-part type), which Supabase Storage rejects with a 415.
 * The bytes are authoritative, so the type is read from the file signature and
 * the client's claim is only a fallback.
 */
/// Every Supabase call is bounded: a stalled bucket lookup or upload would
/// otherwise hold the request until the socket gives up.
const STORAGE_TIMEOUT_MS = 15_000;

export function sniffImageMime(buffer: Buffer, filename: string, claimed?: string): string {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }

  const byExtension = MIME_BY_EXTENSION[path.extname(filename).toLowerCase()];
  if (byExtension) return byExtension;

  const normalised = (claimed ?? '').trim().toLowerCase();
  if (normalised.startsWith('image/') && normalised !== 'image/*') return normalised;

  return 'image/jpeg';
}

function extensionFor(mime: string): string {
  if (mime === 'image/png') return '.png';
  if (mime === 'image/webp') return '.webp';
  return '.jpg';
}

function clean(value: string | undefined): string {
  return (value ?? '').trim().replace(/^["']|["']$/g, '');
}

/** The origin this server is reachable at, for URLs stored as paths. */
export function publicApiBase(): string {
  return (env.PUBLIC_API_URL ?? `http://127.0.0.1:${env.PORT}`).replace(/\/+$/, '');
}

function localName(reference: string): string {
  if (reference.startsWith('local:')) return path.basename(reference.slice('local:'.length));
  return path.basename(reference);
}

/**
 * Produces a temporary URL for a stored scan. The database keeps an object path
 * (`crop-scans/...` or `local:...`), not this URL, so a leaked API response
 * cannot be replayed forever.
 */
export async function resolveCropScanImage(imageRef: string | null | undefined): Promise<string | null> {
  const reference = (imageRef ?? '').trim();
  if (!reference) return null;

  if (reference.startsWith('local:') || reference.startsWith('/uploads/')) {
    if (env.NODE_ENV === 'production') return null;
    return `${publicApiBase()}/uploads/${localName(reference)}`;
  }

  const supabaseUrl = clean(env.SUPABASE_URL);
  const serviceKey = clean(env.SUPABASE_SERVICE_ROLE_KEY);

  let storagePath = reference;
  const publicMarker = '/storage/v1/object/public/';
  if (reference.startsWith('http')) {
    const markerIndex = reference.indexOf(publicMarker);
    if (markerIndex < 0) {
      // Unknown external URL. Do not convert an arbitrary URL into a storage
      // read; outside development the safe answer is "no image".
      return env.NODE_ENV === 'production' ? null : reference;
    }
    storagePath = reference.slice(markerIndex + publicMarker.length);
  }

  const slash = storagePath.indexOf('/');
  if (slash <= 0 || !supabaseUrl || !serviceKey) {
    return env.NODE_ENV === 'production' ? null : reference;
  }

  const bucket = storagePath.slice(0, slash);
  const objectPath = storagePath.slice(slash + 1);
  const encodedObject = objectPath.split('/').map(encodeURIComponent).join('/');

  try {
    const response = await fetch(
      `${supabaseUrl}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodedObject}`,
      {
        method: 'POST',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ expiresIn: SIGNED_URL_TTL_SECONDS }),
      },
    );

    if (!response.ok) {
      const detail = await response.text();
      console.warn(`[StorageService] Signing failed (${response.status}): ${detail}`);
      return null;
    }

    const payload = (await response.json()) as {
      signedURL?: string;
      signedUrl?: string;
    };
    const signed = payload.signedURL ?? payload.signedUrl;
    if (!signed) return null;
    return signed.startsWith('http') ? signed : `${supabaseUrl}/storage/v1${signed}`;
  } catch (error) {
    console.warn(
      `[StorageService] Signing error: ${error instanceof Error ? error.message : 'unknown'}`,
    );
    return null;
  }
}

/**
 * The directory multer writes temporary scans into.
 *
 * Absolute on purpose. multer resolves a relative `dest` against
 * `process.cwd()`, so `uploads/` would land in a different place depending on
 * where the server was started — and the cleanup and rotation below, which are
 * anchored to this path, would then be looking somewhere else.
 */
export function localUploadsDir(): string {
  return path.resolve(__dirname, '../../uploads');
}

/**
 * Reads a temporary upload, refusing anything outside the uploads directory.
 *
 * multer hands back a path it generated, but it reaches this service through a
 * controller argument, so the path is re-checked at the point of use rather than
 * trusted across the boundary.
 *
 * The check is written out here rather than factored into a helper on purpose:
 * CodeQL's path-injection query only recognises a containment guard that sits in
 * the same function as the filesystem call, and a shared helper reads as
 * "unchecked" to it. Same reasoning in cleanupTempFile and rotateLocalUploads.
 */
export function readUploadedFile(
  filePath: string,
  options: { uploadsDir?: string } = {},
): Buffer {
  const base = path.resolve(options.uploadsDir ?? localUploadsDir());
  const resolved = path.resolve(base, filePath);
  // `..foo` is a legal filename inside the directory; `../foo` is not. Requiring
  // the separator after the base keeps a sibling like `uploads-evil` out too.
  // A filesystem root already ends in one, so appending another would build `//`
  // and reject every child of it.
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  if (!resolved.startsWith(prefix) || !fs.existsSync(resolved)) {
    throw new AppError(400, 'validation_error', 'Uploaded image is missing', undefined, 'ছবিটি পাওয়া যায়নি।');
  }
  return fs.readFileSync(resolved);
}

/**
 * Safely deletes a temporary upload file if it still exists on disk.
 *
 * [dir] is the directory the file is allowed to live in. It defaults to the
 * uploads directory, so a path from anywhere else is ignored rather than
 * unlinked.
 */
export function cleanupTempFile(
  filePath: string | null | undefined,
  dir: string = localUploadsDir(),
): boolean {
  if (!filePath) return false;
  const base = path.resolve(dir);
  const resolved = path.resolve(base, filePath);
  // See readUploadedFile for why this is inline rather than a shared helper.
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  if (!resolved.startsWith(prefix)) return false;
  try {
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
      return true;
    }
  } catch {
    // Best-effort temp cleanup should never mask a diagnosis response.
  }
  return false;
}

const DEFAULT_MAX_UPLOAD_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_LOCAL_UPLOADS = 200;

/**
 * Rotates development fallback files in `uploads/` so failed/stale scans never
 * accumulate unboundedly on local disk.
 */
export function rotateLocalUploads(options: {
  uploadsDir?: string;
  maxAgeMs?: number;
  maxFiles?: number;
  nowMs?: number;
} = {}): number {
  const dir = options.uploadsDir ?? localUploadsDir();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_UPLOAD_AGE_MS;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_LOCAL_UPLOADS;
  const nowMs = options.nowMs ?? Date.now();

  const base = path.resolve(dir);
  if (!fs.existsSync(base)) return 0;

  let removed = 0;
  try {
    const entries: { fullPath: string; mtimeMs: number }[] = [];
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      // Only regular files: a symlink pointing out of the directory is not a
      // temporary scan, and following one would step outside the uploads tree.
      if (!entry.isFile()) continue;
      const fullPath = path.resolve(base, entry.name);
      // See readUploadedFile for why this is inline rather than a shared helper.
      const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
      if (!fullPath.startsWith(prefix)) continue;
      entries.push({ fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs });
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);

    const survivors: typeof entries = [];
    for (const item of entries) {
      if (nowMs - item.mtimeMs > maxAgeMs) {
        if (cleanupTempFile(item.fullPath, dir)) removed += 1;
      } else {
        survivors.push(item);
      }
    }

    if (survivors.length > maxFiles) {
      const excess = survivors.length - maxFiles;
      for (let i = 0; i < excess; i += 1) {
        if (cleanupTempFile(survivors[i]?.fullPath, dir)) removed += 1;
      }
    }
  } catch {
    // Best-effort rotation; never fail the request if a file is concurrently removed.
  }

  return removed;
}

/**
 * Local stand-in used when the bucket rejects an upload. Development keeps the
 * file so the app can still show it; production stores no reference rather than
 * claiming an object that is not there.
 */
export function fallbackUpload(
  filePath: string,
  dir: string = localUploadsDir(),
): UploadResult {
  const basename = path.basename(filePath);
  if (env.NODE_ENV === 'production') {
    cleanupTempFile(filePath, dir);
    return { url: null, storagePath: '', isRemote: false, filename: basename };
  }
  // The directory the file was read from, passed in rather than derived from
  // `path.dirname(filePath)`: for a bare filename that yields the working
  // directory, which is not where the uploads live, so rotation would trim the
  // wrong folder.
  rotateLocalUploads({ uploadsDir: dir });
  return {
    url: `${publicApiBase()}/uploads/${basename}`,
    storagePath: `local:${basename}`,
    isRemote: false,
    filename: basename,
  };
}

/* ------------------------------------------------------------------------- *
 * Profile photos
 *
 * A scan is private: it is stored in a private bucket and handed back as a
 * short-lived signed URL. A profile photo is not — it is shown to the vendor a
 * farmer is buying from and to the expert answering their question, so it lives
 * in a public bucket and is served as a plain object URL that `Image.network`
 * can cache. The database never stores that URL: it stores `storage:<bucket>/<key>`
 * (or `/avatars/<file>` in development), so the host can change without a data
 * migration.
 * ------------------------------------------------------------------------- */

export function avatarUploadsDir(): string {
  const dir = path.resolve(__dirname, '../../avatar-uploads');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const AVATAR_STORED_PREFIX = 'storage:';

function avatarRefParts(
  stored: string | null | undefined,
): { bucket: string; objectPath: string } | null {
  if (!stored || !stored.startsWith(AVATAR_STORED_PREFIX)) return null;
  const withoutScheme = stored.slice(AVATAR_STORED_PREFIX.length);
  const slash = withoutScheme.indexOf('/');
  if (slash <= 0 || slash === withoutScheme.length - 1) return null;
  return {
    bucket: withoutScheme.slice(0, slash),
    objectPath: withoutScheme.slice(slash + 1),
  };
}

/**
 * The URL a client can load, derived from whatever the database holds.
 *
 * Returns null rather than a half-built URL when storage is not configured: an
 * `Image.network` pointed at `undefined/...` shows a broken frame, whereas null
 * makes the app fall back to the account's initials.
 */
export function avatarPublicUrl(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (stored.startsWith('http')) return stored;

  const remote = avatarRefParts(stored);
  if (remote) {
    const supabaseUrl = clean(env.SUPABASE_URL);
    if (!supabaseUrl) return null;
    const encoded = [remote.bucket, ...remote.objectPath.split('/')]
      .map(encodeURIComponent)
      .join('/');
    return `${supabaseUrl}/storage/v1/object/public/${encoded}`;
  }

  // Development fallback written to `avatar-uploads/` and served by app.ts.
  if (stored.startsWith('/avatars/')) {
    return `${publicApiBase()}${stored}`;
  }

  return null;
}

/** The bucket has to exist and be public, so it is created once on first use. */
let avatarBucketReady: string | null = null;

async function ensureAvatarBucket(supabaseUrl: string, serviceKey: string): Promise<string> {
  const bucket = env.SUPABASE_AVATAR_BUCKET;
  if (avatarBucketReady === bucket) return bucket;

  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
  };
  const inspect = await fetch(`${supabaseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}`, {
    headers,
    signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
  });
  const inspectDetail = inspect.ok ? '' : await inspect.text();
  // Supabase's storage API answers a missing bucket with HTTP 400 and a body
  // whose own statusCode is 404 (`NoSuchBucket`), not with a bare 404. Matching
  // only on the HTTP status meant the bucket was never created on a real
  // project and every first upload failed with storage_unavailable.
  const missing =
    inspect.status === 404 ||
    /NoSuchBucket|Bucket not found/i.test(inspectDetail) ||
    inspectDetail.includes('"statusCode":404');

  if (missing) {
    const created = await fetch(`${supabaseUrl}/storage/v1/bucket`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: bucket, name: bucket, public: true }),
      signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
    });
    if (!created.ok && created.status !== 409) {
      const detail = await created.text();
      if (!/already exists|Duplicate/i.test(detail)) {
        throw new Error(`Avatar bucket could not be created (${created.status}): ${detail}`);
      }
    }
  } else if (inspect.ok) {
    const info = (await inspect.json().catch(() => null)) as { public?: boolean } | null;
    if (!info) {
      // The body could not be read, so whether the bucket is public is unknown.
      // Caching it as ready here would let later uploads succeed into a private
      // bucket: the objects are stored and the photos stay unreachable.
      throw new Error('Avatar bucket state could not be read');
    }
    if (info.public === false) {
      const updated = await fetch(`${supabaseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ public: true }),
        signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
      });
      if (!updated.ok) {
        const detail = await updated.text();
        throw new Error(`Avatar bucket could not be made public (${updated.status}): ${detail}`);
      }
    }
  } else {
    throw new Error(`Avatar bucket is unavailable (${inspect.status}): ${inspectDetail}`);
  }

  avatarBucketReady = bucket;
  return bucket;
}

export interface AvatarUploadResult {
  /** The durable reference for `User.avatarUrl`; never a signed URL. */
  storedRef: string;
  url: string | null;
  isRemote: boolean;
  filename: string;
}

/**
 * Stores one profile photo, replacing nothing — the caller swaps the row and
 * then deletes the previous object, so a failed upload cannot orphan the account
 * with no photo at all.
 *
 * Development without bucket credentials falls back to `avatar-uploads/` so the
 * photo still appears locally. Production fails loudly instead: storing only a
 * path that nothing serves would look successful and leave every account on its
 * initials.
 */
export async function uploadPublicImage(
  bytes: Buffer,
  mimeType: string,
  ownerKey: string,
  options: { dir?: string; folder?: string } = {},
): Promise<AvatarUploadResult> {
  if (bytes.length === 0) {
    throw new AppError(400, 'validation_error', 'Uploaded image is empty', undefined, 'ছবিটি খালি।');
  }

  const mime = sniffImageMime(bytes, `avatar${extensionFor(mimeType)}`, mimeType);
  const ext = extensionFor(mime);
  const owner = ownerKey.replace(/[^a-zA-Z0-9]/g, '').slice(0, 32) || 'user';
  const filename = `${owner}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`;

  const supabaseUrl = clean(env.SUPABASE_URL);
  const serviceKey = clean(env.SUPABASE_SERVICE_ROLE_KEY);

  if (!supabaseUrl || !serviceKey) {
    if (env.NODE_ENV === 'production') {
      throw new AppError(
        503,
        'storage_unavailable',
        'Image storage is not configured',
        undefined,
        'ছবি সংরক্ষণের ব্যবস্থা এখনো চালু হয়নি।',
      );
    }
    const dir = options.dir ?? avatarUploadsDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, filename), bytes);
    return {
      storedRef: `/avatars/${filename}`,
      url: `${publicApiBase()}/avatars/${filename}`,
      isRemote: false,
      filename,
    };
  }

  const bucket = await ensureAvatarBucket(supabaseUrl, serviceKey);
  const objectPath = `${options.folder ?? 'avatars'}/${filename}`;
  const encodedObject = objectPath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(
    `${supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodedObject}`,
    {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': mime,
        'x-upsert': 'true',
        // Filenames are unique per upload, so a long cache mostly helps — but a
        // deleted or replaced photo must stop being served from the CDN edge.
        // A year with `immutable` meant a deleted face kept loading for anyone
        // who had the old URL, so the TTL is an hour, revalidated after that.
        'cache-control': 'public, max-age=3600',
      },
      body: bytes,
      signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
    },
  );

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Supabase avatar upload failed (${response.status}): ${detail}`);
  }

  const storedRef = `${AVATAR_STORED_PREFIX}${bucket}/${objectPath}`;
  return {
    storedRef,
    url: avatarPublicUrl(storedRef),
    isRemote: true,
    filename,
  };
}

/** A profile photo is the common case; the same bucket stores crop photos. */
export const uploadAvatarImage = uploadPublicImage;

/** Best-effort removal of the photo an account is replacing. */
export async function deleteAvatarImage(
  stored: string | null | undefined,
  options: { dir?: string } = {},
): Promise<boolean> {
  if (!stored) return false;

  const remote = avatarRefParts(stored);
  if (remote) {
    const supabaseUrl = clean(env.SUPABASE_URL);
    const serviceKey = clean(env.SUPABASE_SERVICE_ROLE_KEY);
    if (!supabaseUrl || !serviceKey) return false;
    const encodedObject = remote.objectPath.split('/').map(encodeURIComponent).join('/');
    try {
      const response = await fetch(
        `${supabaseUrl}/storage/v1/object/${encodeURIComponent(remote.bucket)}/${encodedObject}`,
        {
          method: 'DELETE',
          headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
          // Bounded like every other storage call: a stalled delete would hold
          // the avatar update that awaits it.
          signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
        },
      );
      return response.ok;
    } catch {
      return false;
    }
  }

  if (!stored.startsWith('/avatars/')) return false;
  // Reuses the containment check: a stored path that somehow contains a
  // traversal is not a file this process should unlink.
  return cleanupTempFile(path.basename(stored), options.dir ?? avatarUploadsDir());
}

/**
 * Uploads a leaf scan to a private Supabase bucket.
 *
 * The object key is the generated filename, which is exactly the value stored in
 * `Diagnosis.imageUrl`; uploading under the client's original name (as this used
 * to) left every row pointing at an object that did not exist.
 */
export async function uploadCropScanImage(
  filePath: string,
  originalFilename: string,
  mimeType: string,
  options: { uploadsDir?: string } = {},
): Promise<UploadResult> {
  // Read through the containment check rather than off `filePath` directly: the
  // path arrives as an argument, so it is re-checked here instead of trusted.
  const fileBuffer = readUploadedFile(filePath, options);
  if (fileBuffer.length === 0) {
    throw new AppError(400, 'validation_error', 'Uploaded image is empty', undefined, 'ছবিটি খালি।');
  }

  const detectedMime = sniffImageMime(fileBuffer, originalFilename, mimeType);
  const ext = extensionFor(detectedMime);
  const cleanBase = path
    .basename(originalFilename, path.extname(originalFilename))
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 40);
  const filename = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${cleanBase || 'leaf'}${ext}`;

  const supabaseUrl = clean(env.SUPABASE_URL);
  const serviceKey = clean(env.SUPABASE_SERVICE_ROLE_KEY);
  const bucket = env.SUPABASE_STORAGE_BUCKET;

  if (!supabaseUrl || !serviceKey) {
    if (env.NODE_ENV === 'production') {
      throw new AppError(
        503,
        'storage_unavailable',
        'Image storage is not configured',
        undefined,
        'ছবি সংরক্ষণের ব্যবস্থা এখনো চালু হয়নি।',
      );
    }
    console.warn('[StorageService] Using development storage (missing Supabase credentials)');
    return fallbackUpload(filePath, options.uploadsDir ?? localUploadsDir());
  }

  const uploadUrl = `${supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeURIComponent(filename)}`;
  const response = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': detectedMime,
      'x-upsert': 'false',
    },
    body: fileBuffer,
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Supabase upload failed (${response.status}): ${detail}`);
  }

  const storagePath = `${bucket}/${filename}`;
  // A signing failure must not lose the diagnosis: the object exists, so the
  // durable path is still worth storing and the client gets no image URL.
  const url = await resolveCropScanImage(storagePath);
  return { url, storagePath, isRemote: true, filename };
}
