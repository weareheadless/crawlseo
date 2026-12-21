import { decisionExecutable } from "@/lib/opportunities/decision-view";
import {
  loadTargetExistence,
  targetEligibility,
  type TargetExistenceContext,
} from "@/lib/opportunities/target-existence";
import {
  MONTHLY_INTERVENTION_DETECTED_BY,
  MONTHLY_INTERVENTION_SCHEMA_VERSION,
} from "@/lib/reports/monthly-intervention-store";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Explicit page key: locale/query preserved, trailing slash and fragment folded. */
function pageKey(value: unknown): string | null {
  const trimmed = text(value);
  if (!trimmed) return null;
  let path = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      path = `${url.pathname}${url.search}`;
    } catch {
      return null;
    }
  }
  const withoutFragment = path.replace(/#.*$/, "");
  const queryIndex = withoutFragment.indexOf("?");
  const pathname = (queryIndex >= 0 ? withoutFragment.slice(0, queryIndex) : withoutFragment).replace(/\/+$/, "") || "/";
  const search = queryIndex >= 0 ? withoutFragment.slice(queryIndex) : "";
  return `${pathname}${search}`;
}

/**
 * Cards a monthly review explicitly assigned to investigation or monitoring.
 *
 * `implement` interventions become executable cards; `investigate` and
 * `monitor` stay review-only, so the source cards they name must not keep
 * presenting an executable action or `decisionReady` through the board or a
 * work brief. Only explicit `card_ids` are linked — no page or title guessing.
 */
export function reviewDecisionBlocks(reviewDocument: unknown): Map<string, "investigate" | "monitor"> {
  const blocks = new Map<string, "investigate" | "monitor">();
  const interventions = record(reviewDocument).interventions;
  if (!Array.isArray(interventions)) return blocks;
  for (const raw of interventions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const disposition =
      typeof entry.disposition === "string"
        ? entry.disposition.trim().toLowerCase()
        : "";
    if (disposition !== "investigate" && disposition !== "monitor") continue;
    const cardIds = Array.isArray(entry.card_ids) ? entry.card_ids : [];
    for (const cardId of cardIds) {
      if (typeof cardId !== "string" || !cardId.trim()) continue;
      const id = cardId.trim();
      if (!blocks.has(id)) blocks.set(id, disposition);
    }
  }
  return blocks;
}

type ReviewInitiativeRow = {
  id?: unknown;
  reviewId?: unknown;
  key?: unknown;
  review?: { id?: unknown; cutoff?: Date | string; review?: unknown } | null;
};

type ReviewRowReader = {
  findFirst?: (args: unknown) => Promise<{ id?: unknown; review?: unknown } | null>;
  findMany?: (args: unknown) => Promise<ReviewInitiativeRow[]>;
};

export type ReviewInterventionPlan = {
  initiativeKey: string;
  targetPage: string;
  type: string | null;
  disposition: "implement" | "investigate" | "monitor";
  cardIds: string[];
};

export type ReviewDecisionContext = {
  /** A valid stored review exists for this project/site. */
  hasReview: boolean;
  /** Id of the latest valid review, when the reader selected it. */
  reviewId: string | null;
  /** The latest valid review carries structured page-level interventions. */
  hasInterventions: boolean;
  /** Explicit intervention plans from the latest valid review. */
  interventions: ReviewInterventionPlan[];
  /** Cards the latest review assigned to investigate or monitor. */
  blocks: Map<string, "investigate" | "monitor">;
  /** Explicit supporting cards named by any intervention (evidence only). */
  supportingCardIds: Set<string>;
  /** Latest completed crawl target proof for structured page-creation decisions. */
  targetExistence?: TargetExistenceContext;
};

function interventionEntries(reviewDocument: unknown): Array<Record<string, unknown>> {
  const interventions = record(reviewDocument).interventions;
  if (!Array.isArray(interventions)) return [];
  return interventions.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
  );
}

/**
 * Whether a review stores validated page-level interventions. This checks only
 * the explicit field: old reviews omit it, and an empty array means no
 * intervention was recorded rather than a guessed plan from the prose.
 */
