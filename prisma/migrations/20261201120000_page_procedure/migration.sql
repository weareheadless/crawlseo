CREATE TABLE IF NOT EXISTS "PageProcedure" (
  "id" TEXT NOT NULL,
  "contentHash" TEXT NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "steps" JSONB,
  "rules" JSONB,
  "language" TEXT,
  "teaches" TEXT,
  "model" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PageProcedure_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PageProcedure_contentHash_key" ON "PageProcedure"("contentHash");
CREATE INDEX IF NOT EXISTS "PageProcedure_sourceUrl_idx" ON "PageProcedure"("sourceUrl");
