import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { db } from "@/lib/db";
import { getUserIdFromCookies } from "@/lib/session-helper";
import { listOpportunities } from "@/lib/funnel/views";
import { OPPORTUNITY_LABELS } from "@/lib/funnel/labels";
import { PageHeader } from "@/components/ui/page-header";
import { Chip, CompletenessChip, ScoreBadge, StatusChip, relativeTime } from "@/components/funnel/badges";
import { RankTrendChart } from "@/components/funnel/rank-trend-chart";
import { DeclareGridButton } from "@/components/funnel/declare-grid-button";
import { CompetitorLeaderboardPanel } from "@/components/funnel/competitor-leaderboard-panel";
import { ShareOfVoicePanel } from "@/components/funnel/share-of-voice-panel";
import { clusterScoreboard } from "@/lib/funnel/share-of-voice";
import { clusterCompetitors } from "@/lib/funnel/competitor-leaderboard";
import { buildRankChart, combineWeeklySeries, sampledRankSeries, weeklyRankSeries } from "@/lib/funnel/rank-series";

interface Props {
  params: Promise<{ siteId: string; clusterId: string }>;
}

const INTENT_LABELS: Record<string, string> = {
  informational: "Informational",
  commercial: "Commercial",
  transactional: "Transactional",
  local: "Local",
  mixed: "Mixed",
};

const SIGNAL_LABELS: Record<string, string> = {
  gsc_query: "Search Console queries sharing a phrase",
  serp_overlap: "Queries sharing the same top results",
  knowledge_prior: "A question from business knowledge",
  manual: "Curated by a person",
};

/**
 * Cluster page: the reason the
 * cluster exists, its members with our position, its coverage, and the work
 * inside it.
 */
