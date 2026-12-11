import type { PrismaClient } from "@prisma/client";

import type { FirstPartyVoice } from "@/lib/research/first-party-voice";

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
/** Hard caps on what reaches the plan prompt, per direction. */
export const DEMAND_TREND_CAPS = { rising: 12, falling: 12, flat: 8 } as const;
export const DEMAND_TREND_FORM_LIMIT =
  DEMAND_TREND_CAPS.rising + DEMAND_TREND_CAPS.falling + DEMAND_TREND_CAPS.flat;
/**
 * Lines per direction in the plan prompt. Named so the prompt cannot quietly
 * show one direction and hide the other when a site has many rising forms.
 */
export const DEMAND_TREND_PROMPT_PER_DIRECTION = 4;

const DAY_MS = 86_400_000;

export type DemandTrendDirection = "rising" | "flat" | "falling";

export type DemandTrendForm = {
  query: string;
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

export type DemandTrends = {
  rising: DemandTrendForm[];
  flat: DemandTrendForm[];
  falling: DemandTrendForm[];
  /** Distinct forms examined, including the ones with no comparable history. */
  measured: number;
  /** Forms with one observation or no dated series: not evidence of flat demand. */
  withoutHistory: number;
  /** Comparable forms the per-direction caps left out, counted rather than dropped. */
  omitted: number;
  notes: string[];
};

type TrendDb = Pick<PrismaClient, "evidenceRecord" | "rawProviderResponse">;

type Observation = {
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
    if (month < 1 || month > 12 || volume < 0) continue;
    months.set(`${year}-${month}`, { year, month, volume });
  }
  return [...months.values()].sort((a, b) => a.year - b.year || a.month - b.month);
}

/**
 * The row for this phrase inside one stored provider payload, with its dated
 * series. A payload that is not a keyword list, or that predates `trendMonths`,
 * yields no months; the caller then falls back to measurement deltas.
 */
