import type { PrismaClient } from "@prisma/client";

import { providerCountry, resolveSiteContext } from "@/lib/site/context";

/**
 * The anonymised public telemetry feed.
 *
 * This reads real work and publishes none of its detail. The only strings the response can
 * carry are built from enums, counts, durations and the operator-set category — never a
 * domain, city, query, finding theme or summary, URL, competitor or error text. Every value
 * that would identify a client is dropped at the query boundary: the selects below do not
 * read it, so it cannot leak by accident later.
 *
 * A site publishes nothing until an operator opts it in (`Site.publicTelemetry`) and gives
 * it a coarse category (`Site.publicCategory`). The category is set by an operator, not
 * inferred here, because what a business is is a judgement, not a fact this code can read.
 */

export const DEFAULT_WINDOW_HOURS = 24;
/** The window a public caller may ask for. Anything larger is clamped, and reported. */
export const MAX_WINDOW_HOURS = 72;
/** The tape is a teaser, not an export. */
export const MAX_EVENTS = 60;
/** Evidence rows are the most numerous kind, so they may never fill the whole tape. */
export const EVIDENCE_SHARE_MAX = 0.4;

export type TelemetryKind = "research" | "finding" | "crawl" | "evidence" | "opportunity";

export type TelemetryEvent = {
  at: string;
  kind: TelemetryKind;
  category: string | null;
  country: string | null;
  detail: string;
};

export type TelemetryTotals = {
  researchRuns: number;
  findings: number;
  evidenceRows: number;
  crawls: number;
  opportunities: number;
};

export type TelemetryResponse = {
  generatedAt: string;
  windowHours: number;
  totals: TelemetryTotals;
  events: TelemetryEvent[];
};

/**
 * The slice of the Prisma client this module reads. Structural so a test can pass a mock,
 * and narrow so a reader can see every table the feed touches.
 */
export type PublicTelemetryDb = Pick<
  PrismaClient,
  | "site"
  | "siteProfile"
  | "businessKnowledgeDocument"
  | "researchRun"
  | "researchFinding"
  | "crawl"
  | "evidenceRecord"
  | "opportunity"
>;

/** Clamp the requested window to `[1, MAX_WINDOW_HOURS]`; a bad value becomes the default. */
export function clampWindowHours(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WINDOW_HOURS;
  return Math.min(MAX_WINDOW_HOURS, Math.max(1, Math.floor(value)));
}

/** "2m14s", "8s" — the shape a run's duration reads as on the tape. */
function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

/** 82 -> ".82" (confidence is stored 0-100). */
function formatConfidence(confidence: number): string {
  const bounded = Math.min(100, Math.max(0, confidence));
  return (bounded / 100).toFixed(2).replace(/^0/, "");
}

type SiteMeta = { category: string | null; country: string | null };

/** A composed event before it is dressed with its site's category and country. */
type Candidate = { at: number; kind: TelemetryKind; siteId: string; detail: string };

