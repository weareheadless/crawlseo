import type { PrismaClient } from "@prisma/client";

import { prepareInitiativeWithAgent } from "@/lib/agent-tasks/opportunity-task";
import { startEditorialArticleTask } from "@/lib/editorial-service/article-task";
import { acceptOpportunityIntoTask, taskPlanFromOpportunity, type TaskDb } from "@/lib/funnel/join";
import { parsePersistedDecision } from "@/lib/recommendation/contracts";
import {
  PLAN_LADDER,
  actionTypeForItem,
  buildPlanBoard,
  planStepForHole,
  workLaneForActionType,
} from "@/lib/plan/board";
import type { PlanWorkLane } from "@/lib/plan/types";
import { readPlanForSite } from "@/lib/plan/read";

/**
 * Owner decision on a plan item (SPEC §3).
 *
 * One verb: Approve. Approving a plan item records the decision AND creates
 * the work now, routed by the step's fixed action type through the existing
 * dispatch: links/indexing and next-step work goes to the site agent, new
 * pages / rewrites / ranking work goes to an editorial brief, and a task that
 * needs a fact only the owner has becomes an owner question. Attached
 * opportunities are accepted as evidence in the same approval. Nothing
 * publishes automatically: the owner confirms the prepared change.
 * Dismissing marks the item "Not this" and stays dismissed.
 */

export type PlanDecision = "accepted" | "dismissed";

export type DecidePlanItemInput = {
  siteId: string;
  /** The plan item being approved/dismissed. A job-only opportunity task has none; it names cardKey + opportunityIds. */
  itemId?: string | null;
  cardKey?: string | null;
  opportunityIds?: string[];
  decision: PlanDecision;
  /** The signed-in person making the decision. */
  decidedBy: string;
  now?: Date;
};

export type PlanDecisionDb = Pick<PrismaClient, "planItem" | "site"> &
  Partial<Pick<PrismaClient, "opportunity" | "task" | "baseline" | "evidenceRecord" | "researchAction">> &
  { planItem: Pick<PrismaClient["planItem"], "findFirst" | "update"> & Partial<Pick<PrismaClient["planItem"], "create" | "upsert">> };

export type PlanAttachedCard = {
  id: string;
  title: string | null;
  summary: string | null;
  type: string;
  status: string;
  actionKind: string;
  question: string | null;
};

export type PlanDecisionTaskContext = {
  title: string;
  action: string;
  doneWhen: string;
  lane: PlanWorkLane;
  question: string | null;
  pages: string[];
  step?: "findable" | "exists" | "right_audience" | "leads_to_offer" | "ranks" | null;
  actionType?: string | null;
};

export type PlanDecisionContext = {
  cards: PlanAttachedCard[];
  task: PlanDecisionTaskContext | null;
};

export type PlanOpportunityTaskContext = {
  cards: PlanAttachedCard[];
  task: PlanDecisionTaskContext | null;
  card: {
    key: string;
    title: string;
    segment: string | null;
    role: string;
    jobSlug: string | null;
    targetUrl: string | null;
  };
};

export type PlanWorkInput = {
  siteId: string;
  projectId: string;
  domain: string;
  itemId: string;
  itemKey: string;
  title: string;
  action: string;
  outcome: string;
  doneWhen: string;
  successMeasure: string;
  pages: string[];
  targetUrl: string | null;
  newPage: boolean;
  question: string | null;
  segment: string | null;
  role: string;
};

export type PlanDispatchResult = {
  workId: string | null;
  kind: string;
  status: string;
  message: string | null;
};

export type PlanDecisionDeps = {
  contextForItem: (item: DecidePlanItemRecord) => Promise<PlanDecisionContext>;
  contextForOpportunityTask: (siteId: string, cardKey: string, opportunityIds: string[]) => Promise<PlanOpportunityTaskContext | null>;
  acceptCards: (input: {
    siteId: string;
    projectId: string;
    opportunityIds: string[];
    assignedTo: string;
  }) => Promise<{ accepted: number }>;
  prepareSiteAgent: (input: PlanWorkInput) => Promise<PlanDispatchResult>;
  prepareEditorial: (input: PlanWorkInput) => Promise<PlanDispatchResult>;
  createQuestion: (input: PlanWorkInput & { question: string }) => Promise<PlanDispatchResult>;
};

