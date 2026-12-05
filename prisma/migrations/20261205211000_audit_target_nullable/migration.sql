-- A platform-wide action has no single row to point at.
ALTER TABLE "AdminAuditLog" ALTER COLUMN "targetId" DROP NOT NULL;
