import { describe, expect, it } from 'vitest';

import { isCompleteWebp } from '../src/lib/imageFormat';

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
