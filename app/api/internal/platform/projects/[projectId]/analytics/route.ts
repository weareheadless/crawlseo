import { authorizePlatformCaller, noStore } from "@/lib/platform/internal-auth";
import { ConnectorError } from "@/lib/connectors/service";
import { getPlatformAnalytics } from "@/lib/connectors/analytics";
import { db } from "@/lib/db";
import { resolveProjectId } from "@/lib/platform/platform-ref";

/**
 * Search and on-site measurements for the platform, from the observations CrawlSEO already
 * saved. The platform is one read-only connection for every tenant: it names its project and
 * this route resolves that project's site, exactly as the board and brief routes do.
 *
 * The connector credential's own endpoint stays project-scoped. This one exists so the
 * platform does not need one credential per tenant, and it never calls Google or starts a sync.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const caller = await authorizePlatformCaller(req);
  if (caller instanceof Response) return caller;
  const url = new URL(req.url);
  if ([...url.searchParams.keys()].some((key) => !["startDate", "endDate"].includes(key))) {
    return noStore({ error: "Unsupported analytics query parameter" }, 400);
  }
  const startDate = url.searchParams.get("startDate") ?? undefined;
  const endDate = url.searchParams.get("endDate") ?? undefined;
  try {
    const projectId = await resolveProjectId((await params).projectId);
    if (!projectId) return noStore({ error: "Project not found" }, 404);
    if (caller.actor === "workspace-gateway") {
      if (!caller.claims.crawlseo_projects.includes(projectId)) {
        return noStore({ error: "Forbidden" }, 403);
      }
      const site = await db.site.findFirst({
        where: { projectId },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      if (site && !caller.claims.crawlseo_sites.includes(site.id)) {
        return noStore({ error: "Forbidden" }, 403);
      }
    }
    return noStore(await getPlatformAnalytics(projectId, { startDate, endDate }));
  } catch (error) {
    return noStore(
      { error: error instanceof ConnectorError ? error.message : "Connector analytics unavailable" },
      error instanceof ConnectorError ? error.status : 500,
    );
  }
}
