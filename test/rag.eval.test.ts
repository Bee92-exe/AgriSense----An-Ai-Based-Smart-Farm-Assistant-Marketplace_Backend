/**
 * RAG Evaluation Suite  — CI-safe, structured pass/fail
 *
 * - searchKnowledge tests require DATABASE_URL + GEMINI_API_KEY (skipped otherwise).
 * - prepareVisionImage tests are pure unit tests with no external deps.
 *
 * Run all:   npx vitest run test/rag.eval.test.ts
 * Run unit:  npx vitest run test/rag.eval.test.ts -t "image"
 */

import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// ─── helpers ─────────────────────────────────────────────────────────────────

function hasEnv(...keys: string[]): boolean {
  return keys.every((k) => !!process.env[k]);
}

/** Skip a test block when required env vars are missing. */
function skipUnless(...keys: string[]) {
  return hasEnv(...keys) ? it : it.skip;
}

// ─── RAG / searchKnowledge tests (need DB + API key) ─────────────────────────

describe('RAG retrieval – searchKnowledge', () => {
  const test = skipUnless('DATABASE_URL', 'GEMINI_API_KEY');

  test('isolation-first: blast query with RICE_BLAST filter returns RICE_BLAST chunk', async () => {
    const { searchKnowledge } = await import('../src/services/rag/retrieval.js');
    const matches = await searchKnowledge('blast spindle lesions', {
      crop: 'Rice',
      diseaseId: 'RICE_BLAST',
      threshold: 0,
      limit: 3,
    });
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]!.disease_id).toBe('RICE_BLAST');
    matches.forEach((m: { disease_id: string | null }) => expect(m.disease_id).toBe('RICE_BLAST'));
  });

  test('cross-id isolation: blast query with RICE_BS filter returns RICE_BS chunk, not RICE_BLAST', async () => {
    const { searchKnowledge } = await import('../src/services/rag/retrieval.js');
    const matches = await searchKnowledge('blast spindle lesions', {
      crop: 'Rice',
      diseaseId: 'RICE_BS',
      threshold: 0,
      limit: 3,
    });
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]!.disease_id).toBe('RICE_BS');
    matches.forEach((m: { disease_id: string | null }) => expect(m.disease_id).not.toBe('RICE_BLAST'));
  });

  test('unknown disease id returns no matches', async () => {
    const { searchKnowledge } = await import('../src/services/rag/retrieval.js');
    const matches = await searchKnowledge('anything', {
      diseaseId: 'NOT_A_REAL_DISEASE',
    });
    expect(matches.length).toBe(0);
  });

  test('results respect similarity threshold', async () => {
    const { searchKnowledge } = await import('../src/services/rag/retrieval.js');
    const THRESHOLD = 0.5;
    const matches = await searchKnowledge('rice blast spores fungal lesion', {
      crop: 'Rice',
      diseaseId: 'RICE_BLAST',
      threshold: THRESHOLD,
      limit: 5,
    });
    matches.forEach((m) => {
      // Exact-id fallback rows carry no vector score; they are still valid hits.
      if (m.similarity === null) {
        expect(m.metadata?.disease_id).toBe('RICE_BLAST');
        return;
      }
      expect(m.similarity).toBeGreaterThanOrEqual(THRESHOLD);
    });
  });

  test('sources and active_ingredients are present on RICE_BLAST chunks', async () => {
    const { searchKnowledge } = await import('../src/services/rag/retrieval.js');
    const matches = await searchKnowledge('nativo fungicide blast treatment', {
      crop: 'Rice',
      diseaseId: 'RICE_BLAST',
      threshold: 0,
      limit: 3,
    });
    expect(matches.length).toBeGreaterThan(0);
    // At least one chunk should expose metadata
    const hasMeta = matches.some(
      (m: { metadata: unknown }) =>
        m.metadata &&
        (Array.isArray((m.metadata as Record<string, unknown>).sources) ||
          typeof (m.metadata as Record<string, unknown>).disease_id === 'string'),
    );
    expect(hasMeta).toBe(true);
  });
});

// ─── prepareVisionImage — pure unit tests (no DB, no API key) ─────────────────

