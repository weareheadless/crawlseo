import { db } from "@/lib/db";
import {
  acceptMonthlyInitiativeForSite,
  decideMonthlyInitiativeForSite,
} from "@/lib/funnel/monthly-initiative-accept";
import { decideOpportunityAsExecutor } from "@/lib/opportunities/decide";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * The owner's decision on one platform item (POST from the platform).
 *
 * An initiative id is decided as one unit: accept accepts its attached cards
 * and (when CrawlSEO owns execution) creates one task; park or reject records
 * the owner's decision on the proposal and leaves the cards as they are. A
 * card id uses the same executor decision path the connector uses. Both are
 * reached under one route so the platform does not have to know which table
 * holds the row it rendered.
 */
const DECISIONS = new Set(["accept", "park", "reject"]);

function errorResponse(error: unknown): Response {
  const message = error instanceof Error && error.message ? error.message : "Decision failed";
  const explicit = (error as { status?: unknown } | null)?.status;
  const status =
    typeof explicit === "number"
      ? explicit
      : /not found|does not belong/.test(message)
        ? 404
        : /already|only a pending|cannot|active work/.test(message)
          ? 409
          : 400;
  return noStore({ error: message }, status);
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ projectId: string; opportunityId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return noStore({ error: "Body must be JSON" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return noStore({ error: "Body must be a JSON object" }, 400);
  }
  const input = body as Record<string, unknown>;
  const decision = typeof input.decision === "string" ? input.decision : "";
  const decidedBy = typeof input.decidedBy === "string" ? input.decidedBy.trim() : "";
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 2000) : undefined;
  if (!DECISIONS.has(decision)) {
    return noStore({ error: 'decision must be "accept", "park" or "reject"' }, 400);
  }
  if (!decidedBy) return noStore({ error: "decidedBy is required: record the person who made this decision" }, 400);

  const { projectId, opportunityId } = await params;
  try {
    const initiative = await db.monthlyInitiative.findFirst({
      where: {
        id: opportunityId,
        review: { projectId, status: "valid" },
      },
      select: { id: true, decision: true, review: { select: { siteId: true } } },
    });
    if (initiative) {
      const siteId = initiative.review.siteId;
      if (decision === "accept") {
        const result = await acceptMonthlyInitiativeForSite(db as never, {
          siteId,
          initiativeId: initiative.id,
          decidedBy,
        });
        return noStore({ itemType: "monthly_initiative", ...result, status: result.decision });
      }
      const stored = decision === "park" ? "parked" : "rejected";
      await decideMonthlyInitiativeForSite(db, {
        siteId,
        initiativeId: initiative.id,
        decision: stored,
        decidedBy,
        ...(reason ? { reason } : {}),
      });
      return noStore({
        itemType: "monthly_initiative",
        initiativeId: initiative.id,
        decision: stored,
        status: stored,
        decidedBy,
      });
    }

    const opportunity = await db.opportunity.findFirst({
      where: { id: opportunityId, projectId },
      select: { id: true },
    });
    if (!opportunity) return noStore({ error: "Opportunity not found in this project" }, 404);
    const site = await db.site.findFirst({
      where: { projectId },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    if (!site) return noStore({ error: "Project has no site" }, 404);

    const result = await decideOpportunityAsExecutor(db as never, projectId, {
      siteId: site.id,
      opportunityId: opportunity.id,
      decision: decision as "accept" | "park" | "reject",
      decidedBy,
      ...(reason ? { reason } : {}),
    });
    return noStore({ itemType: "opportunity", ...result });
  } catch (error) {
    return errorResponse(error);
  }
}
