import type { Prisma } from "@prisma/client";

export type SiteOwner = { projectId: string; domain: string };

/** Pin the observed owner in the same Project → Site order as research claims. */
export async function lockActiveSite(
  tx: Prisma.TransactionClient,
  siteId: string,
  owner: SiteOwner,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT s.id FROM "Project" p JOIN "Site" s ON s."projectId" = p.id
    WHERE s.id = ${siteId} AND p.id = ${owner.projectId} AND s.domain = ${owner.domain}
      AND s."retiredAt" IS NULL AND p."retiredAt" IS NULL
    FOR SHARE OF p, s`;
  return rows.length === 1;
}
