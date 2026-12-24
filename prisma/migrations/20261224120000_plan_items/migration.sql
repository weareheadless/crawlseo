-- CreateTable
CREATE TABLE "PlanItem" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "reviewId" TEXT,
    "key" TEXT NOT NULL,
    "segment" TEXT,
    "role" TEXT NOT NULL,
    "targetUrl" TEXT,
    "newPage" BOOLEAN NOT NULL DEFAULT false,
    "jobSlug" TEXT,
    "pages" JSONB NOT NULL DEFAULT '[]',
    "source" TEXT NOT NULL DEFAULT 'hole',
    "hole" TEXT,
    "measure" TEXT NOT NULL,
    "baseline" JSONB NOT NULL,
    "doneWhen" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'proposed',
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlanItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlanItem_projectId_status_idx" ON "PlanItem"("projectId", "status");

-- CreateIndex
CREATE INDEX "PlanItem_siteId_status_idx" ON "PlanItem"("siteId", "status");

-- CreateIndex
CREATE INDEX "PlanItem_reviewId_idx" ON "PlanItem"("reviewId");

-- CreateIndex
CREATE UNIQUE INDEX "PlanItem_siteId_key_key" ON "PlanItem"("siteId", "key");

-- AddForeignKey
ALTER TABLE "PlanItem" ADD CONSTRAINT "PlanItem_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanItem" ADD CONSTRAINT "PlanItem_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanItem" ADD CONSTRAINT "PlanItem_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "MonthlySiteReview"("id") ON DELETE SET NULL ON UPDATE CASCADE;

