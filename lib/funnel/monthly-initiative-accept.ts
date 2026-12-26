/**
 * Accepting a monthly initiative.
 *
 * An initiative is a proposal the review made: an outcome across a set of
 * pages, with a done-when and a measure the next review will check. Accepting
 * it is one human decision that does three things together:
 *
 *  1. the initiative takes its decision, which survives a re-run of the same
 *     review because re-analysing must not erase what the owner chose;
 *  2. every card the review attached to it is accepted as part of the same
 *     work — a card that was already parked stays parked, because acceptance is
 *     not a re-open. For a new review with structured interventions only the
 *     opportunity cards materialised from validated `implement` interventions
 *     are accepted; raw signals and investigate/monitor source cards stay put,
 *     and an initiative with no executable intervention card is refused;
 *  3. exactly one agent task is dispatched for the whole initiative, carrying
 *     the outcome, the pages, the done-when and the business's own editorial
 *     rules. When a card leads the work, that card is the task's identity (the
 *     existing propose → accept gate); when the review attached no card, the
 *     initiative itself becomes the action.
 *
 * The executor can be another product. A site whose owner work is managed in
 * the weareheadless platform still records the decision and the accepted cards
 * here, but the task itself belongs there, so this reports that instead of
 * failing the acceptance or leaving a prepared action behind.
 */
import type { PrismaClient } from "@prisma/client";

import {
  initiativeOperatorInstructions,
  type InitiativeBriefInput,
} from "@/lib/agent-tasks/initiative-brief";
import {
  prepareInitiativeWithAgent,
  prepareOpportunityWithAgent,
  type PreparedOpportunityTask,
} from "@/lib/agent-tasks/opportunity-task";
import { acceptOpportunityIntoTask, taskPlanFromOpportunity, type TaskDb } from "@/lib/funnel/join";
import {
  isExecutableMonthlyInterventionForReview,
  reviewHasStructuredInterventions,
} from "@/lib/opportunities/external-execution";
import {
  loadTargetExistence,
  structuredNewAssetTarget,
  targetEligibility,
} from "@/lib/opportunities/target-existence";
import { parsePersistedDecision } from "@/lib/recommendation/contracts";
import {
  EXTERNAL_EXECUTION_MESSAGE,
  getSiteExecutionAuthority,
} from "@/lib/research/execution-authority";

export type MonthlyInitiativeAcceptDb = TaskDb &
  Pick<PrismaClient, "site" | "monthlyInitiative" | "monthlySiteReview" | "businessKnowledgeDocument"> &
  Partial<Pick<PrismaClient, "crawl" | "auditPage">>;

/**
 * The two steps that reach outside the database, injected so the acceptance
 * itself can be tested without a provider or a connector.
 */
export type MonthlyInitiativeAcceptDeps = {
  authority: (siteId: string) => Promise<{ managed: boolean; executor: string | null } | null>;
  prepareFromCard: (input: {
    siteId: string;
    opportunityId: string;
    operatorInstructions: string;
  }) => Promise<PreparedOpportunityTask>;
  prepareFromInitiative: (input: {
    siteId: string;
    projectId: string;
    initiative: InitiativeBriefInput & { id: string; size: string };
    operatorInstructions: string;
  }) => Promise<PreparedOpportunityTask>;
};

export type MonthlyInitiativeAcceptResult = {
  initiativeId: string;
  decision: "accepted";
  /** The one agent task this acceptance owns, when CrawlSEO delivers it. */
  agentTaskId: string | null;
  /** The funnel task the lead card created; null when the review attached no card. */
  leadTaskId: string | null;
  leadOpportunityId: string | null;
  cardsAccepted: number;
  /** Cards already in flight before this acceptance; they were left alone. */
  cardsAlreadyAccepted: number;
  /** Attached cards the owner had parked; acceptance does not re-open them. */
  cardsLeftParked: number;
  /** True when another product owns execution for this site. */
  externallyManaged: boolean;
  /**
   * The decision and the cards are saved but no agent task was dispatched.
   * Null when the task was created or already existed.
   */
  message: string | null;
};

/**
 * Only the latest valid review's initiatives are decided. An earlier month's
 * pending proposal is not on the board any more and its evidence is stale.
 */