export function reviewHasInterventions(reviewDocument: unknown): boolean {
  return interventionEntries(reviewDocument).length > 0;
}

function interventionPlans(reviewDocument: unknown): ReviewInterventionPlan[] {
  const plans: ReviewInterventionPlan[] = [];
  for (const entry of interventionEntries(reviewDocument)) {
    const initiativeKey = text(entry.initiative_key);
    const targetPage = text(entry.target_page);
    const disposition = text(entry.disposition).toLowerCase();
    if (!initiativeKey || !targetPage.startsWith("/")) continue;
    if (disposition !== "implement" && disposition !== "investigate" && disposition !== "monitor") continue;
    plans.push({
      initiativeKey,
      targetPage,
      type: text(entry.type) || null,
      disposition,
      cardIds: Array.isArray(entry.card_ids)
        ? entry.card_ids.flatMap((cardId) => (typeof cardId === "string" && cardId.trim() ? [cardId.trim()] : []))
        : [],
    });
  }
  return plans;
}

function contextFromReview(reviewDocument: unknown, reviewId: string | null): ReviewDecisionContext {
  const entries = interventionEntries(reviewDocument);
  const supportingCardIds = new Set<string>();
  for (const entry of entries) {
    for (const cardId of Array.isArray(entry.card_ids) ? entry.card_ids : []) {
      if (typeof cardId === "string" && cardId.trim()) supportingCardIds.add(cardId.trim());
    }
  }
  return {
    hasReview: true,
    reviewId,
    hasInterventions: entries.length > 0,
    interventions: interventionPlans(reviewDocument),
    blocks: reviewDecisionBlocks(reviewDocument),
    supportingCardIds,
  };
}

const EMPTY_REVIEW_CONTEXT: ReviewDecisionContext = {
  hasReview: false,
  reviewId: null,
  hasInterventions: false,
  interventions: [],
  blocks: new Map(),
  supportingCardIds: new Set(),
};

/**
 * Read the latest valid review's decision context for one project/site.
 *
 * Kept optional so callers/tests without the relation simply get an empty
 * context. When the site is not supplied, the review is scoped by project.
 */
async function readReviewDocumentContext(
  db: unknown,
  input: { projectId: string; siteId?: string },
): Promise<ReviewDecisionContext> {
  if (!input.projectId) return EMPTY_REVIEW_CONTEXT;
  const root = db as {
    monthlySiteReview?: ReviewRowReader;
    monthlyInitiative?: ReviewRowReader;
  };
  const scope = {
    projectId: input.projectId,
    ...(input.siteId ? { siteId: input.siteId } : {}),
  };

  const reviewReader = root.monthlySiteReview?.findFirst;
  if (typeof reviewReader === "function") {
    const row = await reviewReader.call(root.monthlySiteReview, {
      where: { ...scope, status: "valid" },
      orderBy: { cutoff: "desc" },
      select: { id: true, review: true },
    });
    if (row) {
      return contextFromReview(row.review, typeof row.id === "string" && row.id.trim() ? row.id.trim() : null);
    }
  }

  // Existing route fixtures and older callers may only carry the initiative
  // relation. Mirror `readReviewCardOrder`: latest valid review by cutoff.
  const initiativeReader = root.monthlyInitiative?.findMany;
  if (typeof initiativeReader !== "function") return EMPTY_REVIEW_CONTEXT;
  const rows = await initiativeReader.call(root.monthlyInitiative, {
    where: {
      review: { ...scope, status: "valid" },
    },
    select: { reviewId: true, review: { select: { id: true, cutoff: true, review: true } } },
  });
  if (!Array.isArray(rows) || rows.length === 0) return EMPTY_REVIEW_CONTEXT;
  let latest: { cutoff: number; review: unknown; reviewId: string | null } | null = null;
  for (const row of rows) {
    const cutoff = row.review?.cutoff instanceof Date
      ? row.review.cutoff.getTime()
      : Date.parse(typeof row.review?.cutoff === "string" ? row.review.cutoff : "");
    if (!Number.isFinite(cutoff)) continue;
    if (!latest || cutoff > latest.cutoff) {
      const reviewId =
        text(row.review?.id) || text(row.reviewId) || null;
      latest = { cutoff, review: row.review?.review, reviewId };
    }
  }
  return latest
    ? contextFromReview(latest.review, latest.reviewId)
    : { ...EMPTY_REVIEW_CONTEXT, hasReview: true };
}