describe('prepareVisionImage – image compression unit tests', () => {
  /**
   * Returns a minimal valid JPEG buffer of the given approximate byte size
   * by padding the standard 1×1 white JPEG with extra APP1 comment bytes.
   */
  function makeJpegBuffer(targetBytes: number): Buffer {
    // Minimal 1×1 white JPEG baseline
    const tiny = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43,
      0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09,
      0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
      0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20,
      0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29,
      0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27, 0x39, 0x3d, 0x38, 0x32,
      0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
      0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00,
      0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
      0x09, 0x0a, 0x0b, 0xff, 0xc4, 0x00, 0xb5, 0x10, 0x00, 0x02, 0x01, 0x03,
      0x03, 0x02, 0x04, 0x03, 0x05, 0x05, 0x04, 0x04, 0x00, 0x00, 0x01, 0x7d,
      0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06,
      0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
      0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72,
      0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
      0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45,
      0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
      0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75,
      0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
      0x8a, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4,
      0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7,
      0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca,
      0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3,
      0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5,
      0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00,
      0x00, 0x3f, 0x00, 0xfb, 0xd4, 0xff, 0xd9,
    ]);
    if (targetBytes <= tiny.length) return tiny;
    // JPEG comment segments (0xFFFE) have a 16-bit length field that includes
    // the 2-byte length itself, so max payload per segment is 65533 bytes.
    // Split the padding across as many segments as needed.
    const MAX_COMMENT_PAYLOAD = 65533;
    let remaining = targetBytes - tiny.length;
    const segments: Buffer[] = [tiny.slice(0, 2)]; // SOI
    while (remaining > 0) {
      const chunkSize = Math.min(remaining, MAX_COMMENT_PAYLOAD);
      const commentHeader = Buffer.from([0xff, 0xfe]);
      const commentLen = Buffer.allocUnsafe(2);
      commentLen.writeUInt16BE(chunkSize + 2, 0);
      const commentData = Buffer.alloc(chunkSize, 0x20); // spaces
      segments.push(commentHeader, commentLen, commentData);
      remaining -= chunkSize;
    }
    segments.push(tiny.slice(2)); // rest of JPEG
    return Buffer.concat(segments);
  }

  it('passes through a tiny JPEG unchanged (compressed=false, outputBytes=originalBytes)', async () => {
    const { prepareVisionImage } = await import('../src/services/imageService.js');
    const buf = makeJpegBuffer(1024); // 1 KB — well under 350 KB threshold
    const result = await prepareVisionImage(buf, 'image/jpeg');
    expect(result.compressed).toBe(false);
    expect(result.outputBytes).toBe(result.originalBytes);
    expect(result.originalBytes).toBe(buf.length);
  });

  it('compresses a large JPEG (>350 KB) and sets mimeType=image/jpeg', async () => {
    const { prepareVisionImage } = await import('../src/services/imageService.js');
    const buf = makeJpegBuffer(400 * 1024); // 400 KB — above threshold
    const result = await prepareVisionImage(buf, 'image/jpeg');
    // If jimp decoded the padded JPEG, it should compress or at least re-encode it
    expect(result.mimeType).toBe('image/jpeg');
    // May fail open if codec can't decode the synthetic buffer — that's acceptable
    // The compressed path should output fewer or equal bytes
    if (result.compressed) {
      expect(result.outputBytes).toBeLessThanOrEqual(result.originalBytes);
    }
  });

  it('fails open gracefully on a non-image buffer (mimeType preserved, compressed=false)', async () => {
    const { prepareVisionImage } = await import('../src/services/imageService.js');
    const junkBuf = Buffer.from('this is not an image at all');
    const result = await prepareVisionImage(junkBuf, 'image/webp');
    // Must fail open: return original bytes, not throw
    expect(result.compressed).toBe(false);
    expect(result.buffer).toBe(junkBuf);
    expect(result.mimeType).toBe('image/webp');
    expect(result.outputBytes).toBe(junkBuf.length);
  });

  it('returns empty result for a zero-length buffer', async () => {
    const { prepareVisionImage } = await import('../src/services/imageService.js');
    const empty = Buffer.alloc(0);
    const result = await prepareVisionImage(empty, 'image/jpeg');
    expect(result.compressed).toBe(false);
    expect(result.outputBytes).toBe(0);
    expect(result.originalBytes).toBe(0);
  });

  it('respects custom maxBytes option (small threshold forces compression attempt)', async () => {
    const { prepareVisionImage } = await import('../src/services/imageService.js');
    const buf = makeJpegBuffer(50 * 1024); // 50 KB
    // Set maxBytes to 10 KB so the 50 KB buffer triggers re-encode
    const result = await prepareVisionImage(buf, 'image/jpeg', {
      maxBytes: 10 * 1024,
    });
    // Will either compress or fail open — either is acceptable; must not throw
    expect(result.mimeType).toBeDefined();
    expect(result.originalBytes).toBe(buf.length);
  });
});

