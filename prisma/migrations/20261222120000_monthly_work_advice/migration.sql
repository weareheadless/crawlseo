-- Monthly analyst advice about owner-accepted or in-progress work.
--
-- Accepted work is never rewound by a review re-run. A recommendation to stop,
-- close or change an accepted card or initiative is stored here as a proposal
-- the owner can accept or dismiss; nothing changes state when the review saves.

-- CreateTable
CREATE TABLE "MonthlyWorkAdvice" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "recommendedChange" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MonthlyWorkAdvice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MonthlyWorkAdvice_reviewId_targetType_targetId_action_key" ON "MonthlyWorkAdvice"("reviewId", "targetType", "targetId", "action");

-- CreateIndex
CREATE INDEX "MonthlyWorkAdvice_siteId_status_idx" ON "MonthlyWorkAdvice"("siteId", "status");

-- CreateIndex
CREATE INDEX "MonthlyWorkAdvice_projectId_targetType_targetId_idx" ON "MonthlyWorkAdvice"("projectId", "targetType", "targetId");

-- AddForeignKey
ALTER TABLE "MonthlyWorkAdvice" ADD CONSTRAINT "MonthlyWorkAdvice_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "MonthlySiteReview"("id") ON DELETE CASCADE ON UPDATE CASCADE;
