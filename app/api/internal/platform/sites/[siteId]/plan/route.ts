import { buildPlanBoard } from "@/lib/plan/board";
import { readPlanForSite } from "@/lib/plan/read";
import { db } from "@/lib/db";
import { resolveSiteId } from "@/lib/platform/platform-ref";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * The site's plan board for the platform.
 *
 * The board is CrawlSEO's plan in CrawlSEO's order: one card per job (plus
 * segment-level items and pages with no job), the first unfinished ladder step,
 * attached open opportunities, "This month", finished work and "Outside the
 * plan". The platform renders this answer as it is and never re-ranks or
 * recomputes it; a decision on an item comes back through the decide route and
 * CrawlSEO owns the recorded decision.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const siteId = await resolveSiteId((await params).siteId);
  if (!siteId) return noStore({ error: "Site not found" }, 404);

  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, domain: true, retiredAt: true },
  });
  if (!site) return noStore({ error: "Site not found" }, 404);

  const plan = await readPlanForSite(db as never, site.id);
  const board = buildPlanBoard(plan);
  return noStore({ siteId: site.id, domain: site.domain, retiredAt: site.retiredAt, board });
}
