import type { PrismaClient } from "@prisma/client";

import { opportunityAnchor } from "@/lib/connectors/opportunity-anchor";
import { normalizeQuery } from "@/lib/funnel/cluster-resolver";
import { cleanQuery, isFunnelLabeledQuery } from "@/lib/funnel/query-hygiene";
import { parseOpportunityProposal } from "@/lib/funnel/proposal";
import { storyJobSlug } from "@/lib/brandscript/story";
import { storyMapPathKey, type Job } from "@/lib/research/job-map";
import { planKeyForUrl } from "@/lib/plan/identity";
import type { PlanContext } from "@/lib/plan/context";
import type {
  PlanCardFlag,
  PlanCardPlacement,
  PlanCardState,
  PlanCardView,
} from "@/lib/plan/types";

/**
 * Open Opportunity cards, placed and checked against the current plan (SPEC §3/§5).
 *
 * Code owns only facts and arithmetic here: each card's target page and action
 * kind come from the fields its producer stored, never from its title or
 * summary. A target page's attribution names the job that owns it; a card with
 * no single target page takes the job its decision or query verdict names. A
 * card whose target page serves no segment (off_story, utility, excluded or
 * unjudged) is outside the plan. Duplicates on the same job, target page and
 * action kind collapse; technical cards with the same action kind and an
 * overlapping cited crawl defect type collapse even when their exemplar pages
 * differ, because they are one sitewide fix. A technical or business-fact card
 * whose cited evidence is absent from the latest crawl is flagged `no longer
 * reproduced`; a date-bound card past its date is flagged `expired`. Neither
 * flag changes the stored Opportunity status, and code never accepts or
 * dismisses a card. A card whose query carries an old funnel-stage label is
 * stale query-hygiene residue and is dropped from the plan for read only.
 */

export const PLAN_CARD_OPEN_STATUSES = ["detected", "accepted", "in_progress"] as const;
const OPEN_STATUS_SET = new Set<string>(PLAN_CARD_OPEN_STATUSES);

export type PlanCardRow = {
  id: string;
  title: string;
  summary?: string | null;
  type: string;
  status: string;
  dedupKey: string;
  scoreInputs: unknown;
  recommendationDecision: unknown;
  dimension?: string | null;
  firstDetectedAt?: Date | string | null;
};

export type PlanCardEvidenceRow = {
  id: string;
  kind: string;
  dimensions: unknown;
};

export type PlanCardAssessmentInput = {
  ctx: PlanContext;
  cards: readonly PlanCardRow[];
  now?: Date;
  evidenceById?: ReadonlyMap<string, PlanCardEvidenceRow>;
  /** Latest crawl CrawlIssue types by plan page key. */
  issuesByPlanKey?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Latest crawl AuditPage contentText by plan page key. */
  pageContentByPlanKey?: ReadonlyMap<string, string>;
  /** Latest crawl indexability by plan page key; defaults to ctx.crawledPages. */
  pageIndexableByPlanKey?: ReadonlyMap<string, boolean>;
};

export type PlanCardsDb = Partial<
  Pick<PrismaClient, "opportunity" | "evidenceRecord" | "crawlIssue" | "auditPage">
>;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function decisionOf(row: PlanCardRow): Record<string, unknown> {
  return asRecord(row.recommendationDecision);
}

function worthOf(row: PlanCardRow): Record<string, unknown> {
  return asRecord(asRecord(row.scoreInputs).worth);
}

