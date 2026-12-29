-- A parked task without a recorded owner approval must return to review.
ALTER TABLE "AgentTask" ADD COLUMN "pageApproval" JSONB;
