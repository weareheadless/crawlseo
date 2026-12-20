/**
 * Persistence for the monthly review.
 *
 * A review is stored with the pack it read, so a verdict can be reproduced even
 * after the site has changed. A failed review is stored too: the pack is the
 * expensive part and the failure reason is what the next prompt is tuned from.
 * `status` gates publication, not retention.
 */
import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { db as defaultDb } from "@/lib/db";
import type { MonthlyReviewRunResult } from "@/lib/reports/monthly-review-analyst";

export function monthlyReviewPackHash(pack: unknown): string {
  return createHash("sha256").update(JSON.stringify(pack)).digest("hex");
}

export type SaveMonthlyReviewInput = {
  db?: Pick<PrismaClient, "monthlySiteReview">;
  projectId: string;
  siteId: string;
  cutoff: Date;
  periodStart: Date;
  pack: unknown;
  run: MonthlyReviewRunResult;
};

export async function saveMonthlyReview(input: SaveMonthlyReviewInput) {
  const client = input.db ?? defaultDb;
  const valid = input.run.status === "valid" && input.run.review !== null;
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
    review: (input.run.review ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue,
    validationErrors: (valid ? Prisma.DbNull : input.run.issues) as unknown as Prisma.InputJsonValue,
    model: input.run.model,
    toolCalls: input.run.spend.toolCalls,
    paidCalls: input.run.spend.paidCalls,
    costMicros: BigInt(input.run.spend.costMicros),
  };
  const initiatives = valid
    ? (input.run.review?.initiatives ?? []).map((initiative) => ({
        key: initiative.key,
        title: initiative.title,
        outcome: initiative.outcome,
        pages: initiative.pages as Prisma.InputJsonValue,
        evidence: initiative.evidence as unknown as Prisma.InputJsonValue,
        successMeasure: initiative.success_measure,
        reviewDate: new Date(initiative.review_date),
        size: initiative.size,
      }))
    : [];
  return client.monthlySiteReview.upsert({
    where: { siteId_cutoff: { siteId: input.siteId, cutoff: input.cutoff } },
    create: { ...data, initiatives: { create: initiatives } },
    // A replaced review replaces its initiatives too; keeping the old rows would
    // leave cards attached to an initiative the new review never proposed.
    update: { ...data, initiatives: { deleteMany: {}, create: initiatives } },
  });
}
