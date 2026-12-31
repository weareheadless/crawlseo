import type { PrismaClient } from "@prisma/client";

import type { OutcomeMeasurement } from "@/lib/funnel/outcome-measurement";

/**
 * What happens to a proposal after its work is measured and the answer is not a win.
 *
 * ## The problem this solves
 *
 * A delivered row used to end in one of two places: `delivered`, or `closed` once a person
 * confirmed it. Neither is right when the measurement says the work did not help. The row
 * stops appearing as a to-do, so the one piece of information the next cycle needs — *we
 * tried this and it did not work* — is invisible to the board that is about to propose the
 * same thing again.
 *
 * ## What it does instead
 *
 * A declined measurement opens **one** follow-up row, deduped on the task it came from, so
 * a re-run cannot stack duplicates. The follow-up carries what was tried, what the samples
 * showed and what the judgement said would settle it. It is `detected`, not accepted: the
 * machine noticed the result, a person still decides whether to act on it. That is the same
 * contract as every other proposal.
 *
 * ## Why the model's words, not a template
 *
 * `whatWouldSettleIt` is the judgement's own answer to "what evidence would decide this".
 * Replacing it with a generated sentence would put the system's guess where the model's
 * reading belongs. When the judgement gave nothing, the row says so with the measurement
 * instead of inventing a next step.
 */

const FOLLOW_UP_TYPE = "outcome_follow_up";

export type FollowUpResult =
  | { created: true; opportunityId: string }
  | { created: false; reason: string };

/**
 * The dedup key for one task's follow-up.
 *
 * The task id makes it stable across re-runs and unique per delivered change, which is the
 * behaviour the board's `(projectId, siteId, dedupKey)` constraint needs.
 */
export function followUpDedupKey(taskId: string): string {
  return `${FOLLOW_UP_TYPE}:${taskId}`;
}

/**
 * Whether a measurement should open follow-up work.
 *
 * `declined` is the clear case. `inconclusive` is deliberately included only when the
 * judgement named something that would settle it — without that, a follow-up row would be
 * "we do not know, try again", which is not actionable and would only add noise to the
 * board. `unchanged` is excluded: a flat result on substantial traffic is a real answer,
 * and re-proposing the same work is the churn that made the board untrustworthy.
 */
export function shouldOpenFollowUp(measurement: OutcomeMeasurement): boolean {
  if (measurement.verdict === "declined") return true;
  if (measurement.verdict === "inconclusive") {
    return Boolean(measurement.judgement?.whatWouldSettleIt);
  }
  return false;
}

function buildTitle(measurement: OutcomeMeasurement): string {
  const subject =
    measurement.baseline.query ??
    (measurement.baseline.url ? measurement.baseline.url.replace(/^https?:\/\//, "") : "the last change");
  const delta = measurement.positionDelta;
  const movement =
    delta == null
      ? "could not be measured"
      : delta > 0
        ? `gained ${Math.abs(Math.round(delta * 10) / 10)}`
        : delta < 0
          ? `lost ${Math.abs(Math.round(delta * 10) / 10)}`
          : "held";
  return `Revisit ${subject}: the shipped change ${movement} ${measurement.scope === "page" ? "(page)" : "(query)"}`;
}

function buildSummary(measurement: OutcomeMeasurement, taskTitle: string): string {
  const before = measurement.baseline.position;
  const after = measurement.afterPosition;
  const parts = [
    `“${taskTitle}” was delivered and measured.`,
    before != null && after != null
      ? `Position went ${Math.round(before * 100) / 100} → ${Math.round(after * 100) / 100}.`
      : "No position could be compared.",
    measurement.judgement?.reasoning ?? measurement.reason,
  ];
  if (measurement.judgement?.whatWouldSettleIt) {
    parts.push(`What would settle it: ${measurement.judgement.whatWouldSettleIt}`);
  }
  parts.push("A position change is not proof the work caused it.");
  return parts.join(" ");
}

/**
 * Open the follow-up row for a measurement, once per task.
 *
 * The write is deliberately small: no task, no assignment, no acceptance. It adds a row to
 * the board's detected set with `evidence_measured` so it is ordered among real findings
 * rather than hypotheses, and it leaves the decision to a person.
 */
export async function openOutcomeFollowUp(
  db: Pick<PrismaClient, "opportunity" | "task">,
  input: { projectId: string; siteId: string; taskId: string; measurement: OutcomeMeasurement }
): Promise<FollowUpResult> {
  const { projectId, siteId } = input;
  if (!projectId?.trim() || !siteId?.trim() || input.taskId !== input.measurement.taskId) {
    return { created: false, reason: "missing owner or mismatched measurement" };
  }
  if (!shouldOpenFollowUp(input.measurement)) {
    return { created: false, reason: "this outcome does not warrant follow-up work" };
  }

  const task = await db.task.findUnique({
    where: {
      id: input.taskId, status: "delivered",
      opportunity: { projectId, siteId, site: { projectId, retiredAt: null } },
    },
    select: { title: true, opportunity: { select: { clusterId: true } } },
  });
  if (!task) return { created: false, reason: "delivery not found on this active site" };

  const dedupKey = followUpDedupKey(input.taskId);
  const existing = await db.opportunity.findUnique({
    where: { projectId_siteId_dedupKey: { projectId, siteId, dedupKey } },
    select: { id: true },
  });
  if (existing) return { created: false, reason: "a follow-up already exists for this delivery" };

  const created = await db.opportunity.create({
    data: {
      projectId,
      siteId,
      type: "O3_content_gap",
      status: "detected",
      dimension: "seo",
      title: buildTitle(input.measurement),
      summary: buildSummary(input.measurement, task.title).slice(0, 2_000),
      dedupKey,
      // The cluster the original proposal belonged to, so the follow-up is grouped with the
      // topic it is about rather than floating free. Loading it from the source row is a
      // read of a stored fact, not an inference.
      clusterId: task.opportunity.clusterId,
      scoreValue: null,
      scoreInputs: {
        // A follow-up is a measured finding, so it is not a hypothesis and must not be
        // ranked in the band reserved for unsized guesses.
        followUp: {
          sourceTaskId: input.taskId,
          verdict: input.measurement.verdict,
          scope: input.measurement.scope,
          positionBefore: input.measurement.baseline.position,
          positionAfter: input.measurement.afterPosition,
          positionDelta: input.measurement.positionDelta,
          impressionsBefore: input.measurement.baseline.impressions,
          impressionsAfter: input.measurement.afterImpressions,
          judgedBy: input.measurement.judgement?.model ?? null,
          confidence: input.measurement.judgement?.confidence ?? null,
          whatWouldSettleIt: input.measurement.judgement?.whatWouldSettleIt ?? null,
        },
      } as never,
      // A delivery and its measurement are the two legs: how it was done, and what it did.
      evidenceCompleteness: "both",
      // It is a measured finding about a real delivery, so it belongs with measured
      // evidence rather than in the hypothesis band.
      evidenceClass: "measured",
      detectedBy: "outcome-review",
    },
    select: { id: true },
  });

  return { created: true, opportunityId: created.id };
}