async function assertCurrentReview(
  db: Pick<PrismaClient, "monthlySiteReview">,
  input: { siteId: string; projectId: string; reviewId: string },
): Promise<void> {
  const latest = await db.monthlySiteReview.findFirst({
    where: { siteId: input.siteId, projectId: input.projectId, status: "valid" },
    orderBy: { cutoff: "desc" },
    select: { id: true },
  });
  if (latest?.id !== input.reviewId) {
    throw new Error("initiative belongs to an earlier monthly review; only the current review's initiatives can be decided");
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The agent task a card's funnel task already points at, if any. */
function agentTaskIdFromPlan(plan: unknown): string | null {
  const value = record(plan).agentTaskId;
  return typeof value === "string" && value.trim() ? value : null;
}

/** Highest score first, then the card that has waited longest, then id. */
function leadOf<T extends { id: string; scoreValue: number | null; createdAt: Date }>(cards: T[]): T | null {
  const sorted = [...cards].sort((left, right) => {
    const score = (right.scoreValue ?? Number.NEGATIVE_INFINITY) - (left.scoreValue ?? Number.NEGATIVE_INFINITY);
    if (score !== 0) return score;
    const age = left.createdAt.getTime() - right.createdAt.getTime();
    if (age !== 0) return age;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  return sorted[0] ?? null;
}

/** The production deps, which close over the module-level client. */
export function liveMonthlyInitiativeDeps(): MonthlyInitiativeAcceptDeps {
  return {
    authority: (siteId) => getSiteExecutionAuthority(siteId),
    prepareFromCard: ({ siteId, opportunityId, operatorInstructions }) =>
      prepareOpportunityWithAgent(opportunityId, siteId, { operatorInstructions }),
    prepareFromInitiative: ({ siteId, projectId, initiative, operatorInstructions }) =>
      prepareInitiativeWithAgent({ siteId, projectId, initiative, operatorInstructions }),
  };
}

export async function acceptMonthlyInitiativeForSite(
  db: MonthlyInitiativeAcceptDb,
  input: { siteId: string; initiativeId: string; decidedBy: string },
  deps: MonthlyInitiativeAcceptDeps = liveMonthlyInitiativeDeps(),
): Promise<MonthlyInitiativeAcceptResult> {
  const assignedTo = input.decidedBy?.trim();
  if (!assignedTo) throw new Error("a task requires a human executor (plan decision 3)");

  const site = await db.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, projectId: true, domain: true },
  });
  if (!site) throw new Error("site not found");
  const projectId = site.projectId;
  if (!projectId) throw new Error("site has no project, so it cannot have a monthly review");

  const initiative = await db.monthlyInitiative.findFirst({
    where: {
      id: input.initiativeId,
      review: { siteId: site.id, projectId, status: "valid" },
    },
    select: {
      id: true,
      reviewId: true,
      key: true,
      title: true,
      outcome: true,
      pages: true,
      doneWhen: true,
      successMeasure: true,
      reviewDate: true,
      size: true,
      decision: true,
      review: { select: { id: true, review: true } },
    },
  });
  if (!initiative) throw new Error("initiative does not belong to a valid review of this site");
  if (initiative.decision !== "pending") {
    throw new Error(`initiative is already ${initiative.decision}; only a pending initiative can be accepted`);
  }
  await assertCurrentReview(db, { siteId: site.id, projectId, reviewId: initiative.reviewId });

  const attachedCards = await db.opportunity.findMany({
    where: { initiativeId: initiative.id, projectId },
    select: {
      id: true,
      title: true,
      summary: true,
      status: true,
      scoreValue: true,
      createdAt: true,
      type: true,
      detectedBy: true,
      scoreInputs: true,
      recommendationDecision: true,
    },
  });
  const reviewRecord = (initiative as {
    review?: { id?: unknown; review?: unknown } | null;
  }).review;
  const structured = reviewHasStructuredInterventions(reviewRecord?.review);
  const needsCrawl = attachedCards.some(
    (card) => card.status === "detected" && structuredNewAssetTarget(card.recommendationDecision),
  );
  const targetExistence = needsCrawl
    ? await loadTargetExistence(db, {
        projectId,
        siteId: site.id,
        siteDomain: site.domain ?? null,
      })
    : undefined;
  const blockedCreate = attachedCards.some((card) => !targetEligibility(card, targetExistence).eligible);
  // A new review's structured interventions replace bulk acceptance of the
  // raw detector signals attached to its initiative: only opportunity cards
  // matching this review's own validated `implement` intervention progress.
  // Legacy reviews (no `interventions` array) keep their historical behavior,
  // but still cannot bulk-accept a detected create whose target already exists
  // or cannot be verified against the latest completed crawl.
  const cards = structured
    ? attachedCards.filter((card) =>
        isExecutableMonthlyInterventionForReview(card, {
          reviewId: reviewRecord?.id,
          reviewDocument: reviewRecord?.review,
          initiativeKey: initiative.key,
          targetExistence,
        })
      )
    : attachedCards.filter((card) => targetEligibility(card, targetExistence).eligible);
  if (!structured && attachedCards.length > 0 && cards.length === 0 && blockedCreate) {
    throw new Error("initiative has no executable opportunities to accept");
  }
  if (structured && cards.length === 0) {
    throw new Error("initiative has no executable monthly intervention opportunities to accept");
  }
  // The funnel tasks each card already owns are read separately: what matters
  // is only whether one of them already dispatched an agent task.
  const cardIds = cards.map((card) => card.id);
  const tasks = cardIds.length > 0
    ? await db.task.findMany({
        where: { opportunityId: { in: cardIds } },
        select: { id: true, opportunityId: true, plan: true, status: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      })
    : [];
  const tasksByCard = new Map<string, typeof tasks>();
  for (const task of tasks) {
    const list = tasksByCard.get(task.opportunityId) ?? [];
    list.push(task);
    tasksByCard.set(task.opportunityId, list);
  }

  const detected = cards.filter((card) => card.status === "detected");
  const alreadyInFlight = cards.filter((card) =>
    ["accepted", "in_progress", "delivered"].includes(card.status),
  );
  const leftParked = cards.filter((card) => card.status === "parked");

  const brief: InitiativeBriefInput = {
    title: initiative.title,
    outcome: initiative.outcome,
    pages: strings(initiative.pages),
    doneWhen: initiative.doneWhen,
    successMeasure: initiative.successMeasure,
    reviewDate: initiative.reviewDate,
    size: initiative.size || undefined,
  };
  const operatorInstructions = await initiativeOperatorInstructions(db, projectId, brief);

  // A card that already dispatched an agent task was accepted before (an
  // earlier acceptance may have failed after the cards moved). Link that task
  // instead of creating a second one for the same work.
  const recovered = cards
    .map((card) => ({
      card,
      agentTaskId: (tasksByCard.get(card.id) ?? []).map((task) => agentTaskIdFromPlan(task.plan)).find(Boolean) ?? null,
    }))
    .find((entry) => entry.agentTaskId);

  const acceptRemaining = async (exceptId: string | null): Promise<number> => {
    const ids = detected.filter((card) => card.id !== exceptId).map((card) => card.id);
    if (ids.length === 0) return 0;
    const moved = await db.opportunity.updateMany({
      where: { id: { in: ids }, projectId, status: "detected" },
      data: { status: "accepted", decidedBy: assignedTo, decidedAt: new Date() },
    });
    return moved.count;
  };

  if (recovered) {
    const cardsAccepted = await acceptRemaining(recovered.card.id);
    await db.monthlyInitiative.update({
      where: { id: initiative.id },
      data: {
        decision: "accepted",
        decidedAt: new Date(),
        decidedBy: assignedTo,
        decisionReason: null,
        agentTaskId: recovered.agentTaskId,
      },
    });
    return {
      initiativeId: initiative.id,
      decision: "accepted",
      agentTaskId: recovered.agentTaskId,
      leadTaskId: (tasksByCard.get(recovered.card.id) ?? [])[0]?.id ?? null,
      leadOpportunityId: recovered.card.id,
      cardsAccepted,
      cardsAlreadyAccepted: alreadyInFlight.length + (recovered.card.status === "detected" ? 1 : 0),
      cardsLeftParked: leftParked.length,
      externallyManaged: false,
      message: null,
    };
  }

  const lead = leadOf(detected);
  const leadIsMonthlyIntervention = Boolean(structured && lead);
  const leadTaskId = lead
    ? await acceptOpportunityIntoTask(db, lead.id, {
        title: lead.title,
        assignedTo,
        // The task carries the decision it came from: target page, change and check.
        plan: taskPlanFromOpportunity(lead),
        // The task gate reads the stored monthly intervention decision from the
        // opportunity itself, so it is not forwarded a second time; the plan
        // still carries the validated change, check and measure.
        recommendationDecision: leadIsMonthlyIntervention ? null : lead.recommendationDecision,
        // The board does not render a card-level decision id, so the id is read
        // here and version-checked inside the gate.
        expectedDecisionId: leadIsMonthlyIntervention
          ? null
          : parsePersistedDecision(lead.recommendationDecision)?.decisionId ?? null,
        expectedProjectId: projectId,
      })
    : null;
  const cardsAccepted = (lead ? 1 : 0) + (await acceptRemaining(lead?.id ?? null));

  // Resolve who executes before preparing: preparing an externally managed
  // site would upsert an approved action and then be refused by the connector,
  // leaving work behind that nobody owns.
  const authority = await deps.authority(site.id);
  const externallyManaged = Boolean(authority?.managed);
  let agentTaskId: string | null = null;
  let message: string | null = null;
  if (externallyManaged) {
    message = EXTERNAL_EXECUTION_MESSAGE;
  } else {
    try {
      const prepared = lead
        ? await deps.prepareFromCard({
            siteId: site.id,
            opportunityId: lead.id,
            operatorInstructions,
          })
        : await deps.prepareFromInitiative({
            siteId: site.id,
            projectId,
            initiative: { ...brief, size: initiative.size, id: initiative.id },
            operatorInstructions,
          });
      agentTaskId = prepared.id;
    } catch (error) {
      // The decision and the cards stand; only the dispatch failed. Saying so
      // is honest, and the acceptance can be retried without accepting twice.
      message = error instanceof Error && error.message
        ? error.message
        : "The initiative was accepted, but the agent task could not be created.";
    }
  }

  await db.monthlyInitiative.update({
    where: { id: initiative.id },
    data: {
      decision: "accepted",
      decidedAt: new Date(),
      decidedBy: assignedTo,
      decisionReason: null,
      agentTaskId,
    },
  });

  return {
    initiativeId: initiative.id,
    decision: "accepted",
    agentTaskId,
    leadTaskId,
    leadOpportunityId: lead?.id ?? null,
    cardsAccepted,
    cardsAlreadyAccepted: alreadyInFlight.length,
    cardsLeftParked: leftParked.length,
    externallyManaged,
    message,
  };
}

/**
 * The owner decides the initiative itself, without accepting anything.
 *
 * Parking or rejecting is a decision about the proposal, not about the cards:
 * an attached card the owner does not accept stays where it is, and the next
 * review reads the decision and stops proposing the same initiative.
 */
export async function decideMonthlyInitiativeForSite(
  db: Pick<PrismaClient, "site" | "monthlyInitiative" | "monthlySiteReview">,
  input: {
    siteId: string;
    initiativeId: string;
    decision: "parked" | "rejected";
    decidedBy: string;
    reason?: string;
  },
): Promise<void> {
  const decidedBy = input.decidedBy?.trim();
  if (!decidedBy) throw new Error("a decision requires a person");
  if (!["parked", "rejected"].includes(input.decision)) {
    throw new Error(`"${input.decision}" is not a decision on an initiative`);
  }
  const site = await db.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, projectId: true, domain: true },
  });
  if (!site) throw new Error("site not found");
  const projectId = site.projectId;
  if (!projectId) throw new Error("site has no project, so it cannot have a monthly review");
  const initiative = await db.monthlyInitiative.findFirst({
    where: {
      id: input.initiativeId,
      review: { siteId: site.id, projectId, status: "valid" },
    },
    select: { id: true, decision: true, reviewId: true },
  });
  if (!initiative) throw new Error("initiative does not belong to a valid review of this site");
  if (initiative.decision !== "pending") {
    throw new Error(`initiative is already ${initiative.decision}`);
  }
  await assertCurrentReview(db, { siteId: site.id, projectId, reviewId: initiative.reviewId });
  await db.monthlyInitiative.update({
    where: { id: initiative.id },
    data: {
      decision: input.decision,
      decidedAt: new Date(),
      decidedBy,
      decisionReason: input.reason?.trim() || null,
    },
  });
}
