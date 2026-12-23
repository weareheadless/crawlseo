import { db } from "@/lib/db";
import { resolveSiteId } from "@/lib/platform/platform-ref";
import { knowledgeFieldList, knowledgeFieldText } from "@/lib/projects/business-knowledge-facts";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";
import { savePlatformContext, InvalidConfigurationSection } from "@/lib/research/configuration-sections";
import { businessKnowledgeFields } from "@/lib/site/context";

/**
 * A site's business context.
 *
 * GET is the projection the platform reads back. POST is the owner's record arriving from the
 * platform that owns it (Site-Agent: the intake conversation, then an editable page). The platform
 * is the single editor of these fields, so this is a last-write-wins push with no revision
 * precondition — a 428 would leave the owner with a sync that can never succeed.
 *
 * What it never accepts: `constraints`, `design`, `locales`, `brand` and `representation` are not
 * reachable from here. Those are the product's own working records, and a second writer for them
 * would make two sources of truth — the reason this endpoint is a projection, not a mirror.
 */
const FIELDS = ["language", "audience", "market", "brandVoice", "services", "topics", "goals", "competitors"] as const;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const siteId = await resolveSiteId((await params).siteId);
  if (!siteId) return noStore({ error: "Site not found" }, 404);
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, domain: true, projectId: true, retiredAt: true, siteProfile: true },
  });
  if (!site) return noStore({ error: "Site not found" }, 404);

  const profile = site.siteProfile;
  let knowledge: Record<string, unknown> = {};
  if (site.projectId) {
    try {
      knowledge = await businessKnowledgeFields(db, site.projectId);
    } catch {
      // A context read must still answer from the site profile when the
      // knowledge document cannot be read.
    }
  }
  const knowledgeServices = knowledgeFieldList(knowledge, "services");
  return noStore({
    siteId: site.id,
    domain: site.domain,
    retiredAt: site.retiredAt,
    language: profile?.language ?? null,
    country: profile?.country ?? null,
    audience: profile?.audience ?? null,
    topics: profile?.topics ?? null,
    services: knowledgeServices.length > 0 ? knowledgeServices : profile?.services ?? null,
    competitors: profile?.competitors ?? null,
    brandVoice: knowledgeFieldText(knowledge, "voice") ?? profile?.brandVoice ?? null,
    updatedAt: profile?.updatedAt?.toISOString() ?? null,
  });
}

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
  if (!body || typeof body !== "object" || Array.isArray(body)) return noStore({ error: "Body must be a JSON object" }, 400);

  const unknown = Object.keys(body as Record<string, unknown>).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (unknown.length) return noStore({ error: `Unsupported field(s): ${unknown.join(", ")}` }, 400);

  const values: Record<string, unknown> = {};
  for (const key of FIELDS) {
    const value = (body as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    values[key] = value;
  }
  if (!Object.keys(values).length) return noStore({ error: "Nothing to save" }, 400);

  try {
    const saved = await savePlatformContext(siteId, values);
    return noStore({ ok: true, siteId, ...saved });
  } catch (error) {
    if (error instanceof InvalidConfigurationSection) return noStore({ error: error.message }, 400);
    console.error("[platform] context write failed", error);
    return noStore({ error: "Could not save the context" }, 500);
  }
}