/** One target page path from the structured fields a producer stored, never from prose. */
function targetOf(
  ctx: PlanContext,
  row: PlanCardRow
): { targetUrl: string | null; targetPath: string | null; targetDeclared: boolean } {
  const decision = decisionOf(row);
  const proposal = parseOpportunityProposal(row.recommendationDecision);
  const rawTarget = recordTargetUrl(decision.target) ?? proposal?.target.url ?? null;
  if (rawTarget) {
    const path = planKeyForUrl(ctx, rawTarget) || null;
    return { targetUrl: rawTarget, targetPath: path, targetDeclared: true };
  }

  // A card with no target names its target page in one of the other stored
  // contracts: the canonical assessment's existing target, or a single scored
  // target page. Several scored target pages are a query-level investigation,
  // not one page, so they do not pick a first page as the card's target.
  const canonicalTargets = Array.isArray(decision.targets) ? decision.targets.map(asRecord) : [];
  const canonicalExisting = canonicalTargets.find(
    (entry) => entry.role !== "new_asset" && text(entry.pageUrl)
  ) ?? canonicalTargets.find((entry) => text(entry.pageUrl));
  const canonicalUrl = text(canonicalExisting?.pageUrl);
  if (canonicalUrl) {
    return { targetUrl: canonicalUrl, targetPath: planKeyForUrl(ctx, canonicalUrl) || null, targetDeclared: true };
  }

  const worth = worthOf(row);
  const targetPages = strings(worth.targetPages);
  const pageTargets = targetPages
    .map((value) => ({ value, path: planKeyForUrl(ctx, value) || null }))
    .filter((entry) => entry.path);
  const uniquePageKeys = [...new Map(pageTargets.map((entry) => [entry.path, entry])).values()];
  if (uniquePageKeys.length === 1 && uniquePageKeys[0]) {
    return {
      targetUrl: targetPages[0] ?? uniquePageKeys[0].value,
      targetPath: uniquePageKeys[0].path,
      targetDeclared: true,
    };
  }

  const dedup = opportunityAnchor({ ...row, scoreInputs: {}, recommendationDecision: null });
  if (dedup.pageUrl) {
    return {
      targetUrl: dedup.pageUrl,
      targetPath: planKeyForUrl(ctx, dedup.pageUrl) || null,
      targetDeclared: true,
    };
  }

  return { targetUrl: null, targetPath: null, targetDeclared: false };
}

function recordTargetUrl(value: unknown): string | null {
  return text(asRecord(value).url);
}

function declaredQueries(row: PlanCardRow): string[] {
  const decision = decisionOf(row);
  const worth = worthOf(row);
  const fromDedup = opportunityAnchor({
    ...row,
    scoreInputs: {},
    recommendationDecision: null,
  }).queries;
  return [
    ...strings(decision.queries),
    ...strings(worth.queries),
    ...fromDedup,
  ];
}

function normalizedQueries(row: PlanCardRow): {
  queries: string[];
  labeled: boolean;
} {
  const raw = declaredQueries(row);
  let labeled = false;
  const queries: string[] = [];
  for (const value of raw) {
    if (isFunnelLabeledQuery(value)) {
      labeled = true;
      continue;
    }
    const cleaned = cleanQuery(value);
    if (!cleaned) {
      labeled = true;
      continue;
    }
    const key = normalizeQuery(cleaned);
    if (key) queries.push(key);
  }
  return { queries: [...new Set(queries)], labeled };
}

