import { stat as stat_path } from "node:fs/promises";
import { join as join_path, resolve as resolve_path } from "node:path";

import type { PrismaClient } from "@prisma/client";

import { withOpportunityAnchor, type OpportunityAnchor } from "@/lib/connectors/opportunity-anchor";
import { taskPlanFromOpportunity } from "@/lib/funnel/join";
import { readBaseline } from "@/lib/funnel/outcome-measurement";
import { decisionExecutable, decisionView } from "@/lib/opportunities/decision-view";
import {
  loadTargetExistence,
  structuredNewAssetTarget,
  targetEligibility,
  type TargetExistenceContext,
} from "@/lib/opportunities/target-existence";

/**
 * A refusal an external executor can act on.
 *
 * Its own class rather than the connector's, because these checks are not connector checks:
 * they apply to any executor with a project scope, whether or not the site is bound to the
 * weareheadless runtime. Importing the connector error would tie a general capability to one
 * integration's lifecycle.
 */
export class ExecutionError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "ExecutionError";
  }
}

/**
 * An external executor reports work it did, and the opportunity moves.
 *
 * ## Why this is not a Task confirmation
 *
 * `Task.humanConfirmedBy` records that a *person* confirmed execution, and the funnel plan
 * requires that to stay a human decision. An MCP client delivering a page is a real and
 * welcome executor, but it is not a person, so writing its name there would destroy the one
 * distinction an auditor needs. The delivery is recorded in `OpportunityExecution` instead:
 * attributed, checked, and kept separate.
 *
 * ## What a delivery must carry
 *
 * The rule is "who, what, why, and where to look". A status change alone answers none of
 * them, which is why each field below is required rather than optional:
 *
 * - `executorId` — who to ask about this. An unattributed delivery cannot be followed up.
 * - `workKind` — whether to look at a commit, a page, or a setting.
 * - `note` — why this closes the opportunity, in the executor's own words.
 * - at least one locator — a commit, a PR, or a live URL — so the claim is checkable.
 *
 * A delivery with no locator is not rejected because it is dishonest; it is rejected because
 * nobody could verify it, and a board full of unverifiable "done" rows is worse than a board
 * of open work.
 */

export type ExecutionWorkKind = "code_change" | "content" | "configuration" | "external";

/** The statuses a delivery may move an opportunity to. */
export type DeliveryStatus = "delivered" | "in_progress";

export type ReportWorkInput = {
  siteId: string;
  opportunityId: string;
  /** The MCP client / agent identity doing the work. */
  executorId: string;
  workKind: ExecutionWorkKind;
  note: string;
  /** Moves the row to `delivered` (default) or leaves it `in_progress` with progress noted. */
  status?: DeliveryStatus;
  commitSha?: string | null;
  pullRequestUrl?: string | null;
  deployedUrl?: string | null;
  /**
   * Optional caller key for an idempotent retry (for example one agent run).
   * It becomes the execution row's deterministic id, so retrying the same report
   * returns the row already recorded instead of creating a second execution.
   */
  idempotencyKey?: string | null;
};

export type ReportedWork = {
  schemaVersion: "1.0";
  projectId: string;
  siteId: string;
  /** The opportunity id, or the monthly initiative id when the report named one. */
  opportunityId: string;
  /** The first execution row created (for an initiative, the first attached card's). */
  executionId: string;
  /** Present when the reported id was a monthly initiative. */
  initiativeId?: string;
  /** Every execution row created; one per attached card when the id was an initiative. */
  executionIds?: string[];
  cardsReported?: number;
  /** The status the opportunity (or initiative's attached cards) now holds. */
  status: string;
  /** What was recorded, echoed so a client can confirm what it claimed. */
  recorded: {
    executorKind: "external_agent";
    executorId: string;
    workKind: ExecutionWorkKind;
    commitSha: string | null;
    pullRequestUrl: string | null;
    deployedUrl: string | null;
    note: string;
  };
};

/** Statuses that may receive a delivery. A parked or closed row is not quietly re-opened. */
const DELIVERABLE_STATUSES = ["accepted", "in_progress", "delivered"] as const;

/** Statuses an attached card of a pending/accepted initiative can be moved from. */
const INITIATIVE_CARD_STATUSES = ["detected", "accepted", "in_progress", "delivered"] as const;

/**
 * The markers `persistMonthlyInterventions` writes on an opportunity created for
 * a validated `implement` intervention (`lib/reports/monthly-intervention-store.ts`).
 * Kept as literals here because importing that store pulls the full review pack
 * and Prisma client into every execution caller; the schema is pinned by the
 * store's own tests.
 */
const MONTHLY_INTERVENTION_DETECTED_BY = "monthly-review";
const MONTHLY_INTERVENTION_SCHEMA_VERSION = "monthly-intervention/1";

type MonthlyInterventionCandidate = {
  id?: unknown;
  status?: unknown;
  type?: unknown;
  detectedBy?: unknown;
  recommendationDecision?: unknown;
  scoreInputs?: unknown;
};

export type MonthlyReviewDecisionContext = {
  reviewId?: unknown;
  reviewDocument?: unknown;
  initiativeKey?: unknown;
  targetExistence?: TargetExistenceContext | null;
};

function normalizedDisposition(value: unknown): string {
  return typeof value === "string"
    ? value.trim().toLowerCase().replace(/[\s-]+/g, "_")
    : "";
}

/**
 * The explicit target-page comparison key the intervention store uses:
 * fragment dropped, trailing slash folded, locale/case/query preserved.
 */
function interventionTargetKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
      return `${pathname}${parsed.search}`;
    } catch {
      return null;
    }
  }
  const withoutFragment = trimmed.replace(/#.*$/, "");
  const queryIndex = withoutFragment.indexOf("?");
  const pathPart = queryIndex >= 0 ? withoutFragment.slice(0, queryIndex) : withoutFragment;
  const search = queryIndex >= 0 ? withoutFragment.slice(queryIndex) : "";
  const withLeadingSlash = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
  const pathname = withLeadingSlash.replace(/\/+$/, "") || "/";
  return `${pathname}${search}`;
}

/** Card ids the current review assigned to investigate/monitor (review-only signals). */
function reviewOnlyCardIds(reviewDocument: unknown): Set<string> {
  const ids = new Set<string>();
  const interventions = candidateRecord(reviewDocument).interventions;
  if (!Array.isArray(interventions)) return ids;
  for (const entry of interventions) {
    const row = candidateRecord(entry);
    if (normalizedDisposition(row.disposition) === "implement") continue;
    const cardIds = Array.isArray(row.card_ids) ? row.card_ids : [];
    for (const cardId of cardIds) {
      if (typeof cardId === "string" && cardId.trim()) ids.add(cardId.trim());
    }
  }
  return ids;
}

function candidateRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * A new monthly review carries structured interventions. Only the opportunity
 * cards materialised from validated `implement` interventions are executable;
 * raw detector signals and the source cards named by `investigate` / `monitor`
 * interventions are not. Legacy stored reviews have no `interventions` array
 * and keep their historical behavior.
 */
export function reviewHasStructuredInterventions(reviewDocument: unknown): boolean {
  return Array.isArray(candidateRecord(reviewDocument).interventions);
}

/**
 * Whether an opportunity is an executable item materialised from a validated
 * monthly `implement` intervention. The marker is the store's own: either the
 * row's `detectedBy` or the decision's `source`/`schemaVersion`, plus an
 * executable `implement` disposition with a complete action, measure and page.
 * A raw signal, or a decision rewritten to investigate/monitor or with an
 * unresolved critique, never qualifies.
 */
export function isExecutableMonthlyIntervention(
  card: MonthlyInterventionCandidate,
  targetExistence?: TargetExistenceContext | null,
): boolean {
  const decision = candidateRecord(card.recommendationDecision);
  if (normalizedDisposition(decision.disposition) !== "implement") return false;
  const markedMonthly =
    card.detectedBy === MONTHLY_INTERVENTION_DETECTED_BY ||
    decision.source === MONTHLY_INTERVENTION_DETECTED_BY ||
    decision.schemaVersion === MONTHLY_INTERVENTION_SCHEMA_VERSION;
  if (!markedMonthly) return false;
  if (!decisionExecutable(card.recommendationDecision, card.scoreInputs)) return false;
  if (!targetEligibility(
    { status: card.status, recommendationDecision: card.recommendationDecision },
    targetExistence,
  ).eligible) return false;
  const view = decisionView(card.recommendationDecision);
  return Boolean(
    view.action?.trim() &&
    view.successMeasure?.trim() &&
    (view.pageUrl || view.newPage === true)
  );
}

/**
 * Whether an opportunity is the current review's own validated implement
 * intervention for this initiative.
 *
 * A marker on the card is not enough: a card created by an earlier review can
 * be reattached as a source signal in a later monitor/investigate review while
 * keeping its old `monthly-intervention/1` decision. The card must carry the
 * current review id and initiative key from its stored decision, match an
 * explicit implement intervention of that review on initiative key, type and
 * target page, and not be listed as a review-only signal in any card_ids.
 */
export function isExecutableMonthlyInterventionForReview(
  card: MonthlyInterventionCandidate,
  context: MonthlyReviewDecisionContext
): boolean {
  if (!isExecutableMonthlyIntervention(card, context.targetExistence)) return false;
  const reviewId = typeof context.reviewId === "string" ? context.reviewId.trim() : "";
  const initiativeKey = typeof context.initiativeKey === "string" ? context.initiativeKey.trim() : "";
  if (!reviewId || !initiativeKey) return false;

  const decision = candidateRecord(card.recommendationDecision);
  if (typeof decision.reviewId !== "string" || decision.reviewId.trim() !== reviewId) return false;
  if (typeof decision.initiativeKey !== "string" || decision.initiativeKey.trim() !== initiativeKey) return false;

  const cardType = typeof card.type === "string" ? card.type.trim() : "";
  if (!cardType) return false;
  if (typeof decision.type === "string" && decision.type.trim() && decision.type.trim() !== cardType) {
    return false;
  }
  const view = decisionView(card.recommendationDecision);
  const target = interventionTargetKey(view.pageUrl);
  if (!target) return false;
  if (typeof card.id === "string" && reviewOnlyCardIds(context.reviewDocument).has(card.id.trim())) {
    return false;
  }

  const interventions = candidateRecord(context.reviewDocument).interventions;
  if (!Array.isArray(interventions)) return false;
  return interventions.some((entry) => {
    const row = candidateRecord(entry);
    if (normalizedDisposition(row.disposition) !== "implement") return false;
    if (typeof row.initiative_key !== "string" || row.initiative_key.trim() !== initiativeKey) return false;
    if (typeof row.type !== "string" || row.type.trim() !== cardType) return false;
    if (typeof row.target_page !== "string") return false;
    return interventionTargetKey(row.target_page) === target;
  });
}

export type ReportWorkDb = Pick<PrismaClient, "opportunity" | "opportunityExecution"> &
  Partial<Pick<PrismaClient, "monthlyInitiative" | "task" | "baseline" | "evidenceRecord" | "site" | "crawl" | "auditPage">>;

