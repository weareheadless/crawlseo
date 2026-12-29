import type { PrismaClient } from "@prisma/client";

import { BUNDLE_COST_ESTIMATES, estimateKeywordBatchMicros } from "@/lib/research/monthly-bundle";
import { collectKeywordMetrics } from "@/lib/dataforseo/collection";
import { activeSiteEvidence } from "@/lib/funnel/evidence";
import { canonicalKeyword } from "@/lib/research/keyword-identity";

/**
 * CMP-005: measure the demand behind the tracked grid.
 *
 * The board could not say what a win is worth on most queries, so rows sat at
 * score 1 behind a hypothesis ceiling. This pass buys the missing measurement for
 * the queries a cluster actually tracks, from the collector that already exists —
 * no new provider call, no new evidence kind.
 *
 * What it must not do, and does not:
 *  - **Invent a volume.** A query the provider returns nothing for stays
 *    `volume: null` and is reported as not measured. There is no fallback number:
 *    that is the "120 searches/month" bug this codebase already removed.
 *  - **Hide a cap.** The batch size and the total are bounded, and everything not
 *    sent is counted in `truncations` so the report says so.
 *  - **Buy twice in a month.** A query that already has a `keyword_metrics` row
 *    since the month start is reused, not re-bought.
 *
 * The measurement is a fact; which queries to measure is a decision somebody made
 * when they declared the grid.
 */

/** The provider's own limit per keyword-overview request. */
export const KEYWORD_BATCH_SIZE = BUNDLE_COST_ESTIMATES.keywordBatchSize;

export type VolumePlan = {
  /** Queries with a grid membership and no measurement this month. */
  toMeasure: string[];
  /** Queries already measured this month, so nothing is bought for them. */
  reused: string[];
  /** Batches and what they are estimated to cost. */
  batches: Array<{ queries: string[]; estimatedMicros: number }>;
  estimatedMicros: number;
  batchSize: number;
};

export type VolumeDb = Pick<PrismaClient, "evidenceRecord" | "demandMapCluster">;

/**
 * Read the grid and subtract what this month already measured.
 *
 * The grid comes from CMP-004's declaration (`grid: "tracked"` on the membership),
 * so the pass measures what somebody chose to watch rather than every query the
 * site happens to have. A site with no declared grid measures nothing and says so.
 */
