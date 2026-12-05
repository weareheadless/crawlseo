import { db } from "@/lib/db";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * A site's business context, read-only.
 *
 * The platform shows this and links back; it never keeps a copy. `SiteProfile` is the
 * canonical record and this endpoint is a projection of it, with no knowledge revisions and no
 * policy: those are edited in the product and a second editor would make two sources of truth.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const { siteId } = await params;
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, domain: true, retiredAt: true, siteProfile: true },
  });
  if (!site) return noStore({ error: "Site not found" }, 404);

  const profile = site.siteProfile;
  return noStore({
    siteId: site.id,
    domain: site.domain,
    retiredAt: site.retiredAt,
    language: profile?.language ?? null,
    country: profile?.country ?? null,
    audience: profile?.audience ?? null,
    topics: profile?.topics ?? null,
    services: profile?.services ?? null,
    competitors: profile?.competitors ?? null,
    brandVoice: profile?.brandVoice ?? null,
    updatedAt: profile?.updatedAt?.toISOString() ?? null,
  });
}
