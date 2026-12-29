import { db } from "@/lib/db";

/**
 * Resolve the site a project-scoped MCP caller represents. A project may hold
 * both a locally managed production site and an externally bound tenant site
 * The active binding identifies the tenant only when it is unique.
 */
export async function projectSite(projectId: string) {
  const select = { id: true, domain: true, gscProperty: true, userId: true } as const;
  if (!projectId?.trim()) throw new Error("Project identity is required");
  const owner = { projectId, retiredAt: null, project: { retiredAt: null } };
  const bound = await db.site.findMany({
    where: { ...owner, connectorBinding: { is: { status: "ACTIVE" } } },
    select,
    take: 2,
  });
  const sites = bound.length ? bound : await db.site.findMany({
    where: owner,
    select,
    take: 2,
  });
  if (sites.length > 1) throw new Error("Project has multiple sites and no unique active binding");
  if (!sites.length) throw new Error("Project has no site");
  return sites[0];
}
