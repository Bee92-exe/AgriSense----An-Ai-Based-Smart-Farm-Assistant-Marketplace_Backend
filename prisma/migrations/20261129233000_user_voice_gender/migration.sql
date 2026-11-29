-- Per-user voice gender.
--
-- Written by hand rather than generated: `prisma migrate dev` needs a reachable
-- database to diff against, and there is no local Postgres in this workflow. CI
-- applies this against its service container, which is where it gets exercised.
--
-- Re-runnable, like the previous migration: CREATE TYPE is wrapped so a second
-- run does not fail, and the column uses IF NOT EXISTS. A database previously
-- populated with `prisma db push` already has both.

DO $$ BEGIN
  CREATE TYPE "VoiceGender" AS ENUM ('FEMALE', 'MALE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The default matters beyond the schema: every existing row gets FEMALE, which
-- is the voice they were already hearing. A nullable column with no default
-- would leave the TTS endpoint guessing for every current user.
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "voiceGender" "VoiceGender" NOT NULL DEFAULT 'FEMALE';
