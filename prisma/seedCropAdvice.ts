import fs from 'fs';
import path from 'path';
import prisma from '../src/config/db';
import { getEmbedding } from '../src/services/ragService';
import {
  expandCropAdviceChunks,
  loadCropAdviceDataset,
} from '../src/services/rag/cropAdviceCorpus';

/**
 * Seeds the crop-advice corpus into `crop_advice_chunks`.
 *
 * One row per (crop, soil, season), because the pipeline's filter is exactly
 * that pair. Re-running is cheap and safe: a chunk whose embedded text has not
 * changed keeps the vector it already has, so a wording tweak to one crop costs
 * one API call rather than eighty-one.
 *
 * The row itself is written every time regardless. Only the vector is reused,
 * because a photo or a risk line can change without changing the text that was
 * embedded — and a corpus that keeps answering with last month's picture is
 * worse than one that re-embeds.
 *
 * `--force` re-embeds everything, for when the embedding model itself changes.
 */

interface ExistingChunk {
  chunk_id: string;
  content: string;
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');

  if (!process.env.GEMINI_API_KEY?.trim()) {
    throw new Error('GEMINI_API_KEY is required to create crop-advice embeddings');
  }

  const dataset = loadCropAdviceDataset();
  const chunks = expandCropAdviceChunks(dataset);
  if (chunks.length === 0) throw new Error('The crop-advice dataset produced no chunks');

  console.log(
    `Seeding ${chunks.length} crop-advice chunks from ${dataset.crops.length} crops ` +
      `(dataset compiled ${dataset.compiled})`,
  );

  const existing = await prisma.$queryRaw<ExistingChunk[]>`
    SELECT chunk_id, content FROM "crop_advice_chunks"
  `;
  const existingByChunk = new Map(existing.map((row) => [row.chunk_id, row.content]));

  let embedded = 0;
  let updated = 0;

  for (const chunk of chunks) {
    // The vector is keyed on the embedded text, but the card is not: a changed
    // photo, credit or risk line leaves `content` alone. Skipping the whole
    // upsert in that case would keep serving the old picture, so the row is
    // always written and only the vector is reused.
    const reuseEmbedding = !force && existingByChunk.get(chunk.chunkId) === chunk.content;

    let vector: string | null = null;
    if (!reuseEmbedding) {
      const embedding = await getEmbedding(chunk.embeddingText);
      if (embedding.length !== 768) {
        throw new Error(
          `Expected 768 dimensions for ${chunk.chunkId}, got ${embedding.length}`,
        );
      }
      vector = `[${embedding.join(',')}]`;
    }

    await prisma.$executeRaw`
      INSERT INTO "crop_advice_chunks"
        (chunk_id, crop_key, name_bn, name_en, image_url, description_bn,
         soil, season, content, metadata, embedding)
      VALUES (
        ${chunk.chunkId},
        ${chunk.cropKey},
        ${chunk.nameBn},
        ${chunk.nameEn},
        ${chunk.imageUrl},
        ${chunk.descriptionBn},
        ${chunk.soil},
        ${chunk.season},
        ${chunk.content},
        ${JSON.stringify(chunk.metadata)}::jsonb,
        ${vector}::vector
      )
      ON CONFLICT (chunk_id) DO UPDATE SET
        crop_key = EXCLUDED.crop_key,
        name_bn = EXCLUDED.name_bn,
        name_en = EXCLUDED.name_en,
        image_url = EXCLUDED.image_url,
        description_bn = EXCLUDED.description_bn,
        soil = EXCLUDED.soil,
        season = EXCLUDED.season,
        content = EXCLUDED.content,
        metadata = EXCLUDED.metadata,
        -- A new row always gets a vector (nothing to reuse). An existing row
        -- with unchanged text keeps the one it has.
        embedding = COALESCE(EXCLUDED.embedding, "crop_advice_chunks".embedding)
    `;

    if (reuseEmbedding) {
      updated += 1;
    } else {
      embedded += 1;
      if (embedded % 10 === 0) console.log(`  embedded ${embedded}`);
      // A short gap keeps a first-time run under the embedding API's rate limit.
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }

  // Rows for a crop or pair that no longer exists would keep answering queries
  // with advice the dataset has withdrawn.
  const keep = chunks.map((chunk) => chunk.chunkId);
  const removed = await prisma.$executeRaw`
    DELETE FROM "crop_advice_chunks" WHERE chunk_id <> ALL (${keep}::varchar[])
  `;

  console.log(
    `Crop-advice corpus ready: ${chunks.length} chunks ` +
      `(${embedded} embedded, ${updated} written without re-embedding, ${removed} removed)`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(
      '[seed:crop-advice] failed:',
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
