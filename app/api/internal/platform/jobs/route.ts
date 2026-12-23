import { db } from "@/lib/db";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * Jobs as the platform's website lane reads them.
 *
 * Read with raw SQL and `kind::text` / `status::text`: the live database holds `JobKind` values
 * (`BUNDLE`) that a client built from an older schema cannot deserialize, and a `groupBy` over
 * the enum throws in production today. Text is the honest shape here — the platform records a
 * stage string, not an enum.
 */
const LIMIT_MAX = 500;

type JobRow = {
  id: string;
  projectId: string | null;
  siteId: string | null;
  externalProjectId?: string | null;
  siteRef?: string | null;
  kind: string;
  status: string;
  lastErrorCode: string | null;
  attempts: number;
  createdAt: Date;
  updatedAt: Date;
};

type Cursor = { updatedAt: string; id: string };

function parseCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  const [updatedAt, id] = raw.split("|");
  if (!updatedAt || !id) return null;
  return Number.isNaN(new Date(updatedAt).getTime()) ? null : { updatedAt, id };
}

export async function GET(req: Request): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const url = new URL(req.url);
  const sinceParam = url.searchParams.get("since");
  const since = sinceParam ? new Date(sinceParam) : new Date(Date.now() - 14 * 86_400_000);
  if (Number.isNaN(since.getTime())) return noStore({ error: "since must be an ISO date" }, 400);

  const cursor = parseCursor(url.searchParams.get("cursor"));
  if (url.searchParams.get("cursor") && !cursor) return noStore({ error: "cursor is not one this endpoint issued" }, 400);

  const limit = Math.min(LIMIT_MAX, Math.max(1, Number(url.searchParams.get("limit") ?? "200") || 200));

  const rows = cursor
    ? await db.$queryRawUnsafe<JobRow[]>(
        `SELECT j.id, j."projectId", j."siteId", j.kind::text AS kind, j.status::text AS status,
                j."lastErrorCode", j.attempts, j."createdAt", j."updatedAt",
                p."externalProjectId" AS "externalProjectId", s."siteRef" AS "siteRef"
           FROM "Job" j
           LEFT JOIN "Project" p ON p.id = j."projectId"
           LEFT JOIN "Site" s ON s.id = j."siteId"
          WHERE j."updatedAt" >= $1::timestamptz
            AND (j."updatedAt", j.id) > ($2::timestamptz, $3::text)
          ORDER BY j."updatedAt", j.id
          LIMIT $4`,
        since.toISOString(),
        cursor.updatedAt,
        cursor.id,
        limit + 1,
      )
    : await db.$queryRawUnsafe<JobRow[]>(
        `SELECT j.id, j."projectId", j."siteId", j.kind::text AS kind, j.status::text AS status,
                j."lastErrorCode", j.attempts, j."createdAt", j."updatedAt",
                p."externalProjectId" AS "externalProjectId", s."siteRef" AS "siteRef"
           FROM "Job" j
           LEFT JOIN "Project" p ON p.id = j."projectId"
           LEFT JOIN "Site" s ON s.id = j."siteId"
          WHERE j."updatedAt" >= $1::timestamptz
          ORDER BY j."updatedAt", j.id
          LIMIT $2`,
        since.toISOString(),
        limit + 1,
      );

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return noStore({
    items: page.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      siteId: row.siteId,
      // The platform's own names for the job's tenant: `platform:<customerId>` and its site id.
      externalProjectId: row.externalProjectId ?? null,
      siteRef: row.siteRef ?? null,
      kind: row.kind,
      status: row.status,
      lastErrorCode: row.lastErrorCode,
      attempts: row.attempts,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    nextCursor: hasMore && last ? `${last.updatedAt.toISOString()}|${last.id}` : null,
  });
}