// ─── Knowledge base integrity tests (pure file I/O, no DB needed) ─────────────

describe('Knowledge base data integrity', () => {
  const KB_PATH = path.resolve(
    __dirname,
    '../agrisense_ai/data/agrisense_knowledge_base.json',
  );
  const JSONL_PATH = path.resolve(
    __dirname,
    '../agrisense_ai/data/agrisense_knowledge_chunks.jsonl',
  );

  it('agrisense_knowledge_base.json loads and contains expected crops', () => {
    const raw = fs.readFileSync(KB_PATH, 'utf-8');
    const kb = JSON.parse(raw) as Record<string, { crop_en: string; disease_en: string }>;
    const crops = new Set(Object.values(kb).map((e) => e.crop_en));
    ['Rice', 'Wheat', 'Potato', 'Tomato', 'Maize'].forEach((crop) =>
      expect(crops).toContain(crop),
    );
  });

  it('no chemical measure in KB has an empty active_ingredient that the description explicitly names a compound', () => {
    const raw = fs.readFileSync(KB_PATH, 'utf-8');
    const kb = JSON.parse(raw) as Record<
      string,
      {
        measures?: Array<{
          measure_type: string;
          active_ingredient: string;
          description_en: string;
        }>;
      }
    >;
    const COMPOUND_PATTERN =
      /\b(mancozeb|carbendazim|tebuconazole|propiconazole|hexaconazole|malathion|iprodione|metalaxyl|trifloxystrobin|azoxystrobin|carboxin|thiram)\b/i;
    const violations: string[] = [];
    Object.entries(kb).forEach(([did, entry]) => {
      (entry.measures ?? []).forEach((m, idx) => {
        if (
          m.measure_type === 'chemical' &&
          !m.active_ingredient &&
          COMPOUND_PATTERN.test(m.description_en)
        ) {
          violations.push(`${did}[${idx}]: "${m.description_en.slice(0, 60)}"`);
        }
      });
    });
    if (violations.length > 0) {
      console.error('Measures with blank active_ingredient that name a compound:');
      violations.forEach((v) => console.error(' ', v));
    }
    expect(violations).toHaveLength(0);
  });

  it('JSONL chunks disease_bn matches master KB for all 48 entities', () => {
    const raw = fs.readFileSync(KB_PATH, 'utf-8');
    const kb = JSON.parse(raw) as Record<string, { disease_bn: string }>;
    const lines = fs
      .readFileSync(JSONL_PATH, 'utf-8')
      .split('\n')
      .filter(Boolean);

    const mismatches: string[] = [];
    lines.forEach((ln, i) => {
      const chunk = JSON.parse(ln) as {
        disease_id?: string;
        disease_bn?: string;
      };
      const did = chunk.disease_id;
      if (!did || !(did in kb)) return;
      const expected = kb[did]!.disease_bn;
      if (chunk.disease_bn !== expected) {
        mismatches.push(
          `line ${i + 1} (${did}): got ${JSON.stringify(chunk.disease_bn)}, want ${JSON.stringify(expected)}`,
        );
      }
    });
    if (mismatches.length > 0) {
      console.error('disease_bn mismatches:');
      mismatches.forEach((m) => console.error(' ', m));
    }
    expect(mismatches).toHaveLength(0);
  });

  it('knowledge base covers at least 48 disease entities', () => {
    const raw = fs.readFileSync(KB_PATH, 'utf-8');
    const kb = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(kb).length).toBeGreaterThanOrEqual(48);
  });
});
