import { db } from "@/lib/db";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";
import { decisionReady } from "@/lib/platform/decision-ready";

/**
 * Opportunities for the platform, as a projection of the same board the product shows.
 *
 * The board is per site, so the project's oldest site is used exactly as `readWorkBrief` does:
 * one project is one customer, and a project with more than one site must not silently show
 * the newest site's rows. `total` is the whole count for the filter, which is why pagination
 * uses the board's own cursor over the full set.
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
  const limit = Math.min(LIMIT_MAX, Math.max(1, Number(url.searchParams.get("limit") ?? "25") || 25));

  const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) return noStore({ error: "Project not found" }, 404);

  const site = await db.site.findFirst({
    where: { projectId },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  if (!site) return noStore({ error: "Project has no site" }, 404);

  // The board owns the order (evidence class, then score, then oldest) and its cursor; the
  // platform must not re-sort, or a projection would outrank a measurement.
  const { readOpportunityBoard } = await import("@/lib/opportunities/board");
  const board = await readOpportunityBoard(db, projectId, {
    siteId: site.id,
    status: (status as Parameters<typeof readOpportunityBoard>[2]["status"]) ?? undefined,
    limit,
    cursor: url.searchParams.get("cursor") ?? undefined,
  });

  // The two fields a prompt needs are not on the board row: they live on the validated
  // decision and the score's `worth`, exactly where `readWorkBrief` reads them.
  const ids = board.opportunities.map((row) => row.id);
  const detail = ids.length
    ? await db.opportunity.findMany({
        where: { id: { in: ids } },
        select: { id: true, recommendationDecision: true, scoreInputs: true },
      })
    : [];
  const detailById = new Map(detail.map((row) => [row.id, row]));

  const items = board.opportunities.map((row) => {
    const found = detailById.get(row.id);
    const decision = (found?.recommendationDecision ?? {}) as Record<string, unknown>;
    const worth = ((found?.scoreInputs ?? {}) as { worth?: Record<string, unknown> }).worth ?? {};
    const text = (value: unknown): string | null =>
      typeof value === "string" && value.trim() ? value.trim() : null;
    const item = {
      id: row.id,
      title: row.title,
      summary: row.summary,
      status: row.status,
      type: row.type,
      pageUrl: row.pageUrl,
      newPage: row.newPage,
      action: text(decision.action),
      successMeasure: text(decision.successMeasure) ?? text(worth.successMeasure),
    };
    return { ...item, decisionReady: decisionReady(item) };
  });

  return noStore({ total: board.counts.total ?? items.length, items, nextCursor: board.nextCursor });
}
