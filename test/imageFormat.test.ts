import { describe, expect, it } from 'vitest';

import { isCompleteWebp, readImageDimensions, readWebpDimensions } from '../src/lib/imageFormat';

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

/** Wraps a chunk payload in a RIFF/WebP container whose lengths are consistent. */
function webpContainer(fourcc: string, payload: Buffer): Buffer {
  const total = 20 + payload.length;
  const buffer = Buffer.alloc(total);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(total - 8, 4);
  buffer.write('WEBP', 8, 'ascii');
  buffer.write(fourcc, 12, 'ascii');
  buffer.writeUInt32LE(payload.length, 16);
  payload.copy(buffer, 20);
  return buffer;
}

/** Lossy WebP: frame tag, the 0x9d012a start code, then 14-bit dimensions. */
function webpVp8(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  payload[3] = 0x9d;
  payload[4] = 0x01;
  payload[5] = 0x2a;
  payload.writeUInt16LE(width, 6);
  payload.writeUInt16LE(height, 8);
  return webpContainer('VP8 ', payload);
}

/** Lossless WebP: 0x2f signature, then width-1 and height-1 in 14 bits each. */
function webpVp8l(width: number, height: number): Buffer {
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 1);
  return webpContainer('VP8L', payload);
}

/** Extended WebP: flags, then 3-byte canvas width-1 and height-1. */
function webpVp8x(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  payload.writeUIntLE(width - 1, 4, 3);
  payload.writeUIntLE(height - 1, 7, 3);
  return webpContainer('VP8X', payload);
}

describe('readWebpDimensions', () => {
  it('reads a lossy VP8 frame', () => {
    expect(readWebpDimensions(webpVp8(1280, 720))).toEqual({
      width: 1280,
      height: 720,
      bytesPerPixel: 4,
    });
  });

  it('reads a lossless VP8L frame', () => {
    expect(readWebpDimensions(webpVp8l(1024, 768))).toEqual({
      width: 1024,
      height: 768,
      bytesPerPixel: 4,
    });
  });

  it('reads an extended VP8X canvas', () => {
    expect(readWebpDimensions(webpVp8x(4032, 3024))).toEqual({
      width: 4032,
      height: 3024,
      bytesPerPixel: 4,
    });
  });

  it('rejects a container with a matching length but no image chunk', () => {
    // The case isCompleteWebp accepts: a RIFF header, the right length, and
    // nothing behind it. It is not an image and must not be stored as one.
    expect(isCompleteWebp(webp(64))).toBe(true);
    expect(readWebpDimensions(webp(64))).toBeNull();
  });

  it('rejects a chunk that claims more bytes than arrived', () => {
    const buffer = webpVp8(640, 480);
    buffer.writeUInt32LE(buffer.length, 16); // chunk size now overruns the file
    expect(readWebpDimensions(buffer)).toBeNull();
  });

  it('rejects a lossy frame without its start code', () => {
    const buffer = webpVp8(640, 480);
    buffer[23] = 0x00;
    expect(readWebpDimensions(buffer)).toBeNull();
  });

  it('exposes a WebP decompression bomb before it is stored', () => {
    // 6000 x 6000 is 36 MP — a few hundred KB of WebP, 144 MB of RGBA.
    const size = readWebpDimensions(webpVp8x(6000, 6000));
    expect(size).not.toBeNull();
    expect(size!.width * size!.height * size!.bytesPerPixel).toBeGreaterThan(96 * 1024 * 1024);
  });

  it('accepts a 1280x720 photo that fits the memory ceiling', () => {
    const size = readWebpDimensions(webpVp8(1280, 720));
    expect(size!.width * size!.height * size!.bytesPerPixel).toBeLessThan(96 * 1024 * 1024);
  });
});
