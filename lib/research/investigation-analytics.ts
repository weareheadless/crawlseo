import type { PrismaClient } from "@prisma/client";

const PAGE_SIZE = 20;

type Scope = { projectId: string; siteId: string; cutoff: Date };
type AnalyticsRow = { id: string } & Record<string, unknown>;

function validOffset(offset: number): number {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid analytics offset");
  return offset;
}

/**
 * Read only first-party analytics observations attached to the requested,
 * currently active site/project. Legacy GSC rows expose a null version time;
 * GA4 snapshots expose capture time and period bounds.
 */
export async function readAnalyticsHistory(
  db: PrismaClient,
  scope: Scope,
  source: "gsc" | "ga4",
  offset: number,
): Promise<{ total: number; rows: Array<{ id: string } & Record<string, unknown>> }> {
  const pageOffset = validOffset(offset);
  const { projectId, siteId, cutoff } = scope;
  if (!projectId || !siteId || !(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime())) {
    throw new Error("Invalid analytics scope");
  }
  const ownership = {
    id: siteId,
    projectId,
    retiredAt: null,
    project: {
      status: "ACTIVE" as const,
      retiredAt: null,
      workspace: { status: "ACTIVE" as const },
    },
  };
  const activeSite = await db.site.findFirst({ where: ownership, select: { id: true } });
  if (!activeSite) throw new Error("Invalid analytics scope");

  if (source === "ga4") {
    const where = {
      siteId,
      source: "GA4" as const,
      periodStart: { lte: cutoff },
      periodEnd: { lte: cutoff },
      capturedAt: { lte: cutoff },
      site: ownership,
    };
    const [total, rows] = await Promise.all([
      db.analyticsSnapshot.count({ where }),
      db.analyticsSnapshot.findMany({
        where,
        orderBy: [{ periodEnd: "desc" }, { capturedAt: "desc" }, { id: "desc" }],
        skip: pageOffset,
        take: PAGE_SIZE,
      }),
    ]);
    return { total, rows: rows as AnalyticsRow[] };
  }

  // One database order for both streams, including ties across page boundaries.
  const where = { siteId, date: { lte: cutoff }, site: ownership,
    OR: [{ recordedAt: null }, { recordedAt: { lte: cutoff } }] };
  const [queries, pages, rows] = await Promise.all([
    db.keyword.count({ where }), db.page.count({ where }),
    db.$queryRaw<AnalyticsRow[]>`
      WITH owned AS (
        SELECT s.id FROM "Site" s JOIN "Project" p ON p.id = s."projectId"
        JOIN "Workspace" w ON w.id = p."workspaceId"
        WHERE s.id = ${siteId} AND p.id = ${projectId} AND s."retiredAt" IS NULL
          AND p."retiredAt" IS NULL AND p.status = 'ACTIVE' AND w.status = 'ACTIVE'
      )
      SELECT id, date, "recordedAt", kind, dimensions,
        json_build_object('clicks', clicks, 'impressions', impressions, 'ctr', ctr, 'position', position) AS metrics
      FROM (
        SELECT id, date, "recordedAt", 'query' AS kind, clicks, impressions, ctr, position,
          json_build_object('query', query, 'page', page, 'country', country, 'device', device) AS dimensions
        FROM "Keyword" WHERE "siteId" IN (SELECT id FROM owned) AND date <= ${cutoff}
        UNION ALL
        SELECT id, date, "recordedAt", 'page', clicks, impressions, ctr, position, json_build_object('url', url)
        FROM "Page" WHERE "siteId" IN (SELECT id FROM owned) AND date <= ${cutoff}
      ) observations WHERE "recordedAt" IS NULL OR "recordedAt" <= ${cutoff}
      ORDER BY date DESC, kind, id LIMIT ${PAGE_SIZE} OFFSET ${pageOffset}`,
  ]);
  return { total: queries + pages, rows };
}
