import { authorizePlatformCaller, noStore } from "@/lib/platform/internal-auth";
import { ConnectorError } from "@/lib/connectors/service";
import { getPlatformAnalytics } from "@/lib/connectors/analytics";
import { db } from "@/lib/db";
import { PlatformHttpError } from "@/lib/platform/http-error";
import { resolveExactPlatformScope, resolveProjectId } from "@/lib/platform/platform-ref";

/**
 * Search and on-site measurements for the platform, from the observations CrawlSEO already
 * saved. An explicit platform site reference must resolve to one active site in that project;
 * callers that omit it retain the legacy oldest-site read.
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
  if ([...url.searchParams.keys()].some((key) => !["startDate", "endDate", "siteId"].includes(key))) {
    return noStore({ error: "Unsupported analytics query parameter" }, 400);
  }
  const startDate = url.searchParams.get("startDate") ?? undefined;
  const endDate = url.searchParams.get("endDate") ?? undefined;
  const siteRefs = url.searchParams.getAll("siteId");
  try {
    const projectRef = (await params).projectId;
    const scope = siteRefs.length ? await resolveExactPlatformScope(projectRef, siteRefs) : null;
    const projectId = scope ? scope.project : await resolveProjectId(projectRef);
    if (!projectId) return noStore({ error: "Project not found" }, 404);
    let siteId = scope?.site;
    if (caller.actor === "workspace-gateway") {
      if (!caller.claims.crawlseo_projects.includes(projectId)) {
        return noStore({ error: "Forbidden" }, 403);
      }
      siteId ??= (await db.site.findFirst({
        where: { projectId },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      }))?.id;
      if (!siteId) return noStore({ error: "Project has no site" }, 404);
      if (!caller.claims.crawlseo_sites.includes(siteId)) {
        return noStore({ error: "Forbidden" }, 403);
      }
    }
    return noStore(await getPlatformAnalytics(projectId, { startDate, endDate }, siteId));
  } catch (error) {
    if (error instanceof PlatformHttpError) return noStore({ error: error.message }, error.status);
    return noStore(
      { error: error instanceof ConnectorError ? error.message : "Connector analytics unavailable" },
      error instanceof ConnectorError ? error.status : 500,
    );
  }
}