export default async function ClusterPage({ params }: Props) {
  const userId = await getUserIdFromCookies();
  const { siteId, clusterId } = await params;
  if (!userId) redirect("/login");

  const site = await db.site.findUnique({ where: { id: siteId, retiredAt: null, project: { retiredAt: null } }, select: { userId: true, domain: true, projectId: true } });
  if (!site) redirect("/sites");
  if (!site.projectId) redirect(`/sites/${siteId}/demand`);

  const cluster = await db.demandMapCluster.findFirst({
    where: { id: clusterId, projectId: site.projectId, siteId },
    select: {
      id: true,
      slug: true,
      name: true,
      topicSummary: true,
      intent: true,
      proposedBy: true,
      confidence: true,
      tracked: true,
      businessRelevance: true,
      supersededAt: true,
      createdAt: true,
    },
  });
  if (!cluster) notFound();

  /**
   * Two reads, because the page needs two different things from the same evidence.
   *
   * The member query list is one scalar, and the project holds tens of thousands of
   * membership rows with megabytes of JSON; reading them to filter in JavaScript cost
   * seconds per view, so that part stays in SQL (rcl). The trend grid needs
   * `dimensions` and `metrics` for this cluster's members only, which is a bounded
   * subset once the database has done the filtering (main).
   */
  const memberRows = await db.$queryRaw<Array<{ query: string | null }>>`
    SELECT "dimensions"->>'query' AS query
    FROM "EvidenceRecord"
    WHERE "projectId" = ${site.projectId}
      AND "siteId" = ${siteId}
      AND kind = 'keyword_universe_membership'
      AND "supersededById" IS NULL
      AND "dimensions"->>'cluster' = ${cluster.slug}
  `;
  const members = memberRows
    .map((row) => row.query)
    .filter((query): query is string => Boolean(query));

  const memberEvidence = await db.$queryRaw<Array<{ dimensions: unknown; metrics: unknown }>>`
    SELECT "dimensions", "metrics"
    FROM "EvidenceRecord"
    WHERE "projectId" = ${site.projectId}
      AND "siteId" = ${siteId}
      AND kind = 'keyword_universe_membership'
      AND "supersededById" IS NULL
      AND "dimensions"->>'cluster' = ${cluster.slug}
  `;
  const memberDims = memberEvidence.map((row) => ({
    dims: (row.dimensions ?? {}) as { cluster?: string; query?: string; grid?: string },
    metrics: (row.metrics ?? {}) as Record<string, { value?: number | null }>,
  }));
  // CMP-004: the grid somebody declared, read from the membership itself.
  const gridQueries = memberDims
    .filter((row) => row.dims.grid === "tracked" && row.dims.query)
    .map((row) => row.dims.query as string);
  // Before a grid is declared, chart the members with first-party history, ordered by
  // the measured impressions already stored on the membership.
  const trendQueries =
    gridQueries.length > 0
      ? gridQueries.slice(0, 5)
      : [...memberDims]
          .filter((row) => row.dims.query)
          .sort((a, b) => Number(b.metrics["derived:impressions"]?.value ?? 0) - Number(a.metrics["derived:impressions"]?.value ?? 0))
          .map((row) => row.dims.query as string)
          .slice(0, 5);


  // Our best recorded position per member query, from stored rank evidence.
  const rankRows = members.length
    ? await db.$queryRaw<Array<{ query: string | null; position: string | null }>>`
        SELECT "dimensions"->>'query' AS query,
               COALESCE(
                 "metrics"->'provider:position'->>'value',
                 "metrics"->'first_party:position'->>'value'
               ) AS position
        FROM "EvidenceRecord"
        WHERE "projectId" = ${site.projectId}
          AND "siteId" = ${siteId}
          AND kind = 'keyword_rank'
          AND "supersededById" IS NULL
          AND "dimensions"->>'query' = ANY(${members})
      `
    : [];
  const positionByQuery = new Map<string, number>();
  for (const row of rankRows) {
    if (!row.query || row.position == null) continue;
    const position = Number(row.position);
    if (!Number.isFinite(position)) continue;
    const current = positionByQuery.get(row.query);
    if (current == null || position < current) positionByQuery.set(row.query, position);
  }

  // Open work only: closed and superseded rows are audit history, not a cluster's
  // current opportunity list.
  const opportunities = (await listOpportunities(db, {
    projectId: site.projectId,
    siteId,
    statuses: ["detected", "accepted", "in_progress"],
  })).filter(
    (row) => row.clusterSlug === cluster.slug
  );
  const covered = members.filter((query) => positionByQuery.has(query)).length;
  const coverage = members.length === 0 ? 0 : covered / members.length;
  const relevance = (cluster.businessRelevance ?? {}) as { relevance?: string; decidedBy?: string };

  // CMP-004: the trend, read from the daily rows we already store. No purchase,
  // no write — and the sampled SERPs are a separate series, never merged.
  const weeklySeries = await Promise.all(
    trendQueries.map((query) => weeklyRankSeries(db, { siteId, query, weeks: 26 }))
  );
  const combined = combineWeeklySeries(weeklySeries);
  const sampled = await sampledRankSeries(db, {
    projectId: site.projectId,
    siteId,
    queries: trendQueries,
    weeks: 26,
  });
  const chart = buildRankChart({ weekly: combined.points, sampled, suppressed: combined.suppressed });

  // CMP-003: who ranks for this cluster, read from snapshots we already bought.
  // The declared competitor list is emphasis only, so a site with none renders the
  // same measurement as a site with ten.
  const profile = await db.siteProfile.findUnique({ where: { siteId }, select: { competitors: true } });
  const declaredCompetitors = Array.isArray(profile?.competitors)
    ? (profile.competitors as unknown[]).filter((domain): domain is string => typeof domain === "string")
    : [];
  const leaderboard = await clusterCompetitors(db, {
    projectId: site.projectId,
    siteId,
    clusterSlug: cluster.slug,
    declared: declaredCompetitors,
  });

  // CMP-008: the measured share of voice for this cluster, from stored samples. Reading
  // only — the weekly series is written by the pass, not by a page view.
  const scoreboard = await clusterScoreboard(db, {
    projectId: site.projectId,
    siteId,
    clusterSlug: cluster.slug,
    domain: site.domain,
  });

  return (
    <div className="mx-auto max-w-4xl">
      <nav className="mb-4 text-xs text-muted-foreground">
        <Link href={`/sites/${siteId}/demand`} className="hover:text-foreground">
          ← Demand map
        </Link>
      </nav>

      <PageHeader eyebrow={`${site.domain} · cluster`} title={cluster.name} description={cluster.topicSummary} />

      <div className="panel mb-6 flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
        <Chip>{INTENT_LABELS[cluster.intent] ?? cluster.intent}</Chip>
        <Chip tone={relevance.relevance && relevance.relevance !== "none" ? "success" : "warning"}>
          {relevance.relevance === "none" || !relevance.relevance ? "not endorsed" : relevance.relevance}
        </Chip>
        {cluster.tracked && <Chip tone="success">tracked</Chip>}
        {cluster.supersededAt && <Chip tone="warning">retired</Chip>}
        <span className="text-[11px] text-muted-foreground">{members.length} queries</span>
        <span className="text-[11px] text-muted-foreground">coverage {(coverage * 100).toFixed(0)}%</span>
        <span className="text-[11px] text-muted-foreground">confidence {cluster.confidence.toFixed(2)}</span>
      </div>

      <section className="panel mb-5 px-4 py-3">
        <h2 className="font-heading text-sm font-semibold">Why this cluster exists</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Proposed by {SIGNAL_LABELS[cluster.proposedBy] ?? cluster.proposedBy} · {relativeTime(cluster.createdAt)}
        </p>
        {relevance.relevance && relevance.relevance !== "none" && relevance.decidedBy ? (
          <p className="mt-1 text-xs text-muted-foreground">Endorsed by {relevance.decidedBy}</p>
        ) : (
          <p className="mt-1 text-xs text-[var(--a-warning-700)]">
            Not endorsed yet. Discovery proposes; a person decides whether this need is core or adjacent to the offer.
          </p>
        )}
        <div className="mt-3 border-t border-border pt-3">
          <DeclareGridButton siteId={siteId} clusterSlug={cluster.slug} tracked={gridQueries} />
          <p className="mt-1 text-[11px] text-muted-foreground">
            {gridQueries.length > 0
              ? `Tracking ${gridQueries.length} ${gridQueries.length === 1 ? "query" : "queries"} in this cluster.`
              : "No grid declared yet: this cluster is not being watched week to week."}
          </p>
        </div>
      </section>

      <section className="mb-5" aria-label="Members">
        <h2 className="mb-2 font-heading text-sm font-semibold">Queries in this cluster</h2>
        {members.length === 0 ? (
          <p className="text-sm text-muted-foreground">No members recorded.</p>
        ) : (
          <ul className="panel divide-y divide-border">
            {members.map((query) => {
              const position = positionByQuery.get(query);
              const tracked = gridQueries.includes(query);
              return (
                <li key={query} className="flex items-center gap-3 px-4 py-2">
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">{query}</span>
                  {tracked && (
                    <span
                      className="text-[10px] uppercase tracking-[0.12em] text-[var(--a-success-700,#34D399)]"
                      title="Part of this cluster's tracked grid"
                    >
                      tracked
                    </span>
                  )}
                  <span className="font-mono text-xs text-muted-foreground">
                    {position == null ? "not ranking" : `#${Math.round(position)}`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="mb-5" aria-label="Position history">
        <h2 className="mb-2 font-heading text-sm font-semibold">Position history</h2>
        <RankTrendChart
          chart={chart}
          title={gridQueries.length > 0 ? "Tracked queries, week by week" : "Position over time"}
        />
      </section>

      <ShareOfVoicePanel board={scoreboard} />

      <section className="mb-5" aria-label="Who ranks for this cluster">
        <h2 className="mb-2 font-heading text-sm font-semibold">Who ranks here</h2>
        <CompetitorLeaderboardPanel board={leaderboard} />
      </section>

      <section aria-label="Opportunities in this cluster">
        <h2 className="mb-2 font-heading text-sm font-semibold">Work in this cluster</h2>
        {opportunities.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No opportunity in this cluster yet. The cluster play fires when coverage is low and the cluster has enough tracked queries.
          </p>
        ) : (
          <ul className="space-y-2">
            {opportunities.map((row) => (
              <li key={row.id}>
                <Link
                  href={`/sites/${siteId}/opportunities/${row.id}`}
                  className="panel flex items-center gap-3 px-4 py-2.5 transition hover:border-primary/40"
                >
                  <span className="font-mono text-[11px] font-semibold text-primary">{OPPORTUNITY_LABELS[row.type].code}</span>
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">{row.title}</span>
                  <StatusChip status={row.status} />
                  <CompletenessChip completeness={row.completeness} />
                  <ScoreBadge score={row.score} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
