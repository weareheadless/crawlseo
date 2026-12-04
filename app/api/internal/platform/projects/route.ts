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
      sites: { select: { id: true, domain: true, retiredAt: true }, orderBy: { createdAt: "asc" } },
    },
    orderBy: { createdAt: "asc" },
  });

  return noStore({
    items: projects.map((project) => ({
      id: project.id,
      externalProjectId: project.externalProjectId,
      name: project.name,
      status: project.status,
      sites: project.sites.map((site) => ({ id: site.id, domain: site.domain, retiredAt: site.retiredAt })),
    })),
  });
}
