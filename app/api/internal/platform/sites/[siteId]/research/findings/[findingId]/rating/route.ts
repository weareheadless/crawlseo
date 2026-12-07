import { db } from "@/lib/db";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * The owner's judgement on one finding, written by the platform.
 *
 * This is the write side of the platform read API: the platform shows findings,
 * the owner marks one relevant or not-for-us, and that judgement is kept
 * durably (`ResearchFindingRating`, one row per finding, upserted) so the
 * proposal prompt can cite it later. Code stores the judgement; it does not
 * act on it — the model reads it and decides what a proposal should do.
 *
 * The finding must belong to the site in the path, or the request is a 404:
 * a finding is reachable only through the site that owns its run.
 */
const RATINGS = ["relevant", "ignored"] as const;
const REASON_MAX = 500;

export async function POST(
  req: Request,
  { params }: { params: Promise<{ siteId: string; findingId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const { siteId, findingId } = await params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return noStore({ error: "body must be JSON" }, 400);
  }
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};

  const rating = record.rating;
  if (rating !== "relevant" && rating !== "ignored") {
    return noStore({ error: `rating must be one of ${RATINGS.join(", ")}` }, 400);
  }

  const rawReason = record.reason;
  if (rawReason !== undefined && rawReason !== null && typeof rawReason !== "string") {
    return noStore({ error: "reason must be a string or null" }, 400);
  }
  if (typeof rawReason === "string" && rawReason.length > REASON_MAX) {
    return noStore({ error: `reason must be at most ${REASON_MAX} characters` }, 400);
  }
  const reason = typeof rawReason === "string" ? rawReason.trim() || null : null;

  const finding = await db.researchFinding.findFirst({
    where: { id: findingId, run: { siteId } },
    select: { id: true },
  });
  if (!finding) return noStore({ error: "Finding not found in this site" }, 404);

  await db.researchFindingRating.upsert({
    where: { findingId },
    create: { findingId, siteId, rating, reason },
    update: { siteId, rating, reason },
  });

  return noStore({ ok: true, findingId, rating });
}
