-- DropIndex
DROP INDEX "knowledge_chunks_embedding_idx";

-- AlterTable
ALTER TABLE "knowledge_chunks" ALTER COLUMN "id" DROP DEFAULT;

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