/** A bare 7–40 character hex commit, or a full ref. Rejects prose. */
const COMMIT = /^[0-9a-f]{7,40}$/i;

function required(value: string, field: string, max = 2000): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new ExecutionError(`${field} is required`, 400);
  if (trimmed.length > max) throw new ExecutionError(`${field} is too long (max ${max})`, 400);
  return trimmed;
}

function optionalUrl(value: string | null | undefined, field: string): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ExecutionError(`${field} is not a URL`, 400);
  }
  // A locator a reader cannot open is not a locator.
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ExecutionError(`${field} must be http(s)`, 400);
  }
  return parsed.href;
}

function optionalCommit(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!COMMIT.test(trimmed)) {
    throw new ExecutionError("commitSha must be a hex commit id, not prose or a URL", 400);
  }
  return trimmed.toLowerCase();
}

function optionalIdempotencyKey(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 220) {
    throw new ExecutionError("idempotencyKey is too long (max 220)", 400);
  }
  return trimmed;
}

/** Deterministic execution id for a report carrying an idempotency key. */
function executionIdFor(key: string | null, suffix?: string): string | null {
  if (!key) return null;
  const id = suffix ? `${key}:${suffix}` : key;
  if (id.length > 250) throw new ExecutionError("idempotencyKey is too long for the execution id", 400);
  return id;
}

type ExistingExecution = {
  id: string;
  opportunityId: string;
  projectId: string;
  siteId: string;
  executorKind: string;
  executorId: string;
  workKind: string;
  commitSha: string | null;
  pullRequestUrl: string | null;
  deployedUrl: string | null;
  note: string;
  resultingStatus: string;
};

async function findExecutionById(
  db: ReportWorkDb,
  id: string | null
): Promise<ExistingExecution | null> {
  if (!id) return null;
  const reader = (db.opportunityExecution as { findUnique?: (args: unknown) => Promise<ExistingExecution | null> }).findUnique;
  if (typeof reader !== "function") return null;
  return reader.call(db.opportunityExecution, {
    where: { id },
    select: {
      id: true, opportunityId: true, projectId: true, siteId: true,
      executorKind: true, executorId: true, workKind: true,
      commitSha: true, pullRequestUrl: true, deployedUrl: true,
      note: true, resultingStatus: true,
    },
  });
}

function reportedFromExisting(
  input: ReportWorkInput,
  projectId: string,
  opportunityId: string,
  status: DeliveryStatus,
  existing: ExistingExecution,
): ReportedWork {
  return {
    schemaVersion: "1.0",
    projectId,
    siteId: input.siteId,
    opportunityId,
    executionId: existing.id,
    status: existing.resultingStatus || status,
    recorded: {
      executorKind: "external_agent",
      executorId: existing.executorId,
      workKind: existing.workKind as ExecutionWorkKind,
      commitSha: existing.commitSha,
      pullRequestUrl: existing.pullRequestUrl,
      deployedUrl: existing.deployedUrl,
      note: existing.note,
    },
  };
}

/**
 * Record a delivery and move the opportunity, in one transaction.
 *
 * Both writes happen together for the same reason every other transition here does: a stored
 * execution whose status change was lost would claim work the board does not show, and a
 * status change with no record would claim work nobody can trace. Either both, or neither.
 */
type ReportCard = {
  id: string;
  status: string;
  title: string;
  summary?: string | null;
  dedupKey?: string | null;
  type?: string | null;
  detectedBy?: string | null;
  initiativeId?: string | null;
  scoreInputs?: unknown;
  recommendationDecision?: unknown;
};

type TaskStore = {
  findFirst?: (args: unknown) => Promise<{ id: string; status: string } | null>;
  create?: (args: unknown) => Promise<{ id: string }>;
  update?: (args: unknown) => Promise<unknown>;
};

type BaselineSnapshotValue = {
  position: number | null;
  competitorDomain: string | null;
  competitorPosition: number | null;
  url: string | null;
  query: string | null;
  impressions: number | null;
  clicks: number | null;
  observedAt: Date | null;
  unobserved: boolean;
  reason: string | null;
  scope: "query" | "page" | null;
};

/** The recorded target page of a task plan, for page-scoped baseline capture. */
function planPageUrl(plan: unknown): string | null {
  const record = plan && typeof plan === "object" && !Array.isArray(plan) ? (plan as Record<string, unknown>) : null;
  if (!record) return null;
  const target = record.target;
  if (target && typeof target === "object" && !Array.isArray(target)) {
    const url = (target as Record<string, unknown>).url;
    if (typeof url === "string" && url.trim()) return url.trim();
  }
  const pages = record.targetPages;
  if (Array.isArray(pages)) {
    const first = pages.find((value): value is string => typeof value === "string" && value.trim() !== "");
    if (first) return first.trim();
  }
  return null;
}

/**
 * Keep the task ledger in step with a delivered/reported card.
 *
 * Existing acceptance creates a task and baseline before work begins. An external
 * executor may report a card that was never accepted through that path (an attached
 * card of a monthly initiative, for example), so the same task record and baseline
 * are created here when absent and an existing task is moved to the reported status.
 * The existing outcome measurement sweeps delivered tasks, so every delivered card
 * is measurable without a second measurement system.
 */
