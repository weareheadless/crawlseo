/**
 * Persistence for the monthly review.
 *
 * A review is stored with the pack it read, so a verdict can be reproduced even
 * after the site has changed. A failed review is stored too: the pack is the
 * expensive part and the failure reason is what the next prompt is tuned from.
 * `status` gates publication, not retention.
 *
 * The review also decides where the open cards belong (§3). Placements are
 * written as facts on the card — an attachment id, or the reason it closed — so
 * the board is a projection of the database rather than a second reading of the
 * model's JSON. Placements only touch an undecided card: an owner who already
 * accepted, parked or rejected a card is not overruled by a later review.
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { MonthlyInitiativeDecision, PrismaClient } from "@prisma/client";
import { db as defaultDb } from "@/lib/db";
import type { MonthlyReviewRunResult } from "@/lib/reports/monthly-review-analyst";
import type { MonthlyIntervention } from "@/lib/reports/monthly-interventions";
import {
  persistMonthlyInterventions,
  type InterventionWriteResult,
  type MonthlyInterventionStoreDb,
} from "@/lib/reports/monthly-intervention-store";
import {
  persistMonthlyWorkAdvice,
  type WorkAdvice,
} from "@/lib/reports/monthly-work-advice";

export function monthlyReviewPackHash(pack: unknown): string {
  return createHash("sha256").update(JSON.stringify(pack)).digest("hex");
}

export type MonthlyReviewStoreDb = Pick<
  PrismaClient,
  "monthlySiteReview" | "monthlyInitiative" | "opportunity"
> &
  Partial<Pick<PrismaClient, "site">> & {
    $transaction?: <T>(
      run: (tx: MonthlyReviewStoreDb) => Promise<T>,
      options?: { maxWait?: number; timeout?: number },
    ) => Promise<T>;
  };

/**
 * A review with its initiatives, placements, story labels and work advice is
 * dozens of sequential writes against a remote database; Prisma's 5s default
 * expired on a real save (6.4s) and threw away an hour of analysis. The review
 * is written once a month per site, so a generous ceiling costs nothing.
 */
export const MONTHLY_REVIEW_SAVE_TRANSACTION = { maxWait: 10_000, timeout: 120_000 } as const;

export type SaveMonthlyReviewInput = {
  db?: MonthlyReviewStoreDb;
  projectId: string;
  siteId: string;
  cutoff: Date;
  periodStart: Date;
  pack: unknown;
  run: MonthlyReviewRunResult;
};

export type PlacementResult = {
  attached: number;
  closed: number;
  kept: number;
  /** Placements whose card was already decided by a person, and so left alone. */
  skipped: number;
  /** Attachments naming an initiative key the stored review does not have. */
  unplaced: number;
};

function initiativeData(
  initiative: NonNullable<MonthlyReviewRunResult["review"]>["initiatives"][number],
) {
  return {
    title: initiative.title,
    outcome: initiative.outcome,
    pages: initiative.pages as Prisma.InputJsonValue,
    evidence: initiative.evidence as unknown as Prisma.InputJsonValue,
    priority: initiative.priority ?? "",
    doneWhen: initiative.done_when ?? "",
    successMeasure: initiative.success_measure,
    reviewDate: new Date(initiative.review_date),
    size: initiative.size,
  };
}

export async function saveMonthlyReview(input: SaveMonthlyReviewInput) {
  const outer = (input.db ?? defaultDb) as unknown as MonthlyReviewStoreDb;
  // A review's initiatives, placements and intervention cards are one write:
  // either the stored review and the cards it produced both land, or neither.
  if (typeof outer.$transaction === "function") {
    return outer.$transaction(
      (tx) => saveMonthlyReviewWithClient(tx, input),
      MONTHLY_REVIEW_SAVE_TRANSACTION,
    );
  }
  return saveMonthlyReviewWithClient(outer, input);
}

