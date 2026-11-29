import { Jimp } from 'jimp';

export interface VisionImageOptions {
  /** Longest edge in pixels before downscaling. */
  maxDimension?: number;
  /** Target byte ceiling above which JPEG re-encoding is attempted. */
  maxBytes?: number;
  /** JPEG quality (1-100) used when re-encoding. */
  quality?: number;
}

export interface PreparedVisionImage {
  buffer: Buffer;
  mimeType: string;
  width?: number;
  height?: number;
  compressed: boolean;
  originalBytes: number;
  outputBytes: number;
}

const DEFAULT_MAX_DIMENSION = 1024;
const DEFAULT_MAX_BYTES = 350 * 1024;
const DEFAULT_QUALITY = 80;

/**
 * Downscales and compresses high-resolution phone photos before encoding them
 * as base64 for Gemini Vision. Keeps rural uploads fast and token payloads small
 * while failing open to the original bytes if a format (e.g. WebP) cannot be
 * decoded by pure-JS codecs.
 */
export async function prepareVisionImage(
  buffer: Buffer,
  mimeType: string,
  options: VisionImageOptions = {},
): Promise<PreparedVisionImage> {
  const originalBytes = buffer.length;
  const maxDimension = options.maxDimension ?? DEFAULT_MAX_DIMENSION;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const quality = options.quality ?? DEFAULT_QUALITY;

  if (originalBytes === 0) {
    return {
      buffer,
      mimeType,
      compressed: false,
      originalBytes: 0,
      outputBytes: 0,
    };
  }

  try {
    const image = await Jimp.fromBuffer(buffer);
    const origWidth = image.bitmap.width;
    const origHeight = image.bitmap.height;
    const needsResize = origWidth > maxDimension || origHeight > maxDimension;
    const needsReencode = needsResize || originalBytes > maxBytes;

    if (!needsReencode) {
      return {
        buffer,
        mimeType,
        width: origWidth,
        height: origHeight,
        compressed: false,
        originalBytes,
        outputBytes: originalBytes,
      };
    }

    if (needsResize) {
      image.scaleToFit({ w: maxDimension, h: maxDimension });
    }

    const compressedBuffer = await image.getBuffer('image/jpeg', { quality });
    // Keep the re-encoded JPEG when we reduced dimensions or actually shrank the payload.
    if (needsResize || compressedBuffer.length < originalBytes) {
      return {
        buffer: compressedBuffer,
        mimeType: 'image/jpeg',
        width: image.bitmap.width,
        height: image.bitmap.height,
        compressed: true,
        originalBytes,
        outputBytes: compressedBuffer.length,
      };
    }

    return {
      buffer,
      mimeType,
      width: origWidth,
      height: origHeight,
      compressed: false,
      originalBytes,
      outputBytes: originalBytes,
    };
  } catch {
    // Unsupported codec (e.g. WebP) or malformed header: hand original bytes to Gemini.
    return {
      buffer,
      mimeType,
      compressed: false,
      originalBytes,
      outputBytes: originalBytes,
    };
  }
}
