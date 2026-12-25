import { decidePlanItem, type PlanDecision } from "@/lib/plan/decide";
import { db } from "@/lib/db";
import { resolveSiteId } from "@/lib/platform/platform-ref";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * The owner's decision on one plan item, sent by the platform.
 *
 * Accepting records the decision only and creates no task; dismissing keeps
 * the item dismissed. CrawlSEO owns the decision record (status, who and when)
 * and the item must belong to the site named in the path.
 */
const FIELDS = ["itemId", "decision", "decidedBy"] as const;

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
  const decision = input.decision;
  const decidedBy = typeof input.decidedBy === "string" ? input.decidedBy.trim() : "";
  if (!itemId) return noStore({ error: "itemId is required" }, 400);
  if (decision !== "accepted" && decision !== "dismissed") {
    return noStore({ error: "decision must be accepted or dismissed" }, 400);
  }
  if (!decidedBy) return noStore({ error: "decidedBy is required" }, 400);

  const site = await db.site.findUnique({ where: { id: siteId }, select: { id: true } });
  if (!site) return noStore({ error: "Site not found" }, 404);

  try {
    const item = await decidePlanItem(db as never, {
      siteId: site.id,
      itemId,
      decision: decision as PlanDecision,
      decidedBy,
    });
    return noStore({ ok: true, item });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    if (message === "Plan item not found") return noStore({ error: message }, 404);
    if (message.startsWith("cannot ")) return noStore({ error: message }, 409);
    if (message === "decidedBy is required for a plan item decision") return noStore({ error: message }, 400);
    console.error("[platform] plan item decision failed", message);
    return noStore({ error: "Could not save the plan decision" }, 500);
  }
}
