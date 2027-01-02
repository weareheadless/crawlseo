CREATE TABLE "MarketingAcceptedTask" (
    "acceptanceId" TEXT NOT NULL,
    "decisionId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "siteRef" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "actionRevision" INTEGER NOT NULL,
    "acceptedBy" TEXT NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL,
    "binding" JSONB NOT NULL,

    CONSTRAINT "MarketingAcceptedTask_pkey" PRIMARY KEY ("acceptanceId"),
    CONSTRAINT "MarketingAcceptedTask_positive_action_revision" CHECK ("actionRevision" > 0)
);

CREATE UNIQUE INDEX "MarketingAcceptedTask_decisionId_key" ON "MarketingAcceptedTask"("decisionId");
CREATE UNIQUE INDEX "MarketingAcceptedTask_taskId_key" ON "MarketingAcceptedTask"("taskId");
CREATE UNIQUE INDEX "MarketingAcceptedTask_actionId_actionRevision_key" ON "MarketingAcceptedTask"("actionId", "actionRevision");

ALTER TABLE "MarketingAcceptedTask" ADD CONSTRAINT "MarketingAcceptedTask_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "MarketingAcceptedTask" ADD CONSTRAINT "MarketingAcceptedTask_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "MarketingAcceptedTask" ADD CONSTRAINT "MarketingAcceptedTask_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "Opportunity"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "MarketingAcceptedTask" ADD CONSTRAINT "MarketingAcceptedTask_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "MarketingAcceptedTask" ADD CONSTRAINT "MarketingAcceptedTask_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "ResearchAction"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