async function ensureTaskForCard(
  db: ReportWorkDb,
  projectId: string,
  siteId: string,
  card: ReportCard,
  status: DeliveryStatus,
  executorId: string
): Promise<void> {
  const tasks = (db as { task?: TaskStore }).task;
  if (!tasks?.findFirst || !tasks?.create) return;
  const existing = await tasks.findFirst({
    where: { opportunityId: card.id },
    orderBy: { createdAt: "asc" },
    select: { id: true, status: true },
  });
  if (existing) {
    if (existing.status !== "verified_outcome" && existing.status !== status && tasks.update) {
      await tasks.update({ where: { id: existing.id }, data: { status } });
    }
    return;
  }

  const plan = taskPlanFromOpportunity({
    title: card.title,
    summary: card.summary ?? "",
    scoreInputs: card.scoreInputs ?? {},
    recommendationDecision: card.recommendationDecision ?? null,
  });
  const created = await tasks.create({
    data: {
      opportunityId: card.id,
      title: card.title,
      assignedTo: executorId,
      status,
      plan: plan as never,
    },
    select: { id: true },
  });

  const baselines = (db as { baseline?: { create?: (args: unknown) => Promise<unknown> } }).baseline;
  if (!baselines?.create) return;
  const evidence = (db as { evidenceRecord?: { findMany?: (args: unknown) => Promise<unknown> } }).evidenceRecord;
  let baseline: BaselineSnapshotValue = {
    position: null,
    competitorDomain: null,
    competitorPosition: null,
    url: null,
    query: null,
    impressions: null,
    clicks: null,
    observedAt: null,
    unobserved: true,
    reason: "The delivery did not have access to the evidence store, so no baseline was captured.",
    scope: null,
  };
  if (evidence?.findMany && card.dedupKey) {
    const sites = (db as { site?: { findFirst?: (args: unknown) => Promise<{ domain: string } | null> } }).site;
    const site = sites?.findFirst
      ? await sites.findFirst({ where: { id: siteId, projectId }, select: { domain: true } })
      : null;
    baseline = await readBaseline(
      { evidenceRecord: evidence } as never,
      {
        projectId,
        dedupKey: card.dedupKey,
        siteDomain: site?.domain ?? "",
        // Same recorded target and query precedence as acceptance: readBaseline
        // keeps a query from dedupKey first and uses the plan's target page only
        // when the opportunity names no query.
        pageUrl: planPageUrl(plan),
      }
    );
  }
  await baselines.create({
    data: {
      taskId: created.id,
      observedAt: baseline.observedAt ?? new Date(),
      metrics: {
        unobserved: baseline.unobserved,
        reason: baseline.reason,
        query: baseline.query,
        position: baseline.position,
        competitorDomain: baseline.competitorDomain,
        competitorPosition: baseline.competitorPosition,
        url: baseline.url,
        impressions: baseline.impressions,
        clicks: baseline.clicks,
        scope: baseline.scope,
      } as never,
    },
  });
}

async function targetExistenceForCards(
  db: ReportWorkDb,
  projectId: string,
  siteId: string,
  cards: ReportCard[],
): Promise<TargetExistenceContext | undefined> {
  const needsCrawl = cards.some(
    (card) => card.status === "detected" && structuredNewAssetTarget(card.recommendationDecision),
  );
  if (!needsCrawl) return undefined;
  return loadTargetExistence(db, { projectId, siteId });
}

/**
 * Record a delivery and move the opportunity, in one call.
 *
 * When the id names a monthly initiative rather than one card, the owner's
 * Implement-it is recorded on the initiative (accepted, decidedBy the executor)
 * and every attached card receives its own delivery record and status move. The
 * card rows carry the evidence and a note naming the initiative; the initiative
 * brief lists them.
 */
