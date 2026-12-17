-- Platform tenant provisioning (TENANT-FROM-ZERO step 4a).
-- A retired project stays for audit, like a retired site.
ALTER TABLE "Project" ADD COLUMN "retiredAt" TIMESTAMP(3);

-- The dashboard's own site id, stored beside the CrawlSEO site so the platform
-- route is idempotent per (project, siteRef). Legacy sites keep NULL.
ALTER TABLE "Site" ADD COLUMN "siteRef" TEXT;
CREATE UNIQUE INDEX "Site_projectId_siteRef_key" ON "Site"("projectId", "siteRef");
