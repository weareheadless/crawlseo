import { db } from "@/lib/db";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * Research findings for one site, as the platform reads them.
 *
 * The finding belongs to a run, and a run belongs to a site; the platform binds
 * to the site, so the filter is `run.siteId` and a finding from another site is
 * not found rather than leaked. Newest first, with the same `createdAt|id`
 * cursor the jobs endpoint issues so a page boundary cannot repeat or skip a
 * row that shares a timestamp.
 *
 * `total` is the whole count for the type filter, not the page: the platform
 * shows "N findings" and the page is a window onto it. The cap is named and
 * reported (`nextCursor`), never silent.
 */
const LIMIT_MAX = 100;
const LIMIT_DEFAULT = 50;

const TYPES = [
  "THEME",
  "QUESTION",
  "CONCERN",
  "OBJECTION",
  "TREND",
  "MISCONCEPTION",
  "CONTENT_GAP",
  "POSITIONING_GAP",
  "COMPETITOR_GAP",
] as const;
type FindingType = (typeof TYPES)[number];

type Cursor = { createdAt: string; id: string };

function parseCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  const [createdAt, id] = raw.split("|");
  if (!createdAt || !id) return null;
  return Number.isNaN(new Date(createdAt).getTime()) ? null : { createdAt, id };
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const { siteId } = await params;
  const url = new URL(req.url);

  const typeParam = url.searchParams.get("type");
  if (typeParam && !(TYPES as readonly string[]).includes(typeParam)) {
    return noStore({ error: `type must be one of ${TYPES.join(", ")}` }, 400);
  }
  const type = (typeParam ?? undefined) as FindingType | undefined;

  const cursorParam = url.searchParams.get("cursor");
  const cursor = parseCursor(cursorParam);
  if (cursorParam && !cursor) return noStore({ error: "cursor is not one this endpoint issued" }, 400);

  const limit = Math.min(LIMIT_MAX, Math.max(1, Number(url.searchParams.get("limit") ?? String(LIMIT_DEFAULT)) || LIMIT_DEFAULT));

  const site = await db.site.findUnique({ where: { id: siteId }, select: { id: true } });
  if (!site) return noStore({ error: "Site not found" }, 404);

  const filter = { run: { siteId }, ...(type ? { type } : {}) };

  const [total, rows] = await Promise.all([
    db.researchFinding.count({ where: filter }),
    db.researchFinding.findMany({
      where: {
        ...filter,
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: new Date(cursor.createdAt) } },
                { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        runId: true,
        type: true,
        theme: true,
        primaryQuery: true,
        summary: true,
        confidence: true,
        sentiment: true,
        urgency: true,
        suggestedActionKind: true,
        evidenceSourceIds: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    }),
  ]);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);

  const sourceIds = [
    ...new Set(
      page.flatMap((finding) =>
        Array.isArray(finding.evidenceSourceIds)
          ? finding.evidenceSourceIds.filter((id): id is string => typeof id === "string")
          : [],
      ),
    ),
  ];
  const sources = sourceIds.length
    ? await db.researchSource.findMany({
        where: { id: { in: sourceIds } },
        select: { id: true, provider: true, url: true, title: true, excerpt: true },
      })
    : [];
  const sourceById = new Map(sources.map((source) => [source.id, source]));

  const items = page.map((finding) => ({
    id: finding.id,
    runId: finding.runId,
    type: finding.type,
    theme: finding.theme,
    primaryQuery: finding.primaryQuery,
    summary: finding.summary,
    confidence: finding.confidence,
    sentiment: finding.sentiment,
    urgency: finding.urgency,
    suggestedActionKind: finding.suggestedActionKind,
    sources: (Array.isArray(finding.evidenceSourceIds) ? finding.evidenceSourceIds : [])
      .filter((id): id is string => typeof id === "string")
      .map((id) => sourceById.get(id))
      .filter((source): source is NonNullable<typeof source> => Boolean(source))
      .map((source) => ({
        provider: source.provider,
        url: source.url,
        title: source.title,
        excerpt: source.excerpt,
      })),
    createdAt: finding.createdAt.toISOString(),
  }));

  return noStore({
    total,
    items,
    nextCursor: hasMore && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
  });
}
