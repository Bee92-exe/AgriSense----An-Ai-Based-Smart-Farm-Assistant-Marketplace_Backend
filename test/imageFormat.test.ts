import { describe, expect, it } from 'vitest';

import { isCompleteWebp, readImageDimensions } from '../src/lib/imageFormat';

/** A RIFF/WebP header whose declared length matches the buffer. */
function webp(totalLength: number, declaredLength = totalLength): Buffer {
  const buffer = Buffer.alloc(totalLength, 0x00);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(declaredLength - 8, 4);
  buffer.write('WEBP', 8, 'ascii');
  return buffer;
}

describe('isCompleteWebp', () => {
  it('accepts a container whose length matches its bytes', () => {
    expect(isCompleteWebp(webp(64))).toBe(true);
  });

  it('rejects a file that was cut off mid-upload', () => {
    // The header still claims 64 bytes, but only 40 arrived — the exact case
    // that would otherwise replace a working photo with an unreadable one.
    const truncated = webp(64).subarray(0, 40);
    expect(isCompleteWebp(truncated)).toBe(false);
  });

  it('rejects bytes that are not a WebP at all', () => {
    const notWebp = Buffer.alloc(32, 0x00);
    notWebp.write('PNG', 1, 'ascii');
    expect(isCompleteWebp(notWebp)).toBe(false);
  });

  it('rejects anything too short to hold a header', () => {
    expect(isCompleteWebp(Buffer.from('RIFF'))).toBe(false);
  });
});

function pngHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer[24] = 8; // bit depth
  buffer[25] = 6; // colour type: RGBA
  return buffer;
}

function jpegHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(20);
  buffer[0] = 0xff;
  buffer[1] = 0xd8; // SOI
  buffer[2] = 0xff;
  buffer[3] = 0xc0; // SOF0
  buffer.writeUInt16BE(17, 4); // segment length
  buffer[6] = 8; // precision
  buffer.writeUInt16BE(height, 7);
  buffer.writeUInt16BE(width, 9);
  return buffer;
}

describe('readImageDimensions', () => {
  it('reads a PNG header', () => {
    expect(readImageDimensions(pngHeader(1024, 768))).toEqual({
      width: 1024,
      height: 768,
      bytesPerPixel: 4,
    });
  });

  it('reads a JPEG start-of-frame', () => {
    expect(readImageDimensions(jpegHeader(4032, 3024))).toEqual({
      width: 4032,
      height: 3024,
      bytesPerPixel: 4,
    });
  });

  it('exposes a decompression bomb before it is decoded', () => {
    // 30000 x 30000 is 900 MP — a few hundred KB compressed, gigabytes decoded.
    const bomb = readImageDimensions(pngHeader(30000, 30000));
    expect(bomb).not.toBeNull();
    expect(bomb!.width * bomb!.height * bomb!.bytesPerPixel).toBeGreaterThan(96 * 1024 * 1024);
  });

  it('accepts a 48 MP phone photo', () => {
    // 8000 x 6000 is a common phone camera; it must not be refused.
    const size = readImageDimensions(jpegHeader(8000, 6000));
    expect(size).toEqual({ width: 8000, height: 6000, bytesPerPixel: 4 });
    // 48 MP decodes to 183 MiB of RGBA, so it is refused for memory, not for
    // being an unusual size.
    expect(size!.width * size!.height * size!.bytesPerPixel).toBeGreaterThan(96 * 1024 * 1024);
  });

  it('reads through 0xFF fill bytes before a marker', () => {
    const padded = Buffer.concat([jpegHeader(8000, 6000).subarray(0, 2), Buffer.from([0xff, 0xff]), jpegHeader(8000, 6000).subarray(2)]);
    expect(readImageDimensions(padded)).toEqual({ width: 8000, height: 6000, bytesPerPixel: 4 });
  });

  it('treats a deferred (zero) height as unknown rather than zero pixels', () => {
    expect(readImageDimensions(jpegHeader(4000, 0))).toBeNull();
  });

  it('returns null for bytes it cannot read', () => {
    expect(readImageDimensions(Buffer.alloc(40))).toBeNull();
  });
});
