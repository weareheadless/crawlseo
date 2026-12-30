import type { Prisma, PrismaClient } from "@prisma/client";

import type { FirstPartyVoice } from "@/lib/research/first-party-voice";
import { searchCoverageNote, type PlanSearchObservations } from "@/lib/research/search-observations";

/**
 * Demand trend deltas from keyword evidence the system already bought.
 *
 * The monthly bundle stores, for every measured keyword, a dated monthly series
 * (`KeywordResult.trendMonths`, preserved from the provider's `monthly_searches`).
 * Two monthly observations of the same phrase also let us compare measurements
 * directly. Both are facts the system already paid for, so a trend costs nothing
 * extra here: no provider call, no trend table, no new source.
 *
 * Two rules from the project apply:
 *
 * - Code owns arithmetic. A direction is a percentage change between two periods
 *   of numbers; the meaning of that change (whether demand is worth chasing) is
 *   the model's job, in the plan.
 * - No undated slice is a trend. A bare `trend: number[]` with no year/month is a
 *   positional list, not a time series, so a form whose payload predates dated
 *   months falls back to comparing two dated measurements and otherwise counts as
 *   "no comparable history" rather than being presented as a trend.
 *
 * Ordering inside one evidence read is `observedAt desc`, which is the same
 * "latest observation" ordering every other evidence reader uses. That is a
 * selection, not a truncation: the read is bounded by a named constant and the
 * count of forms the caps leave out is reported.
 */

/** Evidence rows read per run: the last couple of monthly bundles for a site. */
export const DEMAND_TREND_EVIDENCE_LIMIT = 2_000;
/** A monthly series needs two comparable triples of months, not one point. */
export const DEMAND_TREND_MIN_MONTHS = 6;
/** Months per comparison window: last three against the three before. */
export const DEMAND_TREND_COMPARE_MONTHS = 3;
/**
 * How much a form must move to be called rising or falling. Below ten percent a
 * provider's rounded monthly volume moves for noise as easily as for demand, and
 * a plan that treats noise as a trend is worse than a plan with no trend.
 */
export const DEMAND_TREND_THRESHOLD_PCT = 10;
/** Two measurements closer than a week cannot show a direction. */
export const DEMAND_TREND_MIN_GAP_DAYS = 7;
/** Hard caps on overview trends, per direction. */
export const DEMAND_TREND_CAPS = { rising: 12, falling: 12, flat: 8 } as const;
export const DEMAND_TREND_FORM_LIMIT =
  DEMAND_TREND_CAPS.rising + DEMAND_TREND_CAPS.falling + DEMAND_TREND_CAPS.flat;
const DAY_MS = 86_400_000;

export type DemandTrendDirection = "rising" | "flat" | "falling";

export type DemandTrendForm = {
  query: string;
  locale?: string | null;
  producer?: string;
  product?: string | null;
  observedAt?: string;
  evidenceIds?: string[];
  priorPeriod?: string;
  /** Same three calendar months a year earlier, when all three were observed. */
  yearAgo?: { period: string; volume: number; changePct: number | null } | null;
  /** Keep the monthly shape visible: a one-month spike can move the mean. */
  monthly?: Array<{ month: string; volume: number }>;
  direction: DemandTrendDirection;
  /** Percentage change between the two periods, rounded to one decimal. */
  changePct: number | null;
  /** Searches per month in the recent period (a mean for a monthly series). */
  recentVolume: number | null;
  /** Searches per month in the prior period (a mean for a monthly series). */
  priorVolume: number | null;
  /** `2026-09..2026-11` for a monthly series, `2026-10-01..2026-12-01` for a delta. */
  period: string | null;
  /** Which fact the change is computed from. Never a guess. */
  basis: "monthly_series" | "measurement_delta";
};

export type DemandMeasurement = {
  query: string;
  locale: string | null;
  volume: number;
  evidenceId: string;
  rawResponseId: string | null;
  observedAt: string;
  producer: string;
  product: string | null;
};

export type DemandTrends = {
  /** Individual measurements for the planner. Keep the monthly overview compact. */
  observations?: DemandMeasurement[];
  unmeasuredRows?: number;
  rising: DemandTrendForm[];
  flat: DemandTrendForm[];
  falling: DemandTrendForm[];
  /** Distinct forms examined, including the ones with no comparable history. */
  measured: number;
  /** Forms with one observation or no dated series: not evidence of flat demand. */
  withoutHistory: number;
  /** Comparable forms the per-direction caps left out, counted rather than dropped. */
  omitted: number;
  /** Evidence rows beyond the named evidence-read limit, counted when present. */
  evidenceRowsOmitted: number | null;
  notes: string[];
};