export async function readReviewDecisionContext(
  db: unknown,
  input: { projectId: string; siteId?: string; siteDomain?: string | null },
): Promise<ReviewDecisionContext> {
  const context = await readReviewDocumentContext(db, input);
  if (!input.projectId) return context;
  const targetExistence = await loadTargetExistence(db, {
    projectId: input.projectId,
    siteId: input.siteId ?? null,
    siteDomain: input.siteDomain ?? null,
  });
  return { ...context, targetExistence };
}

/**
 * Read the latest valid review's investigate/monitor card blocks for one site.
 * Kept optional so callers/tests without the relation simply get an empty map.
 */
export async function readReviewDecisionBlocks(
  db: unknown,
  input: { projectId: string; siteId: string },
): Promise<Map<string, "investigate" | "monitor">> {
  if (!input.siteId) return new Map();
  return (await readReviewDecisionContext(db, input)).blocks;
}

export function isMonthlyInterventionDecision(recommendationDecision: unknown): boolean {
  const decision = record(recommendationDecision);
  return (
    decision.source === MONTHLY_INTERVENTION_DETECTED_BY ||
    decision.schemaVersion === MONTHLY_INTERVENTION_SCHEMA_VERSION
  );
}

function monthlyDecisionTargetKey(decision: Record<string, unknown>): string | null {
  const direct = pageKey(record(decision.target).url);
  if (direct) return direct;
  if (Array.isArray(decision.targets)) {
    for (const raw of decision.targets) {
      const key = pageKey(record(raw).pageUrl);
      if (key) return key;
    }
  }
  return null;
}

function matchesCurrentImplementIntervention(context: ReviewDecisionContext, decision: Record<string, unknown>): boolean {
  if (!context.reviewId) return false;
  if (text(decision.reviewId) !== context.reviewId) return false;
  if (text(decision.disposition).toLowerCase() !== "implement") return false;
  const initiativeKey = text(decision.initiativeKey);
  if (!initiativeKey) return false;
  const targetKey = monthlyDecisionTargetKey(decision);
  if (!targetKey) return false;
  const type = text(decision.type);
  return context.interventions.some(
    (intervention) =>
      intervention.disposition === "implement" &&
      intervention.initiativeKey === initiativeKey &&
      pageKey(intervention.targetPage) === targetKey &&
      (!intervention.type || !type || intervention.type === type),
  );
}

export type ReviewCardInput = {
  id: string;
  status: string;
  initiativeId?: string | null;
  detectedBy?: string | null;
  recommendationDecision?: unknown;
  scoreInputs?: unknown;
};

export type ReviewCardSelection = {
  /** Explicit investigate/monitor card block from the latest review. */
  reviewBlocked: boolean;
  /** The stored decision and current review authorise executable work on this surface. */
  executable: boolean;
  /** True only for the current review's materialised implement card attached to its initiative. */
  groupedAction: boolean;
  excludedReason:
    | "review_blocked"
    | "raw_attached_signal"
    | "superseded_monthly_decision"
    | "decision_not_executable"
    | "target_exists"
    | "target_unverified"
    | null;
};

/**
 * One selector for every card surface: the overview, both card lists and the
 * direct brief. It combines the stored decision contract with the latest review:
 *
 * - explicit investigate/monitor blocks apply to every status;
 * - in a structured review, detected attached raw signals and superseded
 *   monthly decisions are not executable;
 * - a detected card is a grouped action only when it is an explicit current
 *   materialised `implement` decision matching the review, initiative and page;
 * - accepted/in-progress work is preserved unless explicitly blocked;
 * - ready unattached detected work stays independent.
 *
 * Nothing is inferred from titles or prose.
 */
