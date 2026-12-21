import { db } from "@/lib/db";
import { authorizePlatformCaller, noStore } from "@/lib/platform/internal-auth";
import { decisionView } from "@/lib/opportunities/decision-view";
import { decisionReady } from "@/lib/platform/decision-ready";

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
 *
 * Each row is re-read from the stored decision, because the two fields a prompt needs are not
 * on the board row: they live on the validated decision and the score's `worth`, exactly where
 * `readWorkBrief` reads them. The decision has been written in three shapes, so `decisionView`
 * reads it — a projection that knows one shape reports "no action" for the other two, and the
 * platform then shows a board of ideas none of which says what to change.
 */
const LIMIT_MAX = 100;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const caller = await authorizePlatformCaller(req);
  if (caller instanceof Response) return caller;

  const { projectId } = await params;
  if (
    caller.actor === "workspace-gateway" &&
    !caller.claims.crawlseo_projects.includes(projectId)
  ) {
    return noStore({ error: "Forbidden" }, 403);
  }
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
    select: { id: true, domain: true },
    orderBy: { createdAt: "asc" },
  });
  if (!site) return noStore({ error: "Project has no site" }, 404);
  if (
    caller.actor === "workspace-gateway" &&
    !caller.claims.crawlseo_sites.includes(site.id)
  ) {
    return noStore({ error: "Forbidden" }, 403);
  }

  // An accepted monthly initiative is one item for the whole outcome, not one per attached
  // card: project it onto the same board and remove its cards from the card rows.
  const { readPlatformInitiativeProjection } = await import("@/lib/opportunities/monthly-initiative-platform");
  const initiativeProjection = await readPlatformInitiativeProjection(db, {
    projectId,
    siteId: site.id,
    domain: site.domain,
  });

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
    extraRows: initiativeProjection.rows,
    excludeIds: initiativeProjection.excludeIds,
  });

  const ids = board.opportunities.filter((row) => row.outcome === undefined && !row.initiativeId).map((row) => row.id);
  const detail = ids.length
    ? await db.opportunity.findMany({
        where: { id: { in: ids } },
        select: { id: true, recommendationDecision: true, scoreInputs: true },
      })
    : [];
  const detailById = new Map(detail.map((row) => [row.id, row]));

  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;

  const items = board.opportunities.map((row) => {
    const found = detailById.get(row.id);
    // The board's own anchor still wins when it has one.
    const view = decisionView(found?.recommendationDecision);
    const worth = ((found?.scoreInputs ?? {}) as { worth?: Record<string, unknown> }).worth ?? {};
    const item = {
      id: row.id,
      title: row.title,
      summary: row.summary,
      status: row.status,
      type: row.type,
      pageUrl: row.pageUrl ?? view.pageUrl,
      newPage: row.newPage ?? view.newPage,
      action: view.action ?? row.action,
      successMeasure: view.successMeasure ?? row.successMeasure ?? text(worth.successMeasure),
      // The board's own order is only explicable if the client can see what it is ordered by:
      // the evidence class, the score, and the measured query behind the row.
      evidenceClass: row.evidenceClass,
      score: row.score,
      queries: row.queries,
      evidence: row.evidence,
      firstDetectedAt: row.firstDetectedAt,
      updatedAt: row.updatedAt,
      ...(row.outcome !== undefined
        ? {
            initiativeId: row.initiativeId ?? row.id,
            outcome: row.outcome,
            pages: row.pages ?? [],
            doneWhen: row.doneWhen ?? "",
            reviewDate: row.reviewDate ?? null,
            editorialRules: row.editorialRules ?? [],
            attachedCards: row.attachedCards ?? [],
            size: row.size ?? null,
            priority: row.priority ?? null,
          }
        : {}),
    };
    return { ...item, decisionReady: decisionReady(item) };
  });

  return noStore({
    total: board.matched,
    counts: board.counts,
    items,
    nextCursor: board.nextCursor,
  });
}
