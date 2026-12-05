-- Admin moderation, collection controls and saved crop advice.
--
-- Additive only: two defaulted columns, three new tables. Nothing is dropped or
-- rewritten, so existing rows and the running API keep working while it deploys.

-- AlterTable
ALTER TABLE "NewsItem" ADD COLUMN     "hidden" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "hidden" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "NewsSource" (
    "id" UUID NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "url" TEXT NOT NULL,
    "type" VARCHAR(30) NOT NULL DEFAULT 'news_portal',
    "format" VARCHAR(10) NOT NULL DEFAULT 'rss',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastRunAt" TIMESTAMP(3),
    "lastRunOk" BOOLEAN,
    "lastError" TEXT,
    "itemsLastRun" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NewsSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformSetting" (
    "id" VARCHAR(20) NOT NULL DEFAULT 'singleton',
    "commissionPercent" INTEGER NOT NULL DEFAULT 5,
    "autoApproveFarmers" BOOLEAN NOT NULL DEFAULT false,
    "maintenance" BOOLEAN NOT NULL DEFAULT false,
    "supportPhone" VARCHAR(30) NOT NULL DEFAULT '',
    "broadcastBanner" TEXT NOT NULL DEFAULT '',
    "collectionIntervalHours" INTEGER NOT NULL DEFAULT 24,
    "collectionEnabled" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CropRecommendation" (
    "id" UUID NOT NULL,
    "farmerId" UUID NOT NULL,
    "district" VARCHAR(120) NOT NULL,
    "soilType" VARCHAR(60) NOT NULL,
    "season" VARCHAR(40) NOT NULL,
    "weatherIncluded" BOOLEAN NOT NULL DEFAULT false,
    "results" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CropRecommendation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NewsSource_active_idx" ON "NewsSource"("active");

-- CreateIndex
CREATE INDEX "CropRecommendation_farmerId_createdAt_idx" ON "CropRecommendation"("farmerId", "createdAt");

-- AddForeignKey
ALTER TABLE "CropRecommendation" ADD CONSTRAINT "CropRecommendation_farmerId_fkey" FOREIGN KEY ("farmerId") REFERENCES "Farmer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