export type DecidePlanItemRecord = {
  id: string;
  siteId: string;
  projectId: string;
  key: string;
  hole: string | null;
  segment: string | null;
  role: string;
  targetUrl: string | null;
  newPage: boolean;
  jobSlug: string | null;
  pages: unknown;
  source: string;
  measure: string;
  doneWhen: string;
  status: string;
  decidedBy: string | null;
  decidedAt: Date | null;
};

function storedPageUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry) out.push(entry);
    else if (entry && typeof entry === "object") {
      const url = (entry as { url?: unknown; path?: unknown }).url ?? (entry as { path?: unknown }).path;
      if (typeof url === "string" && url) out.push(url);
    }
  }
  return [...new Set(out)];
}

function absoluteTarget(url: string | null, domain: string): string | null {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  const host = (domain || "").replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!host) return url;
  return `https://${host}${url.startsWith("/") ? "" : "/"}${url}`;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** The production dispatch, reusing the existing task gates. */
export function livePlanDecisionDeps(db: PlanDecisionDb): PlanDecisionDeps {
  const client = db as unknown as TaskDb &
    Pick<PrismaClient, "researchAction" | "opportunity"> & { site: PrismaClient["site"] };
  return {
    contextForItem: async (item) => {
      try {
        const plan = await readPlanForSite(db as never, item.siteId);
        const board = buildPlanBoard(plan);
        for (const card of board.cards) {
          const task = card.task;
          if (!task) continue;
          if ((task.planItemId && task.planItemId === item.id) || (task.item && task.item.key === item.key)) {
            const groups = task.evidence ?? [];
            const cards: PlanAttachedCard[] = [];
            for (const group of groups) {
              for (const entry of [group.keeper, ...group.duplicates]) {
                cards.push({
                  id: entry.id,
                  title: entry.title,
                  summary: entry.summary,
                  type: entry.type,
                  status: entry.status,
                  actionKind: entry.actionKind,
                  question: entry.question,
                });
              }
            }
            return {
              cards,
              task: {
                title: task.title,
                action: task.action,
                doneWhen: task.doneWhen,
                lane: task.lane,
                question: task.question,
                pages: task.pages
                  .map((page: { url?: string | null; path?: string | null }) => page.url || page.path || "")
                  .filter(Boolean),
              },
            };
          }
        }
      } catch {
        // The decision still records; a lightweight context still dispatches.
      }
      return { cards: [], task: null };
    },
    contextForOpportunityTask: async (siteId, cardKey, opportunityIds) => {
      try {
        const plan = await readPlanForSite(db as never, siteId);
        const board = buildPlanBoard(plan);
        const card = board.cards.find((entry) => entry.key === cardKey);
        if (!card) return null;
        const task = card.task;
        const groups = task?.evidence ?? [];
        const cards: PlanAttachedCard[] = [];
        for (const group of groups) {
          for (const entry of [group.keeper, ...group.duplicates]) {
            if (opportunityIds.length === 0 || opportunityIds.includes(entry.id)) {
              cards.push({
                id: entry.id,
                title: entry.title,
                summary: entry.summary,
                type: entry.type,
                status: entry.status,
                actionKind: entry.actionKind,
                question: entry.question,
              });
            }
          }
        }
        return {
          cards,
          task: task
            ? {
                title: task.title,
                action: task.action,
                doneWhen: task.doneWhen,
                lane: task.lane,
                question: task.question,
                pages: task.pages
                  .map((page: { url?: string | null; path?: string | null }) => page.url || page.path || "")
                  .filter(Boolean),
                step: task.step,
                actionType: task.actionType,
              }
            : null,
          card: {
            key: card.key,
            title: card.title,
            segment: card.segment,
            role: card.role ?? "offer",
            jobSlug: card.jobSlug,
            targetUrl: card.targetUrl,
          },
        };
      } catch {
        return null;
      }
    },
    acceptCards: async (input) => {
      if (!client.opportunity?.findMany) return { accepted: 0 };
      const ids = [...new Set(input.opportunityIds)];
      if (ids.length === 0) return { accepted: 0 };
      const rows = (await client.opportunity.findMany({
        where: { id: { in: ids }, projectId: input.projectId, status: { in: ["detected", "parked"] } },
        select: {
          id: true,
          title: true,
          status: true,
          scoreInputs: true,
          recommendationDecision: true,
          summary: true,
          createdAt: true,
          scoreValue: true,
        },
      })) as Array<{
        id: string;
        title: string;
        status: string;
        scoreInputs: unknown;
        recommendationDecision: unknown;
        summary: string;
        createdAt: Date;
        scoreValue: number | null;
      }>;
      if (rows.length === 0) return { accepted: 0 };
      const sorted = [...rows].sort((left, right) => {
        const score = (right.scoreValue ?? 0) - (left.scoreValue ?? 0);
        if (score !== 0) return score;
        return left.createdAt.getTime() - right.createdAt.getTime();
      });
      let accepted = 0;
      const lead = sorted[0]!;
      await acceptOpportunityIntoTask(client as unknown as TaskDb, lead.id, {
        title: lead.title,
        assignedTo: input.assignedTo,
        plan: taskPlanFromOpportunity(lead),
        recommendationDecision: lead.recommendationDecision,
        expectedDecisionId: parsePersistedDecision(lead.recommendationDecision)?.decisionId ?? null,
        expectedProjectId: input.projectId,
      });
      accepted += 1;
      const rest = sorted.slice(1).map((row) => row.id);
      if (rest.length > 0 && client.opportunity.updateMany) {
        const moved = await client.opportunity.updateMany({
          where: { id: { in: rest }, projectId: input.projectId, status: { in: ["detected", "parked"] } },
          data: { status: "accepted", decidedBy: input.assignedTo, decidedAt: new Date() },
        });
        accepted += moved.count;
      }
      return { accepted };
    },
    prepareSiteAgent: async (input) => {
      try {
        const task = await prepareInitiativeWithAgent({
          siteId: input.siteId,
          projectId: input.projectId,
          initiative: {
            id: input.itemId,
            title: input.title,
            outcome: input.action,
            pages: input.pages,
            doneWhen: input.doneWhen,
            successMeasure: input.successMeasure,
            reviewDate: new Date().toISOString(),
            size: "small",
          },
          operatorInstructions: [
            `Plan task: ${input.title}`,
            input.action,
            `Done when: ${input.doneWhen}`,
            "Nothing is published automatically. Prepare the change and wait for the owner to confirm it.",
          ].join("\n"),
          dedupeKey: `plan-item:${input.itemId}`,
          source: "plan_item",
          kind: "improve_page",
          format: "page_update",
          lane: "component",
          evidence: {
            planItemId: input.itemId,
            planItemKey: input.itemKey,
            lane: "site_agent",
            segment: input.segment,
            role: input.role,
          },
        });
        return { workId: task.id, kind: task.kind, status: task.status, message: null };
      } catch (error) {
        return {
          workId: null,
          kind: "site_agent",
          status: "failed",
          message: messageOf(error, "The approved task could not be prepared by the site agent."),
        };
      }
    },
    prepareEditorial: async (input) => {
      try {
        const target = absoluteTarget(input.targetUrl, input.domain);
        const action = await client.researchAction.upsert({
          where: { siteId_dedupeKey: { siteId: input.siteId, dedupeKey: `plan-item:${input.itemId}` } },
          create: {
            siteId: input.siteId,
            projectId: input.projectId,
            source: "plan_item",
            kind: input.newPage ? "create_article" : "improve_page",
            format: "article",
            title: input.title,
            primaryQuery: "",
            targetUrl: target,
            recommendation: input.action,
            priority: 50,
            evidence: {
              planItemId: input.itemId,
              planItemKey: input.itemKey,
              lane: "editorial",
              segment: input.segment,
              role: input.role,
              outcome: input.action,
              doneWhen: input.doneWhen,
              recommendationDecision: {
                lane: "content_business",
                kind: input.newPage ? "create_asset" : "update",
                action: input.action,
                target: { url: target, newAsset: input.newPage, section: null },
                whyNow: "",
              },
            } as never,
            status: "APPROVED",
            preparationStatus: "QUEUED",
            automationMode: "ASSISTED",
            dedupeKey: `plan-item:${input.itemId}`,
          },
          update: {
            status: "APPROVED",
            preparationStatus: "QUEUED",
            title: input.title,
            recommendation: input.action,
            targetUrl: target,
          },
          select: { id: true },
        });
        const task = await startEditorialArticleTask({
          actionId: action.id,
          operatorInstructions: [
            `Plan task: ${input.title}`,
            input.action,
            `Done when: ${input.doneWhen}`,
            "This is an editorial brief for a prepared draft; nothing is published until the owner confirms it.",
          ].join("\n"),
        });
        return {
          workId: task.id,
          kind: "editorial_brief",
          status: task.status,
          message: null,
        };
      } catch (error) {
        return {
          workId: null,
          kind: "editorial_brief",
          status: "failed",
          message: messageOf(error, "The editorial brief could not be created."),
        };
      }
    },
    createQuestion: async (input) => {
      try {
        const action = await client.researchAction.upsert({
          where: { siteId_dedupeKey: { siteId: input.siteId, dedupeKey: `plan-item-question:${input.itemId}` } },
          create: {
            siteId: input.siteId,
            projectId: input.projectId,
            source: "plan_item",
            kind: "owner_question",
            format: "owner_question",
            title: input.title,
            recommendation: input.question,
            targetUrl: absoluteTarget(input.targetUrl, input.domain),
            priority: 50,
            evidence: {
              planItemId: input.itemId,
              planItemKey: input.itemKey,
              lane: "owner_question",
              question: input.question,
              segment: input.segment,
              role: input.role,
              doneWhen: input.doneWhen,
            } as never,
            status: "PROPOSED",
            preparationStatus: "NONE",
            automationMode: "MANUAL",
            dedupeKey: `plan-item-question:${input.itemId}`,
          },
          update: {
            title: input.title,
            recommendation: input.question,
          },
          select: { id: true },
        });
        return { workId: action.id, kind: "owner_question", status: "waiting_for_owner", message: null };
      } catch (error) {
        return {
          workId: null,
          kind: "owner_question",
          status: "failed",
          message: messageOf(error, "The owner question could not be recorded."),
        };
      }
    },
  };
}

