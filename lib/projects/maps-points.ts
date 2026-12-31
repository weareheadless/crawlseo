import type { PrismaClient } from "@prisma/client";
import { mapsPointsFact, type BusinessKnowledgeFields } from "@/lib/projects/business-knowledge";

export type MapsPoint = NonNullable<BusinessKnowledgeFields["mapsPoints"]>["value"][number];
export type ApprovedGeography = {
  points: MapsPoint[];
  revision: number | null;
  acceptanceId: string | null;
  unavailable: string | null;
};

/** No fallback to the working revision, addresses, or another site's points. */
export async function approvedMapsPoints(
  db: Pick<PrismaClient, "businessKnowledgeDocument" | "businessKnowledgeAcceptance" | "businessKnowledgeRevision">,
  { projectId, siteId, at }: { projectId: string; siteId: string; at: Date },
): Promise<ApprovedGeography> {
  const head = await db.businessKnowledgeDocument.findFirst({
    where: { projectId, project: { sites: { some: { id: siteId, retiredAt: null } } } },
    select: { id: true, acceptedRevision: true },
  });
  const revision = head?.acceptedRevision ?? null;
  const missing = (unavailable: string): ApprovedGeography =>
    ({ points: [], revision, acceptanceId: null, unavailable });
  if (!head || !revision) return missing("No accepted business document for this active site");
  const where = { documentId: head.id, revision, createdAt: { lte: at } };
  const [acceptance, stored] = await Promise.all([
    db.businessKnowledgeAcceptance.findFirst({
      where: { ...where, actorType: { in: ["owner", "workspace_admin"] }, actorId: { not: "" } },
      orderBy: { createdAt: "desc" }, select: { id: true },
    }),
    db.businessKnowledgeRevision.findFirst({ where, select: { fields: true } }),
  ]);
  if (!acceptance || !stored) return missing("Missing acceptance or accepted revision");
  const fields = stored.fields as Record<string, unknown> | null;
  const parsed = mapsPointsFact.safeParse(fields?.mapsPoints);
  if (!parsed.success) return missing("Missing or invalid Maps points");
  const { provenance: p, validFrom, validUntil, value } = parsed.data;
  const confirmed = (p.kind === "owner_input" && p.actor.type === "owner" && p.status === "owner_confirmed") ||
    (p.kind === "admin_input" && p.actor.type === "workspace_admin" && p.status === "admin_confirmed");
  if (!confirmed) return missing("Maps points lack confirmation by the owner or administrator");
  if (Date.parse(p.recordedAt) > +at || Date.parse(p.observedAt) > +at ||
      (validFrom && Date.parse(validFrom) > +at) || (validUntil && Date.parse(validUntil) <= +at)) {
    return missing("Maps points are outside their validity period");
  }
  const points = value.filter((point) => point.siteId === siteId);
  if (!points.length) return missing("No approved Maps points for this site");
  return { points, revision, acceptanceId: acceptance.id, unavailable: null };
}