export async function reportOpportunityWork(
  db: ReportWorkDb,
  projectId: string,
  input: ReportWorkInput
): Promise<ReportedWork> {
  const executorId = required(input.executorId, "executorId", 200);
  const note = required(input.note, "note");
  const workKind = input.workKind;
  if (!["code_change", "content", "configuration", "external"].includes(workKind)) {
    throw new ExecutionError("workKind must be one of code_change, content, configuration, external", 400);
  }
  const status: DeliveryStatus = input.status ?? "delivered";
  if (status !== "delivered" && status !== "in_progress") {
    throw new ExecutionError("status must be delivered or in_progress", 400);
  }
  const commitSha = optionalCommit(input.commitSha);
  const pullRequestUrl = optionalUrl(input.pullRequestUrl, "pullRequestUrl");
  const deployedUrl = optionalUrl(input.deployedUrl, "deployedUrl");
  const idempotencyKey = optionalIdempotencyKey(input.idempotencyKey);

  /**
   * At least one locator, unless the work is explicitly `external`.
   *
   * `external` covers work whose evidence lives somewhere this API cannot express — a Wix
   * editor change, a DNS record, a redirect rule. The note is then the only record, and it
   * is required. Anything claiming a code change or content change has to point at where.
   */
  const hasLocator = Boolean(commitSha || pullRequestUrl || deployedUrl);
  if (!hasLocator && workKind !== "external") {
    throw new ExecutionError(
      "a delivery must point at its evidence: pass commitSha, pullRequestUrl or deployedUrl (or workKind 'external' for work with no locator)",
      400
    );
  }

  const opportunity = (await db.opportunity.findFirst({
    where: { id: input.opportunityId, projectId },
    select: {
      id: true,
      status: true,
      title: true,
      summary: true,
      dedupKey: true,
      type: true,
      detectedBy: true,
      initiativeId: true,
      scoreInputs: true,
      recommendationDecision: true,
    },
  })) as ReportCard | null;

  if (!opportunity) {
    const monthlyInitiative = db.monthlyInitiative;
    const initiative = monthlyInitiative?.findFirst
      ? await monthlyInitiative.findFirst({
          where: {
            id: input.opportunityId,
            review: { projectId, siteId: input.siteId, status: "valid" },
          },
          select: {
            id: true,
            key: true,
            decision: true,
            review: { select: { id: true, review: true } },
            opportunities: {
              select: {
                id: true,
                status: true,
                title: true,
                summary: true,
                dedupKey: true,
                type: true,
                detectedBy: true,
                initiativeId: true,
                scoreInputs: true,
                recommendationDecision: true,
              },
              orderBy: { id: "asc" },
            },
          },
        })
      : null;
    if (!initiative) throw new ExecutionError("Opportunity not found in this project", 404);
    if (initiative.decision !== "pending" && initiative.decision !== "accepted") {
      throw new ExecutionError(
        `initiative is ${initiative.decision}; only a pending or accepted initiative can receive work`,
        409
      );
    }
    const reviewRecord = (initiative as {
      review?: { id?: unknown; review?: unknown } | null;
    }).review;
    const structured = reviewHasStructuredInterventions(reviewRecord?.review);
    const attached = (initiative.opportunities ?? []) as ReportCard[];
    const targetExistence = await targetExistenceForCards(db, projectId, input.siteId, attached);
    const blockedCreate = attached.some(
      (card) => !targetEligibility(card, targetExistence).eligible,
    );
    const eligible = structured
      ? attached.filter((card) =>
          isExecutableMonthlyInterventionForReview(card, {
            reviewId: reviewRecord?.id,
            reviewDocument: reviewRecord?.review,
            initiativeKey: initiative.key,
            targetExistence,
          })
        )
      : attached.filter((card) => targetEligibility(card, targetExistence).eligible);
    const cards = eligible.filter((card) =>
      (INITIATIVE_CARD_STATUSES as readonly string[]).includes(card.status)
    );
    if (!structured && attached.length > 0 && cards.length === 0 && blockedCreate) {
      throw new ExecutionError(
        "initiative has no executable opportunities to report work for",
        409
      );
    }
    if (structured && cards.length === 0) {
      // A retry of an earlier report is a pure read: if the review was later
      // re-run or its card reattached as a review-only source, the recorded
      // executions still answer the same idempotency key without moving work.
      if (idempotencyKey) {
        const historicalCards = attached.filter((card) =>
          (INITIATIVE_CARD_STATUSES as readonly string[]).includes(card.status)
        );
        const historical = await Promise.all(
          historicalCards.map(async (card) => {
            const id = executionIdFor(idempotencyKey, card.id);
            return { card, existing: await findExecutionById(db, id) };
          })
        );
        if (historical.length > 0 && historical.every((entry) => entry.existing)) {
          for (const entry of historical) {
            if (
              entry.existing!.opportunityId !== entry.card.id ||
              entry.existing!.projectId !== projectId
            ) {
              throw new ExecutionError("idempotencyKey was already used for another execution", 409);
            }
          }
          const recorded = historical[0]!.existing!;
          return {
            schemaVersion: "1.0",
            projectId,
            siteId: input.siteId,
            opportunityId: initiative.id,
            executionId: recorded.id,
            initiativeId: initiative.id,
            executionIds: historical.map((entry) => entry.existing!.id),
            cardsReported: historical.length,
            status: recorded.resultingStatus || status,
            recorded: {
              executorKind: "external_agent",
              executorId: recorded.executorId,
              workKind: recorded.workKind as ExecutionWorkKind,
              commitSha: recorded.commitSha,
              pullRequestUrl: recorded.pullRequestUrl,
              deployedUrl: recorded.deployedUrl,
              note: recorded.note,
            },
          };
        }
      }
      throw new ExecutionError(
        "initiative has no executable monthly intervention opportunities to report work for",
        409
      );
    }
    if (status === "in_progress" && cards.some((card: ReportCard) => card.status === "delivered")) {
      throw new ExecutionError("opportunity is already delivered; report a further delivery instead", 409);
    }

    // A retry of the whole report is a pure read: the initiative, cards and
    // tasks already hold this delivery, so it returns those executions and
    // leaves decidedAt and statuses untouched.
    const replay = await Promise.all(
      (cards as ReportCard[]).map(async (card) => {
        const id = executionIdFor(idempotencyKey, card.id);
        return { card, id, existing: await findExecutionById(db, id) };
      })
    );
    for (const entry of replay) {
      if (entry.existing && (entry.existing.opportunityId !== entry.card.id || entry.existing.projectId !== projectId)) {
        throw new ExecutionError("idempotencyKey was already used for another execution", 409);
      }
    }
    if (replay.length > 0 && replay.every((entry) => entry.existing)) {
      const recorded = replay[0]!.existing!;
      return {
        schemaVersion: "1.0",
        projectId,
        siteId: input.siteId,
        opportunityId: initiative.id,
        executionId: recorded.id,
        initiativeId: initiative.id,
        executionIds: replay.map((entry) => entry.existing!.id),
        cardsReported: replay.length,
        status: recorded.resultingStatus || status,
        recorded: {
          executorKind: "external_agent",
          executorId: recorded.executorId,
          workKind: recorded.workKind as ExecutionWorkKind,
          commitSha: recorded.commitSha,
          pullRequestUrl: recorded.pullRequestUrl,
          deployedUrl: recorded.deployedUrl,
          note: recorded.note,
        },
      };
    }

    await monthlyInitiative!.update({
      where: { id: initiative.id },
      data: {
        decision: "accepted",
        decidedBy: executorId,
        decidedAt: new Date(),
        decisionReason: null,
      },
    });

    const executionIds: string[] = [];
    for (const card of cards as ReportCard[]) {
      const cardNote = `${note} — ${status === "delivered" ? "delivered" : "in progress"} as part of initiative ${initiative.key}`;
      const cardExecutionId = executionIdFor(idempotencyKey, card.id);
      const existing = await findExecutionById(db, cardExecutionId);
      if (existing && (existing.opportunityId !== card.id || existing.projectId !== projectId)) {
        throw new ExecutionError("idempotencyKey was already used for another execution", 409);
      }
      const execution = existing ?? await db.opportunityExecution.create({
        data: {
          ...(cardExecutionId ? { id: cardExecutionId } : {}),
          opportunityId: card.id,
          siteId: input.siteId,
          projectId,
          executorKind: "external_agent",
          executorId,
          workKind,
          commitSha,
          pullRequestUrl,
          deployedUrl,
          note: cardNote,
          resultingStatus: status,
        },
        select: { id: true },
      });
      if (card.status !== status) {
        await db.opportunity.update({ where: { id: card.id }, data: { status } });
      }
      await ensureTaskForCard(db, projectId, input.siteId, card, status, executorId);
      executionIds.push(execution.id);
    }

    return {
      schemaVersion: "1.0",
      projectId,
      siteId: input.siteId,
      opportunityId: initiative.id,
      executionId: executionIds[0] ?? "",
      initiativeId: initiative.id,
      executionIds,
      cardsReported: executionIds.length,
      status,
      recorded: {
        executorKind: "external_agent",
        executorId,
        workKind,
        commitSha,
        pullRequestUrl,
        deployedUrl,
        note,
      },
    };
  }

  if (!(DELIVERABLE_STATUSES as readonly string[]).includes(opportunity.status)) {
    throw new ExecutionError(
      `opportunity is ${opportunity.status}; accept it before reporting work against it`,
      409
    );
  }
  /**
   * A delivery does not re-open, re-close or un-deliver anything.
   *
   * `delivered → delivered` is allowed and records a follow-up note (a fix pushed after
   * review). Anything else that would move a delivered row back to `in_progress` is refused:
   * progress on work already delivered is a new opportunity or a task step, not a silent
   * status walk.
   */
  if (opportunity.status === "delivered" && status === "in_progress") {
    throw new ExecutionError("opportunity is already delivered; report a further delivery instead", 409);
  }

  const singleExecutionId = executionIdFor(idempotencyKey);
  const existing = await findExecutionById(db, singleExecutionId);
  if (existing) {
    if (existing.opportunityId !== opportunity.id || existing.projectId !== projectId) {
      throw new ExecutionError("idempotencyKey was already used for another execution", 409);
    }
    // A historical retry returns the delivery already recorded even if a later
    // review has since reattached the card as a review-only source.
    return reportedFromExisting(input, projectId, opportunity.id, status, existing);
  }

  if (opportunity.initiativeId) {
    // A card attached to a structured review can only progress directly when
    // it is that current review's own executable implement intervention. This
    // also rejects a raw signal and a previous review's intervention reattached
    // as a monitor/investigate source. Legacy reviews have no `interventions`
    // array and keep their historical delivery behavior.
    const reader = db.monthlyInitiative;
    if (reader?.findFirst) {
      const attached = (await reader.findFirst({
        where: { id: opportunity.initiativeId, review: { projectId, status: "valid" } },
        select: { key: true, review: { select: { id: true, review: true } } },
      })) as {
        key?: unknown;
        review?: { id?: unknown; review?: unknown } | null;
      } | null;
      if (attached && reviewHasStructuredInterventions(attached.review?.review)) {
        const allowed = isExecutableMonthlyInterventionForReview(opportunity, {
          reviewId: attached.review?.id,
          reviewDocument: attached.review?.review,
          initiativeKey: attached.key,
          targetExistence: undefined,
        });
        if (!allowed) {
          throw new ExecutionError(
            "opportunity is not an executable monthly intervention in this review; only validated implement interventions can progress",
            409
          );
        }
      }
    }
  }

  const execution = await db.opportunityExecution.create({
    data: {
      ...(singleExecutionId ? { id: singleExecutionId } : {}),
      opportunityId: opportunity.id,
      siteId: input.siteId,
      projectId,
      executorKind: "external_agent",
      executorId,
      workKind,
      commitSha,
      pullRequestUrl,
      deployedUrl,
      note,
      resultingStatus: status,
    },
    select: { id: true },
  });

  if (opportunity.status !== status) {
    await db.opportunity.update({
      where: { id: opportunity.id },
      data: { status },
    });
  }
  await ensureTaskForCard(db, projectId, input.siteId, opportunity, status, executorId);

  return {
    schemaVersion: "1.0",
    projectId,
    siteId: input.siteId,
    opportunityId: opportunity.id,
    executionId: execution.id,
    status,
    recorded: {
      executorKind: "external_agent",
      executorId,
      workKind,
      commitSha,
      pullRequestUrl,
      deployedUrl,
      note,
    },
  };
}

