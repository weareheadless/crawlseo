import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { authorizedPlatformRequest } from "@/lib/platform/internal-auth";

/**
 * The public portfolio projection.
 *
 * This is the only CrawlSEO read built for a marketing page: it answers with
 * percentages and dated series, never with traffic volumes, queries, page URLs
 * or revenue. Site-Agent calls it with the provisioning token, merges the
 * declared package for each site, and serves the result publicly.
 *
 * A site with no completed crawl is `new`: the caller draws a flatline and the
 * launch date instead of inventing a trend.
 */

const NO_STORE = { "Cache-Control": "no-store" };

function authorizedLegacy(req: Request): boolean {
  const configured = process.env.HELLOADA_PROVISIONING_TOKEN;
  const supplied = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!configured || !supplied) return false;
  return timingSafeEqual(
    createHash("sha256").update(configured).digest(),
    createHash("sha256").update(supplied).digest()
  );
}

function authorized(req: Request): boolean {
  // Legacy site-agent token; remove once legacy site-agent is stopped.
  return authorizedPlatformRequest(req) || authorizedLegacy(req);
}

/** `https://www.Example.com/path/` and `example.com` are one site. */
function domainKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "")
    .replace(/\.$/, "");
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const day = (date: Date) => date.toISOString().slice(0, 10);

type DailySession = { date?: unknown; sessions?: unknown };

function growthFrom(data: unknown) {
  const history = (data as { history?: { daily?: unknown } } | null)?.history;
  const daily = Array.isArray(history?.daily) ? (history.daily as DailySession[]) : [];
  const points = daily
    .map((row) => ({
      date: typeof row.date === "string" ? row.date.slice(0, 10) : "",
      sessions: typeof row.sessions === "number" && Number.isFinite(row.sessions) ? row.sessions : 0,
    }))
    .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-90);
  if (points.length === 0) return null;

  /* The public chart is an index, not a traffic report. The first day with
     sessions is 100 and every later day is relative to it, so the shape is
     honest and the volume stays private. */
  const base = points.find((point) => point.sessions > 0)?.sessions ?? 0;
  const index = base > 0
    ? points.map((point) => ({ date: point.date, value: round1((point.sessions / base) * 100) }))
    : points.map((point) => ({ date: point.date, value: 0 }));

  const sum = (rows: typeof points) => rows.reduce((total, row) => total + row.sessions, 0);
  const last28 = sum(points.slice(-28));
  const previous28 = sum(points.slice(-56, -28));
  const changePct = previous28 > 0 ? round1(((last28 - previous28) / previous28) * 100) : null;
  return { changePct, index, windowDays: 28 };
}

async function sitePortfolio(domain: string) {
  /* A CrawlSEO site is keyed by the host it crawls, and that host may carry
     `www` while the marketing list does not. Both spellings are one site. */
  const site = await db.site.findFirst({
    where: {
      OR: [
        { domain: { equals: domain, mode: "insensitive" } },
        { domain: { equals: `www.${domain}`, mode: "insensitive" } },
      ],
    },
    select: { id: true, domain: true, projectId: true, createdAt: true },
  });
  if (!site) return { domain, state: "new" as const, missing: true };

  const [crawls, vitals, snapshot, opportunityCounts] = await Promise.all([
    db.crawl.findMany({
      where: { siteId: site.id, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      take: 12,
      select: { id: true, healthScore: true, finishedAt: true, pagesFound: true },
    }),
    db.vitalsReport.findMany({
      where: {
        siteId: site.id,
        date: { gte: new Date(Date.now() - 90 * 86_400_000) },
        perfScore: { not: null },
      },
      select: { date: true, perfScore: true },
      orderBy: { date: "asc" },
    }),
    db.analyticsSnapshot.findFirst({
      where: { siteId: site.id, source: "GA4" },
      orderBy: { capturedAt: "desc" },
      select: { data: true, capturedAt: true },
    }),
    site.projectId
      ? db.opportunity.groupBy({
          by: ["status"],
          where: { projectId: site.projectId },
          _count: { _all: true },
        })
      : Promise.resolve([]),
  ]);

  const completed = crawls.filter((crawl) => crawl.healthScore != null && crawl.pagesFound > 0);
  const latestCrawl = completed[0] ?? null;
  const previousCrawl = completed[1] ?? null;
  const health = latestCrawl
    ? {
        score: latestCrawl.healthScore,
        previous: previousCrawl?.healthScore ?? null,
        series: completed
          .slice()
          .reverse()
          .map((crawl) => ({ date: day(crawl.finishedAt ?? new Date()), value: crawl.healthScore as number })),
        measuredAt: (latestCrawl.finishedAt ?? new Date()).toISOString(),
      }
    : null;

  /* One PageSpeed run can test several URLs on the same day. The daily score
     is their mean, so the line is comparable across runs that tested a
     different number of pages. */
  const byDate = new Map<string, { total: number; count: number }>();
  for (const row of vitals) {
    if (row.perfScore == null) continue;
    const key = day(row.date);
    const bucket = byDate.get(key) ?? { total: 0, count: 0 };
    bucket.total += row.perfScore;
    bucket.count += 1;
    byDate.set(key, bucket);
  }
  const speedSeries = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-30)
    .map(([date, bucket]) => ({ date, value: Math.round(bucket.total / bucket.count) }));
  const latestVitals = vitals[vitals.length - 1] ?? null;
  const speed = speedSeries.length
    ? {
        score: speedSeries[speedSeries.length - 1].value,
        series: speedSeries,
        measuredAt: latestVitals?.date.toISOString() ?? null,
      }
    : null;

  const growth = snapshot ? growthFrom(snapshot.data) : null;

  const statuses = new Map(opportunityCounts.map((row) => [row.status, row._count._all]));
  const accepted =
    (statuses.get("accepted") ?? 0) +
    (statuses.get("in_progress") ?? 0) +
    (statuses.get("delivered") ?? 0) +
    (statuses.get("closed") ?? 0);
  const delivered = (statuses.get("delivered") ?? 0) + (statuses.get("closed") ?? 0);
  const opportunities = accepted > 0
    ? { deliveredPct: Math.round((delivered / accepted) * 100), accepted, delivered }
    : null;

  return {
    domain,
    siteId: site.id,
    state: latestCrawl ? ("live" as const) : ("new" as const),
    launchedAt: day(site.createdAt),
    health,
    speed: speed
      ? { score: speed.score, series: speed.series, measuredAt: latestCrawl?.finishedAt?.toISOString() ?? null }
      : null,
    growth: growth
      ? { ...growth, measuredAt: snapshot?.capturedAt?.toISOString() ?? null }
      : null,
    opportunities,
    auditedAt: latestCrawl?.finishedAt?.toISOString() ?? null,
    testedAt: vitals.length ? vitals[vitals.length - 1].date.toISOString() : null,
  };
}

export async function GET(req: Request) {
  if (!authorized(req)) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  }

  const raw = new URL(req.url).searchParams.get("domains") ?? "";
  const domains = [...new Set(raw.split(",").map(domainKey).filter(Boolean))].slice(0, 30);
  if (domains.length === 0) {
    return Response.json({ error: "domains is required" }, { status: 400, headers: NO_STORE });
  }

  try {
    const sites = await Promise.all(domains.map(sitePortfolio));
    return Response.json(
      { schemaVersion: "1.0", generatedAt: new Date().toISOString(), sites },
      { headers: { "Cache-Control": "private, max-age=60" } }
    );
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Portfolio read failed" },
      { status: 500, headers: NO_STORE }
    );
  }
}
