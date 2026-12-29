import { buildPlanBoard } from "@/lib/plan/board";
import { readPlanForSite } from "@/lib/plan/read";
import { db } from "@/lib/db";
import { planSite } from "@/lib/platform/plan-site";
import { loadMonthlyReviewBoard } from "@/lib/reports/monthly-review-board";
import { MONTHLY_REVIEW_FIRST_MONTH, monthlyReviewWindow } from "@/lib/reports/monthly-review-schedule";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * The site's plan board for the platform.
 *
 * The board is CrawlSEO's plan in CrawlSEO's order: one card per job (plus
 * segment-level items and pages with no job), the first unfinished ladder step,
 * attached open opportunities, the latest valid review, finished work and "Outside the
 * plan". The platform renders this answer as it is and never re-ranks or
 * recomputes it; a decision on an item comes back through the decide route and
 * CrawlSEO owns the recorded decision.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const site = await planSite((await params).siteId);
  if (site instanceof Response) return site;
  if (!site) return noStore({ error: "Site not found" }, 404);

  const [plan, monthly, latest, project] = await Promise.all([
    readPlanForSite(db as never, site.id),
    site.projectId ? loadMonthlyReviewBoard(db, { siteId: site.id, projectId: site.projectId }) : null,
    site.projectId ? db.monthlySiteReview.findFirst({
      where: { siteId: site.id, projectId: site.projectId }, orderBy: { cutoff: "desc" },
      select: { cutoff: true, status: true },
    }) : null,
    site.projectId ? db.project.findUnique({
      where: { id: site.projectId }, select: { researchBudgetTimeZone: true },
    }) : null,
  ]);
  const window = monthlyReviewWindow(new Date(), project?.researchBudgetTimeZone ?? "UTC");
  // On the first local day the most recently due review is a month earlier.
  const due = window.eligible ? window.cutoff : new Date(window.reviewedMonthStart.getTime() - 1);
  const dueDay = due.toISOString().slice(0, 10);
  const incomplete = dueDay.slice(0, 7) >= MONTHLY_REVIEW_FIRST_MONTH &&
    (!monthly?.cutoff || monthly.cutoff.toISOString().slice(0, 10) < dueDay);
  const reviewStatus = latest?.status === "failed" && (!monthly?.cutoff || latest.cutoff > monthly.cutoff)
    ? "failed" : incomplete ? "incomplete" : monthly?.reviewId ? "valid" : "unavailable";
  const review = monthly?.reviewId ? {
    reviewId: monthly.reviewId, cutoff: monthly.cutoff, legacy: monthly.legacy,
    lastMonthVerdict: monthly.lastMonthVerdict,
    notNow: monthly.notNow.map(({ idea, reason }) => ({ idea, reason })),
    diagnosis: monthly.diagnosis && { happened: monthly.diagnosis.happened, cause: monthly.diagnosis.cause },
    initiatives: monthly.initiatives.map(({ id, title, outcome, priority, doneWhen, successMeasure,
      reviewDate, legacy, decision, decisionReason, interventions }) => ({
      id, title, outcome, priority, doneWhen, successMeasure, reviewDate, legacy, decision, decisionReason,
      interventions: interventions.map(({ targetPage, disposition, change, question, opportunityId, rationale, missingFacts, measure }) => ({
        targetPage, disposition, change, question, opportunityId, missingFacts, measure,
        rationale: rationale && { statement: rationale.statement },
      })),
    })),
  } : null;
  const board = { ...buildPlanBoard(plan), reviewStatus, review };
  return noStore({ siteId: site.id, domain: site.domain, retiredAt: site.retiredAt, board });
}
