-- The pictures a crawled page shows, not only how many there are.
ALTER TABLE "AuditPage" ADD COLUMN IF NOT EXISTS "images" JSONB;
