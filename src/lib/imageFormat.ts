/**
 * Format checks that do not need a decoder.
 *
 * `Jimp` covers JPEG, PNG, BMP, GIF and TIFF but has no WebP plugin, so a WebP
 * upload cannot be decoded to prove it is readable. A RIFF container does carry
 * its own total length, which is enough to reject the case that matters here: a
 * file that was cut off mid-upload.
 */

/**
 * True when the buffer is a RIFF/WebP container whose declared length matches
 * the bytes actually present.
 */
export function isCompleteWebp(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF') return false;
  if (buffer.toString('ascii', 8, 12) !== 'WEBP') return false;

  // Bytes 4..8 are the file length minus the 8 bytes of the RIFF header itself.
  return buffer.readUInt32LE(4) + 8 === buffer.length;
}

/**
 * Width and height read from the header, without decoding.
 *
 * The 5 MB upload limit bounds the *file*, not the bitmap: a 5 MB PNG can
 * declare 30000x30000 and expand to gigabytes in memory, so the dimensions have
 * to be checked before a decoder is handed the bytes.
 *
 * Only the formats we decode are handled — WebP is never decoded here, so it
 * cannot expand.
 */
export type ImageDimensions = {
  width: number;
  height: number;
  /// Bytes per pixel once decoded. A 16-bit RGBA PNG costs eight times what an
  /// 8-bit RGB JPEG of the same dimensions does, so a pixel count alone is not
  /// a memory estimate.
  bytesPerPixel: number;
};

export function readImageDimensions(buffer: Buffer): ImageDimensions | null {
  // PNG: 8-byte signature, then the IHDR chunk carries width and height.
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const bitDepth = buffer[24] ?? 8;
    const colourType = buffer[25] ?? 6;
    // 0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGBA.
    const channels = colourType === 2 ? 3 : colourType === 4 ? 2 : colourType === 6 ? 4 : 1;
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
      bytesPerPixel: Math.max(1, Math.ceil((channels * bitDepth) / 8)),
    };
  }

  // JPEG: walk the segments until a start-of-frame marker.
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) return null;
      // A marker may be preceded by any number of 0xFF fill bytes; skipping only
      // one would walk past the frame header of an otherwise valid file.
      while (buffer[offset + 1] === 0xff) {
        offset += 1;
        if (offset + 9 >= buffer.length) return null;
      }
      const marker = buffer[offset + 1];
      // Standalone markers carry no length.
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = buffer.readUInt16BE(offset + 2);
      const isStartOfFrame =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isStartOfFrame) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        // A zero height means the frame defers it to a later marker; treating
        // that as zero pixels would slip past any limit, so it is "unknown".
        if (height === 0 || width === 0) return null;
        // Jimp decodes JPEG to RGBA regardless of the file's components.
        return { height, width, bytesPerPixel: 4 };
      }
      if (length < 2) return null;
      offset += 2 + length;
    }
  }

  return null;
}
