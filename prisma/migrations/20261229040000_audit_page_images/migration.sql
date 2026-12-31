-- The crawler and the Prisma schema already use this optional field. Some
-- databases acquired it outside the migration history.
ALTER TABLE "AuditPage" ADD COLUMN IF NOT EXISTS "images" JSONB;
