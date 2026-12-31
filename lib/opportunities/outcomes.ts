import type { PrismaClient } from "@prisma/client";

/**
 * What this account's delivered work actually did.
 *
 * ## Why an agent needs this
 *
 * The board says what is worth doing; this says whether doing it has worked before. An
 * executor that reads only the board repeats a lane that keeps coming back flat, and one
 * that reads this can weigh "content changes here improve half the time" against "the
 * last three technical fixes moved nothing".
 *
 * ## What it will not say
 *
 * It never claims causation. Every row carries the measured window and a verdict the
 * model made from two samples; algorithm updates, seasonality and competitor action are
 * not excluded, and the summary says so once rather than repeating it per row. A task with
 * no baseline is listed as unmeasured with the reason, not as a failure.
 *
 * The verdict vocabulary here is the measurement's (`improved`/`unchanged`/`declined`/
 * `inconclusive`), not the schema enum, because the enum's `no_effect` was the value that
 * used to swallow an improvement.
 */

export type OutcomeRecordRow = {
  taskId: string;
  opportunityId: string;
  title: string;
  /** The lane the proposal named, when it named one. */
  lane: string | null;
  status: string;
  /** The measurement's own verdict, or `unmeasured` with a reason. */
  verdict: string;
  /** What was measured: a query's position or a page's aggregate. */
  measuredOn: "query" | "page" | null;
  subject: string | null;
  positionBefore: number | null;
  positionAfter: number | null;
  positionDelta: number | null;
  impressionsBefore: number | null;
  impressionsAfter: number | null;
  observedAt: string | null;
  measuredAt: string | null;
  confidence: string | null;
  reasoning: string | null;
  whatWouldSettleIt: string | null;
  /** The model that judged, or null when the result is a person's confirmation. */
  judgedBy: string | null;
  /** Set when the row is a person's confirmed win rather than a measured one. */
  confirmedBy: string | null;
  limitation: string | null;
};

export type OutcomeRecord = {
  schemaVersion: "1.0";
  projectId: string;
  domain: string;
  /** Delivered work and what happened to it, newest first. */
  outcomes: OutcomeRecordRow[];
  summary: {
    delivered: number;
    measured: number;
    improved: number;
    unchanged: number;
    declined: number;
    inconclusive: number;
    /** Delivered with no baseline or no window yet, so not a result either way. */
    notMeasured: number;
    byLane: Array<{ lane: string | null; measured: number; improved: number; declined: number }>;
    /** The honest statement of what a verdict means. */
    limitation: string;
  };
  nextCursor: string | null;
};

export const OUTCOME_LIMITATION =
  "A position change between two samples is not proof the work caused it: algorithm " +
  "updates, seasonality and competitor action are not excluded. Read a verdict as evidence, " +
  "not as attribution.";

