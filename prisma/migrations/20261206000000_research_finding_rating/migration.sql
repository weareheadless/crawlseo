-- The owner's judgement on one research finding, kept durably so the proposal
-- prompt can cite it as a fact ("the owner marked this relevant / not for us,
-- with reasons"). Additive: one optional row per finding, upserted by finding.
-- CreateEnum
CREATE TYPE "ResearchFindingRatingValue" AS ENUM ('relevant', 'ignored');

-- CreateTable
CREATE TABLE "ResearchFindingRating" (
    "id" TEXT NOT NULL,
    "findingId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "rating" "ResearchFindingRatingValue" NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResearchFindingRating_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ResearchFindingRating_findingId_key" ON "ResearchFindingRating"("findingId");

-- CreateIndex
CREATE INDEX "ResearchFindingRating_siteId_rating_idx" ON "ResearchFindingRating"("siteId", "rating");

-- AddForeignKey
ALTER TABLE "ResearchFindingRating" ADD CONSTRAINT "ResearchFindingRating_findingId_fkey" FOREIGN KEY ("findingId") REFERENCES "ResearchFinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResearchFindingRating" ADD CONSTRAINT "ResearchFindingRating_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;
