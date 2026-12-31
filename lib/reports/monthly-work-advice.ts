/**
 * Analyst advice about owner-accepted or in-progress work.
 *
 * Reconciliation never rewinds accepted work when a review is re-run. A
 * recommendation to stop, close or change such a card or initiative is stored
 * as a proposal instead; the board shows it for the owner to accept or dismiss.
 * Saving a review only records advice — it never changes the target's state.
 */
import type { PrismaClient } from "@prisma/client";

export const WORK_ADVICE_TARGET_TYPES = ["card", "initiative"] as const;
export type WorkAdviceTargetType = (typeof WORK_ADVICE_TARGET_TYPES)[number];

export const WORK_ADVICE_ACTIONS = ["stop", "close", "change"] as const;
export type WorkAdviceAction = (typeof WORK_ADVICE_ACTIONS)[number];

export const WORK_ADVICE_STATUSES = ["pending", "accepted", "dismissed"] as const;
export type WorkAdviceStatus = (typeof WORK_ADVICE_STATUSES)[number];

/** The reviewed shape returned by the analyst. */
export type WorkAdvice = {
  target_type: WorkAdviceTargetType;
  target_id: string;
  action: WorkAdviceAction;
  reason: string;
  /** Required when action is `change`; what the owner would change. */
  recommended_change?: string;
};

export type WorkAdviceView = {
  id: string;
  targetType: WorkAdviceTargetType;
  targetId: string;
  action: WorkAdviceAction;
  reason: string;
  recommendedChange: string | null;
  status: WorkAdviceStatus;
  decidedBy: string | null;
  decidedAt: Date | null;
  reviewId: string;
};

export type WorkAdvicePersistDb = {
  monthlySiteReview?: {
    findFirst: (args: unknown) => Promise<unknown>;
  };
  monthlyWorkAdvice?: {
    upsert: (args: unknown) => Promise<unknown>;
    deleteMany: (args: unknown) => Promise<unknown>;
  };
};

export type WorkAdviceReadDb = {
  monthlyWorkAdvice?: {
    findMany: (args: unknown) => Promise<unknown>;
  };
};

export type WorkAdviceDecisionDb = {
  site?: {
    findUnique: (args: unknown) => Promise<unknown>;
  };
  monthlyWorkAdvice?: {
    findFirst?: (args: unknown) => Promise<unknown>;
    findUnique?: (args: unknown) => Promise<unknown>;
    updateMany: (args: unknown) => Promise<{ count: number }>;
    update?: (args: unknown) => Promise<unknown>;
  };
  opportunity?: { updateMany: (args: unknown) => Promise<unknown> };
  monthlyInitiative?: { updateMany: (args: unknown) => Promise<unknown> };
  $transaction?: <T>(run: (tx: WorkAdviceDecisionDb) => Promise<T>) => Promise<T>;
};

type AdviceRow = {
  id: string;
  targetType: string;
  targetId: string;
  action: string;
  reason: string;
  recommendedChange?: string | null;
  status?: string;
  decidedBy?: string | null;
  decidedAt?: Date | null;
  reviewId: string;
  createdAt?: Date;
};

function isTargetType(value: unknown): value is WorkAdviceTargetType {
  return typeof value === "string" && (WORK_ADVICE_TARGET_TYPES as readonly string[]).includes(value);
}

function isAction(value: unknown): value is WorkAdviceAction {
  return typeof value === "string" && (WORK_ADVICE_ACTIONS as readonly string[]).includes(value);
}

function isStatus(value: unknown): value is WorkAdviceStatus {
  return typeof value === "string" && (WORK_ADVICE_STATUSES as readonly string[]).includes(value);
}

/**
 * The one wording the board uses for a proposal. `close` is the card-placement
 * word for stopping a card; both read as stopping to the owner.
 */
export function workAdviceHeadline(action: WorkAdviceAction, reason: string): string {
  return action === "change"
    ? `Analyst suggests changing: ${reason}`
    : `Analyst suggests stopping: ${reason}`;
}

export function viewWorkAdvice(row: AdviceRow): WorkAdviceView | null {
  const status = row.status ?? "pending";
  if (!isTargetType(row.targetType) || !isAction(row.action) || !isStatus(status)) return null;
  return {
    id: row.id,
    targetType: row.targetType,
    targetId: row.targetId,
    action: row.action,
    reason: row.reason,
    recommendedChange: row.recommendedChange ?? null,
    status,
    decidedBy: row.decidedBy ?? null,
    decidedAt: row.decidedAt ?? null,
    reviewId: row.reviewId,
  };
}