export async function buildPublicTelemetry(
  db: PublicTelemetryDb,
  options: { hours: number; now?: Date },
): Promise<TelemetryResponse> {
  const windowHours = clampWindowHours(options.hours);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - windowHours * 3_600_000);
  const generatedAt = now.toISOString();

  // One read of the registry, ordered oldest-first, serves both the opt-in filter and the
  // project-to-site attribution below.
  // `domain` is deliberately not selected: the feed has no use for it, so it cannot leak.
  const sites = await db.site.findMany({
    select: {
      id: true,
      projectId: true,
      publicTelemetry: true,
      publicCategory: true,
      retiredAt: true,
    },
    orderBy: { createdAt: "asc" },
  });

  const optedIn = sites.filter((site) => site.publicTelemetry && !site.retiredAt);
  const empty: TelemetryResponse = {
    generatedAt,
    windowHours,
    totals: { researchRuns: 0, findings: 0, evidenceRows: 0, crawls: 0, opportunities: 0 },
    events: [],
  };
  if (optedIn.length === 0) return empty;

  const optedIds = optedIn.map((site) => site.id);

  // Country comes from the one module that answers "which country is this site?", so the
  // feed cannot invent a market. A site whose context cannot be resolved reports null.
  const meta = new Map<string, SiteMeta>();
  await Promise.all(
    optedIn.map(async (site) => {
      let country: string | null = null;
      try {
        country = providerCountry(await resolveSiteContext(db, site.id));
      } catch {
        country = null;
      }
      meta.set(site.id, { category: site.publicCategory ?? null, country });
    }),
  );

  // Opportunities are project-scoped and a project is one customer. Attribute them to the
  // project's oldest site, exactly as the platform read API and `readWorkBrief` do, so a
  // project with more than one site cannot count the same work twice.
  const projectOldestSite = new Map<string, string>();
  for (const site of sites) {
    if (site.projectId && !projectOldestSite.has(site.projectId)) {
      projectOldestSite.set(site.projectId, site.id);
    }
  }
  const projectToOptedSite = new Map<string, string>();
  for (const [projectId, siteId] of projectOldestSite) {
    if (meta.has(siteId)) projectToOptedSite.set(projectId, siteId);
  }
  const optedProjectIds = [...projectToOptedSite.keys()];

  // Only successful work: COMPLETED research runs, COMPLETED crawls, and the findings they
  // produced. No FAILED, PARTIAL or in-flight row, and no error text, ever.
  const [runs, findings, crawls, evidenceGroups, opportunities] = await Promise.all([
    db.researchRun.findMany({
      where: {
        siteId: { in: optedIds },
        status: "COMPLETED",
        OR: [{ completedAt: { gte: since } }, { completedAt: null, updatedAt: { gte: since } }],
      },
      select: { siteId: true, sourceCount: true, findingCount: true, startedAt: true, completedAt: true, updatedAt: true },
    }),
    db.researchFinding.findMany({
      where: { run: { siteId: { in: optedIds }, status: "COMPLETED" }, createdAt: { gte: since } },
      select: { type: true, confidence: true, createdAt: true, run: { select: { siteId: true } } },
    }),
    db.crawl.findMany({
      where: { siteId: { in: optedIds }, status: "COMPLETED", finishedAt: { gte: since } },
      select: { siteId: true, pagesFound: true, issuesFound: true, healthScore: true, finishedAt: true },
    }),
    db.evidenceRecord.groupBy({
      by: ["siteId", "kind"],
      where: { siteId: { in: optedIds }, observedAt: { gte: since } },
      _count: { _all: true },
      _max: { observedAt: true },
    }),
    db.opportunity.findMany({
      where: { projectId: { in: optedProjectIds }, updatedAt: { gte: since } },
      select: { projectId: true, status: true, dimension: true, updatedAt: true },
    }),
  ]);

  const candidates: Candidate[] = [];

  for (const run of runs) {
    if (!run.siteId) continue;
    const at = run.completedAt ?? run.updatedAt;
    const parts = [`${run.sourceCount} sources`, `${run.findingCount} findings`];
    if (run.startedAt && run.completedAt) {
      parts.push(formatDuration(run.completedAt.getTime() - run.startedAt.getTime()));
    }
    candidates.push({ at: at.getTime(), kind: "research", siteId: run.siteId, detail: parts.join(" · ") });
  }

  for (const finding of findings) {
    const siteId = finding.run?.siteId;
    if (!siteId) continue;
    candidates.push({
      at: finding.createdAt.getTime(),
      kind: "finding",
      siteId,
      detail: `${finding.type} · conf ${formatConfidence(finding.confidence)}`,
    });
  }

  for (const crawl of crawls) {
    const parts = [`${crawl.pagesFound} pages`, `${crawl.issuesFound} issues`];
    if (crawl.healthScore != null) parts.push(`health ${crawl.healthScore}`);
    candidates.push({ at: crawl.finishedAt!.getTime(), kind: "crawl", siteId: crawl.siteId, detail: parts.join(" · ") });
  }

  let evidenceRows = 0;
  for (const group of evidenceGroups) {
    if (!group.siteId) continue;
    const count = group._count._all;
    evidenceRows += count;
    candidates.push({
      at: (group._max.observedAt ?? since).getTime(),
      kind: "evidence",
      siteId: group.siteId,
      detail: `${group.kind} ×${count}`,
    });
  }

  let opportunityCount = 0;
  for (const opportunity of opportunities) {
    const siteId = projectToOptedSite.get(opportunity.projectId);
    if (!siteId) continue;
    opportunityCount += 1;
    candidates.push({
      at: opportunity.updatedAt.getTime(),
      kind: "opportunity",
      siteId,
      detail: `${opportunity.status} · ${opportunity.dimension.toUpperCase()}`,
    });
  }

  return {
    generatedAt,
    windowHours,
    totals: {
      researchRuns: runs.length,
      findings: findings.length,
      evidenceRows,
      crawls: crawls.length,
      opportunities: opportunityCount,
    },
    events: selectEvents(candidates, meta),
  };
}

/**
 * The newest 60 events, with evidence held to a minority so it cannot drown the rest.
 *
 * Evidence is the highest-volume kind, so it is capped both at a share of the tape and at
 * a share of the non-evidence events present. When there is no non-evidence activity at
 * all, evidence is capped at the tape share rather than hidden: there is no "rest" to
 * drown, and the totals still report the full evidence row count.
 */
function selectEvents(candidates: Candidate[], meta: Map<string, SiteMeta>): TelemetryEvent[] {
  const newestFirst = [...candidates].sort((a, b) => b.at - a.at);
  const nonEvidence = newestFirst.filter((candidate) => candidate.kind !== "evidence").slice(0, MAX_EVENTS);
  const evidence = newestFirst.filter((candidate) => candidate.kind === "evidence");

  const tapeCap = Math.floor(MAX_EVENTS * EVIDENCE_SHARE_MAX);
  const maxEvidence =
    nonEvidence.length === 0
      ? tapeCap
      : Math.min(tapeCap, Math.floor((EVIDENCE_SHARE_MAX / (1 - EVIDENCE_SHARE_MAX)) * nonEvidence.length));

  return [...nonEvidence, ...evidence.slice(0, maxEvidence)]
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_EVENTS)
    .map((candidate) => {
      const site = meta.get(candidate.siteId);
      return {
        at: new Date(candidate.at).toISOString(),
        kind: candidate.kind,
        category: site?.category ?? null,
        country: site?.country ?? null,
        detail: candidate.detail,
      };
    });
}