function monthsForQuery(payload: unknown, query: string): TrendMonth[] {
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

/**
 * The monthly-series form: mean of the last three months against the mean of the
 * three before them. The period names the recent window, which is what a reader
 * asks about ("where is it now"); the comparison baseline is the window before.
 *
 * A zero baseline is not comparable — every change is an infinite percentage —
 * so that form falls through to the measurement delta instead of being called
 * rising.
 */
function monthlyForm(observations: Observation[], payloads: Map<string, unknown>): DemandTrendForm | null {
  const latest = observations[0];
  if (!latest?.rawResponseId) return null;
  const months = monthsForQuery(payloads.get(latest.rawResponseId), latest.query);
  if (months.length < DEMAND_TREND_MIN_MONTHS) return null;

  const window = DEMAND_TREND_COMPARE_MONTHS;
  const recent = months.slice(-window);
  const prior = months.slice(-window * 2, -window);
  if (recent.length < window || prior.length < window) return null;

  const recentMean = mean(recent.map((month) => month.volume));
  const priorMean = mean(prior.map((month) => month.volume));
  if (!(priorMean > 0)) return null;

  const changePct = round1(((recentMean - priorMean) / priorMean) * 100);
  return {
    query: latest.query,
    direction: directionOf(changePct),
    changePct,
    recentVolume: Math.round(recentMean),
    priorVolume: Math.round(priorMean),
    period: `${yearMonth(recent[0])}..${yearMonth(recent[recent.length - 1])}`,
    basis: "monthly_series",
  };
}

/**
 * The measurement form: the latest volume against the earliest volume for the
 * same phrase, when the two observations are far enough apart to mean anything.
 * A zero earliest volume is not a comparable baseline, so it is not shown.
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
  if (!(earliest.volume > 0)) return null;

  const changePct = round1(((latest.volume - earliest.volume) / earliest.volume) * 100);
  return {
    query: latest.query,
    direction: directionOf(changePct),
    changePct,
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
  return { rising: [], flat: [], falling: [], measured: 0, withoutHistory: 0, omitted: 0, notes };
}

/**
 * Read the site's keyword evidence and compare each form with its own history.
 *
 * `projectId` is part of the call contract, but it is deliberately not a filter:
 * the evidence that carries `siteId` is this site's history whichever project
 * row it was written under, and filtering by project would silently erase the
 * part of a site's history that predates a re-parenting.
 */
export async function readDemandTrends(
  db: TrendDb,
  input: { siteId: string; projectId: string | null; limit?: number },
): Promise<DemandTrends> {
  const evidenceLimit = Math.max(1, input.limit ?? DEMAND_TREND_EVIDENCE_LIMIT);

  let records: Array<{
    observedAt: Date;
    rawResponseId: string | null;
    dimensions: unknown;
    metrics: unknown;
  }>;
  try {
    records = await db.evidenceRecord.findMany({
      where: { kind: "keyword_metrics", siteId: input.siteId, supersededById: null },
      orderBy: { observedAt: "desc" },
      take: evidenceLimit,
      select: { observedAt: true, rawResponseId: true, dimensions: true, metrics: true },
    });
  } catch (error) {
    // The plan is the run's first stage; an optional signal that cannot be read
    // must not take the whole run down. It is reported as an absent trend, by name.
    return emptyTrends([
      `Demand trend: the keyword evidence could not be read (${errorMessage(error)}). No trend is shown.`,
    ]);
  }

  const groups = new Map<string, Observation[]>();
  for (const record of records) {
    const dimensions = asObject(record.dimensions);
    const query = typeof dimensions?.query === "string" ? dimensions.query.trim() : "";
    if (!query) continue;
    const metrics = asObject(record.metrics);
    const volumeMetric = asObject(metrics?.["provider:volume"]);
    const volume = finiteNumber(volumeMetric?.value);
    const observedAt = record.observedAt instanceof Date
      ? record.observedAt
      : new Date(record.observedAt as unknown as string);
    if (Number.isNaN(observedAt.getTime())) continue;
    const observation: Observation = {
      query,
      observedAt,
      volume,
      rawResponseId: typeof record.rawResponseId === "string" ? record.rawResponseId : null,
    };
    const existing = groups.get(normalizeQuery(query));
    if (existing) existing.push(observation);
    else groups.set(normalizeQuery(query), [observation]);
  }

  // One payload read per distinct latest response, not one per form.
  const latestRawIds = new Set<string>();
  for (const observations of groups.values()) {
    const rawResponseId = observations[0]?.rawResponseId;
    if (rawResponseId) latestRawIds.add(rawResponseId);
  }
  const payloads = new Map<string, unknown>();
  const notes: string[] = [];
  if (latestRawIds.size > 0) {
    try {
      const rows = await db.rawProviderResponse.findMany({
        where: { id: { in: [...latestRawIds] } },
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
    const form = monthlyForm(observations, payloads) ?? measurementForm(observations);
    if (form) forms.push(form);
    else withoutHistory += 1;
  }

  const buckets: Record<DemandTrendDirection, DemandTrendForm[]> = { rising: [], flat: [], falling: [] };
  for (const form of forms) buckets[form.direction].push(form);
  // Largest movement first: a plan reads the few forms it can act on, and the
  // count of the rest is reported below.
  const byMagnitude = (a: DemandTrendForm, b: DemandTrendForm) =>
    Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0) || a.query.localeCompare(b.query);
  for (const direction of Object.keys(buckets) as DemandTrendDirection[]) buckets[direction].sort(byMagnitude);

  const rising = buckets.rising.slice(0, DEMAND_TREND_CAPS.rising);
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
      `${withoutHistory} demand form(s) have no comparable history: one measurement or no dated monthly series. That is not evidence that demand is flat.`,
    );
  }

  return {
    rising,
    flat,
    falling,
    measured: groups.size,
    withoutHistory,
    omitted,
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
}): string[] {
  const notes: string[] = [];
  const trends = signals.demandTrends;
  if (trends) {
    notes.push(
      `plan: ${trends.measured} demand forms examined, ${trends.rising.length} rising, ${trends.falling.length} falling, ${trends.withoutHistory} with no history`,
    );
  }
  const voice = signals.firstPartyVoice;
  if (voice) {
    notes.push(
      voice.passages.length > 0
        ? `plan: ${voice.passages.length} first-party voice passage(s) from ${voice.pagesScanned} crawled page(s)`
        : "plan: no testimonial or review passage in the site's own pages; the plan was told not to invent one",
    );
  }
  return notes;
}