/** Pending advice for the requested targets, in stable id order. */
export async function readPendingWorkAdvice(
  db: WorkAdviceReadDb,
  input: {
    siteId: string;
    projectId: string;
    targetType?: WorkAdviceTargetType;
    targetIds?: readonly string[];
  },
): Promise<WorkAdviceView[]> {
  if (typeof db.monthlyWorkAdvice?.findMany !== "function") return [];
  const rows = (await db.monthlyWorkAdvice.findMany({
    where: {
      siteId: input.siteId,
      projectId: input.projectId,
      status: "pending",
      ...(input.targetType ? { targetType: input.targetType } : {}),
      ...(input.targetIds ? { targetId: { in: [...input.targetIds] } } : {}),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  })) as AdviceRow[];
  return (Array.isArray(rows) ? rows : [])
    .map(viewWorkAdvice)
    .filter((entry): entry is WorkAdviceView => Boolean(entry))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Persist the review's advice, preserving any decision the owner already made
 * on the same target and action when the same review cutoff is re-run. Stale
 * pending advice from the previous version of the review is removed; decided
 * advice stays as history.
 */
export async function persistMonthlyWorkAdvice(
  db: WorkAdvicePersistDb,
  input: {
    projectId: string;
    siteId: string;
    reviewId: string;
    advice: readonly WorkAdvice[];
  },
): Promise<{ stored: number; removed: number }> {
  if (typeof db.monthlyWorkAdvice?.upsert !== "function") return { stored: 0, removed: 0 };
  if (typeof db.monthlySiteReview?.findFirst !== "function") {
    throw new Error("monthly review scope reader is unavailable");
  }
  const review = (await db.monthlySiteReview.findFirst({
    where: { id: input.reviewId, projectId: input.projectId, siteId: input.siteId },
    select: { id: true },
  })) as { id?: string } | null;
  if (review?.id !== input.reviewId) throw new Error("monthly review does not belong to this project and site");
  const keptIds: string[] = [];
  for (const entry of input.advice) {
    const stored = (await db.monthlyWorkAdvice.upsert({
      where: {
        reviewId_targetType_targetId_action: {
          reviewId: input.reviewId,
          targetType: entry.target_type,
          targetId: entry.target_id,
          action: entry.action,
        },
      },
      create: {
        projectId: input.projectId,
        siteId: input.siteId,
        reviewId: input.reviewId,
        targetType: entry.target_type,
        targetId: entry.target_id,
        action: entry.action,
        reason: entry.reason,
        recommendedChange: entry.recommended_change ?? null,
        status: "pending",
      },
      // A re-run refreshes the wording but never erases the owner's decision.
      update: {
        reason: entry.reason,
        recommendedChange: entry.recommended_change ?? null,
      },
      select: { id: true },
    })) as { id?: string } | null;
    if (typeof stored?.id === "string" && stored.id) keptIds.push(stored.id);
  }
  if (typeof db.monthlyWorkAdvice.deleteMany !== "function") {
    return { stored: keptIds.length, removed: 0 };
  }
  const removed = (await db.monthlyWorkAdvice.deleteMany({
    where: {
      reviewId: input.reviewId,
      projectId: input.projectId,
      siteId: input.siteId,
      status: "pending",
      ...(keptIds.length > 0 ? { id: { notIn: keptIds } } : {}),
    },
  })) as { count?: number } | null;
  return { stored: keptIds.length, removed: typeof removed?.count === "number" ? removed.count : 0 };
}

async function decideWithClient(
  db: WorkAdviceDecisionDb,
  input: { siteId: string; adviceId: string; decision: "accepted" | "dismissed"; decidedBy: string },
): Promise<WorkAdviceView> {
  const advice = db.monthlyWorkAdvice;
  if (typeof db.site?.findUnique !== "function" ||
      typeof advice?.findFirst !== "function" ||
      typeof advice?.updateMany !== "function") {
    throw new Error("monthly work advice storage is unavailable");
  }
  const site = (await db.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, projectId: true },
  })) as { id: string; projectId: string | null } | null;
  if (!site?.projectId) throw new Error("work advice site has no project");
  const row = (await advice.findFirst({
    where: { id: input.adviceId, projectId: site.projectId, siteId: site.id },
  })) as (AdviceRow & { projectId?: string; siteId?: string }) | null;
  if (!row || row.siteId !== site.id || row.projectId !== site.projectId) {
    throw new Error("work advice does not belong to this site and project");
  }
  if ((row.status ?? "pending") !== "pending") throw new Error(`work advice is already ${row.status}`);
  const now = new Date();
  const written = await advice.updateMany({
    where: {
      id: row.id,
      projectId: site.projectId,
      siteId: site.id,
      status: "pending",
    },
    data: { status: input.decision, decidedBy: input.decidedBy, decidedAt: now },
  });
  if (written.count !== 1) throw new Error("work advice changed before the decision could be saved");
  if (input.decision === "accepted" && (row.action === "stop" || row.action === "close")) {
    const reason = `Analyst advice accepted: ${row.reason}`;
    if (row.targetType === "card" && db.opportunity) {
      await db.opportunity.updateMany({
        where: {
          id: row.targetId,
          projectId: site.projectId,
          siteId: site.id,
          status: { in: ["accepted", "in_progress"] },
        },
        data: {
          status: "parked",
          parkReason: reason,
          decidedBy: input.decidedBy,
          decidedAt: now,
        },
      });
    } else if (row.targetType === "initiative" && db.monthlyInitiative) {
      await db.monthlyInitiative.updateMany({
        where: {
          id: row.targetId,
          decision: "accepted",
          review: { projectId: site.projectId, siteId: site.id },
        },
        data: {
          decision: "parked",
          decisionReason: reason,
          decidedBy: input.decidedBy,
          decidedAt: now,
        },
      });
    }
  }
  const decided = viewWorkAdvice({ ...row, status: input.decision, decidedBy: input.decidedBy, decidedAt: now });
  if (!decided) throw new Error("stored work advice is malformed");
  return decided;
}

export async function decideMonthlyWorkAdvice(
  db: WorkAdviceDecisionDb,
  input: { siteId: string; adviceId: string; decision: "accepted" | "dismissed"; decidedBy: string },
): Promise<WorkAdviceView> {
  if (typeof db.$transaction === "function") {
    return db.$transaction((tx) => decideWithClient(tx, input));
  }
  return decideWithClient(db, input);
}

export type MonthlyWorkAdviceDb = Pick<PrismaClient, "monthlyWorkAdvice">;
