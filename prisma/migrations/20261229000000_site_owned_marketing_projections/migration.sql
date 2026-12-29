BEGIN;

ALTER TABLE "Opportunity" ADD COLUMN "siteId" TEXT REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "DemandMapCluster" ADD COLUMN "siteId" TEXT REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Include retired sites in the count. Never transfer their history to a surviving site.
WITH sole AS (
  SELECT "projectId", min(id) AS site FROM "Site" GROUP BY "projectId" HAVING count(*) = 1
)
UPDATE "DemandMapCluster" c SET "siteId" = sole.site FROM sole WHERE c."projectId" = sole."projectId";

-- Shared projects: a slug alone is not an owner. Only adopt a cluster if all
-- membership observations agree, including superseded observations.
WITH membership AS (
  SELECT "projectId", dimensions->>'cluster' AS slug, min("siteId") AS site
  FROM "EvidenceRecord" WHERE kind = 'keyword_universe_membership'
  GROUP BY "projectId", dimensions->>'cluster'
  HAVING count(DISTINCT "siteId") = 1 AND count("siteId") = count(*)
)
UPDATE "DemandMapCluster" c SET "siteId" = m.site
FROM membership m JOIN "Site" s ON s.id = m.site AND s."projectId" = m."projectId"
WHERE c."siteId" IS NULL AND c."projectId" = m."projectId" AND c.slug = m.slug;

-- Retain every decision, task and edge in place. Conflicting evidence, shared
-- cards with no direct ownership and project-only history remain unassigned.
WITH sole AS (
  SELECT "projectId", min(id) AS site FROM "Site" GROUP BY "projectId" HAVING count(*) = 1
), links AS (
  SELECT o.id, s.site FROM "Opportunity" o JOIN sole s USING ("projectId")
  UNION ALL
  SELECT "opportunityId", "siteId" FROM "OpportunityExecution"
  UNION ALL
  SELECT o.id, r."siteId" FROM "Opportunity" o
    JOIN "MonthlyInitiative" i ON i.id = o."initiativeId"
    JOIN "MonthlySiteReview" r ON r.id = i."reviewId"
  UNION ALL
  SELECT o.id, e."siteId" FROM "Opportunity" o JOIN "EvidenceRecord" e ON e.id = o."recommendationEvidenceId"
  UNION ALL
  SELECT a."toId", e."siteId" FROM "EvidenceEdge" a JOIN "EvidenceRecord" e ON e.id = a."fromId"
    WHERE a."fromType" = 'evidence_record' AND a."toType" = 'opportunity'
  UNION ALL
  SELECT o.id, c."siteId" FROM "Opportunity" o JOIN "DemandMapCluster" c ON c.id = o."clusterId"
), owners AS (
  SELECT id, min(site) AS site FROM links GROUP BY id HAVING count(DISTINCT site) = 1
)
UPDATE "Opportunity" o SET "siteId" = a.site FROM owners a JOIN "Site" s ON s.id = a.site
WHERE o.id = a.id AND o."projectId" = s."projectId";

DROP INDEX "Opportunity_projectId_dedupKey_key";
DROP INDEX "DemandMapCluster_projectId_slug_key";
DROP INDEX "DemandMapCluster_projectId_identityKey_key";
CREATE UNIQUE INDEX "Opportunity_projectId_siteId_dedupKey_key" ON "Opportunity"("projectId", "siteId", "dedupKey");
CREATE UNIQUE INDEX "DemandMapCluster_projectId_siteId_slug_key" ON "DemandMapCluster"("projectId", "siteId", "slug");
CREATE UNIQUE INDEX "DemandMapCluster_projectId_siteId_identityKey_key" ON "DemandMapCluster"("projectId", "siteId", "identityKey");

COMMIT;
