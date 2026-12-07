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
export const MAX_WINDOW_HOURS = 720; // 30 days
/** Cap for short (≤72 h) queries. */
export const MAX_EVENTS_SHORT = 60;
/** Cap for long (>72 h) queries — the tape is a log tail, not a full export. */
export const MAX_EVENTS_LONG = 300;
/** The threshold that decides which cap applies. */
export const LONG_WINDOW_HOURS = 72;
/** No kind may exceed this fraction of the tape when the mix cap is applied. */
export const KIND_SHARE_MAX = 0.45;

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
  /** The newest event's `at` (or `generatedAt` when empty), for incremental polling. */
  cursor: string;
  /** Set to true when the response was truncated at 300/60. Omitted when false. */
  truncated?: boolean;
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

/** Resolve the cap from the window size. */
function maxEvents(windowHours: number): number {
  return windowHours > LONG_WINDOW_HOURS ? MAX_EVENTS_LONG : MAX_EVENTS_SHORT;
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

export type BuildOptions = {
  hours: number;
  /** When set, only events strictly newer than this timestamp are included. */
  after?: string;
  /** When set to "asc", events are returned oldest-first. Default: newest-first. */
  order?: "asc" | "desc";
  now?: Date;
};

export async function buildPublicTelemetry(
  db: PublicTelemetryDb,
  options: BuildOptions,
): Promise<TelemetryResponse> {
  const windowHours = clampWindowHours(options.hours);
  const now = options.now ?? new Date();
  const generatedAt = now.toISOString();

  // `since` always covers the full window. When `after` is set the candidate filter
  // below handles the strict-newer-than cutoff; the DB query must still include
  // events after `after` so they can be returned.
  const since = new Date(now.getTime() - windowHours * 3_600_000);

  // Parse the after cutoff for the candidate-level filter.
  const afterCutoff = options.after ? new Date(options.after).getTime() : NaN;

  const desc = options.order !== "asc";
  const cap = maxEvents(windowHours);
  const applyMix = !options.after; // skip the mix cap when polling incrementally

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
    cursor: generatedAt,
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

  // Apply the `after` filter strictly (the client already has events at `after`).
  const filtered = !Number.isNaN(afterCutoff)
    ? candidates.filter((candidate) => candidate.at > afterCutoff)
    : candidates;

  const { events, truncated } = selectEvents(filtered, meta, { desc, cap, applyMix });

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
    events,
    cursor: events.length > 0 ? events[desc ? 0 : events.length - 1].at : generatedAt,
    ...(truncated ? { truncated: true } : {}),
  };
}

export type SelectOptions = {
  desc: boolean;
  cap: number;
  applyMix: boolean;
};

/**
 * Select and dress events.
 *
 * Mix cap: when `applyMix` is true, no kind may exceed `KIND_SHARE_MAX` of the tape,
 * avoiding any single kind (typically evidence) from drowning the rest. When `applyMix`
 * is false (incremental poll), the full cap-sized set is returned so nothing new is dropped.
 *
 * The cap is always respected. When the full set of events after selection exceeds `cap`,
 * the response is truncated.
 */
function selectEvents(
  candidates: Candidate[],
  meta: Map<string, SiteMeta>,
  opts: SelectOptions,
): { events: TelemetryEvent[]; truncated: boolean } {
  if (candidates.length === 0) return { events: [], truncated: false };

  // Sort once.
  const sorted = opts.desc
    ? [...candidates].sort((a, b) => b.at - a.at)
    : [...candidates].sort((a, b) => a.at - b.at);

  let selected: Candidate[];
  const cap = opts.cap;

  if (!opts.applyMix) {
    selected = sorted.slice(0, cap);
  } else {
    // Group by kind, preserving the request's sort order within each group.
    const byKind = new Map<TelemetryKind, Candidate[]>();
    for (const candidate of sorted) {
      const group = byKind.get(candidate.kind);
      if (group) group.push(candidate);
      else byKind.set(candidate.kind, [candidate]);
    }

    const perKindCap = Math.floor(cap * KIND_SHARE_MAX);
    const totalNonTruncated: Candidate[] = [];

    // First pass: up to `perKindCap` from each kind, in the request's sort order.
    for (const candidatesOfKind of byKind.values()) {
      totalNonTruncated.push(...candidatesOfKind.slice(0, perKindCap));
    }

    // Second pass: fill remaining slots round-robin across kinds that still have
    // candidates and are still below the per-kind cap, one event per round.
    if (totalNonTruncated.length < cap) {
      const iterators = [...byKind.entries()]
        .map(([kind, list]) => ({ kind, list, index: perKindCap, used: perKindCap }))
        .filter((entry) => entry.list.length > entry.index);

      for (let round = 0; totalNonTruncated.length < cap && iterators.length > 0; round += 1) {
        const entry = iterators[round % iterators.length];
        // Honour the per-kind cap during the fill as well.
        if (entry.used >= perKindCap) {
          iterators.splice(round % iterators.length, 1);
          round -= 1;
          continue;
        }
        totalNonTruncated.push(entry.list[entry.index]);
        entry.index += 1;
        entry.used += 1;
        if (entry.index >= entry.list.length || entry.used >= perKindCap) {
          const idx = round % iterators.length;
          iterators.splice(idx, 1);
          round -= 1;
        }
      }
    }

    // Re-sort to the requested order and cap.
    totalNonTruncated.sort((a, b) => (opts.desc ? b.at - a.at : a.at - b.at));
    selected = totalNonTruncated.slice(0, cap);

    // Kind-level integrity: no kind may drop to zero unless it had zero candidates.
    if (selected.length > 0) {
      for (const [kind, candidatesOfKind] of byKind) {
        if (candidatesOfKind.length === 0) continue;
        const hasAny = selected.some((candidate) => candidate.kind === kind);
        if (!hasAny) {
          // Swap one event of the most populous kind for one of the missing kind.
          const counts = new Map<TelemetryKind, number>();
          for (const candidate of selected) {
            counts.set(candidate.kind, (counts.get(candidate.kind) ?? 0) + 1);
          }
          const mostCommon = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
          if (mostCommon && mostCommon[0] !== kind) {
            const replaceIndex = selected.findLastIndex((candidate) => candidate.kind === mostCommon[0]);
            if (replaceIndex >= 0) {
              selected[replaceIndex] = candidatesOfKind[0];
            }
          }
        }
      }
    }
  }

  const truncated = candidates.length > cap;

  return {
    events: selected.map((candidate) => {
      const site = meta.get(candidate.siteId);
      return {
        at: new Date(candidate.at).toISOString(),
        kind: candidate.kind,
        category: site?.category ?? null,
        country: site?.country ?? null,
        detail: candidate.detail,
      };
    }),
    truncated,
  };
}