export type ExecutionRecord = {
  id: string;
  executorKind: string;
  executorId: string;
  workKind: string;
  commitSha: string | null;
  pullRequestUrl: string | null;
  deployedUrl: string | null;
  note: string;
  resultingStatus: string;
  createdAt: string;
};

function executionRecord(row: {
  id: string;
  executorKind: string;
  executorId: string;
  workKind: string;
  commitSha: string | null;
  pullRequestUrl: string | null;
  deployedUrl: string | null;
  note: string;
  resultingStatus: string;
  createdAt: Date;
}): ExecutionRecord {
  return {
    id: row.id,
    executorKind: row.executorKind,
    executorId: row.executorId,
    workKind: row.workKind,
    commitSha: row.commitSha,
    pullRequestUrl: row.pullRequestUrl,
    deployedUrl: row.deployedUrl,
    note: row.note,
    resultingStatus: row.resultingStatus,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The deliveries recorded against one opportunity, newest first. */
export async function listOpportunityExecutions(
  db: Pick<PrismaClient, "opportunityExecution">,
  projectId: string,
  opportunityId: string
): Promise<ExecutionRecord[]> {
  const rows = await db.opportunityExecution.findMany({
    where: { opportunityId, projectId },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return rows.map(executionRecord);
}

/**
 * The deliveries recorded against any of a set of opportunities (an
 * initiative's attached cards), newest first.
 */
export async function listExecutionsForOpportunities(
  db: Pick<PrismaClient, "opportunityExecution">,
  projectId: string,
  opportunityIds: string[],
  limit = 50
): Promise<ExecutionRecord[]> {
  if (opportunityIds.length === 0) return [];
  const rows = await db.opportunityExecution.findMany({
    where: { opportunityId: { in: opportunityIds }, projectId },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
  return rows.map(executionRecord);
}

/**
 * What an executor needs to know before it can do the work.
 *
 * ## Why there are two lanes
 *
 * The first version of this reported `canExecute: false` unless the site had a cloneable
 * `repoUrl`, on the reasoning that a remote client cannot `cd` into a local path. That was
 * wrong about who executes: the common executor is an agent session running *on this host*,
 * beside the checkouts and the Wix bridge — which is exactly the case `repoPath` was built
 * for. Reporting "cannot execute" for a site that is sitting right there, checked out and
 * deployable, is a false refusal that hides working capability.
 *
 * So the two facts are two lanes, and either one makes the site executable:
 *
 * - **local checkout** — `repoPath` names a directory on this host. Verified on disk: the
 *   directory exists and is a git work tree. This is the lane a session on this box uses.
 * - **clone** — `repoUrl` names a repository a remote executor can clone.
 *
 * `canExecute` is true when *either* lane works, and `missing` lists what is absent. The
 * distinction is kept because the lanes are not interchangeable: a local path is useless to
 * a remote client, and a clone URL is not a checkout. Reporting both lets each caller take
 * the one it can use instead of guessing from a single boolean.
 */
export type ExecutionLane = {
  lane: "local_checkout" | "clone";
  /** What to use: an absolute path, or a cloneable identifier. */
  target: string;
  /** True when this lane is usable as verified. */
  usable: boolean;
  /** Why it is not usable, when it is not. */
  problem: string | null;
};

export type ExecutionConfig = {
  schemaVersion: "1.0";
  siteId: string;
  domain: string;
  /** True when at least one lane can execute. */
  canExecute: boolean;
  /** Every lane considered, usable or not, so a caller picks rather than guesses. */
  lanes: ExecutionLane[];
  repo: {
    /** A path on this host, for a local executor. */
    localPath: string | null;
    /** A cloneable identifier, for a remote executor. */
    url: string | null;
    /** The branch work targets. */
    branch: string | null;
    /** Where the site documents its own deploy process. */
    deployDocPath: string | null;
    /** True when a deploy method was found. */
    deployDocFound: boolean;
    /** Which document is authoritative, and therefore how specific it is to this site. */
    deployDocAuthority: DeployAuthority;
  };
  /** The delivery adapters this site accepts, as stored. */
  adapters: readonly string[];
  /** What is missing for an executor to work here. Empty when a lane is usable. */
  missing: string[];
  /** Deliveries previously reported for this site, newest first. */
  recentExecutions: ExecutionRecord[];
  /**
   * How to report work back. Stated in the payload so a client does not have to guess the
   * call shape, and so a changed shape is visible in the response it changes.
   */
  reporting: {
    tool: "seo_report_work";
    requires: string[];
  };
};

/** Whether a directory is a git work tree, without shelling out. */
async function isGitCheckout(dir: string): Promise<boolean> {
  try {
    const stat = await stat_path(dir);
    if (!stat.isDirectory()) return false;
    await stat_path(join_path(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    return (await stat_path(file)).isFile();
  } catch {
    return false;
  }
}

/**
 * Where the Wix bridge lives on this host.
 *
 * A deployment fact, not a code fact: it is overridable through `WIX_BRIDGE_ROOT` so the same
 * code works on a host that keeps the bridge elsewhere, and so tests can point at a fixture
 * instead of depending on this machine's filesystem. The default matches the documented
 * layout on the shared coding host.
 */
function bridgeRoot(): string {
  return resolve_path(process.env.WIX_BRIDGE_ROOT?.trim() || "/home/admin/wix-site-bridge");
}

/**
 * Resolve how a change reaches production.
 *
 * ## The deploy method belongs to the bridge, not to each site
 *
 * The first version looked for a per-site `DEPLOYMENT.md` and nothing else, so atelier was
 * reported as undocumented. That was wrong: atelier is delivered by the same Wix bridge as
 * every other site — the same HEAD packet, the same `create-snippet`, the same `publish-site`
 * — and the bridge states that method once, for all of them, in `docs/PAGE_DELIVERY.md`.
 *
 * Copying that document into every site would be the duplication this project refuses: N
 * copies that drift, and the one that drifts is the one an agent reads. So the shared method
 * is the default answer, and a per-site document is an *override* for a site whose process
 * genuinely differs.
 *
 * Order, most specific first:
 *
 *   1. the path the site states (`deployDocPath`)
 *   2. a per-site document in the connected repository
 *   3. a per-site document in the bridge's site directory
 *   4. the bridge's shared `docs/PAGE_DELIVERY.md` — the method for every bridge site
 *
 * The authority is reported, not just a path, so a reader knows whether they are looking at
 * "this site does something unusual" or "this site uses the standard method".
 */
export type DeployAuthority = "site_stated" | "repository" | "bridge_site" | "bridge_shared" | "none";

async function resolveDeployDoc(
  stated: string | null,
  repoPath: string | null,
  bridgeAlias: string | null
): Promise<{ path: string | null; found: boolean; authority: DeployAuthority }> {
  // A stated path may be relative to the checkout, which is how a site would sensibly write it.
  const statedCandidates: string[] = [];
  if (stated) {
    statedCandidates.push(stated);
    if (!stated.startsWith("/") && repoPath) statedCandidates.push(join_path(repoPath, stated));
  }
  for (const candidate of statedCandidates) {
    if (await fileExists(candidate)) return { path: candidate, found: true, authority: "site_stated" };
  }

  if (repoPath) {
    for (const name of ["DEPLOYMENT.md", "DEPLOY.md", "docs/DEPLOYMENT.md"]) {
      const candidate = join_path(repoPath, name);
      if (await fileExists(candidate)) return { path: candidate, found: true, authority: "repository" };
    }
  }

  if (bridgeAlias) {
    const siteDir = join_path(bridgeRoot(), "sites", bridgeAlias);
    for (const name of ["DEPLOYMENT.md", "docs/DEPLOYMENT.md"]) {
      const candidate = join_path(siteDir, name);
      if (await fileExists(candidate)) return { path: candidate, found: true, authority: "bridge_site" };
    }
  }

  /**
   * The shared bridge method. This is the answer for every site the bridge delivers,
   * including one that has no document of its own — which is most of them, and is correct:
   * their process *is* the shared one.
   */
  const shared = join_path(bridgeRoot(), "docs", "PAGE_DELIVERY.md");
  if (bridgeAlias && await fileExists(shared)) {
    return { path: shared, found: true, authority: "bridge_shared" };
  }

  return { path: stated, found: false, authority: "none" };
}

export async function readExecutionConfig(
  db: Pick<PrismaClient, "site" | "opportunityExecution">,
  projectId: string,
  siteId: string
): Promise<ExecutionConfig> {
  const site = await db.site.findFirst({
    where: { id: siteId, projectId, retiredAt: null },
    select: {
      id: true,
      domain: true,
      siteDeliveryConfig: {
        select: {
          repoPath: true, repoUrl: true, defaultBranch: true, deployDocPath: true,
          bridgeAlias: true, adapters: true, enabled: true,
        },
      },
    },
  });
  if (!site) throw new ExecutionError("Project site not found", 404);

  const config = site.siteDeliveryConfig;
  const adapters = Array.isArray(config?.adapters) ? (config!.adapters as string[]) : [];

  const missing: string[] = [];
  const lanes: ExecutionLane[] = [];

  if (!config) {
    missing.push("no delivery configuration: the site has no repository or adapters recorded");
  } else {
    if (!config.enabled) missing.push("delivery is disabled for this site");

    // Lane 1: a checkout on this host. Verified, because a stale path is the same as no path.
    if (config.repoPath) {
      const usable = await isGitCheckout(config.repoPath);
      lanes.push({
        lane: "local_checkout",
        target: config.repoPath,
        usable,
        problem: usable ? null : "path does not exist or is not a git work tree on this host",
      });
    }

    // Lane 2: something a remote executor can clone.
    if (config.repoUrl) {
      lanes.push({ lane: "clone", target: config.repoUrl, usable: true, problem: null });
    }

    if (lanes.length === 0) {
      missing.push("no repository: neither a repoPath (a checkout on this host) nor a repoUrl (something to clone)");
    } else if (!lanes.some((lane) => lane.usable)) {
      missing.push("no usable repository lane: the local path does not resolve and no repoUrl is set");
    }
    if (adapters.length === 0) missing.push("no delivery adapters recorded");
  }

  const deployDoc = await resolveDeployDoc(
    config?.deployDocPath ?? null,
    config?.repoPath ?? null,
    config?.bridgeAlias ?? null
  );
  if (config && !deployDoc.found) {
    missing.push("no deploy method found: no per-site document, and the site is not delivered through the shared bridge");
  }

  const recent = await db.opportunityExecution.findMany({
    where: { siteId, projectId },
    orderBy: { createdAt: "desc" },
    take: 5,
    select: {
      id: true, executorKind: true, executorId: true, workKind: true,
      commitSha: true, pullRequestUrl: true, deployedUrl: true,
      note: true, resultingStatus: true, createdAt: true,
    },
  });

  return {
    schemaVersion: "1.0",
    siteId: site.id,
    domain: site.domain,
    // Disabled means disabled: a site whose delivery is switched off is not executable even
    // when every fact is present, or the tool would invite work that cannot ship.
    canExecute:
      config?.enabled === true &&
      lanes.some((lane) => lane.usable) &&
      adapters.length > 0 &&
      deployDoc.found,
    lanes,
    repo: {
      localPath: config?.repoPath ?? null,
      url: config?.repoUrl ?? null,
      branch: config?.defaultBranch ?? null,
      deployDocPath: deployDoc.path,
      deployDocFound: deployDoc.found,
      deployDocAuthority: deployDoc.authority,
    },
    adapters,
    missing,
    recentExecutions: recent.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
    reporting: {
      tool: "seo_report_work",
      requires: ["executor_id", "work_kind", "note", "and one of commit_sha / pull_request_url / deployed_url"],
    },
  };
}

/** An opportunity with its delivery history attached, for the board read. */
export type OpportunityWithExecutions = OpportunityAnchor & {
  executions: ExecutionRecord[];
};

export function withExecutions<
  T extends { type: string; dedupKey: string; scoreInputs: unknown; recommendationDecision: unknown; id: string },
>(row: T, executions: ExecutionRecord[]): OpportunityWithExecutions & T {
  return { ...withOpportunityAnchor(row), executions };
}
