import { decidePlanItem, type PlanDecision } from "@/lib/plan/decide";
import { db } from "@/lib/db";
import { resolveSiteId } from "@/lib/platform/platform-ref";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * The owner's decision on one plan item, sent by the platform.
 *
 * Approving records the decision and creates the work now (site agent task,
 * editorial brief or owner question by action type), accepting the folded
 * opportunities as evidence; nothing publishes before a person confirms the
 * prepared change. Dismissing keeps the item dismissed ("Not this"). CrawlSEO
 * owns the decision record and the item must belong to the site named in the path.
 */
const FIELDS = ["itemId", "cardKey", "opportunityIds", "decision", "decidedBy"] as const;

export async function POST(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const siteId = await resolveSiteId((await params).siteId);
  if (!siteId) return noStore({ error: "Site not found" }, 404);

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
  const unknown = Object.keys(input).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (unknown.length) return noStore({ error: `Unsupported field(s): ${unknown.join(", ")}` }, 400);

  const itemId = typeof input.itemId === "string" ? input.itemId.trim() : "";
  const cardKey = typeof input.cardKey === "string" ? input.cardKey.trim() : "";
  const opportunityIds = Array.isArray(input.opportunityIds)
    ? input.opportunityIds.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
  if (input.opportunityIds !== undefined && !Array.isArray(input.opportunityIds)) {
    return noStore({ error: "opportunityIds must be an array" }, 400);
  }
  const decision = input.decision;
  const decidedBy = typeof input.decidedBy === "string" ? input.decidedBy.trim() : "";
  if (!itemId && (!cardKey || opportunityIds.length === 0)) {
    return noStore({ error: "itemId (or cardKey with opportunityIds) is required" }, 400);
  }
  if (decision !== "accepted" && decision !== "dismissed") {
    return noStore({ error: "decision must be accepted or dismissed" }, 400);
  }
  if (!decidedBy) return noStore({ error: "decidedBy is required" }, 400);

  const site = await db.site.findUnique({ where: { id: siteId }, select: { id: true } });
  if (!site) return noStore({ error: "Site not found" }, 404);

  try {
    const result = await decidePlanItem(db as never, {
      siteId: site.id,
      itemId: itemId || null,
      cardKey: cardKey || null,
      opportunityIds,
      decision: decision as PlanDecision,
      decidedBy,
    });
    const { work, ...item } = result;
    return noStore({ ok: true, item, work });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    if (message === "Plan item not found") return noStore({ error: message }, 404);
    if (message.startsWith("cannot ")) return noStore({ error: message }, 409);
    if (message === "decidedBy is required for a plan item decision") return noStore({ error: message }, 400);
    console.error("[platform] plan item decision failed", message);
    return noStore({ error: "Could not save the plan decision" }, 500);
  }
}