export function selectReviewCard(context: ReviewDecisionContext, row: ReviewCardInput): ReviewCardSelection {
  const reviewBlocked = context.blocks.has(row.id);
  if (reviewBlocked) {
    return { reviewBlocked: true, executable: false, groupedAction: false, excludedReason: "review_blocked" };
  }
  const decisionAllowed = decisionExecutable(row.recommendationDecision, row.scoreInputs);
  const decision = record(row.recommendationDecision);
  const monthlyMarker =
    row.detectedBy === MONTHLY_INTERVENTION_DETECTED_BY || isMonthlyInterventionDecision(row.recommendationDecision);
  const attached = Boolean(text(row.initiativeId));
  const matchesCurrent = monthlyMarker && matchesCurrentImplementIntervention(context, decision);
  if (context.hasInterventions && row.status === "detected") {
    if (monthlyMarker && !matchesCurrent) {
      return {
        reviewBlocked: false,
        executable: false,
        groupedAction: false,
        excludedReason: "superseded_monthly_decision",
      };
    }
    if (attached && !matchesCurrent) {
      return {
        reviewBlocked: false,
        executable: false,
        groupedAction: false,
        excludedReason: "raw_attached_signal",
      };
    }
  }
  if (!decisionAllowed) {
    return {
      reviewBlocked: false,
      executable: false,
      groupedAction: false,
      excludedReason: "decision_not_executable",
    };
  }
  const target = targetEligibility(row, context.targetExistence);
  if (!target.eligible) {
    return {
      reviewBlocked: false,
      executable: false,
      groupedAction: false,
      excludedReason: target.reason === "target_exists" ? "target_exists" : "target_unverified",
    };
  }
  const executable = true;
  const groupedAction = matchesCurrent && attached && executable;
  return {
    reviewBlocked: false,
    executable,
    groupedAction,
    excludedReason: null,
  };
}

/**
 * Whether a customer can act on a row today.
 *
 * This is a contract check, not a judgement: it asks whether the fields a prompt needs are
 * present and whether the stored decision authorises execution. The model decided the
 * action and the measure; code only checks that both exist, that the row has a page to
 * change, and that no explicit marker (an unresolved critique, an investigation or a
 * monitoring disposition) withholds that instruction.
 *
 * Accepted and in-progress rows stay visible/ready as open work: they have already passed
 * the human decision gate, and a complete one can still be acted on or followed up.
 */
export type DecisionReadyRow = {
  status: string;
  pageUrl: string | null;
  newPage: boolean | null;
  action: string | null;
  successMeasure: string | null;
  /** The stored decision, when the caller has it. Direct markers work too. */
  recommendationDecision?: unknown;
  scoreInputs?: unknown;
  /** True when the latest valid review assigned this card to investigate/monitor. */
  reviewBlocked?: boolean;
  /** Latest completed crawl target proof, when the caller has it. */
  targetExistence?: TargetExistenceContext | null;
  critique?: unknown;
  readiness?: unknown;
  intervention?: unknown;
  investigation?: unknown;
  disposition?: unknown;
};

export function decisionReady(
  row: DecisionReadyRow,
  recommendationDecision?: unknown,
  targetExistence?: TargetExistenceContext | null,
): boolean {
  const actionable = row.status === "detected" || row.status === "accepted" || row.status === "in_progress";
  if (!actionable) return false;
  if (row.reviewBlocked) return false;
  if (!decisionExecutable(row.recommendationDecision, row.scoreInputs) || !decisionExecutable(row)) return false;
  if (recommendationDecision !== undefined && !decisionExecutable(recommendationDecision, row.scoreInputs)) return false;
  const storedDecision = row.recommendationDecision ?? recommendationDecision;
  if (!targetEligibility({ status: row.status, recommendationDecision: storedDecision }, targetExistence ?? row.targetExistence).eligible) {
    return false;
  }
  const hasPage = Boolean(row.pageUrl) || row.newPage === true;
  return hasPage && Boolean(row.action?.trim()) && Boolean(row.successMeasure?.trim());
}