function fallbackContext(item: DecidePlanItemRecord): PlanDecisionContext {
  const pages = storedPageUrls(item.pages);
  const step = planStepForHole(item.hole, item.key);
  return {
    cards: [],
    task: {
      title: item.key,
      action: item.doneWhen,
      doneWhen: item.doneWhen,
      lane: step ? workLaneForActionType(actionTypeForItem(item)) : "editorial",
      question: null,
      pages,
    },
  };
}

async function decideOpportunityTask(
  db: PlanDecisionDb,
  input: DecidePlanItemInput,
  deps?: PlanDecisionDeps
): Promise<{
  id: string;
  key: string;
  status: string;
  decidedBy: string;
  decidedAt: Date;
  work?: {
    lane: PlanWorkLane;
    kind: string;
    workId: string | null;
    status: string;
    message: string | null;
    cardsAccepted: number;
  };
}> {
  const decidedBy = input.decidedBy?.trim();
  if (!decidedBy) throw new Error("decidedBy is required for a plan item decision");
  const cardKey = input.cardKey?.trim() ?? "";
  const opportunityIds = [...new Set((input.opportunityIds ?? []).filter((id) => typeof id === "string" && id.trim()))];
  if (!cardKey || opportunityIds.length === 0) throw new Error("Plan item not found");
  if (input.decision !== "accepted" && input.decision !== "dismissed") {
    throw new Error(`cannot ${String(input.decision)} a plan item that is proposed`);
  }
  const site = (await db.site?.findUnique?.({
    where: { id: input.siteId },
    select: { projectId: true, domain: true },
  })) as { projectId: string | null; domain: string | null } | null;
  const projectId = site?.projectId ?? "";
  if (!projectId) throw new Error("site has no project, so a plan item cannot become work");
  const now = input.now ?? new Date();
  const resolvedDeps = deps ?? livePlanDecisionDeps(db);
  const context = await resolvedDeps.contextForOpportunityTask(input.siteId, cardKey, opportunityIds);
  if (!context) throw new Error("Plan item not found");
  if (context.cards.length === 0) throw new Error("Plan item not found");
  const question = context.cards.find((card) => card.question)?.question ?? context.task?.question ?? null;
  const step = context.task?.step ?? null;
  const actionType = context.task?.actionType ?? (step ? PLAN_LADDER[step].actionType : "improve_ranking");
  const lane: PlanWorkLane =
    question || context.task?.lane === "owner_question"
      ? "owner_question"
      : context.task?.lane ?? workLaneForActionType(actionType);
  const key = `opportunity:${step ?? "ranks"}:${cardKey}`;
  const measureByStep: Record<string, string> = {
    findable: "unlinked_product_pages",
    exists: "demand_query_impressions_28d",
    right_audience: "wrong_audience_share",
    leads_to_offer: "no_next_step_pages",
    ranks: "not_ranking_pages",
  };
  const existing = await db.planItem.findFirst({ where: { siteId: input.siteId, key }, select: { id: true } });
  const fields = {
    projectId,
    siteId: input.siteId,
    reviewId: null,
    key,
    segment: context.card.segment,
    role: context.card.role,
    targetUrl: context.card.targetUrl,
    newPage: false,
    jobSlug: context.card.jobSlug,
    pages: (context.task?.pages ?? []).map((url) => url),
    source: "opportunity",
    hole: null,
    measure: measureByStep[step ?? "ranks"] ?? "not_ranking_pages",
    baseline: { value: null, window: null, source: "opportunity" },
    doneWhen: context.task?.doneWhen ?? "the change is live and checked",
    status: input.decision === "accepted" ? "accepted" : "dismissed",
    decidedBy,
    decidedAt: now,
  };
  let row: { id: string; key: string; status: string; decidedBy: string | null; decidedAt: Date | null };
  if (existing) {
    row = await db.planItem.update({
      where: { id: existing.id },
      data: { status: fields.status, decidedBy, decidedAt: now },
      select: { id: true, key: true, status: true, decidedBy: true, decidedAt: true },
    });
  } else {
    if (!db.planItem.create) throw new Error("Plan item not found");
    row = (await db.planItem.create({
      data: fields as never,
      select: { id: true, key: true, status: true, decidedBy: true, decidedAt: true },
    })) as { id: string; key: string; status: string; decidedBy: string | null; decidedAt: Date | null };
  }
  if (input.decision === "dismissed") {
    return {
      id: row.id,
      key: row.key,
      status: row.status,
      decidedBy: row.decidedBy ?? decidedBy,
      decidedAt: row.decidedAt ?? now,
    };
  }
  const acceptedCards = await resolvedDeps
    .acceptCards({
      siteId: input.siteId,
      projectId,
      opportunityIds: context.cards.map((card) => card.id),
      assignedTo: decidedBy,
    })
    .catch(() => ({ accepted: 0 }));
  const workInput: PlanWorkInput = {
    siteId: input.siteId,
    projectId,
    domain: site?.domain ?? "",
    itemId: row.id,
    itemKey: row.key,
    title: context.task?.title ?? context.card.title,
    action: context.task?.action ?? context.task?.doneWhen ?? context.card.title,
    outcome: context.task?.action ?? context.card.title,
    doneWhen: context.task?.doneWhen ?? "the change is live and checked",
    successMeasure: context.task?.doneWhen ?? "the change is live and checked",
    pages: context.task?.pages ?? [],
    targetUrl: context.card.targetUrl ?? context.task?.pages[0] ?? null,
    newPage: false,
    question,
    segment: context.card.segment,
    role: context.card.role,
  };
  const dispatched: PlanDispatchResult =
    lane === "owner_question"
      ? await resolvedDeps.createQuestion({ ...workInput, question: question ?? "One fact only you can confirm is needed for this task." })
      : lane === "site_agent"
        ? await resolvedDeps.prepareSiteAgent(workInput)
        : await resolvedDeps.prepareEditorial(workInput);
  return {
    id: row.id,
    key: row.key,
    status: row.status,
    decidedBy: row.decidedBy ?? decidedBy,
    decidedAt: row.decidedAt ?? now,
    work: {
      lane,
      kind: dispatched.kind,
      workId: dispatched.workId,
      status: dispatched.status,
      message: dispatched.message,
      cardsAccepted: acceptedCards.accepted,
    },
  };
}

