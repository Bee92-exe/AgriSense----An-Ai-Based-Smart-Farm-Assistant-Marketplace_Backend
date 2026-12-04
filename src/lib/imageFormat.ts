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