type TrendDb = Pick<PrismaClient, "evidenceRecord" | "rawProviderResponse">;

type Observation = {
  id: string;
  locale: string | null;
  producer: string;
  product: string | null;
  query: string;
  observedAt: Date;
  volume: number | null;
  rawResponseId: string | null;
};

type TrendMonth = { year: number; month: number; volume: number };

function normalizeQuery(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function mean(values: number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function yearMonth(month: { year: number; month: number }): string {
  return `${month.year}-${String(month.month).padStart(2, "0")}`;
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function directionOf(changePct: number): DemandTrendDirection {
  if (changePct > DEMAND_TREND_THRESHOLD_PCT) return "rising";
  if (changePct < -DEMAND_TREND_THRESHOLD_PCT) return "falling";
  return "flat";
}

/** Dated months only. A row without a year or a month cannot place a point in time. */
function readTrendMonths(value: unknown): TrendMonth[] {
  if (!Array.isArray(value)) return [];
  const months = new Map<string, TrendMonth>();
  for (const raw of value) {
    const row = asObject(raw);
    if (!row) continue;
    const year = finiteNumber(row.year);
    const month = finiteNumber(row.month);
    const volume = finiteNumber(row.volume);
    if (year === null || month === null || volume === null) continue;
    if (!Number.isInteger(year) || !Number.isInteger(month)) continue;
    if (year < 1900 || month < 1 || month > 12 || volume < 0) continue;
    months.set(`${year}-${month}`, { year, month, volume });
  }
  return [...months.values()].sort((a, b) => a.year - b.year || a.month - b.month);
}

/**
 * The row for this phrase inside one stored provider payload, with its dated
 * series. A payload that is not a keyword list, or that predates `trendMonths`,
 * yields no months; the caller then falls back to measurement deltas.
 */
export function monthsForQuery(payload: unknown, query: string): TrendMonth[] {
  if (!Array.isArray(payload)) return [];
  const key = normalizeQuery(query);
  for (const raw of payload) {
    const row = asObject(raw);
    if (!row || typeof row.keyword !== "string") continue;
    if (normalizeQuery(row.keyword) !== key) continue;
    return readTrendMonths(row.trendMonths);
  }
  return [];
}

function movement(prior: number, recent: number) {
  const changePct = prior === 0 ? null : round1(((recent - prior) / prior) * 100);
  const direction: DemandTrendDirection = changePct === null
    ? (recent > 0 ? "rising" : "flat") : directionOf(changePct);
  return { direction, changePct };
}

function provenance(latest: Observation, ids: string[]) {
  const { locale, producer, product, observedAt } = latest;
  return { locale, producer, product, observedAt: observedAt.toISOString(), evidenceIds: [...new Set(ids.filter(Boolean))] };
}

/** Merge dated snapshots, newest revision wins. Never bridge a gap or use a partial month. */
function monthlyForm(observations: Observation[], payloads: Map<string, unknown>): DemandTrendForm | null {
  const series = new Map<number, TrendMonth & { id: string }>();
  for (const observation of observations) {
    if (!observation.rawResponseId) continue;
    const partial = observation.observedAt.getUTCFullYear() * 12 + observation.observedAt.getUTCMonth();
    for (const month of monthsForQuery(payloads.get(observation.rawResponseId), observation.query)) {
      const index = month.year * 12 + month.month - 1;
      if (index < partial && !series.has(index)) series.set(index, { ...month, id: observation.id });
    }
  }
  if (series.size < DEMAND_TREND_MIN_MONTHS) return null;
  const end = Math.max(...series.keys());
  const range = (offset: number, count: number) =>
    Array.from({ length: count }, (_, i) => series.get(end - offset - count + 1 + i)).filter(m => m !== undefined);
  const months = range(0, DEMAND_TREND_MIN_MONTHS);
  if (months.length !== DEMAND_TREND_MIN_MONTHS) return null;

  const window = DEMAND_TREND_COMPARE_MONTHS;
  const recent = months.slice(-window);
  const prior = months.slice(-window * 2, -window);
  if (recent.length < window || prior.length < window) return null;

  const recentMean = mean(recent.map((month) => month.volume));
  const priorMean = mean(prior.map((month) => month.volume));
  const matched = range(12, window);
  const visible = range(0, 15);
  const latest = observations.find(row => visible.some(month => month.id === row.id))!;
  const previousYear = matched.length === window ? mean(matched.map(m => m.volume)) : null;
  return {
    query: latest.query,
    ...provenance(latest, visible.map(m => m.id)),
    ...movement(priorMean, recentMean),
    recentVolume: round1(recentMean),
    priorVolume: round1(priorMean),
    priorPeriod: `${yearMonth(prior[0])}..${yearMonth(prior[window - 1])}`,
    monthly: visible.map(m => ({ month: yearMonth(m), volume: m.volume })),
    yearAgo: previousYear === null ? null : {
      period: `${yearMonth(matched[0])}..${yearMonth(matched[window - 1])}`,
      volume: round1(previousYear),
      changePct: movement(previousYear, recentMean).changePct,
    },
    period: `${yearMonth(recent[0])}..${yearMonth(recent[recent.length - 1])}`,
    basis: "monthly_series",
  };
}

/**
 * The measurement form: the latest volume against the earliest volume for the
 * same phrase, when the two observations are far enough apart to mean anything.
 * These are estimate revisions, never a reconstruction of monthly searches.
 */
function measurementForm(observations: Observation[]): DemandTrendForm | null {
  const withVolume = observations.filter(
    (observation): observation is Observation & { volume: number } => typeof observation.volume === "number",
  );
  if (withVolume.length < 2) return null;
  const latest = withVolume[0];
  const earliest = withVolume[withVolume.length - 1];
  const gapDays = (latest.observedAt.getTime() - earliest.observedAt.getTime()) / DAY_MS;
  if (!Number.isFinite(gapDays) || gapDays < DEMAND_TREND_MIN_GAP_DAYS) return null;
  return {
    query: latest.query,
    ...provenance(latest, [earliest.id, latest.id]),
    ...movement(earliest.volume, latest.volume),
    recentVolume: latest.volume,
    priorVolume: earliest.volume,
    period: `${isoDay(earliest.observedAt)}..${isoDay(latest.observedAt)}`,
    basis: "measurement_delta",
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 160) : "unknown error";
}

function emptyTrends(notes: string[]): DemandTrends {
  return { rising: [], flat: [], falling: [], measured: 0, withoutHistory: 0, omitted: 0, evidenceRowsOmitted: 0, notes };
}

type TrendScope = { siteId: string; projectId: string | null; cutoff?: Date; includeAll?: boolean };

export function keywordEvidenceWhere(input: TrendScope): Prisma.EvidenceRecordWhereInput {
  return {
    kind: "keyword_metrics",
    siteId: input.siteId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.includeAll && input.projectId ? {
      site: { projectId: input.projectId, retiredAt: null }, project: { retiredAt: null },
    } : {}),
    ...(input.cutoff ? {
      observedAt: { lte: input.cutoff },
      createdAt: { lte: input.cutoff },
      AND: [{ OR: [{ rawResponseId: null }, { rawResponse: {
        deliveredAt: { lte: input.cutoff }, createdAt: { lte: input.cutoff },
      } }] }],
      OR: [{ supersededById: null }, { supersededBy: { createdAt: { gt: input.cutoff } } }],
    } : { supersededById: null }),
  };
}

/** Compare each form with its own history, through the inclusive cutoff. */
export async function readDemandTrends(
  db: TrendDb,
  input: TrendScope & { limit?: number },
): Promise<DemandTrends> {
  const evidenceLimit = Math.max(1, input.limit ?? DEMAND_TREND_EVIDENCE_LIMIT);
  if (input.includeAll && !input.projectId) {
    return emptyTrends(["Demand measurements unavailable: no project scope."]);
  }
  const where = keywordEvidenceWhere(input);

  let records: Array<{
    id: string;
    producer: string;
    siteId: string | null;
    projectId: string;
    rawResponse?: { locale: string | null; deliveredAt: Date } | null;
    observedAt: Date;
    rawResponseId: string | null;
    dimensions: unknown;
    metrics: unknown;
  }>;
  try {
    records = await db.evidenceRecord.findMany({
      where,
      orderBy: [{ observedAt: "desc" }, { id: "asc" }],
      take: evidenceLimit + 1,
      select: { id: true, siteId: true, projectId: true, producer: true, observedAt: true, rawResponseId: true, dimensions: true, metrics: true, rawResponse: { select: { locale: true, deliveredAt: true } } },
    });
  } catch (error) {
    // The plan is the run's first stage; an optional signal that cannot be read
    // must not take the whole run down. It is reported as an absent trend, by name.
    return emptyTrends([
      `Demand trend: the keyword evidence could not be read (${errorMessage(error)}). No trend is shown.`,
    ]);
  }

  const groups = new Map<string, Observation[]>();
  const measurements: DemandMeasurement[] = [];
  const notes: string[] = [];
  let evidenceRowsOmitted: number | null = 0;
  if (records.length > evidenceLimit) {
    try {
      const matchingRows = await db.evidenceRecord.count({ where });
      evidenceRowsOmitted = Math.max(0, matchingRows - evidenceLimit);
      notes.push(`Demand trend: ${evidenceRowsOmitted} evidence row(s) were omitted by the ${evidenceLimit}-row evidence limit.`);
    } catch (error) {
      evidenceRowsOmitted = null;
      notes.push(`Demand trend: evidence rows exceeded the ${evidenceLimit}-row evidence limit; exact omission count unavailable (${errorMessage(error)}).`);
    }
  }
  for (const record of records.slice(0, evidenceLimit)) {
    if (record.siteId !== undefined && record.siteId !== input.siteId) continue;
    if (input.projectId && record.projectId !== undefined && record.projectId !== input.projectId) continue;
    const dimensions = asObject(record.dimensions);
    const query = typeof dimensions?.query === "string" ? dimensions.query.trim() : "";
    if (!query) continue;
    const metrics = asObject(record.metrics);
    const volumeMetric = asObject(metrics?.["provider:volume"]);
    const volume = finiteNumber(volumeMetric?.value);
    const observedAt = record.observedAt instanceof Date
      ? record.observedAt
      : new Date(record.observedAt as unknown as string);
    if (Number.isNaN(observedAt.getTime()) || (input.cutoff && observedAt > input.cutoff)) continue;
    if (input.cutoff && record.rawResponse && record.rawResponse.deliveredAt > input.cutoff) continue;
    const locale = typeof dimensions?.locale === "string" ? dimensions.locale.trim() : record.rawResponse?.locale;
    if (record.rawResponse?.locale && locale !== record.rawResponse.locale) {
      if (!notes.includes("Conflicting keyword locales excluded.")) notes.push("Conflicting keyword locales excluded.");
      continue;
    }
    const observation: Observation = {
      id: record.id,
      locale: locale || null,
      product: typeof dimensions?.product === "string" ? dimensions.product : null,
      producer: record.producer,
      query,
      observedAt,
      volume: volume !== null && volume >= 0 ? volume : null,
      rawResponseId: typeof record.rawResponseId === "string" ? record.rawResponseId : null,
    };
    if (input.includeAll && observation.volume !== null) {
      measurements.push({
        query, locale: observation.locale, volume: observation.volume, evidenceId: observation.id,
        rawResponseId: observation.rawResponseId, observedAt: observedAt.toISOString(),
        producer: observation.producer, product: observation.product,
      });
    }
    const key = JSON.stringify([normalizeQuery(query), observation.locale, observation.producer, observation.product]);
    const existing = groups.get(key);
    if (existing) existing.push(observation);
    else groups.set(key, [observation]);
  }

  // Adjacent snapshots can together cover last year's comparison.
  const rawIds = new Set<string>();
  for (const observations of groups.values()) {
    for (const row of observations) if (row.rawResponseId) rawIds.add(row.rawResponseId);
  }
  const payloads = new Map<string, unknown>();
  if (rawIds.size > 0) {
    try {
      const rows = await db.rawProviderResponse.findMany({
        where: { id: { in: [...rawIds] }, ...(input.cutoff ? { deliveredAt: { lte: input.cutoff }, createdAt: { lte: input.cutoff } } : {}) },
        select: { id: true, payload: true },
      });
      for (const row of rows) payloads.set(row.id, row.payload);
    } catch (error) {
      // Malformed and unreadable payloads are the same problem for this reader:
      // no dated series. Measurement deltas still work, so nothing is lost quietly
      // except the monthly basis, which the note names.
      notes.push(
        `Demand trend: stored keyword payloads could not be read (${errorMessage(error)}); only dated measurements were compared.`,
      );
    }
  }

  const forms: DemandTrendForm[] = [];
  let withoutHistory = 0;
  for (const observations of groups.values()) {
    // Unknown markets cannot be assumed to match across two separate purchases.
    const comparable = observations[0].locale ? observations : observations.slice(0, 1);
    const form = monthlyForm(comparable, payloads) ?? measurementForm(comparable);
    if (form) forms.push(form);
    else withoutHistory += 1;
  }

  const buckets: Record<DemandTrendDirection, DemandTrendForm[]> = { rising: [], flat: [], falling: [] };
  for (const form of forms) buckets[form.direction].push(form);
  if (input.includeAll) {
    const unmeasuredRows = Math.min(records.length, evidenceLimit) - measurements.length;
    if (unmeasuredRows) notes.push(`${unmeasuredRows} keyword row(s) lacked a usable volume or valid attribution.`);
    const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
    const byQueryAndLocale = (a: DemandTrendForm, b: DemandTrendForm) =>
      compareText(a.query, b.query) ||
      compareText(a.locale ?? "", b.locale ?? "") ||
      compareText(a.producer ?? "", b.producer ?? "") ||
      compareText(a.product ?? "", b.product ?? "");
    for (const direction of Object.keys(buckets) as DemandTrendDirection[]) buckets[direction].sort(byQueryAndLocale);
    return {
      ...buckets,
      observations: measurements,
      unmeasuredRows,
      measured: groups.size,
      withoutHistory,
      omitted: 0,
      evidenceRowsOmitted,
      notes,
    };
  }
  // The overview retains its existing largest-movement ranking and per-direction caps.
  const byMagnitude = (a: DemandTrendForm, b: DemandTrendForm) =>
    Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0) || a.query.localeCompare(b.query);
  for (const direction of Object.keys(buckets) as DemandTrendDirection[]) buckets[direction].sort(byMagnitude);

  // Reserve room for a zero-baseline movement; it has no sortable percentage.
  const emerging = buckets.rising.filter(form => form.priorVolume === 0);
  const rising = buckets.rising.filter(form => form.priorVolume !== 0)
    .slice(0, Math.max(0, DEMAND_TREND_CAPS.rising - Math.min(3, emerging.length)));
  rising.push(...emerging.slice(0, DEMAND_TREND_CAPS.rising - rising.length));
  if (emerging.length) notes.push(`${emerging.length} estimate(s) rose from zero; percentage change is undefined.`);
  const falling = buckets.falling.slice(0, DEMAND_TREND_CAPS.falling);
  const flat = buckets.flat.slice(0, DEMAND_TREND_CAPS.flat);
  const kept = rising.length + falling.length + flat.length;
  const omitted = Math.max(0, forms.length - kept);

  if (omitted > 0) {
    notes.push(
      `Demand trend: ${omitted} comparable form(s) were left out; at most ${DEMAND_TREND_CAPS.rising} rising, ${DEMAND_TREND_CAPS.falling} falling and ${DEMAND_TREND_CAPS.flat} flat are shown.`,
    );
  }
  if (withoutHistory > 0) {
    notes.push(
      `${withoutHistory} demand form(s) have no comparable history: missing scope, dated measurements or consecutive complete months. That is not evidence that demand is flat.`,
    );
  }

  return {
    rising,
    flat,
    falling,
    measured: groups.size,
    withoutHistory,
    omitted,
    evidenceRowsOmitted,
    notes,
  };
}

/**
 * The run report's one-line summary of the plan's own signals. Kept beside the
 * readers so the run report and the plan cannot disagree about what was found.
 */
export function summarisePlanSignals(signals: {
  demandTrends?: DemandTrends;
  firstPartyVoice?: FirstPartyVoice;
  searchObservations?: PlanSearchObservations;
}): string[] {
  const notes: string[] = [];
  const trends = signals.demandTrends;
  if (trends) {
    notes.push(
      `plan: ${trends.measured} demand forms examined, ${trends.rising.length} rising, ${trends.falling.length} falling, ${trends.withoutHistory} with no history`,
    );
    if (trends.observations) notes.push(`plan: ${trends.observations.length} individual keyword measurements`);
    notes.push(...trends.notes);
  }
  if (signals.searchObservations) notes.push(`plan: ${searchCoverageNote(signals.searchObservations)}`);
  const voice = signals.firstPartyVoice;
  if (voice) {
    notes.push(
      voice.passages.length > 0
        ? `plan: ${voice.passages.length} first-party voice passage(s) from ${voice.pagesScanned} crawled page(s)`
        : "plan: no testimonial or review passage in the site's own pages; the plan was told not to invent one",
    );
    notes.push(...voice.notes);
  }
  return notes;
}
