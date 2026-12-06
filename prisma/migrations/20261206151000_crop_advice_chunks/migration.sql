-- Crop-advice corpus for the farmer recommendation pipeline.
--
-- One row per (crop, soil, season). The pipeline filters on the exact pair the
-- farmer chose and ranks the survivors by cosine similarity, so the index on
-- (soil, season) is the one that carries the query; the HNSW index ranks inside
-- the filtered set as the corpus grows.

CREATE TABLE IF NOT EXISTS "crop_advice_chunks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "chunk_id" VARCHAR(120) NOT NULL,
    "crop_key" VARCHAR(60) NOT NULL,
    "name_bn" VARCHAR(120) NOT NULL,
    "name_en" VARCHAR(120) NOT NULL,
    "image_url" TEXT NOT NULL,
    "description_bn" TEXT NOT NULL,
    "soil" VARCHAR(60) NOT NULL,
    "season" VARCHAR(40) NOT NULL,
    "content" TEXT NOT NULL,
    "metadata" JSONB,
    "embedding" vector(768),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "crop_advice_chunks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "crop_advice_chunks_chunk_id_key"
  ON "crop_advice_chunks"("chunk_id");

CREATE INDEX IF NOT EXISTS "crop_advice_chunks_soil_season_idx"
  ON "crop_advice_chunks"("soil", "season");

CREATE INDEX IF NOT EXISTS "crop_advice_chunks_crop_key_idx"
  ON "crop_advice_chunks"("crop_key");

CREATE INDEX IF NOT EXISTS "crop_advice_chunks_embedding_idx"
  ON "crop_advice_chunks" USING hnsw ("embedding" vector_cosine_ops);
