ALTER TABLE "ResearchRun" ADD COLUMN "dispatchJobKey" TEXT;

-- A scheduled retry already queued before deployment must keep its identity.
UPDATE "ResearchRun" r
SET "dispatchJobKey" = j."idempotencyKey"
FROM "Job" j
WHERE r."status" IN ('QUEUED', 'RUNNING')
  AND r.kind = 'MARKET' AND r.trigger = 'SCHEDULED' AND r."scheduleKey" IS NOT NULL
  AND r."siteId" = j."siteId" AND r."projectId" = j."projectId"
  AND j.kind = 'RESEARCH_RUN' AND j.status IN ('PENDING', 'RUNNING')
  AND j."maxAttempts" = 1 AND j."idempotencyKey" = 'research-run:' || r.id || ':retry'
  AND j.payload = jsonb_build_object('researchRunId', r.id);
