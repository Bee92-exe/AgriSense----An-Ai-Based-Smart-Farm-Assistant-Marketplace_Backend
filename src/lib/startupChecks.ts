import prisma from '../config/db';

/**
 * Startup checks for the two vector corpora.
 *
 * Both are seeded by a script, not by a migration, because seeding needs a
 * Gemini key and an embedding call per row — neither belongs in a deploy step
 * that has to be fast and offline. The cost of that choice is a fresh
 * environment that migrates cleanly and then answers "corpus unavailable" the
 * first time a farmer opens the screen, which is a bad way to find out.
 *
 * So the server says it at boot instead. A warning, never a crash: an empty
 * corpus breaks one feature, and taking the whole API down over it would break
 * every other one.
 */

interface CorpusStatus {
  name: string;
  table: string;
  command: string;
  rows: number;
}

async function countRows(table: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*) AS n FROM "${table}" WHERE embedding IS NOT NULL`,
  );
  return Number(rows[0]?.n ?? 0);
}

export async function reportCorpusHealth(): Promise<void> {
  const corpora: Array<Omit<CorpusStatus, 'rows'>> = [
    {
      name: 'disease knowledge',
      table: 'knowledge_chunks',
      command: 'npm run seed:knowledge',
    },
    {
      name: 'crop advice',
      table: 'crop_advice_chunks',
      command: 'npm run seed:crop-advice',
    },
  ];

  const empty: CorpusStatus[] = [];
  for (const corpus of corpora) {
    try {
      const rows = await countRows(corpus.table);
      if (rows === 0) empty.push({ ...corpus, rows });
    } catch (error) {
      // A missing table is the same story as an empty one — the migration has
      // not run — and it should read the same way rather than as a crash.
      console.warn(
        `[startup] could not read ${corpus.table}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      empty.push({ ...corpus, rows: 0 });
    }
  }

  if (empty.length === 0) return;

  console.warn(
    `[startup] ${empty.length} RAG corpus/corpora are empty. Affected features will answer 503 until seeded:`,
  );
  for (const corpus of empty) {
    console.warn(`[startup]   - ${corpus.name} (${corpus.table}) → ${corpus.command}`);
  }
  console.warn('[startup] Or seed everything at once: npm run db:setup');
}