function normalizeToken(value: string | null): string {
  return (value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** The ladder step a card's evidence belongs to (SPEC §5 type -> step table). */
export function cardStepFor(
  row: Pick<PlanCardRow, "type"> & { actionKind: string }
): "findable" | "exists" | "right_audience" | "leads_to_offer" | "ranks" | null {
  switch (row.type) {
    case "O7_technical_defect":
    case "O8_structured_data_gap":
    case "O12_page_experience":
      return "findable";
    case "O10_cannibalization":
      return "exists";
    case "O6_business_fact_mismatch":
    case "O13_user_pain_point":
    case "O14_offer_positioning_gap":
      return "right_audience";
    case "O1_winnable_rank":
    case "O2_striking_distance":
    case "O3_content_gap":
      return row.actionKind === "merge" || row.actionKind === "consolidate" ? "exists" : "ranks";
    case "O11_freshness_decay":
    case "O4_aeo_citation_gap":
    case "O5_aeo_presence_gap":
    case "O9_backlink_gap":
      return "ranks";
    default:
      break;
  }
  if (row.actionKind === "technical") return "findable";
  if (row.actionKind === "create_asset" || row.actionKind === "merge" || row.actionKind === "consolidate") return "exists";
  if (row.actionKind === "investigate") return "right_audience";
  if (row.actionKind === "update") return "ranks";
  return null;
}

/** The owner's missing fact, when a card is a question only the owner can answer. */
function questionOf(row: PlanCardRow, actionKind: string): string | null {
  const decision = decisionOf(row);
  const investigation = asRecord(decision.investigation);
  const missing = [
    ...(Array.isArray(decision.missingFacts) ? decision.missingFacts : []),
    ...(Array.isArray(decision.missing_facts) ? decision.missing_facts : []),
  ]
    .map((entry) => text(entry))
    .filter((entry): entry is string => Boolean(entry));
  const question =
    missing[0] ??
    text(investigation.question) ??
    text(asRecord(decision.question).text) ??
    text(asRecord(decision.targetCheck).question) ??
    (actionKind === "investigate" || row.type === "O6_business_fact_mismatch" ? text(row.summary) ?? text(row.title) : null);
  if (!question) return null;
  if (actionKind === "investigate" || row.type === "O6_business_fact_mismatch" || missing.length > 0) return question;
  return null;
}

/**
 * The action a card asks for, from its decision's kind or scored intervention,
 * then the detector's own type when a legacy card predates the decision contract.
 * Update-like findings on an existing page share one kind so rank, content and
 * fact updates on the same target collapse into one work item.
 */
export function cardActionKind(row: PlanCardRow): string {
  const decision = decisionOf(row);
  const worth = worthOf(row);
  const kind = normalizeToken(text(decision.kind));
  if (kind) {
    if (kind === "update" || kind === "update_page" || kind === "edit") return "update";
    if (kind === "technical" || kind === "fix" || kind === "technical_fix") return "technical";
    if (kind === "article" || kind === "create_asset" || kind === "new_asset") return "create_asset";
    if (kind === "business" || kind === "investigate" || kind === "investigation") return "investigate";
    if (kind === "cluster_hub") return "create_asset";
    return kind;
  }
  const intervention = normalizeToken(text(worth.intervention) ?? text(decision.intervention));
  if (intervention) {
    if (intervention === "update_page" || intervention === "update" || intervention === "edit") return "update";
    if (intervention === "create_asset" || intervention === "create_page" || intervention === "new_asset") return "create_asset";
    if (intervention === "investigate" || intervention === "investigation") return "investigate";
    if (intervention === "improve_journey" || intervention === "technical_fix") return "technical";
  }
  const type = row.type;
  if (type === "O7_technical_defect") return "technical";
  if (type === "O10_cannibalization") return "investigate";
  if (type === "O11_freshness_decay") return "create_asset";
  if (
    type === "O1_winnable_rank" ||
    type === "O2_striking_distance" ||
    type === "O3_content_gap" ||
    type === "O6_business_fact_mismatch"
  ) {
    return "update";
  }
  if (row.dimension === "technical") return "technical";
  if (row.dimension === "content") return "update";
  return type.toLowerCase();
}

function hasSegment(ctx: PlanContext, job: Job): boolean {
  return job.segments.some((segment) => ctx.segmentOrder.has(segment));
}

function segmentOf(ctx: PlanContext, job: Job): string | null {
  let best: { key: string; index: number } | null = null;
  for (const segment of job.segments) {
    const index = ctx.segmentOrder.get(segment);
    if (index === undefined) continue;
    if (!best || index < best.index) best = { key: segment, index };
  }
  return best?.key ?? null;
}

function queryVerdictJob(ctx: PlanContext, queries: readonly string[]): string | null {
  for (const query of queries) {
    const key = normalizeQuery(cleanQuery(query));
    if (!key) continue;
    const verdict = ctx.jobMap.verdicts.find(
      (entry) =>
        normalizeQuery(cleanQuery(entry.query)) === key &&
        entry.job !== null &&
        (entry.verdict === "demand" || entry.verdict === "context")
    );
    if (verdict?.job) return verdict.job;
  }
  return null;
}

type PlacementResult = {
  placement: PlanCardPlacement;
  jobSlug: string | null;
  segment: string | null;
  reasons: string[];
};

function placementFor(
  ctx: PlanContext,
  row: PlanCardRow,
  target: ReturnType<typeof targetOf>,
  queries: readonly string[],
  pageIndexableByPlanKey: ReadonlyMap<string, boolean>
): PlacementResult {
  const jobBySlug = new Map(ctx.jobMap.jobs.map((job) => [job.slug, job]));
  const placeOnJob = (slug: string | null, reason: string): PlacementResult | null => {
    const job = slug ? jobBySlug.get(slug) : null;
    if (!job) return null;
    if (!hasSegment(ctx, job)) {
      return {
        placement: "outside",
        jobSlug: null,
        segment: null,
        reasons: [`job ${job.slug} serves no story segment`],
      };
    }
    return {
      placement: "job",
      jobSlug: job.slug,
      segment: segmentOf(ctx, job),
      reasons: [reason],
    };
  };

  if (target.targetPath) {
    const record = ctx.attributionByPageIdentity.get(target.targetPath);
    if (record) {
      if (record.status === "off_story" || record.status === "utility" || record.status === "excluded") {
        return {
          placement: "outside",
          jobSlug: null,
          segment: null,
          reasons: [
            record.status === "off_story"
              ? `target page is off story${record.reason ? `: ${record.reason}` : ""}`
              : `target page is ${record.status}`,
          ],
        };
      }
      if (record.status === "unjudged" || record.segments.length === 0) {
        return {
          placement: "outside",
          jobSlug: null,
          segment: null,
          reasons: ["target page serves no story segment"],
        };
      }
      const placed = placeOnJob(record.job, `target page is owned by job ${record.job ?? "(none)"}`);
      if (placed) return placed;
      return {
        placement: "outside",
        jobSlug: null,
        segment: null,
        reasons: ["target page has no job serving a story segment"],
      };
    }

    const crawled = ctx.crawledPages?.get(target.targetPath);
    if (crawled) {
      return {
        placement: "outside",
        jobSlug: null,
        segment: null,
        reasons: [crawled.indexable ? "target page has no story attribution" : "target page is not indexable in the latest crawl"],
      };
    }
    if (pageIndexableByPlanKey.get(target.targetPath) === false) {
      return {
        placement: "outside",
        jobSlug: null,
        segment: null,
        reasons: ["target page is not indexable in the latest crawl"],
      };
    }
    // A target page absent from the crawl can be a proposed new asset or a stale
    // URL: take the job the card itself names (topicSlug, then query verdict).
  }

  const decisionSlug = storyJobSlug(row.recommendationDecision);
  const decisionPlaced = decisionSlug ? placeOnJob(decisionSlug, `card names job ${decisionSlug}`) : null;
  if (decisionPlaced) return decisionPlaced;

  const querySlug = queryVerdictJob(ctx, queries);
  const queryPlaced = querySlug ? placeOnJob(querySlug, `query verdict names job ${querySlug}`) : null;
  if (queryPlaced) return queryPlaced;

  return {
    placement: "outside",
    jobSlug: null,
    segment: null,
    reasons: [
      target.targetDeclared
        ? target.targetPath
          ? "target page is not in the plan and the card names no job serving a segment"
          : "card target has no resolvable page and the card names no job serving a segment"
        : "card names no target page and no job serving a segment",
    ],
  };
}

function evidenceRefs(row: PlanCardRow): string[] {
  const decision = decisionOf(row);
  const proposal = parseOpportunityProposal(row.recommendationDecision);
  return [...new Set([...strings(decision.evidenceRefs), ...(proposal?.evidenceRefs ?? [])])];
}

function evidenceIssueTypes(
  row: PlanCardRow,
  evidenceById: ReadonlyMap<string, PlanCardEvidenceRow>
): string[] {
  const types: string[] = [];
  for (const id of evidenceRefs(row)) {
    const evidence = evidenceById.get(id);
    if (!evidence || evidence.kind !== "onpage_crawl") continue;
    const issueType = text(asRecord(evidence.dimensions).issueType);
    if (issueType) types.push(issueType);
  }
  return [...new Set(types)];
}

function isTechnicalCard(row: PlanCardRow, actionKind: string): boolean {
  return actionKind === "technical" || row.type === "O7_technical_defect";
}

function isFactCard(row: PlanCardRow): boolean {
  const decision = decisionOf(row);
  const decisionType = text(decision.type);
  if (row.type === "O6_business_fact_mismatch" || decisionType === "O6_business_fact_mismatch") return true;
  return Boolean(asRecord(decision.targetCheck).quote && text(asRecord(decision.targetCheck).quote));
}

function normalizeCopy(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function technicalStillReproduced(input: {
  row: PlanCardRow;
  ctx: PlanContext;
  evidenceById: ReadonlyMap<string, PlanCardEvidenceRow>;
  issuesByPlanKey: ReadonlyMap<string, ReadonlySet<string>>;
  pageIndexableByPlanKey: ReadonlyMap<string, boolean>;
  target: ReturnType<typeof targetOf>;
}): { checked: boolean; reproduced: boolean; missing: string[] } {
  const refs = evidenceRefs(input.row)
    .map((id) => input.evidenceById.get(id))
    .filter((evidence): evidence is PlanCardEvidenceRow => Boolean(evidence && evidence.kind === "onpage_crawl"));
  if (refs.length === 0) return { checked: false, reproduced: true, missing: [] };
  const missing: string[] = [];
  let reproduced = false;
  for (const evidence of refs) {
    const dims = asRecord(evidence.dimensions);
    const issueType = text(dims.issueType);
    if (!issueType) continue;
    const url = text(dims.url) ?? input.target.targetUrl;
    const key = url ? planKeyForUrl(input.ctx, url) : input.target.targetPath;
    const indexable = key ? input.pageIndexableByPlanKey.get(key) === true : false;
    const present = key ? Boolean(input.issuesByPlanKey.get(key)?.has(issueType)) : false;
    if (key && indexable && present) reproduced = true;
    else missing.push(`${issueType}${key ? ` at ${key}` : ""}${key && !indexable ? " (target not indexable)" : ""}`);
  }
  return { checked: missing.length > 0, reproduced, missing };
}

function factStillReproduced(input: {
  row: PlanCardRow;
  ctx: PlanContext;
  pageIndexableByPlanKey: ReadonlyMap<string, boolean>;
  pageContentByPlanKey: ReadonlyMap<string, string>;
  target: ReturnType<typeof targetOf>;
}): { checked: boolean; reproduced: boolean; missing: string[] } {
  const decision = decisionOf(input.row);
  const check = asRecord(decision.targetCheck);
  const quote = text(check.quote);
  if (!quote) return { checked: false, reproduced: true, missing: [] };
  const ownerRaw = text(check.owner) ?? input.target.targetUrl;
  const key = ownerRaw ? planKeyForUrl(input.ctx, ownerRaw) : input.target.targetPath;
  const indexable = key ? input.pageIndexableByPlanKey.get(key) === true : false;
  const content = key ? input.pageContentByPlanKey.get(key) : undefined;
  const present = Boolean(
    key && indexable && content !== undefined && normalizeCopy(content).includes(normalizeCopy(quote))
  );
  if (present) return { checked: true, reproduced: true, missing: [] };
  const reason = !key
    ? "fact target has no page identity"
    : !indexable
      ? `fact target ${key} is not indexable in the latest crawl`
      : content === undefined
        ? `fact target ${key} is absent from the latest crawl`
        : `quote absent from latest crawl copy at ${key}`;
  return { checked: true, reproduced: false, missing: [reason] };
}

function expiryOf(row: PlanCardRow, now: Date): { expiresAt: string | null; expired: boolean } {
  const decision = decisionOf(row);
  const proposal = parseOpportunityProposal(row.recommendationDecision);
  const expiresAt = text(decision.expiresAt) ?? proposal?.expiresAt ?? null;
  if (!expiresAt) return { expiresAt: null, expired: false };
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(expiresAt);
  const parsed = Date.parse(dateOnly ? `${expiresAt}T23:59:59.999Z` : expiresAt);
  return { expiresAt, expired: Number.isFinite(parsed) && parsed < now.getTime() };
}

function statusPriority(status: string): number {
  if (status === "in_progress") return 0;
  if (status === "accepted") return 1;
  if (status === "detected") return 2;
  return 3;
}

type WorkingCard = {
  row: PlanCardRow;
  targetUrl: string | null;
  targetPath: string | null;
  actionKind: string;
  step: "findable" | "exists" | "right_audience" | "leads_to_offer" | "ranks" | null;
  question: string | null;
  issueTypes: string[];
  placement: PlanCardPlacement;
  jobSlug: string | null;
  segment: string | null;
  reasons: string[];
  flags: PlanCardFlag[];
  expiresAt: string | null;
  mergedCardIds: string[];
  duplicateOf: string | null;
};

function compareCandidates(left: WorkingCard, right: WorkingCard): number {
  const status = statusPriority(left.row.status) - statusPriority(right.row.status);
  if (status !== 0) return status;
  const leftTime = left.row.firstDetectedAt ? Date.parse(String(left.row.firstDetectedAt)) : Number.NaN;
  const rightTime = right.row.firstDetectedAt ? Date.parse(String(right.row.firstDetectedAt)) : Number.NaN;
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return leftTime - rightTime;
  if (Number.isFinite(leftTime) !== Number.isFinite(rightTime)) return Number.isFinite(leftTime) ? -1 : 1;
  return left.row.id.localeCompare(right.row.id);
}

/**
 * Assess every open card. Pure: callers supply the stored rows and latest-crawl
 * facts; nothing is written and the stored status is echoed unchanged.
 */
export function assessPlanCards(input: PlanCardAssessmentInput): PlanCardView[] {
  const ctx = input.ctx;
  const now = input.now ?? new Date();
  const evidenceById = input.evidenceById ?? new Map<string, PlanCardEvidenceRow>();
  const issuesByPlanKey = input.issuesByPlanKey ?? new Map<string, ReadonlySet<string>>();
  const pageContentByPlanKey = input.pageContentByPlanKey ?? new Map<string, string>();
  const pageIndexableByPlanKey = new Map<string, boolean>();
  if (input.pageIndexableByPlanKey) {
    for (const [key, value] of input.pageIndexableByPlanKey) pageIndexableByPlanKey.set(key, value);
  } else {
    for (const [key, value] of ctx.crawledPages ?? []) pageIndexableByPlanKey.set(key, value.indexable);
  }
  const working: WorkingCard[] = [];
  for (const row of input.cards) {
    if (!OPEN_STATUS_SET.has(row.status)) continue;
    const target = targetOf(ctx, row);
    const { queries, labeled } = normalizedQueries(row);
    const actionKind = cardActionKind(row);
    const issueTypes = evidenceIssueTypes(row, evidenceById);

    if (labeled) {
      working.push({
        row,
        targetUrl: target.targetUrl,
        targetPath: target.targetPath,
        actionKind,
        step: cardStepFor({ type: row.type, actionKind }),
        question: questionOf(row, actionKind),
        issueTypes,
        placement: "dropped",
        jobSlug: null,
        segment: null,
        reasons: ["query hygiene: funnel-stage label in the card's query identity"],
        flags: [],
        expiresAt: expiryOf(row, now).expiresAt,
        mergedCardIds: [],
        duplicateOf: null,
      });
      continue;
    }

    const placed = placementFor(ctx, row, target, queries, pageIndexableByPlanKey);
    const flags: PlanCardFlag[] = [];
    const reasons = [...placed.reasons];
    if (isTechnicalCard(row, actionKind)) {
      const check = technicalStillReproduced({
        row,
        ctx,
        evidenceById,
        issuesByPlanKey,
        pageIndexableByPlanKey,
        target,
      });
      if (check.checked && !check.reproduced) {
        flags.push("no longer reproduced");
        reasons.push(`latest crawl no longer reproduces: ${check.missing.join("; ")}`);
      }
    } else if (isFactCard(row)) {
      const check = factStillReproduced({
        row,
        ctx,
        pageIndexableByPlanKey,
        pageContentByPlanKey,
        target,
      });
      if (check.checked && !check.reproduced) {
        flags.push("no longer reproduced");
        reasons.push(`latest crawl no longer reproduces: ${check.missing.join("; ")}`);
      }
    }
    const expiry = expiryOf(row, now);
    if (expiry.expired) {
      flags.push("expired");
      reasons.push(`expired after ${expiry.expiresAt}`);
    }
    working.push({
      row,
      targetUrl: target.targetUrl,
      targetPath: target.targetPath,
      actionKind,
      step: cardStepFor({ type: row.type, actionKind }),
      question: questionOf(row, actionKind),
      issueTypes,
      placement: placed.placement,
      jobSlug: placed.jobSlug,
      segment: placed.segment,
      reasons,
      flags,
      expiresAt: expiry.expiresAt,
      mergedCardIds: [],
      duplicateOf: null,
    });
  }

  // Duplicate groups: same job (or both outside), same target page and same
  // action kind; technical cards with the same action kind and an overlapping
  // cited defect type are one sitewide fix even when their exemplar pages
  // differ. Cards that do not name a target or job stay unique.
  const active = working.filter((card) => card.placement !== "dropped");
  const groups: WorkingCard[][] = [];
  const groupBaseKey = (card: WorkingCard): string | null => {
    if (card.placement === "outside" && !card.targetPath) return null;
    const scope = card.placement === "job" ? `job:${card.jobSlug ?? ""}` : "outside";
    const target = card.targetPath ? `page:${card.targetPath}` : card.jobSlug ? "no-target" : `card:${card.row.id}`;
    return `${scope}|${target}|${card.actionKind}`;
  };
  for (const card of active) {
    const key = groupBaseKey(card);
    let groupIndex = key ? groups.findIndex((group) => group.some((member) => groupBaseKey(member) === key)) : -1;
    if (groupIndex === -1) {
      // Technical cards merge across base keys when they cite a shared crawl
      // defect type and have the same action kind.
      if (card.actionKind === "technical" && card.issueTypes.length > 0) {
        const issueSet = new Set(card.issueTypes);
        groupIndex = groups.findIndex(
          (group) =>
            group.some(
              (member) =>
                member.actionKind === "technical" &&
                member.issueTypes.some((issue) => issueSet.has(issue))
            )
        );
      }
    }
    if (groupIndex === -1) {
      groups.push([card]);
      groupIndex = groups.length - 1;
    } else {
      groups[groupIndex]!.push(card);
    }
  }

  for (const group of groups) {
    if (group.length < 2) continue;
    const sorted = [...group].sort(compareCandidates);
    const survivor = sorted[0]!;
    survivor.mergedCardIds = sorted.slice(1).map((card) => card.row.id);
    for (const duplicate of sorted.slice(1)) {
      duplicate.duplicateOf = survivor.row.id;
    }
  }

  return working.map((card) => {
    const duplicate = card.duplicateOf !== null;
    const state: PlanCardState =
      card.placement === "dropped"
        ? "dropped"
        : duplicate
          ? "duplicate"
          : card.placement === "job"
            ? "attached"
            : "outside";
    return {
      id: card.row.id,
      title: card.placement === "dropped" ? null : card.row.title,
      summary: card.placement === "dropped" ? null : text(card.row.summary) ?? null,
      type: card.row.type,
      status: card.row.status,
      placement: card.placement,
      state,
      jobSlug: card.jobSlug,
      segment: card.segment,
      targetUrl: card.targetUrl,
      targetPath: card.targetPath,
      actionKind: card.actionKind,
      step: card.step,
      question: card.question,
      duplicateOf: card.duplicateOf,
      mergedCardIds: card.mergedCardIds,
      flags: card.flags,
      expiresAt: card.expiresAt,
      reasons: card.reasons,
    } satisfies PlanCardView;
  });
}

/**
 * Read the open cards and the latest-crawl facts the assessment needs. A db
 * without the optional readers (older tests and fakes) yields no cards.
 */
export async function loadPlanCards(
  db: PlanCardsDb,
  ctx: PlanContext,
  projectId: string,
  now = new Date()
): Promise<PlanCardView[]> {
  if (!db.opportunity?.findMany) return [];
  const rows = (await db.opportunity.findMany({
    where: { projectId, status: { in: [...PLAN_CARD_OPEN_STATUSES] } },
    select: {
      id: true,
      title: true,
      summary: true,
      type: true,
      status: true,
      dedupKey: true,
      scoreInputs: true,
      recommendationDecision: true,
      dimension: true,
      firstDetectedAt: true,
    },
    orderBy: [{ firstDetectedAt: "asc" }, { id: "asc" }],
  })) as PlanCardRow[];
  if (rows.length === 0) return [];

  const evidenceIds = [...new Set(rows.flatMap((row) => evidenceRefs(row)))];
  const evidenceRows = evidenceIds.length && db.evidenceRecord?.findMany
    ? (await db.evidenceRecord.findMany({
        where: { id: { in: evidenceIds } },
        select: { id: true, kind: true, dimensions: true },
      })) as PlanCardEvidenceRow[]
    : [];
  const evidenceById = new Map(evidenceRows.map((row) => [row.id, row]));

  const issueRows = db.crawlIssue?.findMany
    ? await db.crawlIssue.findMany({
        where: { crawlId: ctx.crawl.id },
        select: { url: true, type: true },
      })
    : [];
  const issuesByPlanKey = new Map<string, Set<string>>();
  for (const issue of issueRows) {
    const key = planKeyForUrl(ctx, issue.url);
    if (!key) continue;
    const bucket = issuesByPlanKey.get(key) ?? new Set<string>();
    bucket.add(issue.type);
    issuesByPlanKey.set(key, bucket);
  }

  const factCards = rows.filter(isFactCard);
  const pageContentByPlanKey = new Map<string, string>();
  if (factCards.length > 0 && db.auditPage?.findMany) {
    const pages = await db.auditPage.findMany({
      where: { crawlId: ctx.crawl.id },
      select: { url: true, contentText: true },
    });
    const picked = new Map<string, { content: string; source: boolean }>();
    for (const page of pages) {
      const key = planKeyForUrl(ctx, page.url);
      if (!key || page.contentText === null || page.contentText === undefined) continue;
      const raw = storyMapPathKey(page.url);
      const source = raw === key;
      const existing = picked.get(key);
      if (!existing || (source && !existing.source)) {
        picked.set(key, { content: page.contentText, source });
      }
    }
    for (const [key, entry] of picked) pageContentByPlanKey.set(key, entry.content);
  }

  return assessPlanCards({
    ctx,
    cards: rows,
    now,
    evidenceById,
    issuesByPlanKey,
    pageContentByPlanKey,
  });
}