type Row = {
  id: string;
  title: string;
  status: string;
  updatedAt: Date;
  opportunity: {
    id: string;
    recommendationDecision: unknown;
    outcomeObservations?: Array<{ id: string }>;
  };
  baselines: Array<{ metrics: unknown; observedAt: Date }>;
  outcomeObservations: Array<{
    blamedId?: never;
    id: string;
    verdict: string;
    measuredBy: string;
    baselineMetrics: unknown;
    afterMetrics: unknown;
    baselineObservedAt: Date;
    afterObservedAt: Date;
    createdAt: Date;
  }>;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The measurement's word for a row.
 *
 * The enum is the storage contract; the richer verdict travelled in the metrics and is the
 * one an executor can act on. When the two disagree the metrics win, because the enum used
 * to be lossy on purpose.
 */
function verdictOf(row: Row["outcomeObservations"][number]): string {
  const after = record(row.afterMetrics);
  const judgement = record(after.judgement);
  const rich = str(judgement.verdict) ?? str(after.verdict);
  if (rich && ["improved", "unchanged", "declined", "inconclusive"].includes(rich)) return rich;
  if (row.verdict === "improved") return "improved";
  if (row.verdict === "regression") return "declined";
  if (row.verdict === "no_effect") return "unchanged";
  if (row.verdict === "inconclusive") return "inconclusive";
  return row.verdict;
}

export async function readOutcomeRecord(
  db: Pick<PrismaClient, "task">,
  projectId: string,
  options: { siteId: string; limit: number; cursor?: string }
): Promise<OutcomeRecord> {
  if (!options.siteId) throw new Error("Site is required for outcome history");
  // Every task is fetched and paged in memory for the same reason the board is: the lane
  // comes from the proposal JSON, which Postgres cannot order by, and the whole record is
  // small by construction (a business completes a handful of changes a month).
  const rows = (await db.task.findMany({
    where: { opportunity: { projectId, siteId: options.siteId } },
    select: {
      id: true,
      title: true,
      status: true,
      updatedAt: true,
      baselines: { orderBy: { observedAt: "desc" }, select: { metrics: true, observedAt: true }, take: 1 },
      outcomeObservations: { orderBy: { createdAt: "desc" }, take: 1 },
      opportunity: {
        select: {
          id: true,
          recommendationDecision: true,
        },
      },
    },
    orderBy: { updatedAt: "desc" },
  })) as unknown as Row[];

  const delivered = rows.filter((row) => row.status === "delivered" || row.status === "verified_outcome");

  const recordRows: OutcomeRecordRow[] = delivered.map((row) => {
    const decision = record(row.opportunity.recommendationDecision);
    const lane = str(decision.lane);
    const observation = row.outcomeObservations[0] ?? null;
    const baseline = row.baselines[0] ? record(row.baselines[0].metrics) : {};
    if (!observation) {
      // Delivered, not measured. The reason is the baseline's, and it is specific: no
      // query or page to measure, or a window still open.
      const reason =
        str(baseline.reason) ??
        "Delivered, but no measurement has been recorded yet. The 28-day window may still be open.";
      return {
        taskId: row.id,
        opportunityId: row.opportunity.id,
        title: row.title,
        lane,
        status: row.status,
        verdict: "unmeasured",
        measuredOn: null,
        subject: str(baseline.query) ?? str(baseline.url),
        positionBefore: num(baseline.position),
        positionAfter: null,
        positionDelta: null,
        impressionsBefore: num(baseline.impressions),
        impressionsAfter: null,
        observedAt: null,
        measuredAt: null,
        confidence: null,
        reasoning: reason,
        whatWouldSettleIt: null,
        judgedBy: null,
        confirmedBy: null,
        limitation: null,
      };
    }

    const after = record(observation.afterMetrics);
    const judgement = record(after.judgement);
    const scope = str(after.scope) ?? str(baseline.scope);
    return {
      taskId: row.id,
      opportunityId: row.opportunity.id,
      title: row.title,
      lane,
      status: row.status,
      verdict: verdictOf(observation),
      measuredOn: scope === "page" ? "page" : scope === "query" ? "query" : null,
      subject: str(baseline.query) ?? str(baseline.url),
      positionBefore: num(baseline.position),
      positionAfter: num(after.position),
      positionDelta: num(after.positionDelta),
      impressionsBefore: num(baseline.impressions),
      impressionsAfter: num(after.impressions),
      observedAt: observation.afterObservedAt.toISOString(),
      measuredAt: observation.createdAt.toISOString(),
      confidence: str(judgement.confidence),
      reasoning: str(judgement.reasoning) ?? str(after.reason),
      whatWouldSettleIt: str(judgement.whatWouldSettleIt),
      judgedBy: str(judgement.model) ?? (observation.measuredBy.startsWith("judge") ? observation.measuredBy : null),
      confirmedBy: str(after.confirmedBy),
      limitation: str(after.limitation) ?? OUTCOME_LIMITATION,
    };
  });

  // A confirmed win outranks the measurement that preceded it; everything else keeps the
  // delivery order so a reader sees recent work first.
  const sorted = recordRows.sort((a, b) => {
    if (a.confirmedBy && !b.confirmedBy) return -1;
    if (b.confirmedBy && !a.confirmedBy) return 1;
    return (b.measuredAt ?? "").localeCompare(a.measuredAt ?? "");
  });

  const start = options.cursor ? sorted.findIndex((row) => row.taskId === options.cursor) + 1 : 0;
  const page = sorted.slice(start, start + options.limit);

  const laneStats = new Map<string | null, { measured: number; improved: number; declined: number }>();
  for (const row of recordRows) {
    if (row.verdict === "unmeasured") continue;
    const stat = laneStats.get(row.lane) ?? { measured: 0, improved: 0, declined: 0 };
    stat.measured += 1;
    if (row.verdict === "improved" || row.confirmedBy) stat.improved += 1;
    if (row.verdict === "declined") stat.declined += 1;
    laneStats.set(row.lane, stat);
  }

  const measuredRows = recordRows.filter((row) => row.verdict !== "unmeasured");
  return {
    schemaVersion: "1.0",
    projectId,
    domain: "",
    outcomes: page,
    summary: {
      delivered: recordRows.length,
      measured: measuredRows.length,
      improved: recordRows.filter((row) => row.verdict === "improved" || row.confirmedBy).length,
      unchanged: recordRows.filter((row) => row.verdict === "unchanged").length,
      declined: recordRows.filter((row) => row.verdict === "declined").length,
      inconclusive: recordRows.filter((row) => row.verdict === "inconclusive").length,
      notMeasured: recordRows.filter((row) => row.verdict === "unmeasured").length,
      byLane: [...laneStats.entries()]
        .map(([lane, stat]) => ({ lane, ...stat }))
        .sort((a, b) => b.measured - a.measured),
      limitation: OUTCOME_LIMITATION,
    },
    nextCursor: start + options.limit < sorted.length ? page[page.length - 1]?.taskId ?? null : null,
  };
}
