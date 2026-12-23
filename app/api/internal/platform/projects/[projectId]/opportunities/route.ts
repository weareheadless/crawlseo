import { db } from "@/lib/db";
import { resolveProjectId } from "@/lib/platform/platform-ref";
import { authorizePlatformCaller, noStore } from "@/lib/platform/internal-auth";
import { decisionView } from "@/lib/opportunities/decision-view";
import { decisionReady, readReviewDecisionContext, selectReviewCard } from "@/lib/platform/decision-ready";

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

  const projectId = await resolveProjectId((await params).projectId);
  if (!projectId) return noStore({ error: "Project not found" }, 404);
  if (
    caller.actor === "workspace-gateway" &&
    !caller.claims.crawlseo_projects.includes(projectId)
  ) {
    return noStore({ error: "Forbidden" }, 403);
  }
  const url = new URL(req.url);
  const statusParam = url.searchParams.get("status");
  const status = statusParam && statusParam.trim() ? statusParam.trim() : null;
  const type = url.searchParams.get("type");
  const readyParam = url.searchParams.get("ready") === "1";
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

  // The review lists its cards, not its initiatives: open cards are ordered by the
  // latest review's initiative order (then evidence/score within an initiative, then
  // unattached cards), and each attached card carries its initiative's context.
  const { readReviewCardOrder } = await import("@/lib/opportunities/monthly-initiative-platform");
  const reviewOrder = await readReviewCardOrder(db, {
    projectId,
    siteId: site.id,
  });

  const reviewDecisionContext = await readReviewDecisionContext(db, {
    projectId,
    siteId: site.id,
    siteDomain: site.domain,
  });
  const hasValidReview = reviewOrder.reviewId !== null || reviewDecisionContext.hasReview;

  // The platform's default listings (open work, or detected proposals) show only
  // rows a person can act on once the site has a valid monthly review. Explicit
  // status views stay complete: history (parked/delivered/closed), and explicit
  // accepted/in-progress views, must remain visible even when a row is not
  // decision-ready. Projects without a valid review keep their existing board.
  // The filter is passed to the board so it runs before ranking and pagination.
  const defaultDecisionListing =
    hasValidReview &&
    ((open && status === null) || status === "detected");
  const ready = readyParam || defaultDecisionListing;
  const reviewDecisionBlocks = reviewDecisionContext.blocks;

  // The board owns the order (CrawlSEO's review-aware order when a review exists,
  // otherwise evidence class then score), its cursor and the decision-ready check; the
  // platform must not re-sort.
  const { readOpportunityBoard } = await import("@/lib/opportunities/board");
  const board = await readOpportunityBoard(db, projectId, {
    siteId: site.id,
    status: (status as Parameters<typeof readOpportunityBoard>[2]["status"]) ?? undefined,
    type: type ?? undefined,
    ready,
    open,
    limit,
    cursor: url.searchParams.get("cursor") ?? undefined,
    excludeIds: reviewOrder.excludeIds,
    cardOrder: reviewOrder,
    reviewDecisionBlocks,
    reviewContext: reviewDecisionContext,
  });

  const ids = board.opportunities.map((row) => row.id);
  const detail = ids.length
    ? await db.opportunity.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          status: true,
          detectedBy: true,
          initiativeId: true,
          recommendationDecision: true,
          scoreInputs: true,
        },
      })
    : [];
  const detailById = new Map(detail.map((row) => [row.id, row]));

  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;

  const items = board.opportunities.map((row) => {
    const found = detailById.get(row.id);
    // The board's own anchor still wins when it has one.
    const view = decisionView(found?.recommendationDecision);
    const selection = selectReviewCard(reviewDecisionContext, {
      id: row.id,
      status: found?.status ?? row.status,
      initiativeId: found?.initiativeId ?? row.initiativeId ?? null,
      detectedBy: found?.detectedBy ?? null,
      recommendationDecision: found?.recommendationDecision,
      scoreInputs: found?.scoreInputs,
    });
    const executable = selection.executable;
    const worth = ((found?.scoreInputs ?? {}) as { worth?: Record<string, unknown> }).worth ?? {};
    const item = {
      id: row.id,
      title: row.title,
      summary: row.summary,
      status: row.status,
      type: row.type,
      pageUrl: row.pageUrl ?? view.pageUrl,
      newPage: row.newPage ?? view.newPage,
      action: executable ? view.action ?? row.action : null,
      doneWhen: executable
        ? text((found?.recommendationDecision as { doneWhen?: unknown } | null)?.doneWhen)
        : null,
      successMeasure: executable
        ? view.successMeasure ?? row.successMeasure ?? text(worth.successMeasure)
        : null,
      // The board's own order is only explicable if the client can see what it is ordered by:
      // the evidence class, the score, and the measured query behind the row.
      evidenceClass: row.evidenceClass,
      score: row.score,
      queries: row.queries,
      evidence: row.evidence,
      firstDetectedAt: row.firstDetectedAt,
      updatedAt: row.updatedAt,
      // CrawlSEO's order: 1..n over the rows this request matches, before limit.
      rank: row.rank,
      ...(row.initiativeKey
        ? {
            initiativeId: row.initiativeId ?? null,
            initiativeKey: row.initiativeKey,
            initiativeTitle: row.initiativeTitle ?? null,
            initiativePriority: row.initiativePriority ?? null,
          }
        : {}),
    };
    return {
      ...item,
      decisionReady: decisionReady(
        { ...item, scoreInputs: found?.scoreInputs, reviewBlocked: selection.reviewBlocked },
        found?.recommendationDecision,
        reviewDecisionContext.targetExistence,
      ),
    };
  });

  return noStore({
    total: board.matched,
    counts: board.counts,
    items,
    nextCursor: board.nextCursor,
  });
}