export async function planVolumeMeasurement(
  db: VolumeDb,
  input: { projectId: string; siteId: string; monthStart: Date; locale: string }
): Promise<VolumePlan> {
  const monthEnd = new Date(Date.UTC(input.monthStart.getUTCFullYear(), input.monthStart.getUTCMonth() + 1, 1));
  const [memberships, measured] = await Promise.all([
    db.evidenceRecord.findMany({
      where: { ...activeSiteEvidence(input.projectId, input.siteId), kind: "keyword_universe_membership" },
      select: { dimensions: true },
    }),
    db.evidenceRecord.findMany({
      where: {
        ...activeSiteEvidence(input.projectId, input.siteId),
        kind: "keyword_metrics",
        observedAt: { gte: input.monthStart, lt: monthEnd },
      },
      select: { dimensions: true, metrics: true, observedAt: true },
    }),
  ]);

  const measuredThisMonth = new Set<string>();
  for (const row of measured) {
    const dimensions = row.dimensions as { query?: string; locale?: string };
    if (dimensions?.locale !== input.locale) continue;
    if (!(row.observedAt instanceof Date) || row.observedAt < input.monthStart || row.observedAt >= monthEnd) continue;
    const metrics = (row.metrics ?? {}) as Record<string, { value?: unknown }>;
    const volume = metrics["provider:volume"]?.value;
    if (typeof volume !== "number" || !Number.isFinite(volume) || volume < 0) continue;
    const query = dimensions?.query;
    if (typeof query === "string" && query.trim()) measuredThisMonth.add(canonicalKeyword(query));
  }

  const grid: string[] = [];
  const seen = new Set<string>();
  for (const row of memberships) {
    const dims = (row.dimensions ?? {}) as { query?: string; grid?: string };
    if (dims.grid !== "tracked" || typeof dims.query !== "string") continue;
    const trimmed = dims.query.trim();
    if (!trimmed) continue;
    const key = canonicalKeyword(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    grid.push(trimmed);
  }

  const toMeasure: string[] = [];
  const reused: string[] = [];
  for (const query of grid) {
    if (measuredThisMonth.has(canonicalKeyword(query))) reused.push(query);
    else toMeasure.push(query);
  }

  const batches: VolumePlan["batches"] = [];
  for (let index = 0; index < toMeasure.length; index += KEYWORD_BATCH_SIZE) {
    const queries = toMeasure.slice(index, index + KEYWORD_BATCH_SIZE);
    batches.push({ queries, estimatedMicros: estimateKeywordBatchMicros(queries.length) });
  }

  return {
    toMeasure,
    reused,
    batches,
    estimatedMicros: batches.reduce((sum, batch) => sum + batch.estimatedMicros, 0),
    batchSize: KEYWORD_BATCH_SIZE,
  };
}

export type VolumeResult = {
  /** Queries written with a provider volume. */
  measured: Array<{ query: string; volume: number }>;
  /** Queries the provider returned nothing for. Not a zero — an absence. */
  unmeasured: string[];
  /** Queries never sent because the cap was reached. */
  truncations: { count: number; queries: string[] };
  spentMicros: number;
  batches: number;
  error?: string;
};

/**
 * Run the measurement.
 *
 * `apply: false` buys nothing and returns the same shape with empty results, so a
 * caller can report the plan without spending.
 */
export async function measureGridVolume(
  db: PrismaClient,
  input: {
    projectId: string;
    siteId: string;
    monthStart: Date;
    languageCode: string;
    locationCode: number;
    apply: boolean;
    /** Stop before spending more than this. */
    capMicros?: number;
    collect?: typeof collectKeywordMetrics;
  }
): Promise<{ plan: VolumePlan; result: VolumeResult }> {
  const plan = await planVolumeMeasurement(db, {
    projectId: input.projectId,
    siteId: input.siteId,
    monthStart: input.monthStart,
    locale: `${input.languageCode}:${input.locationCode}`,
  });
  const result: VolumeResult = {
    measured: [],
    unmeasured: [],
    truncations: { count: 0, queries: [] },
    spentMicros: 0,
    batches: 0,
  };
  if (!input.apply) return { plan, result };

  const collect = input.collect ?? collectKeywordMetrics;
  const capMicros = input.capMicros ?? Number.POSITIVE_INFINITY;
  const sent = new Set<string>();

  for (let index = 0; index < plan.batches.length; index += 1) {
    const batch = plan.batches[index];
    if (result.spentMicros + batch.estimatedMicros > capMicros) {
      const remaining = plan.batches.slice(index).flatMap((row) => row.queries);
      result.truncations = { count: remaining.length, queries: remaining };
      result.error = "the volume cap was reached before every query was measured";
      break;
    }
    try {
      for (const query of batch.queries) sent.add(canonicalKeyword(query));
      const output = await collect(db as never, {
        projectId: input.projectId,
        siteId: input.siteId,
        queries: batch.queries,
        languageCode: input.languageCode,
        locationCode: input.locationCode,
      });
      result.spentMicros += output.spentMicros;
      result.batches += 1;
      for (const row of output.evidence) {
        const dims = (row.dimensions ?? {}) as { query?: string; locale?: string };
        const metrics = (row.metrics ?? {}) as Record<string, { value: number | null }>;
        const observedAt = row.observedAt;
        const query = typeof dims.query === "string" ? dims.query : "";
        if (!query || dims.locale !== `${input.languageCode}:${input.locationCode}`) continue;
        if (!(observedAt instanceof Date) || observedAt < input.monthStart ||
            observedAt >= new Date(Date.UTC(input.monthStart.getUTCFullYear(), input.monthStart.getUTCMonth() + 1, 1))) continue;
        const volume = metrics["provider:volume"]?.value;
        if (typeof volume === "number" && Number.isFinite(volume) && volume >= 0) result.measured.push({ query, volume });
      }
    } catch (error) {
      // The provider refused (budget, credentials, outage). Every batch from this
      // one on was never sent, and saying nothing about them would present an
      // incomplete measurement as a complete one.
      const remaining = plan.batches.slice(index).flatMap((row) => row.queries);
      result.truncations = { count: remaining.length, queries: remaining };
      result.error = error instanceof Error ? error.message.slice(0, 200) : "the provider call failed";
      break;
    }
  }

  // A query that was sent but came back without a volume is "not measured". A
  // query that was never sent because the cap stopped the run is a truncation,
  // and saying the two are the same would hide the cap.
  const measuredKeys = new Set(result.measured.map((row) => canonicalKeyword(row.query)));
  for (const query of plan.toMeasure) {
    const key = canonicalKeyword(query);
    if (measuredKeys.has(key)) continue;
    if (result.truncations.queries.some((row) => canonicalKeyword(row) === key)) continue;
    if (!sent.has(key)) continue;
    result.unmeasured.push(query);
  }

  return { plan, result };
}
