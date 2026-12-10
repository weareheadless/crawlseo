import { db } from "@/lib/db";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * A site's research findings, read-only: what the research engine already learned about this
 * business's market, with the sources each finding was built from.
 *
 * The platform's feed shows one card per finding and asks the owner a single question about it
 * ("is this relevant to you?"). Until this route existed the platform's adapter called an endpoint
 * that was never built, caught the 404, and rendered an empty Research tab — 242 findings were
 * stored and none of them reached the person they were researched for.
 *
 * What is served is the projection the platform's `lib/research.ts` expects, and nothing else:
 * the finding, its run, and up to six sources. Sources are per run, so a finding names the subset
 * it was built from (`evidenceSourceIds`); a finding with no such list keeps the run's sources,
 * because the run is still the evidence and hiding it would overstate the finding.
 *
 * Paging is an offset cursor (`nextCursor` is opaque to the caller). Order is newest first; a
 * finding never changes order between pages because both keys are immutable.
 */
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 60;
const MAX_SOURCES = 6;

type FindingType =
  | "THEME"
  | "QUESTION"
  | "CONCERN"
  | "OBJECTION"
  | "TREND"
  | "MISCONCEPTION"
  | "CONTENT_GAP"
  | "POSITIONING_GAP"
  | "COMPETITOR_GAP";

const TYPES: FindingType[] = [
  "THEME",
  "QUESTION",
  "CONCERN",
  "OBJECTION",
  "TREND",
  "MISCONCEPTION",
  "CONTENT_GAP",
  "POSITIONING_GAP",
  "COMPETITOR_GAP",
];

function clampLimit(raw: string | null): number {
  if (raw === null || raw.trim() === "") return DEFAULT_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(parsed), 1), MAX_LIMIT);
}

/** The cursor is an offset, base64url so a caller cannot build one from a finding id by accident. */
function readCursor(raw: string | null): number {
  if (!raw) return 0;
  try {
    const text = Buffer.from(raw, "base64url").toString("utf8");
    const match = /^offset:(\d+)$/.exec(text);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

function writeCursor(offset: number): string {
  return Buffer.from(`offset:${offset}`, "utf8").toString("base64url");
}

function evidenceIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const { siteId } = await params;
  const url = new URL(req.url);
  const limit = clampLimit(url.searchParams.get("limit"));
  const offset = readCursor(url.searchParams.get("cursor"));
  const type = url.searchParams.get("type")?.trim().toUpperCase() || null;
  if (type && !TYPES.includes(type as FindingType)) {
    return noStore({ error: `Unsupported type. Use one of: ${TYPES.join(", ")}` }, 400);
  }

  const site = await db.site.findUnique({ where: { id: siteId }, select: { id: true, domain: true, retiredAt: true } });
  if (!site) return noStore({ error: "Site not found" }, 404);

  const where = { run: { siteId }, ...(type ? { type: type as FindingType } : {}) };
  const [total, rows] = await Promise.all([
    db.researchFinding.count({ where }),
    db.researchFinding.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit,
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
        run: { select: { id: true, title: true, status: true, completedAt: true } },
      },
    }),
  ]);

  // One sources read for the whole page: the run's sources are shared by its findings, and a
  // per-finding query would multiply a page's reads by its findings for the same rows.
  const runIds = [...new Set(rows.map((row) => row.runId))];
  const sources = runIds.length
    ? await db.researchSource.findMany({
        where: { runId: { in: runIds } },
        select: { id: true, runId: true, provider: true, url: true, title: true, excerpt: true, publishedAt: true },
      })
    : [];
  const byRun = new Map<string, typeof sources>();
  for (const source of sources) {
    const list = byRun.get(source.runId) ?? [];
    list.push(source);
    byRun.set(source.runId, list);
  }

  const items = rows.map((row) => {
    const all = byRun.get(row.runId) ?? [];
    const wanted = evidenceIds(row.evidenceSourceIds);
    const cited = wanted.length ? all.filter((source) => wanted.includes(source.id)) : all;
    return {
      id: row.id,
      runId: row.runId,
      type: row.type,
      theme: row.theme,
      primaryQuery: row.primaryQuery,
      summary: row.summary,
      confidence: row.confidence,
      sentiment: row.sentiment,
      urgency: row.urgency,
      suggestedActionKind: row.suggestedActionKind,
      runTitle: row.run.title,
      runCompletedAt: row.run.completedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      sources: (cited.length ? cited : all).slice(0, MAX_SOURCES).map((source) => ({
        provider: source.provider,
        url: source.url,
        title: source.title,
        excerpt: source.excerpt,
        publishedAt: source.publishedAt?.toISOString() ?? null,
      })),
    };
  });

  const nextOffset = offset + rows.length;
  return noStore({
    siteId: site.id,
    domain: site.domain,
    total,
    items,
    nextCursor: nextOffset < total && rows.length ? writeCursor(nextOffset) : null,
  });
}
