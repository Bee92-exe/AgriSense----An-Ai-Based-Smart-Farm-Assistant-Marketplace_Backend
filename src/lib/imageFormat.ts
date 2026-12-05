/**
 * Format checks that do not need a decoder.
 *
 * `Jimp` covers JPEG, PNG, BMP, GIF and TIFF but has no WebP plugin, so a WebP
 * upload cannot be decoded to prove it is readable. A RIFF container does carry
 * its own total length and its own image chunk, which is enough to reject the
 * cases that matter here: a file that was cut off mid-upload, and a header with
 * no image payload behind it.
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
 * Width and height read from a WebP container, or null when the bytes are not a
 * complete WebP with a readable image chunk.
 *
 * Two things need this. The obvious one is the decoded-size ceiling: a 5 MB WebP
 * can declare a 6000x6000 canvas, which is 144 MB of RGBA and would blow the
 * memory budget on decode. The other is readability — a RIFF header with a
 * matching length and nothing behind it is not an image, and `isCompleteWebp`
 * alone accepts exactly that.
 */
export function readWebpDimensions(buffer: Buffer): ImageDimensions | null {
  if (!isCompleteWebp(buffer)) return null;
  // Header (12) + chunk fourcc (4) + chunk length (4).
  if (buffer.length < 20) return null;

  const fourcc = buffer.toString('ascii', 12, 16);
  const chunkSize = buffer.readUInt32LE(16);
  if (chunkSize === 0) return null;
  // A chunk that claims more bytes than arrived is a truncated upload. An odd
  // chunk length is padded to an even boundary, so allow that one byte.
  if (20 + chunkSize > buffer.length) return null;

  if (fourcc === 'VP8X') {
    // 4 bytes of flags and reserved bits, then 3-byte canvas width-1 and
    // height-1. This is the extended container: still images, animation, alpha.
    if (chunkSize < 10) return null;
    return {
      width: 1 + buffer.readUIntLE(24, 3),
      height: 1 + buffer.readUIntLE(27, 3),
      bytesPerPixel: 4,
    };
  }

  if (fourcc === 'VP8L') {
    // Lossless: a 0x2f signature byte, then 14 bits of width-1 and 14 of
    // height-1 packed little-endian.
    if (chunkSize < 5) return null;
    if (buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    return {
      width: 1 + (bits & 0x3fff),
      height: 1 + ((bits >> 14) & 0x3fff),
      bytesPerPixel: 4,
    };
  }

  if (fourcc === 'VP8 ') {
    // Lossy: a 3-byte frame tag, the 0x9d 0x01 0x2a start code, then 14-bit
    // dimensions with 2 bits of scale in the same 16-bit word.
    if (chunkSize < 10) return null;
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    if (width === 0 || height === 0) return null;
    return { width, height, bytesPerPixel: 4 };
  }

  // 'ALPH', 'ANIM', 'ICCP' and friends are companion chunks, never the image
  // itself, so a container that leads with one has no readable frame here.
  return null;
}

/**
 * Width and height read from the header, without decoding.
 *
 * The 5 MB upload limit bounds the *file*, not the bitmap: a 5 MB PNG can
 * declare 30000x30000 and expand to gigabytes in memory, so the dimensions have
 * to be checked before a decoder is handed the bytes.
 *
 * PNG and JPEG are handled here. WebP has its own container parser in
 * `readWebpDimensions`, because its dimensions live in a RIFF chunk rather than
 * in a fixed header.
 */
export type ImageDimensions = {
  width: number;
  height: number;
  /// Bytes per pixel once decoded. Every format is decoded to 8-bit RGBA, so
  /// this is always four — a pixel count alone is not a memory estimate because
  /// the decoder's output is what has to fit, not the file.
  bytesPerPixel: number;
};

export function readImageDimensions(buffer: Buffer): ImageDimensions | null {
  // PNG: 8-byte signature, then the IHDR chunk carries width and height.
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer.toString('ascii', 12, 16) === 'IHDR'
  ) {
    // Jimp decodes every format to 8-bit RGBA, so the memory cost is four bytes
    // per pixel whatever the source samples are. Counting the source samples
    // (one for greyscale, one for an indexed image) undercounts it fourfold.
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
      bytesPerPixel: 4,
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
