-- Monthly site review (docs/opportunities-improvement-plan.md §1, §2)
--
-- Two tables and one nullable column. A review stores the pack it read, the
-- review it produced and whether the review passed validation, so a failure is
-- reproducible rather than lost. An initiative exists only so a card can attach
-- to it; accepting it is the existing Opportunity accept flow.

-- CreateEnum
CREATE TYPE "MonthlySiteReviewStatus" AS ENUM ('valid', 'failed');

-- AlterTable
ALTER TABLE "Opportunity" ADD COLUMN "initiativeId" TEXT;

-- CreateTable
CREATE TABLE "MonthlySiteReview" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "cutoff" TIMESTAMP(3) NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "status" "MonthlySiteReviewStatus" NOT NULL,
    "pack" JSONB NOT NULL,
    "packHash" TEXT NOT NULL,
    "review" JSONB,
    "validationErrors" JSONB,
    "model" TEXT,
    "toolCalls" INTEGER NOT NULL DEFAULT 0,
    "paidCalls" INTEGER NOT NULL DEFAULT 0,
    "costMicros" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MonthlySiteReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MonthlyInitiative" (
    "id" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "pages" JSONB NOT NULL,
    "evidence" JSONB NOT NULL,
    "successMeasure" TEXT NOT NULL,
    "reviewDate" TIMESTAMP(3) NOT NULL,
    "size" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MonthlyInitiative_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MonthlySiteReview_projectId_cutoff_idx" ON "MonthlySiteReview"("projectId", "cutoff");

-- CreateIndex
CREATE INDEX "MonthlySiteReview_siteId_cutoff_idx" ON "MonthlySiteReview"("siteId", "cutoff");

-- CreateIndex
CREATE UNIQUE INDEX "MonthlySiteReview_siteId_cutoff_key" ON "MonthlySiteReview"("siteId", "cutoff");

-- CreateIndex
CREATE UNIQUE INDEX "MonthlyInitiative_reviewId_key_key" ON "MonthlyInitiative"("reviewId", "key");

-- CreateIndex
CREATE INDEX "MonthlyInitiative_reviewId_idx" ON "MonthlyInitiative"("reviewId");

-- CreateIndex
CREATE INDEX "Opportunity_initiativeId_idx" ON "Opportunity"("initiativeId");

-- AddForeignKey
ALTER TABLE "Opportunity" ADD CONSTRAINT "Opportunity_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "MonthlyInitiative"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MonthlySiteReview" ADD CONSTRAINT "MonthlySiteReview_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MonthlySiteReview" ADD CONSTRAINT "MonthlySiteReview_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MonthlyInitiative" ADD CONSTRAINT "MonthlyInitiative_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "MonthlySiteReview"("id") ON DELETE CASCADE ON UPDATE CASCADE;
