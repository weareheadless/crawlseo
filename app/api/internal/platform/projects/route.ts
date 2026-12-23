import { db } from "@/lib/db";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * The customer registry's Read side: the platform's `crawlseo_project` binding is a project id.
 *
 * `externalProjectId` is included because the seed reads it, but the binding value is always
 * `id`: external ids have been renamed before, and a mapping keyed on a display name would
 * break silently.
 */
export async function GET(req: Request): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const projects = await db.project.findMany({
    select: {
      id: true,
      externalProjectId: true,
      name: true,
      status: true,
      retiredAt: true,
      workspaceId: true,
      sites: { select: { id: true, domain: true, siteRef: true, retiredAt: true }, orderBy: { createdAt: "asc" } },
    },
    orderBy: { createdAt: "asc" },
  });
  // Last activity is the newest job CrawlSEO ran for the project: the reconciler reads it to
  // tell a resting tenant from an abandoned one.
  const activity = await db.job.groupBy({ by: ["projectId"], _max: { updatedAt: true } });
  const lastActivity = new Map(activity.map((row) => [row.projectId, row._max.updatedAt]));

  return noStore({
    items: projects.map((project) => ({
      id: project.id,
      externalProjectId: project.externalProjectId,
      name: project.name,
      status: project.status,
      retiredAt: project.retiredAt,
      workspaceId: project.workspaceId,
      lastActivityAt: lastActivity.get(project.id) ?? null,
      sites: project.sites.map((site) => ({
        id: site.id,
        domain: site.domain,
        siteRef: site.siteRef,
        retiredAt: site.retiredAt,
      })),
    })),
  });
}
