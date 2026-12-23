import { createHash } from "node:crypto";

import { db } from "@/lib/db";
import { resolveSiteId } from "@/lib/platform/platform-ref";
import { authorizedPlatformRequest, noStore, unauthorized } from "@/lib/platform/internal-auth";

/**
 * A site's crawl pages, read-only.
 *
 * The platform's evidence provider composes a manifest that may quote the
 * tenant's own site, and until now no route served page-level crawl records: the
 * platform surface carried the site context but nothing about the pages the
 * crawler fetched. This is that projection and nothing else — the crawl id, the
 * pages it fetched, and the extracted text the crawler stored for exactly this
 * purpose (`AuditPage.contentText`: "Stored so a claim about what a page answers
 * can be checked against the page instead of against its URL").
 *
 * It never reads a live page, never triggers a crawl, and never writes. The
 * crawl stays the record; this endpoint only makes the latest completed one
 * readable by the one app-to-app caller that holds `PLATFORM_INTERNAL_TOKEN`.
 *
 * Paging exists because a manifest pins at most 200 crawl records and a site can
 * have thousands of pages. `nextCursor` is the last page id; ask again with it
 * to continue. `limit` defaults to 25 and is clamped to 200.
 *
 * `contentHash` is the digest of the full fetched body when the crawl recorded
 * one. Older rows have no hash, and then the digest is of the stored text this
 * route serves — `contentHashBasis` says which, because a caller that treats the
 * two as the same thing would be checking the wrong bytes.
 */
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;

/** The stored text is already truncated by the crawler; this bounds one page's payload. */
const MAX_EXCERPT_CHARS = 2000;

type PageRow = {
  id: string;
  url: string;
  title: string | null;
  statusCode: number;
  wordCount: number;
  contentHash: string | null;
  contentText: string | null;
};

function clampLimit(raw: string | null): number {
  if (raw === null || raw.trim() === "") return DEFAULT_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(parsed), 1), MAX_LIMIT);
}

/** Cut on a character boundary, not a UTF-16 unit, so an emoji cannot be split. */
function capText(value: string): string {
  if (value.length <= MAX_EXCERPT_CHARS) return value;
  let out = "";
  for (const char of value) {
    if (out.length + char.length > MAX_EXCERPT_CHARS) break;
    out += char;
  }
  return out;
}

function digestOf(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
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
  const cursor = url.searchParams.get("cursor");

  const site = await db.site.findUnique({
    where: { id: siteId },
    select: {
      id: true,
      domain: true,
      retiredAt: true,
      siteProfile: { select: { language: true } },
    },
  });
  if (!site) return noStore({ error: "Site not found" }, 404);

  const empty = {
    schemaVersion: "crawl-pages/1",
    kind: "crawl_pages",
    siteId: site.id,
    domain: site.domain,
    retiredAt: site.retiredAt,
    language: site.siteProfile?.language ?? null,
    crawl: null,
    counts: { pages: 0, pagesWithText: 0 },
    pages: [] as unknown[],
    nextCursor: null as string | null,
  };

  // The latest finished crawl is the record a claim may cite. A crawl that is
  // still running has no finished page set, and a failed one never completed
  // its set, so neither is served as if it were the site.
  const crawl = await db.crawl.findFirst({
    where: { siteId, status: "COMPLETED" },
    orderBy: [{ finishedAt: "desc" }, { startedAt: "desc" }],
    select: {
      id: true,
      status: true,
      startedAt: true,
      finishedAt: true,
      pagesFound: true,
      issuesFound: true,
      healthScore: true,
    },
  });
  if (!crawl) return noStore(empty);

  const rows = (await db.auditPage.findMany({
    where: { crawlId: crawl.id, contentText: { not: null } },
    orderBy: { id: "asc" },
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: {
      id: true,
      url: true,
      title: true,
      statusCode: true,
      wordCount: true,
      contentHash: true,
      contentText: true,
    },
  })) as PageRow[];

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const fetchedAt = (crawl.finishedAt ?? crawl.startedAt ?? new Date()).toISOString();

  const pages = page
    .filter((row) => (row.contentText ?? "").trim() !== "")
    .map((row) => {
      const text = row.contentText ?? "";
      const excerpt = capText(text);
      return {
        pageId: row.id,
        url: row.url,
        title: row.title,
        statusCode: row.statusCode,
        fetchedAt,
        wordCount: row.wordCount,
        contentHash: row.contentHash ? `sha256:${row.contentHash}` : digestOf(text),
        contentHashBasis: row.contentHash ? "fetched_body" : "stored_text",
        excerpt,
        excerptTruncated: excerpt.length < text.length,
      };
    });

  return noStore({
    schemaVersion: "crawl-pages/1",
    kind: "crawl_pages",
    siteId: site.id,
    domain: site.domain,
    retiredAt: site.retiredAt,
    language: site.siteProfile?.language ?? null,
    crawl: {
      id: crawl.id,
      status: crawl.status,
      startedAt: crawl.startedAt?.toISOString() ?? null,
      finishedAt: crawl.finishedAt?.toISOString() ?? null,
      pagesFound: crawl.pagesFound,
      issuesFound: crawl.issuesFound,
      healthScore: crawl.healthScore,
    },
    counts: { pages: page.length, pagesWithText: pages.length },
    pages,
    nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
  });
}
