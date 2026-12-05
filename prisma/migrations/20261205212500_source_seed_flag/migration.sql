-- The env feeds are a first-run default, not a floor.
ALTER TABLE "PlatformSetting" ADD COLUMN "sourcesSeeded" BOOLEAN NOT NULL DEFAULT false;
UPDATE "PlatformSetting" SET "sourcesSeeded" = true;
