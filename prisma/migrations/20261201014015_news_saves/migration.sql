-- NOTE: `prisma migrate dev` also emitted two statements here that must not
-- run:
--
--   DROP INDEX "knowledge_chunks_embedding_idx";
--   ALTER TABLE "knowledge_chunks" ALTER COLUMN "id" DROP DEFAULT;
--
-- Neither object can be expressed in schema.prisma — the index is HNSW over an
-- `Unsupported("vector(768)")` column, and the id default is hand-written SQL —
-- so Prisma treats them as drift and tries to remove them on every migration.
-- Dropping the index turns every unfiltered advice lookup into a sequential scan
-- over the embeddings, and dropping the default breaks `seed:knowledge`, whose
-- INSERT omits `id` and relies on `gen_random_uuid()`.
--
-- The default is now declared as `dbgenerated` in schema.prisma so Prisma knows
-- about it. The index is still invisible to Prisma: if a future migration emits
-- a DROP for it, delete that statement before committing.

-- CreateTable
CREATE TABLE "NewsSave" (
    "newsId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "savedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NewsSave_pkey" PRIMARY KEY ("newsId","userId")
);

-- CreateIndex
CREATE INDEX "NewsSave_userId_savedAt_idx" ON "NewsSave"("userId", "savedAt");

-- AddForeignKey
ALTER TABLE "NewsSave" ADD CONSTRAINT "NewsSave_newsId_fkey" FOREIGN KEY ("newsId") REFERENCES "NewsItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NewsSave" ADD CONSTRAINT "NewsSave_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