export async function decidePlanItem(
  db: PlanDecisionDb,
  input: DecidePlanItemInput,
  deps?: PlanDecisionDeps
): Promise<{
  id: string;
  key: string;
  status: string;
  decidedBy: string;
  decidedAt: Date;
  work?: {
    lane: PlanWorkLane;
    kind: string;
    workId: string | null;
    status: string;
    message: string | null;
    cardsAccepted: number;
  };
}> {
  const decidedBy = input.decidedBy?.trim();
  if (!decidedBy) throw new Error("decidedBy is required for a plan item decision");
  if (!input.itemId) {
    return decideOpportunityTask(db, input, deps);
  }
  const item = await db.planItem.findFirst({
    where: { id: input.itemId, siteId: input.siteId },
    select: {
      id: true,
      siteId: true,
      projectId: true,
      key: true,
      hole: true,
      segment: true,
      role: true,
      targetUrl: true,
      newPage: true,
      jobSlug: true,
      pages: true,
      source: true,
      measure: true,
      doneWhen: true,
      status: true,
      decidedBy: true,
      decidedAt: true,
    },
  });
  if (!item) throw new Error("Plan item not found");
  const ALLOWED: Record<string, readonly PlanDecision[]> = {
    proposed: ["accepted", "dismissed"],
    accepted: ["dismissed"],
  };
  const allowed = ALLOWED[item.status] ?? [];
  if (!allowed.includes(input.decision)) {
    throw new Error(`cannot ${input.decision} a plan item that is ${item.status}`);
  }
  const now = input.now ?? new Date();

  if (input.decision === "dismissed") {
    const updated = await db.planItem.update({
      where: { id: item.id },
      data: { status: "dismissed", decidedBy, decidedAt: now },
      select: { id: true, key: true, status: true, decidedBy: true, decidedAt: true },
    });
    return {
      id: updated.id,
      key: updated.key,
      status: updated.status,
      decidedBy: updated.decidedBy ?? decidedBy,
      decidedAt: updated.decidedAt ?? now,
    };
  }

  const site = (await db.site?.findUnique?.({
    where: { id: input.siteId },
    select: { projectId: true, domain: true },
  })) as { projectId: string | null; domain: string | null } | null;
  const projectId = site?.projectId ?? item.projectId;
  if (!projectId) throw new Error("site has no project, so a plan item cannot become work");

  const resolvedDeps = deps ?? livePlanDecisionDeps(db);
  const context = await resolvedDeps
    .contextForItem(item as DecidePlanItemRecord)
    .catch(() => fallbackContext(item as DecidePlanItemRecord));
  const cards = context.cards;
  const question = cards.find((card) => card.question)?.question ?? context.task?.question ?? null;
  const actionType = actionTypeForItem(item);
  const lane: PlanWorkLane =
    question || context.task?.lane === "owner_question"
      ? "owner_question"
      : context.task?.lane ?? workLaneForActionType(actionType);

  const updated = await db.planItem.update({
    where: { id: item.id },
    data: { status: "accepted", decidedBy, decidedAt: now },
    select: { id: true, key: true, status: true, decidedBy: true, decidedAt: true },
  });

  let cardsAccepted = 0;
  if (cards.length > 0) {
    const result = await resolvedDeps
      .acceptCards({
        siteId: input.siteId,
        projectId,
        opportunityIds: cards.map((card) => card.id),
        assignedTo: decidedBy,
      })
      .catch(() => ({ accepted: 0 }));
    cardsAccepted = result.accepted;
  }

  const pageUrls = storedPageUrls(item.pages);
  const pages = context.task?.pages && context.task.pages.length > 0 ? context.task.pages : pageUrls;
  const workInput: PlanWorkInput = {
    siteId: input.siteId,
    projectId,
    domain: site?.domain ?? "",
    itemId: item.id,
    itemKey: item.key,
    title: context.task?.title ?? item.key,
    action: context.task?.action ?? item.doneWhen,
    outcome: context.task?.action ?? item.doneWhen,
    doneWhen: context.task?.doneWhen ?? item.doneWhen,
    successMeasure: item.doneWhen,
    pages,
    targetUrl: item.targetUrl ?? pages[0] ?? null,
    newPage: item.newPage,
    question,
    segment: item.segment,
    role: item.role,
  };

  const dispatched: PlanDispatchResult =
    lane === "owner_question"
      ? await resolvedDeps.createQuestion({ ...workInput, question: question ?? "One fact only you can confirm is needed for this task." })
      : lane === "site_agent"
        ? await resolvedDeps.prepareSiteAgent(workInput)
        : await resolvedDeps.prepareEditorial(workInput);

  return {
    id: updated.id,
    key: updated.key,
    status: updated.status,
    decidedBy: updated.decidedBy ?? decidedBy,
    decidedAt: updated.decidedAt ?? now,
    work: {
      lane,
      kind: dispatched.kind,
      workId: dispatched.workId,
      status: dispatched.status,
      message: dispatched.message,
      cardsAccepted,
    },
  };
}