async function saveMonthlyReviewWithClient(
  client: MonthlyReviewStoreDb,
  input: SaveMonthlyReviewInput,
) {
  const review = input.run.review;
  const valid = input.run.status === "valid" && review !== null;
  const prior = await client.monthlySiteReview.findUnique({
    where: { siteId_cutoff: { siteId: input.siteId, cutoff: input.cutoff } },
    select: { id: true, projectId: true, siteId: true },
  });
  if (prior && (prior.projectId !== input.projectId || prior.siteId !== input.siteId)) {
    throw new Error("monthly review cutoff belongs to a different project or site");
  }
  // A failed attempt is useful run history when no review exists yet, but it
  // must never replace the last good review for this cutoff. In particular,
  // a provider-wide refusal is not evidence that its initiatives disappeared.
  if (review === null && typeof client.monthlySiteReview.findUnique === "function") {
    const existing = await client.monthlySiteReview.findUnique({
      where: { siteId_cutoff: { siteId: input.siteId, cutoff: input.cutoff } },
    });
    if (existing) return existing;
  }
  /**
   * A site has one review per cutoff. Re-running the same cutoff (a prompt fix,
   * a provider retry, a replay) replaces that record rather than failing on the
   * unique key: the latest stored review is the one the board reads, and the
   * pack that produced it is stored with it either way.
   */
  const data = {
    projectId: input.projectId,
    siteId: input.siteId,
    cutoff: input.cutoff,
    periodStart: input.periodStart,
    periodEnd: input.cutoff,
    status: valid ? ("valid" as const) : ("failed" as const),
    pack: input.pack as Prisma.InputJsonValue,
    packHash: monthlyReviewPackHash(input.pack),
    review: (review ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue,
    validationErrors: (valid ? Prisma.DbNull : input.run.issues) as unknown as Prisma.InputJsonValue,
    model: input.run.model,
    toolCalls: input.run.spend.toolCalls,
    paidCalls: input.run.spend.paidCalls,
    costMicros: BigInt(input.run.spend.costMicros),
  };
  const stored = await client.monthlySiteReview.upsert({
    where: { siteId_cutoff: { siteId: input.siteId, cutoff: input.cutoff } },
    create: {
      ...data,
      initiatives: {
        create: (review?.initiatives ?? []).map((initiative) => ({
          ...initiativeData(initiative),
          key: initiative.key,
        })),
      },
    },
    // The review body is replaced on a re-run; its initiatives are reconciled
    // below, one by one, because each carries the owner's decision.
    update: data,
  });
  if (!valid || !review) return stored;

  // --- Initiatives: update or create by key, never delete a decision --------
  const existing = (await client.monthlyInitiative.findMany({
    where: { reviewId: stored.id, review: { projectId: input.projectId, siteId: input.siteId } },
    select: { id: true, key: true, decision: true },
  })) as Array<{ id: string; key: string; decision: string }>;
  const idByKey = new Map(existing.map((entry) => [entry.key, entry.id]));
  const decisionById = new Map(existing.map((entry) => [entry.id, entry.decision]));
  const kept: string[] = [];
  for (let index = 0; index < review.initiatives.length; index += 1) {
    const initiative = review.initiatives[index]!;
    const fields = initiativeData(initiative);
    const id = idByKey.get(initiative.key);
    if (id) {
      // Proposed again: a withdrawal was the review's, not the owner's, so it lifts.
      const restore =
        decisionById.get(id) === "withdrawn"
          ? { decision: "pending" as const, decidedAt: null, decidedBy: null, decisionReason: null }
          : {};
      const written = await client.monthlyInitiative.updateMany({
        where: {
          id,
          reviewId: stored.id,
          review: { projectId: input.projectId, siteId: input.siteId },
          decision: decisionById.get(id) as MonthlyInitiativeDecision,
        },
        data: { ...fields, ...restore },
      });
      if (written.count === 1) kept.push(id);
    } else {
      const created = (await client.monthlyInitiative.create({
        data: { ...fields, reviewId: stored.id, key: initiative.key },
      })) as { id: string };
      idByKey.set(initiative.key, created.id);
      kept.push(created.id);
    }
  }
  // A proposal this review no longer makes and nobody decided leaves the plan.
  // Its open cards go back to the board on their own (as "kept" does); one with
  // no card left is removed; one a closed or owner-decided card still names is
  // withdrawn, so it can be neither shown nor accepted. A decided one stays.
  const absent = existing
    .filter((entry) => !kept.includes(entry.id) && entry.decision === "pending")
    .map((entry) => entry.id);
  if (absent.length > 0) {
    await client.opportunity.updateMany({
      where: {
        projectId: input.projectId,
        siteId: input.siteId,
        initiativeId: { in: absent },
        status: "detected",
      },
      data: { initiativeId: null },
    });
    await client.monthlyInitiative.deleteMany({
      where: {
        reviewId: stored.id,
        review: { projectId: input.projectId, siteId: input.siteId },
        id: { in: absent },
        decision: "pending",
        opportunities: { none: {} },
      },
    });
    await client.monthlyInitiative.updateMany({
      where: {
        reviewId: stored.id,
        review: { projectId: input.projectId, siteId: input.siteId },
        id: { in: absent },
        decision: "pending",
      },
      data: {
        decision: "withdrawn",
        decidedAt: new Date(),
        decidedBy: "monthly-review",
        decisionReason: `no longer proposed by the review of ${input.cutoff.toISOString().slice(0, 10)}`,
      },
    });
  }

  // --- Placements: attach, close or detach each open card ------------------
  const result: PlacementResult = { attached: 0, closed: 0, kept: 0, skipped: 0, unplaced: 0 };
  const decidedAt = new Date();
  for (const placement of review.card_placements) {
    const scope = {
      id: placement.card_id,
      projectId: input.projectId,
      siteId: input.siteId,
      status: "detected" as const,
    };
    const initiativeId = placement.initiative_key ? idByKey.get(placement.initiative_key) : undefined;
    if (placement.placement === "attached") {
      if (!initiativeId) {
        result.unplaced += 1;
        continue;
      }
      const written = await client.opportunity.updateMany({
        where: scope,
        data: { initiativeId },
      });
      result.attached += written.count;
      result.skipped += written.count === 0 ? 1 : 0;
    } else if (placement.placement === "closed") {
      // A closed card keeps its initiative so "Not now" can say which proposed
      // outcome it belonged to; the reason is what closes it, not detachment.
      const written = await client.opportunity.updateMany({
        where: scope,
        data: {
          status: "parked",
          parkReason: placement.reason,
          decidedBy: "monthly-review",
          decidedAt,
        },
      });
      result.closed += written.count;
      result.skipped += written.count === 0 ? 1 : 0;
    } else {
      // Kept is "maintenance, not this month's work": it leaves any initiative
      // it was attached to and stays on the board on its own.
      const written = await client.opportunity.updateMany({
        where: { ...scope, initiativeId: { not: null } },
        data: { initiativeId: null },
      });
      result.kept += written.count;
    }
  }

  // --- Advice on owner-accepted / in-progress work -------------------------
  // Reconciliation above leaves decided work untouched, which is right. Any
  // recommendation to stop, close or change it must still reach the owner: the
  // explicit `work_advice` array is stored as proposals, and a `closed`
  // placement aimed at an accepted/in-progress card becomes the same proposal
  // instead of being silently skipped. Nothing on the target changes here.
  const rawWorkAdvice = (review as { work_advice?: unknown }).work_advice;
  const workAdvice: WorkAdvice[] = Array.isArray(rawWorkAdvice)
    ? (rawWorkAdvice as WorkAdvice[])
    : [];
  const closedCardIds = review.card_placements
    .filter((placement) => placement.placement === "closed")
    .map((placement) => placement.card_id);
  if (closedCardIds.length > 0 && typeof client.opportunity.findMany === "function") {
    const protectedCards = (await client.opportunity.findMany({
      where: {
        projectId: input.projectId,
        siteId: input.siteId,
        id: { in: closedCardIds },
        status: { in: ["accepted", "in_progress"] },
      },
      select: { id: true },
    })) as Array<{ id: string }>;
    for (const card of protectedCards ?? []) {
      const alreadyAdvised = workAdvice.some(
        (entry) =>
          entry.target_type === "card" &&
          entry.target_id === card.id &&
          (entry.action === "stop" || entry.action === "close")
      );
      if (alreadyAdvised) continue;
      const placement = review.card_placements.find(
        (entry) => entry.card_id === card.id && entry.placement === "closed"
      );
      if (!placement) continue;
      workAdvice.push({
        target_type: "card",
        target_id: card.id,
        action: "stop",
        reason: placement.reason.trim() || "The analyst recommends stopping this work.",
      });
    }
  }
  await persistMonthlyWorkAdvice(client as never, {
    projectId: input.projectId,
    siteId: input.siteId,
    reviewId: stored.id,
    advice: workAdvice,
  });

  // --- Interventions: executable page work becomes ordinary detected cards -
  // Legacy reviews have no `interventions` field and keep their old behaviour.
  const rawInterventions = (review as { interventions?: unknown }).interventions;
  const reviewInterventions: MonthlyIntervention[] = Array.isArray(rawInterventions)
    ? (rawInterventions as MonthlyIntervention[])
    : [];
  if (reviewInterventions.length > 0) {
    const interventions: InterventionWriteResult = await persistMonthlyInterventions({
      db: client as unknown as MonthlyInterventionStoreDb,
      projectId: input.projectId,
      siteId: input.siteId,
      reviewId: stored.id,
      reviewCutoff: input.cutoff,
      pack: input.pack,
      interventions: reviewInterventions,
      initiativeIdByKey: idByKey,
    });
    return Object.assign(stored, { placements: result, interventions });
  }
  return Object.assign(stored, { placements: result });
}
