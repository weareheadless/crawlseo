import { db } from "@/lib/db";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * Opportunities for the platform, as a projection of the same board the product shows.
 *
 * The board is per site, so the project's oldest site is used exactly as `readWorkBrief` does:
 * one project is one customer, and a project with more than one site must not silently show
 * the newest site's rows.
 *
 * `counts` is the whole project — 42 new, 827 set aside — while `total` is what the request's
 * filters match. A client needs both to say "showing 25 of 42" without counting a page and
 * calling it the project.
 */
const LIMIT_MAX = 100;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const { projectId } = await params;
  const url = new URL(req.url);
  const status = url.searchParams.get("status");
  const type = url.searchParams.get("type");
  const ready = url.searchParams.get("ready") === "1";
  const open = url.searchParams.get("open") === "1";
  const limit = Math.min(LIMIT_MAX, Math.max(1, Number(url.searchParams.get("limit") ?? "25") || 25));

  const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) return noStore({ error: "Project not found" }, 404);

  const site = await db.site.findFirst({
    where: { projectId },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  if (!site) return noStore({ error: "Project has no site" }, 404);

  // The board owns the order (evidence class, then score, then oldest), its cursor and the
  // decision-ready check; the platform must not re-sort, or a projection would outrank a
  // measurement.
  const { readOpportunityBoard } = await import("@/lib/opportunities/board");
  const board = await readOpportunityBoard(db, projectId, {
    siteId: site.id,
    status: (status as Parameters<typeof readOpportunityBoard>[2]["status"]) ?? undefined,
    type: type ?? undefined,
    ready,
    open,
    limit,
    cursor: url.searchParams.get("cursor") ?? undefined,
  });

  return noStore({
    total: board.matched,
    counts: board.counts,
    items: board.opportunities,
    nextCursor: board.nextCursor,
  });
}
