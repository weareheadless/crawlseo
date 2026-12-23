import { db } from "@/lib/db";
import { resolveSiteId } from "@/lib/platform/platform-ref";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * A site's research findings, read-only: what the research engine already learned about this
 * business's market, with the sources each finding was built from.
 *
 * The platform's feed shows one card per finding and asks the owner a single question about it
 * ("is this relevant to you?"). The legacy projection is preserved: the finding, its run, the
 * search it wants answered and its cited sources, newest first, with an opaque offset cursor.
 *
 * `market=1` extends the same read for the owner's market research window: findings from
 * completed runs and the weekly news collected for the site are returned in one newest-first
 * list. A news source is projected as a `NEWS` item with id `news:<sourceId>` and no confidence;
 * its summary is the source's excerpt (or title) and its date is the publication date when there
 * is one, otherwise when it was collected. Sources are exact citations only — a finding's
 * `evidenceSourceIds` (never the whole run's source list) and a news item's own source.
 *
 * `id` filters to one exact item id (including `news:<sourceId>`), and `limit` / `cursor` page
 * either mode. A missing site is 404; an unsupported type is 400; an unknown id is an empty list.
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

type SourceRow = {
  id: string;
  runId?: string | null;
  provider: string;
  url: string;
  title?: string | null;
  excerpt?: string | null;
  takeaway?: string | null;
  publishedAt?: Date | string | null;
  retrievedAt?: Date | string | null;
  createdAt?: Date | string | null;
  run?: { id?: string; title?: string | null; status?: string | null; completedAt?: Date | string | null } | null;
};

type FindingRow = {
  id: string;
  runId: string;
  type: string;
  theme: string;
  lens?: string | null;
  implication?: string | null;
  primaryQuery?: string | null;
  summary: string;
  brief?: string | null;
  confidence?: number | null;
  sentiment?: string | null;
  urgency?: string | null;
  suggestedActionKind?: string | null;
  evidenceSourceIds?: unknown;
  verification?: unknown;
  createdAt?: Date | string | null;
  run?: { id?: string; title?: string | null; status?: string | null; completedAt?: Date | string | null } | null;
};

type EvidenceRow = { id: string; dimensions?: unknown };
type EdgeRow = { fromId: string; toId: string };
type OpportunityRow = { id: string; recommendationEvidenceId?: string | null; recommendationDecision?: unknown };

type Item = Record<string, unknown>;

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

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

function timeOf(value: unknown): number {
  const text = iso(value);
  if (!text) return 0;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function citedSources(ids: string[], byId: Map<string, SourceRow>, runId: string): Array<{
  provider: string;
  url: string;
  title: string | null;
  excerpt: string | null;
  publishedAt: string | null;
}> {
  const seen = new Set<string>();
  const selected: SourceRow[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const source = byId.get(id);
    if (source?.runId === runId) selected.push(source);
    if (selected.length >= MAX_SOURCES) break;
  }
  return selected.map((source) => ({
    provider: source.provider,
    url: source.url,
    title: source.title ?? null,
    excerpt: source.excerpt ?? null,
    publishedAt: iso(source.publishedAt),
  }));
}

function sourceCitation(source: SourceRow) {
  return {
    provider: source.provider,
    url: source.url,
    title: source.title ?? null,
    excerpt: source.excerpt ?? null,
    publishedAt: iso(source.publishedAt),
  };
}

/**
 * An opportunity is linked only when the stored lineage names one: a
 * `research_finding` evidence row for this finding has an `EvidenceEdge` to an
 * opportunity (or the opportunity names that evidence as its recommendation
 * evidence). Nothing is inferred from matching titles, themes or queries.
 */
async function readOpportunityLinks(
  site: { id: string; projectId?: string | null },
  findings: FindingRow[],
  newsUrls: Set<string> = new Set(),
): Promise<{ byFinding: Map<string, string>; byNewsUrl: Map<string, string> }> {
  const byFinding = new Map<string, string>();
  const byNewsUrl = new Map<string, string>();
  const findingIds = new Set(findings.map((finding) => finding.id));
  if (findingIds.size === 0 && newsUrls.size === 0) return { byFinding, byNewsUrl };

  const evidenceIdToFinding = new Map<string, string>();
  if (findingIds.size > 0 && db.evidenceRecord && typeof db.evidenceRecord.findMany === "function") {
    const where: Record<string, unknown> = {
      kind: "research_finding",
      supersededById: null,
    };
    if (site.projectId) where.projectId = site.projectId;
    else where.siteId = site.id;
    const records = ((await db.evidenceRecord.findMany({
      where,
      orderBy: { observedAt: "desc" },
      select: { id: true, dimensions: true },
    })) ?? []) as EvidenceRow[];
    for (const record of records) {
      const dimensions = asRecord(record.dimensions);
      const findingId = text(dimensions?.findingId);
      if (!findingId || !findingIds.has(findingId)) continue;
      evidenceIdToFinding.set(record.id, findingId);
      const directOpportunity = text(dimensions?.opportunityId);
      if (directOpportunity && !byFinding.has(findingId)) byFinding.set(findingId, directOpportunity);
    }
  }

  if (evidenceIdToFinding.size > 0 && db.evidenceEdge && typeof db.evidenceEdge.findMany === "function") {
    const edges = ((await db.evidenceEdge.findMany({
      where: {
        fromType: "evidence_record",
        fromId: { in: [...evidenceIdToFinding.keys()] },
        toType: "opportunity",
      },
      select: { fromId: true, toId: true },
    })) ?? []) as EdgeRow[];
    for (const edge of edges) {
      const findingId = evidenceIdToFinding.get(edge.fromId);
      if (findingId && edge.toId && !byFinding.has(findingId)) byFinding.set(findingId, edge.toId);
    }
  }

  // Opportunities can also explicitly name their evidence or the news source they were drafted
  // from. Only stored IDs/URLs count; nothing is matched by wording.
  if (site.projectId && db.opportunity && typeof db.opportunity.findMany === "function" && (evidenceIdToFinding.size > 0 || newsUrls.size > 0)) {
    const opportunities = ((await db.opportunity.findMany({
      where: { projectId: site.projectId },
      select: { id: true, recommendationEvidenceId: true, recommendationDecision: true },
    })) ?? []) as OpportunityRow[];
    for (const opportunity of opportunities) {
      const evidenceId = opportunity.recommendationEvidenceId;
      if (evidenceId) {
        const findingId = evidenceIdToFinding.get(evidenceId);
        if (findingId && !byFinding.has(findingId)) byFinding.set(findingId, opportunity.id);
      }
      const decision = asRecord(opportunity.recommendationDecision);
      if (!decision) continue;
      const urls: string[] = [];
      const direct = text(decision.sourceUrl);
      if (direct) urls.push(direct);
      if (Array.isArray(decision.sources)) {
        for (const entry of decision.sources) {
          const url = text(asRecord(entry)?.url);
          if (url) urls.push(url);
        }
      }
      for (const url of urls) {
        if (newsUrls.has(url) && !byNewsUrl.has(url)) byNewsUrl.set(url, opportunity.id);
      }
    }
  }

  return { byFinding, byNewsUrl };
}

function projectFinding(
  row: FindingRow,
  sourcesById: Map<string, SourceRow>,
  opportunityId: string | null,
): Item {
  const wanted = evidenceIds(row.evidenceSourceIds);
  return {
    id: row.id,
    runId: row.runId,
    type: row.type,
    theme: row.theme,
    lens: row.lens ?? null,
    implication: row.implication ?? null,
    primaryQuery: row.primaryQuery ?? null,
    summary: text(row.brief) ?? row.summary,
    confidence: row.confidence ?? null,
    sentiment: row.sentiment ?? null,
    urgency: row.urgency ?? null,
    suggestedActionKind: row.suggestedActionKind ?? null,
    verification: row.verification ?? null,
    opportunityId,
    runTitle: row.run?.title ?? null,
    runCompletedAt: iso(row.run?.completedAt),
    createdAt: iso(row.createdAt),
    sources: citedSources(wanted, sourcesById, row.runId),
  };
}

function projectNews(
  source: SourceRow,
  opportunityId: string | null,
): Item {
  const title = text(source.title) ?? text(source.excerpt) ?? source.url;
  const summary = text(source.excerpt) ?? title;
  return {
    id: `news:${source.id}`,
    runId: source.runId ?? source.run?.id ?? null,
    type: "NEWS",
    theme: title,
    lens: null,
    implication: text(source.takeaway),
    primaryQuery: null,
    summary,
    confidence: null,
    sentiment: null,
    urgency: null,
    suggestedActionKind: null,
    verification: null,
    opportunityId,
    runTitle: source.run?.title ?? null,
    runCompletedAt: iso(source.run?.completedAt),
    createdAt: iso(source.publishedAt ?? source.retrievedAt ?? source.createdAt),
    sources: [sourceCitation(source)],
  };
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> },
): Promise<Response> {
  if (!authorizedPlatformRequest(req)) return unauthorized();

  const siteId = await resolveSiteId((await params).siteId);
  if (!siteId) return noStore({ error: "Site not found" }, 404);
  const url = new URL(req.url);
  const limit = clampLimit(url.searchParams.get("limit"));
  const offset = readCursor(url.searchParams.get("cursor"));
  const type = url.searchParams.get("type")?.trim().toUpperCase() || null;
  const market = url.searchParams.get("market") === "1";
  const exactId = url.searchParams.get("id")?.trim() || null;
  const allowedTypes = market ? [...TYPES, "NEWS"] : TYPES;
  if (type && !allowedTypes.includes(type as FindingType)) {
    return noStore({ error: `Unsupported type. Use one of: ${allowedTypes.join(", ")}` }, 400);
  }

  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, domain: true, projectId: true, retiredAt: true },
  });
  if (!site) return noStore({ error: "Site not found" }, 404);

  if (market) {
    const wantsFindings = type !== "NEWS" && !(exactId?.startsWith("news:"));
    const wantsNews = (!type || type === "NEWS") && (!exactId || exactId.startsWith("news:"));

    let findingRows: FindingRow[] = [];
    if (wantsFindings) {
      const where: Record<string, unknown> = {
        run: { siteId: site.id, status: "COMPLETED" },
      };
      if (type) where.type = type;
      if (exactId) where.id = exactId;
      const rows = ((await db.researchFinding.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          id: true,
          runId: true,
          type: true,
          theme: true,
          lens: true,
          brief: true,
          implication: true,
          primaryQuery: true,
          summary: true,
          confidence: true,
          sentiment: true,
          urgency: true,
          suggestedActionKind: true,
          evidenceSourceIds: true,
          verification: true,
          createdAt: true,
          run: { select: { id: true, title: true, status: true, completedAt: true } },
        },
      })) ?? []) as FindingRow[];
      findingRows = rows.filter((row) => {
        if (exactId && row.id !== exactId) return false;
        if (type && row.type !== type) return false;
        if (row.run?.status && row.run.status !== "COMPLETED") return false;
        return true;
      });
    }

    const runIds = [...new Set(findingRows.map((row) => row.runId).filter(Boolean))];
    const citationRows = runIds.length && db.researchSource && typeof db.researchSource.findMany === "function"
      ? ((await db.researchSource.findMany({
          where: { runId: { in: runIds }, id: { in: findingRows.flatMap(row => evidenceIds(row.evidenceSourceIds)) } },
          select: { id: true, runId: true, provider: true, url: true, title: true, excerpt: true, publishedAt: true },
        })) ?? []) as SourceRow[]
      : [];
    const sourcesById = new Map(citationRows.map((source) => [source.id, source]));

    let newsRows: SourceRow[] = [];
    if (wantsNews && db.researchSource && typeof db.researchSource.findMany === "function") {
      const where: Record<string, unknown> = {
        provider: "google_news_rss",
        run: { siteId: site.id, status: "COMPLETED", OR: [
          { idempotencyKey: { startsWith: "weekly:" } },
          { planVersion: { not: null } },
        ] },
      };
      if (exactId?.startsWith("news:")) where.id = exactId.slice("news:".length);
      const rows = ((await db.researchSource.findMany({
        where,
        orderBy: [{ publishedAt: "desc" }, { retrievedAt: "desc" }, { id: "desc" }],
        select: {
          id: true,
          runId: true,
          provider: true,
          url: true,
          title: true,
          excerpt: true,
          takeaway: true,
          publishedAt: true,
          retrievedAt: true,
          createdAt: true,
          run: { select: { id: true, title: true, status: true, completedAt: true } },
        },
      })) ?? []) as SourceRow[];
      const sourceId = exactId?.startsWith("news:") ? exactId.slice("news:".length) : null;
      newsRows = rows.filter((source) => {
        if (source.provider !== "google_news_rss") return false;
        if (sourceId && source.id !== sourceId) return false;
        if (source.run?.status && source.run.status !== "COMPLETED") return false;
        return true;
      });
    }

    const newsUrls = new Set(newsRows.map((source) => source.url).filter((value): value is string => Boolean(value)));
    let linkFindings = findingRows;
    if (!wantsFindings && wantsNews && db.researchFinding && typeof db.researchFinding.findMany === "function") {
      const rows = ((await db.researchFinding.findMany({
        where: { run: { siteId: site.id, status: "COMPLETED" } },
        select: { id: true, runId: true, evidenceSourceIds: true, run: { select: { id: true, status: true } } },
      })) ?? []) as FindingRow[];
      linkFindings = rows.filter((row) => !row.run?.status || row.run.status === "COMPLETED");
    }
    const links = await readOpportunityLinks(site, linkFindings, newsUrls);

    const findingItems = findingRows.map((row) =>
      projectFinding(row, sourcesById, links.byFinding.get(row.id) ?? null));

    // Discovery order is newest first, and a repeated article keeps its newest stored row.
    const orderedNews = [...newsRows].sort((a, b) =>
      timeOf(b.publishedAt ?? b.retrievedAt ?? b.createdAt) - timeOf(a.publishedAt ?? a.retrievedAt ?? a.createdAt)
      || String(b.id).localeCompare(String(a.id)));
    const seenUrls = new Set<string>();
    const newsItems: Item[] = [];
    for (const source of orderedNews) {
      if (!exactId && source.url) {
        if (seenUrls.has(source.url)) continue;
        seenUrls.add(source.url);
      }
      const linkedFinding = linkFindings.find((finding) =>
        finding.runId === source.runId && evidenceIds(finding.evidenceSourceIds).includes(source.id) && links.byFinding.has(finding.id));
      const linkedOpportunity = linkedFinding ? links.byFinding.get(linkedFinding.id) ?? null : null;
      newsItems.push(projectNews(source, linkedOpportunity ?? links.byNewsUrl.get(source.url) ?? null));
    }

    let items = [...findingItems, ...newsItems];
    items.sort((a, b) =>
      timeOf(b.createdAt) - timeOf(a.createdAt)
      || String(b.id).localeCompare(String(a.id)));
    if (exactId) items = items.filter((item) => item.id === exactId);

    const total = items.length;
    const page = exactId ? items.slice(0, 1) : items.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return noStore({
      siteId: site.id,
      domain: site.domain,
      total,
      items: page,
      nextCursor: !exactId && nextOffset < total && page.length ? writeCursor(nextOffset) : null,
    });
  }

  const where = {
    run: { siteId },
    ...(type ? { type: type as FindingType } : {}),
    ...(exactId ? { id: exactId } : {}),
  };
  const [total, rows] = await Promise.all([
    db.researchFinding.count({ where }),
    db.researchFinding.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: exactId ? 0 : offset,
      take: exactId ? 1 : limit,
      select: {
        id: true,
        runId: true,
        type: true,
        theme: true,
        lens: true,
        implication: true,
        primaryQuery: true,
        summary: true,
        confidence: true,
        sentiment: true,
        urgency: true,
        suggestedActionKind: true,
        evidenceSourceIds: true,
        verification: true,
        createdAt: true,
        run: { select: { id: true, title: true, status: true, completedAt: true } },
      },
    }),
  ]);
  const findingRows = (rows as FindingRow[]).filter((row) => {
    if (exactId && row.id !== exactId) return false;
    if (type && row.type !== type) return false;
    return true;
  });

  // One sources read for the whole page: the run's sources are shared by its findings, and a
  // per-finding query would multiply a page's reads by its findings for the same rows.
  const runIds = [...new Set(findingRows.map((row) => row.runId).filter(Boolean))];
  const sources = runIds.length && db.researchSource && typeof db.researchSource.findMany === "function"
    ? ((await db.researchSource.findMany({
        where: { runId: { in: runIds } },
        select: { id: true, runId: true, provider: true, url: true, title: true, excerpt: true, publishedAt: true },
      })) ?? [])
    : [];
  const sourcesById = new Map((sources as SourceRow[]).map((source) => [source.id, source]));
  const links = await readOpportunityLinks(site, findingRows);
  const items = findingRows.map((row) =>
    projectFinding(row, sourcesById, links.byFinding.get(row.id) ?? null));

  const nextOffset = offset + findingRows.length;
  return noStore({
    siteId: site.id,
    domain: site.domain,
    total: exactId ? (items.length > 0 ? 1 : 0) : total,
    items,
    nextCursor: !exactId && nextOffset < total && findingRows.length ? writeCursor(nextOffset) : null,
  });
}
