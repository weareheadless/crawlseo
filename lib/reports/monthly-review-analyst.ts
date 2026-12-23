/**
 * The monthly analyst run (docs/SPEC.md §4; today's behaviour in docs/STATE.md).
 *
 * One strong model reads the pack, the site brief and the business knowledge, may
 * spend a fixed number of read-only tool calls, and writes a review with a fixed
 * shape. Code validates the shape and every citation against the pack; a review
 * that fails is stored as failed and never published to the owner.
 *
 * The model decides meaning — what this month was, which posts lost, what the
 * business should do. Code decides arithmetic and transport: how many tool calls
 * were spent, whether a number the review cites exists in the pack with the same
 * value. That split is the whole design; a "quality" heuristic in this file would
 * be the bandaid AGENTS.md warns about.
 */
import { chatJson } from "@/lib/ai/chat";
import type { ChatAttemptRecord, ChatConfig } from "@/lib/ai/chat";
import { analystLlmChainConfigs } from "@/lib/ai/provider-chain";
import { fetchGoogleSerp } from "@/lib/dataforseo/serp";
import { readCompetitorPage } from "@/lib/funnel/competitor-page-gap";
import { pageHostScope, pageIdentity } from "@/lib/opportunities/page-identity";
import { readCitation } from "@/lib/reports/monthly-site-review-pack";
import type { MonthlyReviewPack } from "@/lib/reports/monthly-site-review-pack";
import {
  SB7_ELEMENT_KEYS,
  isSb7Element,
  sb7ElementLabel,
  type Sb7Element,
} from "@/lib/brandscript/story";
import {
  EVIDENCE_CLASSES,
  OPPORTUNITY_DIMENSIONS,
  OPPORTUNITY_TYPES,
  interventionPageKey,
  staleEvidenceFromPack,
  validateMonthlyInterventions,
  type MonthlyIntervention,
} from "@/lib/reports/monthly-interventions";
import {
  WORK_ADVICE_ACTIONS,
  WORK_ADVICE_TARGET_TYPES,
  type WorkAdvice,
  type WorkAdviceAction,
  type WorkAdviceTargetType,
} from "@/lib/reports/monthly-work-advice";

export const ANALYST_MAX_TOOL_CALLS = 40;
export const ANALYST_MAX_PAID_CALLS = 6;
/** Hard stop on model turns: a model that never writes the review must not bill forever. */
export const ANALYST_MAX_TURNS = 24;
/** One repair turn after a failed validation, then the review is stored as failed. */
export const ANALYST_MAX_REPAIRS = 1;
/**
 * The whole first message — brief, cards and pack — in characters. JSON runs
 * about four characters to the token, so 700k is roughly 175k tokens: it leaves
 * room for the answer, the tool results and a provider that counts a little
 * tighter than that. A pack that cannot fit is a pack whose bounds are wrong,
 * and `runMonthlyReview` fails loudly rather than cutting the JSON.
 */
export const ANALYST_PROMPT_CHAR_LIMIT = 700_000;
/** Silence allowed before a streamed call is given up: reading the full pack before the first token takes minutes. */
export const ANALYST_CALL_TIMEOUT_MS = 5 * 60_000;

export type ReviewClaim = { statement: string; cite: string; value: number | string };

export type ReviewInitiative = {
  key: string;
  title: string;
  outcome: string;
  /** Paths on our own site this initiative changes. */
  pages: string[];
  evidence: ReviewClaim[];
  /** Why this one comes before the others. */
  priority: string;
  done_when: string;
  success_measure: string;
  /** ISO date the next review measures it. */
  review_date: string;
  size: "small" | "medium" | "large";
};

export type CardPlacement = {
  card_id: string;
  placement: "attached" | "kept" | "closed";
  initiative_key?: string;
  reason: string;
};

/**
 * One problem found by reading the copy, proved by quoting it.
 *
 * The judgement is the model's: whether the prose is machine-written, whether a
 * year is stale, whether internal wording leaked. The one thing code can check
 * is a fact — that the quoted phrase really is in the stored text of the page it
 * names — and it checks only that. `kind` is the model's own label because a
 * fixed list of problem types would be code classifying meaning (AGENTS.md).
 */
export type QualityFinding = {
  /** Path on our own site, e.g. "/post/the-beach". */
  page: string;
  /** The phrase as stored, character for character. */
  quote: string;
  /** The model's short label for the problem. */
  kind: string;
  note: string;
};

/** One row of the 7-row StoryBrand (SB7) checklist for a discussed money page. */
export type MoneyPageChecklistRow = {
  element: Sb7Element;
  passed: boolean;
  note: string;
};

export type MoneyPageChecklist = {
  page: string;
  /** Count of passed rows; computed from the rows, not judged in prose. */
  score: number;
  rows: MoneyPageChecklistRow[];
};

export type MonthlyReview = {
  diagnosis: {
    happened: string;
    year: string;
    cause: string;
    /** "us", "google", "demand" or a combination the model explains. */
    attribution: string;
    claims: ReviewClaim[];
  };
  initiatives: ReviewInitiative[];
  /**
   * Structured per-page work for new runs; absent on old stored reviews, which
   * are still accepted by validation when `interventionsRequired` is false.
   */
  interventions: MonthlyIntervention[];
  /** The 7-row SB7 checklist for every money page the review discusses. */
  money_page_checklist: MoneyPageChecklist[];
  not_now: Array<{ idea: string; reason: string; cite?: ReviewClaim; card_ids?: string[] }>;
  last_month_verdict: string;
  /** Copy problems, each quoting the page; empty when the sampled copy was clean. */
  quality_findings: QualityFinding[];
  card_placements: CardPlacement[];
  /** Advice on owner-accepted / in-progress work; a proposal only, never applied automatically. */
  work_advice: WorkAdvice[];
};

/** A quote shorter than this proves nothing: it could match by accident. */
export const QUALITY_QUOTE_MIN_CHARS = 20;

export type OpenCard = {
  newPage?: boolean;
  id: string;
  title: string;
  summary: string;
  type: string;
  dimension: string;
  status: string;
  scoreValue: number | null;
  detectedBy: string;
  firstDetectedAt: string;
  /**
   * Existing proposal critique, when the loader carries it. `drop` and `revise`
   * are unresolved until a person or a later proposal resolves them, so a card
   * carrying either cannot back an executable (`implement`) intervention.
   */
  critique?: { verdict: "keep" | "revise" | "drop"; reason?: string } | null;
  /** Deterministic brandscript segment/stage label; information only, never a gate. */
  story?: { label?: string | null } | null;
};

export type ValidationIssue = { path: string; message: string };

const SIZES = new Set(["small", "medium", "large"]);
const PLACEMENTS = new Set(["attached", "kept", "closed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recover `movers.losers` rows from the pack's citation index alone. A row is
 * addressed numerically (`movers.losers.1.…`) or by its published name
 * (`movers.losers[path=/a].…`); both prefixes belong to the same row so a
 * not_now citation in either form proves that exact row was considered.
 */
function loserRowsFromCitations(
  citations: Record<string, number | string>
): Array<{ path: string; prefixes: string[] }> {
  const rows = new Map<string, { path: string | null; prefixes: Set<string> }>();
  for (const [cite, value] of Object.entries(citations)) {
    const match = /^movers\.losers(?:\.(\d+)|\[([A-Za-z_]+)=([^\]]*)\])\.(.+)$/.exec(cite);
    if (!match) continue;
    const [, index, field, label, leaf] = match;
    const rowKey = index !== undefined ? `positional:${index}` : `named:${field}:${label}`;
    const prefix = index !== undefined ? `movers.losers.${index}.` : `movers.losers[${field}=${label}].`;
    const entry = rows.get(rowKey) ?? { path: null, prefixes: new Set<string>() };
    entry.prefixes.add(prefix);
    if (leaf === "path" && typeof value === "string") entry.path = value;
    else if (!entry.path && field === "path" && typeof label === "string") entry.path = label;
    rows.set(rowKey, entry);
  }
  const byPath = new Map<string, { path: string; prefixes: Set<string> }>();
  for (const entry of rows.values()) {
    if (!entry.path) continue;
    const key = interventionPageKey(entry.path);
    const existing = byPath.get(key);
    if (existing) {
      for (const prefix of entry.prefixes) existing.prefixes.add(prefix);
    } else {
      byPath.set(key, { path: entry.path, prefixes: new Set(entry.prefixes) });
    }
  }
  return [...byPath.values()].map((entry) => ({ path: entry.path, prefixes: [...entry.prefixes] }));
}

function isText(value: unknown, min = 1): value is string {
  return typeof value === "string" && value.trim().length >= min;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((entry) => typeof entry === "string") ? (value as string[]) : null;
}

/**
 * Quote matching folds only what is the same fact in every language: case,
 * whitespace, and the curly quote and dash characters a model substitutes when
 * it retypes a sentence. It does not stem, correct spelling or drop punctuation —
 * a paraphrase must fail, because the quote is evidence that the phrase exists.
 */
function normalizeQuoted(value: string): string {
  return value
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The field that names each named array, when a run publishes it. */
function citationHint(cite: string, labels: Record<string, string> | undefined): string | null {
  if (!labels) return null;
  const match = /^(.*)\[([A-Za-z_]+)=/.exec(cite);
  if (!match) return null;
  const [, arrayPath, field] = match;
  if (!arrayPath || !field) return null;
  const names = labels[arrayPath];
  if (!names || names === field) return null;
  return `this pack names ${arrayPath} rows by \`${names}\`, not \`${field}\` (see citation_labels), so the address is \`${arrayPath}[${names}=…]\``;
}

function validateClaims(
  claims: unknown,
  path: string,
  citations: Record<string, number | string>,
  issues: ValidationIssue[],
  citationLabels?: Record<string, string>
): ReviewClaim[] {
  if (!Array.isArray(claims) || claims.length === 0) {
    issues.push({ path, message: "at least one cited claim is required" });
    return [];
  }
  const output: ReviewClaim[] = [];
  claims.forEach((entry, index) => {
    const claimPath = `${path}.${index}`;
    if (!isRecord(entry)) {
      issues.push({ path: claimPath, message: "claim must be an object" });
      return;
    }
    if (!isText(entry.statement, 3)) {
      issues.push({ path: `${claimPath}.statement`, message: "statement is required" });
      return;
    }
    if (!isText(entry.cite, 1)) {
      issues.push({ path: `${claimPath}.cite`, message: "cite must be a dotted path into the pack" });
      return;
    }
    if (typeof entry.value !== "number" && typeof entry.value !== "string") {
      issues.push({ path: `${claimPath}.value`, message: "value must be a number or string from the pack" });
      return;
    }
    const found = readCitation(citations, entry.cite);
    if (found === undefined) {
      const hint = citationHint(entry.cite, citationLabels);
      issues.push({
        path: `${claimPath}.cite`,
        message: `"${entry.cite}" is not a path in the pack${hint ? `; ${hint}` : ""}`,
      });
      return;
    }
    if (found !== entry.value) {
      issues.push({
        path: `${claimPath}.value`,
        message: `the pack has ${JSON.stringify(found)} at ${entry.cite}, not ${JSON.stringify(entry.value)}`,
      });
      return;
    }
    output.push({ statement: entry.statement, cite: entry.cite, value: entry.value });
  });
  return output;
}

/**
 * Put a validated review in the deterministic order the prompt describes.
 *
 * This is arithmetic over pack facts, not a second judge: the model chooses the
 * initiatives, their pages and their wording; code only orders them by the
 * measured current-window loss already stored in the pack, with the initiative
 * key as the final tie-break. Two runs over the same pack therefore present the
 * same top priorities in the same order even when the model emits its array
 * differently. Interventions and advice use the same ordering so the whole
 * stored review has one canonical shape.
 */
export function orderMonthlyReviewDeterministically(
  review: MonthlyReview,
  pack: unknown
): MonthlyReview {
  type PackMover = {
    url?: unknown;
    path?: unknown;
    segment?: unknown;
    delta_clicks?: unknown;
    baseline_impressions?: unknown;
    current_impressions?: unknown;
  };
  type PackShape = {
    movers?: { losers?: PackMover[]; winners?: PackMover[] };
    ga4?: { lead_pages?: Array<{ page?: unknown }> };
    pages?: { inventory?: Array<{ url?: unknown; path?: unknown; segment?: unknown }> };
  };
  const source = (pack && typeof pack === "object" ? pack : {}) as PackShape;
  const moneyTypes = new Set(["home", "service", "category", "product"]);
  const leadKeys = new Set(
    (Array.isArray(source.ga4?.lead_pages) ? source.ga4.lead_pages : [])
      .map((entry) => (typeof entry?.page === "string" ? interventionPageKey(entry.page) : ""))
      .filter(Boolean)
  );
  const moverByKey = new Map<string, PackMover>();
  const segmentByKey = new Map<string, string>();
  for (const mover of [
    ...(Array.isArray(source.movers?.losers) ? source.movers.losers : []),
    ...(Array.isArray(source.movers?.winners) ? source.movers.winners : []),
  ]) {
    for (const raw of [mover.url, mover.path]) {
      if (typeof raw !== "string" || !raw) continue;
      const key = interventionPageKey(raw);
      if (key && !moverByKey.has(key)) moverByKey.set(key, mover);
    }
    for (const raw of [mover.url, mover.path]) {
      if (typeof raw !== "string" || !raw) continue;
      const key = interventionPageKey(raw);
      const segment = typeof mover.segment === "string" ? mover.segment : "";
      if (key && segment && !segmentByKey.has(key)) segmentByKey.set(key, segment);
    }
  }
  for (const row of Array.isArray(source.pages?.inventory) ? source.pages.inventory : []) {
    const segment = typeof row?.segment === "string" ? row.segment : "";
    if (!segment) continue;
    for (const raw of [row.url, row.path]) {
      if (typeof raw !== "string" || !raw) continue;
      const key = interventionPageKey(raw);
      if (key && !segmentByKey.has(key)) segmentByKey.set(key, segment);
    }
  }

  const scoreOf = (initiative: ReviewInitiative) => {
    const keys = initiative.pages.map((page) => interventionPageKey(page)).filter(Boolean);
    const movers = keys.map((key) => moverByKey.get(key)).filter((row): row is PackMover => Boolean(row));
    const hasLeadOrMoneyLoss = keys.some((key) => {
      const mover = moverByKey.get(key);
      if (!mover || typeof mover.delta_clicks !== "number" || mover.delta_clicks >= 0) return false;
      const segment = segmentByKey.get(key) ?? (typeof mover.segment === "string" ? mover.segment : "");
      return leadKeys.has(key) || moneyTypes.has(segment);
    });
    const clickLoss = movers.reduce((max, mover) => {
      const delta = typeof mover.delta_clicks === "number" ? mover.delta_clicks : 0;
      return Math.max(max, Math.max(0, -delta));
    }, 0);
    const impressionLoss = movers.reduce((max, mover) => {
      const baseline = typeof mover.baseline_impressions === "number" ? mover.baseline_impressions : 0;
      const current = typeof mover.current_impressions === "number" ? mover.current_impressions : 0;
      return Math.max(max, Math.max(0, baseline - current));
    }, 0);
    return { hasLeadOrMoneyLoss, clickLoss, impressionLoss };
  };

  const ordered = review.initiatives
    .map((initiative, index) => ({ initiative, index, score: scoreOf(initiative) }))
    .sort((a, b) => {
      if (a.score.hasLeadOrMoneyLoss !== b.score.hasLeadOrMoneyLoss) {
        return a.score.hasLeadOrMoneyLoss ? -1 : 1;
      }
      if (a.score.clickLoss !== b.score.clickLoss) return b.score.clickLoss - a.score.clickLoss;
      if (a.score.impressionLoss !== b.score.impressionLoss) {
        return b.score.impressionLoss - a.score.impressionLoss;
      }
      const byKey = a.initiative.key.localeCompare(b.initiative.key);
      if (byKey !== 0) return byKey;
      return a.index - b.index;
    })
    .map((entry) => entry.initiative);
  const initiativeRank = new Map(ordered.map((initiative, index) => [initiative.key, index]));
  const interventions = [...review.interventions].sort((a, b) => {
    const rankA = initiativeRank.get(a.initiative_key) ?? Number.MAX_SAFE_INTEGER;
    const rankB = initiativeRank.get(b.initiative_key) ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) return rankA - rankB;
    return (
      interventionPageKey(a.target_page).localeCompare(interventionPageKey(b.target_page)) ||
      a.disposition.localeCompare(b.disposition)
    );
  });
  const workAdvice = [...(review.work_advice ?? [])].sort(
    (a, b) =>
      a.target_type.localeCompare(b.target_type) ||
      a.target_id.localeCompare(b.target_id) ||
      a.action.localeCompare(b.action) ||
      a.reason.localeCompare(b.reason)
  );
  return { ...review, initiatives: ordered, interventions, work_advice: workAdvice };
}

/**
 * Shape and citation check. Pure: the same function validates a stored review in
 * a test and a live run, and it returns every issue rather than the first one so
 * the repair turn can fix them together.
 */
export function validateMonthlyReview(input: {
  review: unknown;
  citations: Record<string, number | string>;
  openCardIds: string[];
  /**
   * The stored copy of one of our pages, as this run saw it: the pack's
   * `page_text` entry or a `read_page` result. A finding's quote is checked
   * against it. When it is not supplied (a shape-only test) quotes are not
   * checked; `runMonthlyReview` always supplies it.
   */
  storedText?: (path: string) => string | null;
  /** True when the pack carried page text: the review must then return the array. */
  qualityFindingsRequired?: boolean;
  /**
   * The pack's `citation_labels`: which field names the rows of each named
   * array. Not part of the check — a citation resolves or it does not — but it
   * turns "not a path in the pack" into an address the repair turn can fix.
   */
  citationLabels?: Record<string, string>;
  /** New analyst runs must return structured interventions; old stored reviews may omit them. */
  interventionsRequired?: boolean;
  /** New analyst runs must name a segment key and SB7 element and score discussed money pages. */
  storyRequired?: boolean;
  /** Brandscript segment keys the pack carries, when one exists. */
  segmentKeys?: string[];
  createCardIds?: ReadonlySet<string>;
  /** Critique verdict by open card id; drop/revise blocks an executable intervention. */
  cardCritiques?: Record<string, string | { verdict?: string }>;
  /** Current status of each open card; accepted/in-progress work must not be reissued. */
  cardStatuses?: Record<string, string>;
  /** Accepted initiatives from the previous review that advice may target (id or key). */
  acceptedInitiativeIds?: string[];
  /** True when an intervention's rationale citation is stale and must be verified first. */
  staleEvidence?: (
    cite: string,
    value: number | string,
    context?: { initiative_key: string; target_page: string; card_ids: string[] },
  ) => boolean;
}): { ok: boolean; issues: ValidationIssue[]; review: MonthlyReview | null } {
  const issues: ValidationIssue[] = [];
  const labels = input.citationLabels;
  const review = input.review;
  if (!isRecord(review)) return { ok: false, issues: [{ path: "review", message: "the review must be an object" }], review: null };

  // --- Diagnosis -----------------------------------------------------------
  let diagnosis: MonthlyReview["diagnosis"] | null = null;
  if (!isRecord(review.diagnosis)) {
    issues.push({ path: "diagnosis", message: "diagnosis is required" });
  } else {
    const raw = review.diagnosis;
    for (const field of ["happened", "year", "cause", "attribution"] as const) {
      if (!isText(raw[field], 10)) issues.push({ path: `diagnosis.${field}`, message: "a substantial sentence is required" });
    }
    const claims = validateClaims(raw.claims, "diagnosis.claims", input.citations, issues, labels);
    diagnosis = {
      happened: typeof raw.happened === "string" ? raw.happened : "",
      year: typeof raw.year === "string" ? raw.year : "",
      cause: typeof raw.cause === "string" ? raw.cause : "",
      attribution: typeof raw.attribution === "string" ? raw.attribution : "",
      claims,
    };
  }

  // --- Initiatives ---------------------------------------------------------
  const initiatives: ReviewInitiative[] = [];
  const keys = new Set<string>();
  if (!Array.isArray(review.initiatives)) {
    issues.push({ path: "initiatives", message: "initiatives must be an array" });
  } else {
    if (review.initiatives.length < 3 || review.initiatives.length > 5) {
      issues.push({ path: "initiatives", message: `3 to 5 initiatives are required, got ${review.initiatives.length}` });
    }
    review.initiatives.forEach((entry, index) => {
      const path = `initiatives.${index}`;
      if (!isRecord(entry)) {
        issues.push({ path, message: "initiative must be an object" });
        return;
      }
      if (!isText(entry.key, 2)) issues.push({ path: `${path}.key`, message: "key is required" });
      else if (keys.has(entry.key)) issues.push({ path: `${path}.key`, message: `duplicate key "${entry.key}"` });
      else keys.add(entry.key);
      for (const field of ["title", "outcome", "priority", "done_when", "success_measure"] as const) {
        if (!isText(entry[field], 3)) issues.push({ path: `${path}.${field}`, message: `${field} is required` });
      }
      const pages = stringArray(entry.pages);
      if (!pages || pages.length === 0) issues.push({ path: `${path}.pages`, message: "at least one page is required" });
      if (typeof entry.review_date !== "string" || Number.isNaN(Date.parse(entry.review_date))) {
        issues.push({ path: `${path}.review_date`, message: "review_date must be an ISO date" });
      }
      if (typeof entry.size !== "string" || !SIZES.has(entry.size)) {
        issues.push({ path: `${path}.size`, message: "size must be small, medium or large" });
      }
      const evidence = validateClaims(entry.evidence, `${path}.evidence`, input.citations, issues, labels);
      initiatives.push({
        key: typeof entry.key === "string" ? entry.key : "",
        title: typeof entry.title === "string" ? entry.title : "",
        outcome: typeof entry.outcome === "string" ? entry.outcome : "",
        pages: pages ?? [],
        evidence,
        priority: typeof entry.priority === "string" ? entry.priority : "",
        done_when: typeof entry.done_when === "string" ? entry.done_when : "",
        success_measure: typeof entry.success_measure === "string" ? entry.success_measure : "",
        review_date: typeof entry.review_date === "string" ? entry.review_date : "",
        size: (typeof entry.size === "string" ? entry.size : "medium") as ReviewInitiative["size"],
      });
    });
  }

  // --- Not now -------------------------------------------------------------
  const notNow: MonthlyReview["not_now"] = [];
  const notNowCardRefs: Array<{ path: string; cardId: string }> = [];
  if (!Array.isArray(review.not_now) || review.not_now.length === 0) {
    issues.push({ path: "not_now", message: "at least one considered-and-rejected idea is required" });
  } else {
    review.not_now.forEach((entry, index) => {
      const path = `not_now.${index}`;
      if (!isRecord(entry)) {
        issues.push({ path, message: "entry must be an object" });
        return;
      }
      if (!isText(entry.idea, 3)) issues.push({ path: `${path}.idea`, message: "idea is required" });
      if (!isText(entry.reason, 3)) issues.push({ path: `${path}.reason`, message: "reason is required" });
      const cite = entry.cite === undefined ? undefined : validateClaims([entry.cite], `${path}.cite`, input.citations, issues, labels)[0];
      let cardIds: string[] | undefined;
      if (entry.card_ids !== undefined) {
        const parsed = stringArray(entry.card_ids);
        if (!parsed) {
          issues.push({ path: `${path}.card_ids`, message: "card_ids must be an array of open card ids" });
        } else {
          const seen = new Set<string>();
          const listed: string[] = [];
          parsed.forEach((raw, cardIndex) => {
            const cardPath = `${path}.card_ids.${cardIndex}`;
            const cardId = typeof raw === "string" ? raw.trim() : "";
            if (!cardId) {
              issues.push({ path: cardPath, message: "card_id is required" });
              return;
            }
            if (!input.openCardIds.includes(cardId)) {
              issues.push({ path: cardPath, message: `"${cardId}" is not an open card` });
              return;
            }
            if (seen.has(cardId)) {
              issues.push({ path: cardPath, message: `card "${cardId}" is listed more than once in card_ids` });
              return;
            }
            seen.add(cardId);
            listed.push(cardId);
            notNowCardRefs.push({ path: `${path}.card_ids`, cardId });
          });
          cardIds = listed;
        }
      }
      notNow.push({
        idea: typeof entry.idea === "string" ? entry.idea : "",
        reason: typeof entry.reason === "string" ? entry.reason : "",
        ...(cite ? { cite } : {}),
        ...(cardIds ? { card_ids: cardIds } : {}),
      });
    });
  }

  if (!isText(review.last_month_verdict, 3)) {
    issues.push({ path: "last_month_verdict", message: "last_month_verdict is required (say there is no earlier review if there is none)" });
  }

  // --- Copy problems, each proved by its quote ------------------------------
  const findings: QualityFinding[] = [];
  const rawFindings = review.quality_findings;
  if (rawFindings === undefined) {
    if (input.qualityFindingsRequired) {
      issues.push({
        path: "quality_findings",
        message:
          "the pack carried page text, so the review must return quality_findings: one entry per copy problem, each quoting the page (an empty array only when the copy you read is clean)",
      });
    }
  } else if (!Array.isArray(rawFindings)) {
    issues.push({ path: "quality_findings", message: "quality_findings must be an array" });
  } else {
    rawFindings.forEach((entry, index) => {
      const path = `quality_findings.${index}`;
      if (!isRecord(entry)) {
        issues.push({ path, message: "finding must be an object" });
        return;
      }
      const page = typeof entry.page === "string" ? entry.page.trim() : "";
      const quote = typeof entry.quote === "string" ? entry.quote.trim() : "";
      const kind = typeof entry.kind === "string" ? entry.kind.trim() : "";
      const note = typeof entry.note === "string" ? entry.note.trim() : "";
      let clean = true;
      if (!page.startsWith("/")) {
        issues.push({ path: `${path}.page`, message: "page must be a path on our own site, starting with /" });
        clean = false;
      }
      if (quote.length < QUALITY_QUOTE_MIN_CHARS) {
        issues.push({ path: `${path}.quote`, message: `quote the exact phrase from the page (at least ${QUALITY_QUOTE_MIN_CHARS} characters)` });
        clean = false;
      }
      if (kind.length < 2) {
        issues.push({ path: `${path}.kind`, message: "kind is a short label of your own for the problem" });
        clean = false;
      }
      if (note.length < 10) {
        issues.push({ path: `${path}.note`, message: "note explains what the quoted phrase shows" });
        clean = false;
      }
      if (clean && input.storedText) {
        const stored = input.storedText(page);
        if (stored === null) {
          issues.push({
            path: `${path}.page`,
            message: `no stored text of ${page} was in the pack or in a read_page result, so the quote cannot be checked; quote only copy you read`,
          });
          clean = false;
        } else if (!normalizeQuoted(stored).includes(normalizeQuoted(quote))) {
          issues.push({
            path: `${path}.quote`,
            message: `that phrase is not in the stored text of ${page}; copy it exactly as the stored page has it, or drop the finding`,
          });
          clean = false;
        }
      }
      if (clean) findings.push({ page, quote, kind, note });
    });
  }

  // --- Every open card placed exactly once ---------------------------------
  const placements: CardPlacement[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(review.card_placements)) {
    issues.push({ path: "card_placements", message: "card_placements must be an array" });
  } else {
    review.card_placements.forEach((entry, index) => {
      const path = `card_placements.${index}`;
      if (!isRecord(entry)) {
        issues.push({ path, message: "placement must be an object" });
        return;
      }
      const cardId = typeof entry.card_id === "string" ? entry.card_id : "";
      if (!input.openCardIds.includes(cardId)) {
        issues.push({ path: `${path}.card_id`, message: `"${cardId}" is not an open card` });
        return;
      }
      if (seen.has(cardId)) {
        issues.push({ path: `${path}.card_id`, message: `card "${cardId}" is placed more than once` });
        return;
      }
      seen.add(cardId);
      if (typeof entry.placement !== "string" || !PLACEMENTS.has(entry.placement)) {
        issues.push({ path: `${path}.placement`, message: "placement must be attached, kept or closed" });
        return;
      }
      if (!isText(entry.reason, 3)) issues.push({ path: `${path}.reason`, message: "a reason is required" });
      if (entry.placement === "attached") {
        if (!isText(entry.initiative_key, 1)) issues.push({ path: `${path}.initiative_key`, message: "an attached card must name its initiative_key" });
        else if (!keys.has(entry.initiative_key)) issues.push({ path: `${path}.initiative_key`, message: `"${entry.initiative_key}" is not an initiative key` });
      }
      placements.push({
        card_id: cardId,
        placement: entry.placement as CardPlacement["placement"],
        ...(typeof entry.initiative_key === "string" ? { initiative_key: entry.initiative_key } : {}),
        reason: typeof entry.reason === "string" ? entry.reason : "",
      });
    });
  }
  for (const cardId of input.openCardIds) {
    if (!seen.has(cardId)) issues.push({ path: "card_placements", message: `open card "${cardId}" is not placed` });
  }
  // A card cannot be both part of an initiative and a rejected idea. Its
  // placement is the decision: attached means it belongs to that initiative.
  const placementByCard = new Map(placements.map((placement) => [placement.card_id, placement.placement]));
  for (const ref of notNowCardRefs) {
    if (placementByCard.get(ref.cardId) === "attached") {
      issues.push({
        path: ref.path,
        message: `card "${ref.cardId}" is attached to an initiative and cannot also be listed in not_now; attach it and remove it from not_now, or close it and place it closed`,
      });
    }
  }

  // --- Structured interventions for new runs ------------------------------
  const interventionResult = validateMonthlyInterventions({
    interventions: (review as Record<string, unknown>).interventions,
    initiatives: initiatives.map((initiative) => ({ key: initiative.key, pages: initiative.pages })),
    openCardIds: input.openCardIds,
    placements,
    citations: input.citations,
    ...(labels ? { citationLabels: labels } : {}),
    ...(input.cardCritiques ? { cardCritiques: input.cardCritiques } : {}),
    ...(input.cardStatuses ? { cardStatuses: input.cardStatuses } : {}),
    ...(input.staleEvidence ? { staleEvidence: input.staleEvidence } : {}),
    ...(input.segmentKeys ? { segmentKeys: input.segmentKeys } : {}),
    required: input.interventionsRequired === true,
    storyRequired: input.storyRequired === true,
  });
  issues.push(...interventionResult.issues);

  // --- 7-row SB7 checklist for every discussed money page ------------------
  const checklist: MoneyPageChecklist[] = [];
  const rawChecklist = (review as Record<string, unknown>).money_page_checklist;
  const checklistRequired = input.storyRequired === true;
  if (rawChecklist === undefined) {
    if (checklistRequired) {
      issues.push({
        path: "money_page_checklist",
        message:
          "money_page_checklist is required: score every discussed money page on the 7-row SB7 checklist (at least every intervention target_page)",
      });
    }
  } else if (!Array.isArray(rawChecklist)) {
    issues.push({ path: "money_page_checklist", message: "money_page_checklist must be an array" });
  } else {
    const seenChecklistPages = new Map<string, number>();
    rawChecklist.forEach((entry, index) => {
      const path = `money_page_checklist.${index}`;
      if (!isRecord(entry)) {
        issues.push({ path, message: "checklist entry must be an object" });
        return;
      }
      const page = typeof entry.page === "string" ? entry.page.trim() : "";
      let clean = true;
      if (!page.startsWith("/")) {
        issues.push({ path: `${path}.page`, message: "page must be a path on our own site, starting with /" });
        clean = false;
      }
      const pageKey = page ? interventionPageKey(page) : "";
      if (pageKey) {
        if (seenChecklistPages.has(pageKey)) {
          issues.push({
            path: `${path}.page`,
            message: `page "${page}" appears more than once in money_page_checklist`,
          });
          clean = false;
        } else {
          seenChecklistPages.set(pageKey, index);
        }
      }
      const normalizedRows: MoneyPageChecklistRow[] = [];
      const byElement = new Map<Sb7Element, MoneyPageChecklistRow>();
      if (!Array.isArray(entry.rows)) {
        issues.push({ path: `${path}.rows`, message: "rows must be an array with exactly the 7 SB7 elements" });
        clean = false;
      } else {
        entry.rows.forEach((rawRow, rowIndex) => {
          const rowPath = `${path}.rows.${rowIndex}`;
          if (!isRecord(rawRow)) {
            issues.push({ path: rowPath, message: "checklist row must be an object" });
            clean = false;
            return;
          }
          const elementRaw = typeof rawRow.element === "string" ? rawRow.element.trim() : "";
          if (!isSb7Element(elementRaw)) {
            issues.push({
              path: `${rowPath}.element`,
              message: `element must be one of: ${SB7_ELEMENT_KEYS.join(", ")}`,
            });
            clean = false;
            return;
          }
          if (byElement.has(elementRaw)) {
            issues.push({
              path: `${rowPath}.element`,
              message: `element "${elementRaw}" appears more than once for ${page || "this page"}`,
            });
            clean = false;
            return;
          }
          if (typeof rawRow.passed !== "boolean") {
            issues.push({
              path: `${rowPath}.passed`,
              message: `passed must be true or false (${sb7ElementLabel(elementRaw)})`,
            });
            clean = false;
          }
          const note = typeof rawRow.note === "string" ? rawRow.note.trim() : "";
          if (note.length < 3) {
            issues.push({ path: `${rowPath}.note`, message: "note explains what the page shows for this SB7 element" });
            clean = false;
          }
          const row: MoneyPageChecklistRow = {
            element: elementRaw,
            passed: rawRow.passed === true,
            note,
          };
          byElement.set(elementRaw, row);
          normalizedRows.push(row);
        });
        for (const element of SB7_ELEMENT_KEYS) {
          if (!byElement.has(element)) {
            issues.push({
              path: `${path}.rows`,
              message: `missing SB7 element "${element}" (${sb7ElementLabel(element)}) for ${page || "this page"}`,
            });
            clean = false;
          }
        }
      }
      const score = normalizedRows.filter((row) => row.passed).length;
      if (entry.score !== undefined) {
        if (typeof entry.score !== "number" || entry.score !== score) {
          issues.push({
            path: `${path}.score`,
            message: `score must equal the number of passed rows (${score})`,
          });
          clean = false;
        }
      }
      if (clean) {
        checklist.push({
          page,
          score,
          rows: SB7_ELEMENT_KEYS.map((element) => byElement.get(element)!),
        });
      }
    });
    if (checklistRequired) {
      interventionResult.interventions.forEach((item, index) => {
        const key = interventionPageKey(item.target_page);
        if (!seenChecklistPages.has(key)) {
          issues.push({
            path: `money_page_checklist`,
            message: `discussed money page "${item.target_page}" (intervention ${index}) is missing from money_page_checklist`,
          });
        }
      });
    }
  }

  // --- Advice on owner-accepted / in-progress work ------------------------
  const workAdvice: WorkAdvice[] = [];
  const rawWorkAdvice = (review as Record<string, unknown>).work_advice;
  if (rawWorkAdvice !== undefined) {
    if (!Array.isArray(rawWorkAdvice)) {
      issues.push({ path: "work_advice", message: "work_advice must be an array" });
    } else {
      const acceptedInitiatives = new Set(input.acceptedInitiativeIds ?? []);
      const seenAdvice = new Set<string>();
      rawWorkAdvice.forEach((entry, index) => {
        const path = `work_advice.${index}`;
        if (!isRecord(entry)) {
          issues.push({ path, message: "advice entry must be an object" });
          return;
        }
        const targetTypeRaw = typeof entry.target_type === "string" ? entry.target_type.trim() : "";
        const targetTypeValid = (WORK_ADVICE_TARGET_TYPES as readonly string[]).includes(targetTypeRaw);
        if (!targetTypeValid) {
          issues.push({
            path: `${path}.target_type`,
            message: `target_type must be one of: ${WORK_ADVICE_TARGET_TYPES.join(", ")}`,
          });
        }
        const targetId = typeof entry.target_id === "string" ? entry.target_id.trim() : "";
        if (!targetId) {
          issues.push({ path: `${path}.target_id`, message: "target_id is required" });
        }
        const actionRaw = typeof entry.action === "string" ? entry.action.trim() : "";
        const actionValid = (WORK_ADVICE_ACTIONS as readonly string[]).includes(actionRaw);
        if (!actionValid) {
          issues.push({
            path: `${path}.action`,
            message: `action must be one of: ${WORK_ADVICE_ACTIONS.join(", ")}`,
          });
        }
        const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
        if (reason.length < 3) {
          issues.push({ path: `${path}.reason`, message: "a reason is required" });
        }
        const recommendedChange =
          typeof entry.recommended_change === "string" ? entry.recommended_change.trim() : "";
        if (actionValid && actionRaw === "change" && recommendedChange.length < 3) {
          issues.push({
            path: `${path}.recommended_change`,
            message: "recommended_change is required when action is change",
          });
        }
        let targetValid = true;
        if (targetTypeValid && targetId) {
          if (targetTypeRaw === "card") {
            if (!input.openCardIds.includes(targetId)) {
              issues.push({ path: `${path}.target_id`, message: `"${targetId}" is not an open card` });
              targetValid = false;
            } else {
              const status = input.cardStatuses?.[targetId];
              if (status !== "accepted" && status !== "in_progress") {
                issues.push({
                  path: `${path}.target_id`,
                  message: `work advice may target only an owner-accepted or in-progress card; "${targetId}" is ${status ?? "unknown"}`,
                });
                targetValid = false;
              }
            }
          } else if (!acceptedInitiatives.has(targetId)) {
            issues.push({
              path: `${path}.target_id`,
              message: `"${targetId}" is not an accepted initiative from the previous review`,
            });
            targetValid = false;
          }
        }
        if (targetTypeValid && actionValid && targetId) {
          const key = `${targetTypeRaw}:${targetId}:${actionRaw}`;
          if (seenAdvice.has(key)) {
            issues.push({
              path,
              message: `duplicate work advice for ${targetTypeRaw} "${targetId}" action "${actionRaw}"`,
            });
            return;
          }
          seenAdvice.add(key);
        }
        if (targetTypeValid && targetValid && actionValid && reason.length >= 3) {
          workAdvice.push({
            target_type: targetTypeRaw as WorkAdviceTargetType,
            target_id: targetId,
            action: actionRaw as WorkAdviceAction,
            reason,
            ...(recommendedChange ? { recommended_change: recommendedChange } : {}),
          });
        }
      });
    }
  }

  // --- Every biggest loser is addressed or explicitly deferred ------------
  if (input.interventionsRequired === true) {
    interventionResult.interventions.forEach((item, index) => {
      if (item.disposition !== "implement") return;
      const path = `interventions.${index}.target_check`;
      const check = item.target_check;
      if (item.card_ids.some(id => input.createCardIds?.has(id))) {
        issues.push({ path, message: "A creation proposal cannot support an update. Close obsolete proposals and justify any remaining edit separately." });
      }
      if (!check || !check.gap || !check.owner.startsWith("/") || check.owner.startsWith("//") ||
          interventionPageKey(check.owner) !== interventionPageKey(item.target_page)) {
        issues.push({ path, message: "Only a verified update on the intent owner can be implemented. Explain the remaining gap; investigate creation or disputed ownership." });
        return;
      }
      const text = input.storedText?.(item.target_page);
      if (input.staleEvidence?.("page_text", check.quote, item)) {
        issues.push({ path, message: "The target copy predates known work or lacks a current crawl date. Investigate before editing." });
      }
      if (!text || check.quote.length < QUALITY_QUOTE_MIN_CHARS || !normalizeQuoted(text).includes(normalizeQuoted(check.quote))) {
        issues.push({ path, message: "Quote at least 20 characters from this target's stored copy to show the current state, or investigate." });
      }
    });
    for (const loser of loserRowsFromCitations(input.citations)) {
      const loserKey = interventionPageKey(loser.path);
      const coveredByIntervention = interventionResult.interventions.some(
        (intervention) => interventionPageKey(intervention.target_page) === loserKey
      );
      const coveredByNotNow = notNow.some(
        (item) =>
          item.cite !== undefined &&
          loser.prefixes.some((prefix) => item.cite!.cite.startsWith(prefix))
      );
      if (!coveredByIntervention && !coveredByNotNow) {
        issues.push({
          path: "movers.losers",
          message: `biggest loser page "${loser.path}" is not addressed: add an intervention targeting it or a not_now entry whose validated citation names its movers.losers row`,
        });
      }
    }
  }

  const ok = issues.length === 0 && diagnosis !== null;
  return {
    ok,
    issues,
    review: ok
      ? {
          diagnosis: diagnosis as MonthlyReview["diagnosis"],
          initiatives,
          interventions: interventionResult.interventions,
          money_page_checklist: checklist,
          not_now: notNow,
          last_month_verdict: review.last_month_verdict as string,
          quality_findings: findings,
          card_placements: placements,
          work_advice: workAdvice,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export type ToolSpend = { toolCalls: number; paidCalls: number; costMicros: number };

type AnalystDb = {
  keyword: { findMany: (args: unknown) => Promise<unknown> };
  crawl: { findFirst: (args: unknown) => Promise<unknown> };
  auditPage: { findMany: (args: unknown) => Promise<unknown> };
  opportunity: { findMany: (args: unknown) => Promise<unknown> };
};

export type AnalystToolDeps = {
  db: AnalystDb;
  projectId: string;
  siteId: string;
  cutoff: Date;
  languageCode: string;
  locationCode: number | null;
  /** Overridable in tests; defaults call the real stored data and providers. */
  serp?: (query: string) => Promise<{ results: Array<{ position: number; title: string; url: string }>; costMicros: number }>;
  competitorPage?: (url: string) => Promise<{ url: string; title: string | null; wordCount: number | null; headings: string[]; unreadable?: string }>;
  /** Query rows over a window, live by default; injected by tests and the replay. */
  gscQueries?: (range: { startDate: string; endDate: string }) => Promise<Array<{
    query: string;
    page: string;
    date: Date;
    clicks: number;
    impressions: number;
    position: number;
  }>>;
};

const TOOL_DESCRIPTIONS = `
Tools (read-only; call at most ${ANALYST_MAX_TOOL_CALLS} in total, at most ${ANALYST_MAX_PAID_CALLS} paid):
- {"tool":"read_page","args":{"url":"https://…"}} — full stored text of one of our pages from the crawl at or before the cutoff. Use it to read the copy you are judging.
- {"tool":"gsc_page_queries","args":{"url":"https://…"}} — our GSC queries for one page, last 90 days against the 90 before (live; says when it fell back to stored rows).
- {"tool":"gsc_query_pages","args":{"query":"…"}} — our pages ranking for one query, last 90 days (live; same fallback).
- {"tool":"serp","args":{"query":"…"}} — one live Google SERP (PAID). Top 10 organic results.
- {"tool":"competitor_page","args":{"url":"https://…"}} — one live competitor page's title, word count and headings (PAID).
- {"tool":"ga4_events","args":{"days":90}} — landing page × event rows with key events from GA4, ending at the cutoff.
`;

function toolNote(name: string, result: unknown): string {
  return `TOOL RESULT ${name}: ${JSON.stringify(result).slice(0, 20_000)}`;
}

/**
 * The one same-site path+query a URL or path denotes, without the trailing
 * slash and with the shared percent-encoding/Unicode NFC comparison identity.
 *
 * Tools are asked for a page and must answer about *that* page. A database
 * `endsWith` match says only that two URLs share a tail, so `/es/blog/a` answers
 * a request for `/blog/a` — a different page, in a different language, and the
 * analyst quotes copy it did not mean to judge. The exact path+query is the
 * fact; a URL on another host is scoped out by the caller, not collapsed here.
 */
function pathKey(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith("/")) return null;
  const identity = pageIdentity(trimmed);
  return identity || null;
}

/** A URL request on another host is not one of our stored pages. */
function samePageHost(requested: string, candidate: string): boolean {
  const requestedHost = pageHostScope(requested);
  if (!requestedHost) return true;
  const candidateHost = pageHostScope(candidate);
  return !candidateHost || requestedHost === candidateHost;
}

function isStoredStatus(row: unknown): boolean {
  if (!isRecord(row) || typeof row.statusCode !== "number") return true;
  return row.statusCode >= 200 && row.statusCode < 300;
}

/** URL suffixes covering literal, encoded and decomposed spellings for a DB prefilter. */
function urlSuffixVariants(identity: string): string[] {
  const suffixes = new Set<string>([identity]);
  const withTrailing = (value: string) => {
    const queryIndex = value.indexOf("?");
    const path = queryIndex >= 0 ? value.slice(0, queryIndex) : value;
    const search = queryIndex >= 0 ? value.slice(queryIndex) : "";
    return path === "/" ? `/${search}` : `${path}/${search}`;
  };
  const encodeNonAscii = (value: string) =>
    value.replace(/[^\x00-\x7F]/g, (char) => encodeURIComponent(char));
  const addVariant = (value: string) => {
    suffixes.add(value);
    suffixes.add(withTrailing(value));
  };
  addVariant(identity);
  const encoded = encodeNonAscii(identity);
  addVariant(encoded);
  const lowerHex = encoded.replace(/%[0-9A-F]{2}/g, (match) => match.toLowerCase());
  addVariant(lowerHex);
  const decomposed = identity.normalize("NFD");
  addVariant(encodeNonAscii(decomposed));
  return [...suffixes].filter(Boolean);
}

async function readPageTool(deps: AnalystToolDeps, url: string) {
  const path = pathKey(url);
  if (!path) return { status: "not_in_crawl", url, note: "That is not a path or URL on the site." };
  const crawl = (await deps.db.crawl.findFirst({
    where: { siteId: deps.siteId, status: "COMPLETED", finishedAt: { lte: deps.cutoff } },
    orderBy: { finishedAt: "desc" },
    select: { id: true, finishedAt: true },
  })) as { id: string; finishedAt: Date | null } | null;
  if (!crawl) return { status: "no_crawl", url, note: "No completed crawl exists at or before the cutoff." };
  // Ask for the suffix candidates first (cheap on large crawls), then fall back
  // to the crawl's URL column when none matched: `endsWith` cannot express
  // every percent-encoded or Unicode-equivalent spelling of one page.
  const suffixes = urlSuffixVariants(path);
  let candidates = (await deps.db.auditPage.findMany({
    where: {
      crawlId: crawl.id,
      statusCode: { gte: 200, lt: 300 },
      OR: suffixes.map((suffix) => ({ url: { endsWith: suffix } })),
    },
    select: { url: true, statusCode: true },
  })) as Array<{ url: string; statusCode?: number }>;
  let eligible = candidates.filter((page) => typeof page.url === "string" && isStoredStatus(page));
  let matchingUrls = eligible
    .map((page) => page.url)
    .filter((pageUrl) => pathKey(pageUrl) === path && samePageHost(url, pageUrl));
  if (matchingUrls.length === 0) {
    candidates = (await deps.db.auditPage.findMany({
      where: { crawlId: crawl.id, statusCode: { gte: 200, lt: 300 } },
      select: { url: true, statusCode: true },
    })) as Array<{ url: string; statusCode?: number }>;
    eligible = candidates.filter((page) => typeof page.url === "string" && isStoredStatus(page));
    matchingUrls = eligible
      .map((page) => page.url)
      .filter((pageUrl) => pathKey(pageUrl) === path && samePageHost(url, pageUrl));
  }
  if (matchingUrls.length === 0) {
    // Say which pages do share the tail, so the next call is a deliberate one.
    const similar = [...new Set(eligible
      .map((page) => pathKey(page.url))
      .filter((other): other is string => Boolean(other) && other !== path))].slice(0, 5);
    return {
      status: "not_in_crawl",
      url: path,
      crawl_finished_at: crawl.finishedAt,
      ...(similar.length ? { similar_paths: similar } : {}),
      note: "That exact page was not in the crawl" + (similar.length
        ? "; these paths share its ending, so ask for one of them deliberately rather than judging copy from another page."
        : "; judge only what the pack shows."),
    };
  }
  const pages = (await deps.db.auditPage.findMany({
    where: {
      crawlId: crawl.id,
      statusCode: { gte: 200, lt: 300 },
      url: { in: matchingUrls },
    },
    orderBy: { url: "asc" },
    select: { url: true, title: true, h1s: true, wordCount: true, contentText: true },
  })) as Array<{ url: string; title: string | null; h1s: unknown; wordCount: number; contentText: string | null }>;
  const exact = pages.filter((page) =>
    isStoredStatus(page) && pathKey(page.url) === path && samePageHost(url, page.url)
  );
  if (exact.length === 0) {
    return {
      status: "not_in_crawl",
      url: path,
      crawl_finished_at: crawl.finishedAt,
      note: "That exact page was not in the crawl; judge only what the pack shows.",
    };
  }
  const page = exact[0]!;
  return {
    status: "stored",
    url: page.url,
    crawl_finished_at: crawl.finishedAt,
    title: page.title,
    h1s: Array.isArray(page.h1s) ? page.h1s : [],
    word_count: page.wordCount,
    text: (page.contentText ?? "").slice(0, 8_000),
    truncated: (page.contentText ?? "").length > 8_000,
  };
}

/** Search Console dates are calendar days; parse them as UTC midnight, like the pack. */
function gscDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

type QueryWindowRow = { query: string; page: string; date: Date; clicks: number; impressions: number; position: number };

/**
 * Query rows for a window, live by default.
 *
 * The synced `Keyword` rows only start where the sync worker started, and their
 * earliest months can hold a duplicate day timestamp, so a tool that windowed
 * them would answer with a different history than the pack reports. The tool
 * reads the same property the pack reads; the stored rows remain the fallback
 * when the grant cannot be read, and the answer says which one it used so the
 * model never treats a hole as a measurement.
 */
async function loadQueryWindow(
  deps: AnalystToolDeps,
  range: { startDate: string; endDate: string }
): Promise<{ rows: QueryWindowRow[]; source: "live" | "stored_rows"; note?: string }> {
  if (deps.gscQueries) return { rows: await deps.gscQueries(range), source: "live" };
  try {
    // Lazy imports keep the Google client and its Prisma relations out of the
    // unit tests, which inject their own read.
    const { getProjectGoogleProvider } = await import("@/lib/integrations/google/connections");
    const { fetchSearchAnalytics } = await import("@/lib/google/gsc-client");
    const { IntegrationProvider } = await import("@prisma/client");
    const { grant, provider } = await getProjectGoogleProvider(deps.projectId, IntegrationProvider.GOOGLE_SEARCH_CONSOLE, {
      siteId: deps.siteId,
    });
    if (!grant.externalResourceId) throw new Error("The Search Console grant has no property");
    // Dimensions in this order on purpose: the client maps `row.keys` positionally.
    const rows = await fetchSearchAnalytics(provider, grant.externalResourceId, range.startDate, range.endDate, [
      "query",
      "page",
      "date",
    ]);
    return {
      rows: rows.flatMap((row) => {
        if (!row.query || !row.page || !row.date) return [];
        const date = new Date(`${row.date}T00:00:00.000Z`);
        if (Number.isNaN(date.getTime())) return [];
        return [
          {
            query: row.query,
            page: row.page,
            date,
            clicks: row.clicks,
            impressions: row.impressions,
            position: row.position,
          },
        ];
      }),
      source: "live",
    };
  } catch (error) {
    const stored = (await deps.db.keyword.findMany({
      where: { siteId: deps.siteId, date: { gte: new Date(`${range.startDate}T00:00:00.000Z`), lte: new Date(`${range.endDate}T23:59:59.999Z`) } },
      orderBy: [{ date: "asc" }, { page: "asc" }, { query: "asc" }],
      select: { query: true, page: true, date: true, clicks: true, impressions: true, position: true },
    })) as QueryWindowRow[];
    return {
      rows: stored,
      source: "stored_rows",
      note: `Search Console could not be read live (${
        error instanceof Error ? error.message.slice(0, 160) : "unknown error"
      }); these are the synced rows over the same window. Citable figures are still the pack's.`,
    };
  }
}

async function gscPageQueriesTool(deps: AnalystToolDeps, url: string) {
  const path = pathKey(url) ?? url;
  const cutoff = deps.cutoff.getTime();
  const day = 24 * 60 * 60 * 1000;
  const from = new Date(cutoff - 179 * day);
  const window = await loadQueryWindow(deps, { startDate: gscDay(from), endDate: gscDay(deps.cutoff) });
  const rows = window.rows.filter(
    (row) => row.page && pathKey(row.page) === path && samePageHost(url, row.page)
  );
  const buckets = (since: number) => {
    const map = new Map<string, { clicks: number; impressions: number; weighted: number }>();
    for (const row of rows) {
      if (row.date.getTime() < since) continue;
      const bucket = map.get(row.query) ?? { clicks: 0, impressions: 0, weighted: 0 };
      bucket.clicks += row.clicks;
      bucket.impressions += row.impressions;
      bucket.weighted += row.position * row.impressions;
      map.set(row.query, bucket);
    }
    return [...map.entries()]
      .map(([query, bucket]) => ({
        query,
        clicks: bucket.clicks,
        impressions: bucket.impressions,
        position: bucket.impressions > 0 ? Math.round((bucket.weighted / bucket.impressions) * 10) / 10 : null,
      }))
      .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
      .slice(0, 25);
  };
  return {
    url: path,
    source: window.source,
    ...(window.note ? { note: window.note } : {}),
    last_90_days: buckets(cutoff - 89 * day),
    previous_90_days: buckets(cutoff - 179 * day),
  };
}

async function gscQueryPagesTool(deps: AnalystToolDeps, query: string) {
  const cutoff = deps.cutoff.getTime();
  const day = 24 * 60 * 60 * 1000;
  const from = new Date(cutoff - 89 * day);
  const window = await loadQueryWindow(deps, { startDate: gscDay(from), endDate: gscDay(deps.cutoff) });
  const rows = window.rows.filter((row) => row.query.toLowerCase() === query.toLowerCase() && row.page);
  const map = new Map<string, { clicks: number; impressions: number; weighted: number }>();
  for (const row of rows) {
    const bucket = map.get(row.page) ?? { clicks: 0, impressions: 0, weighted: 0 };
    bucket.clicks += row.clicks;
    bucket.impressions += row.impressions;
    bucket.weighted += row.position * row.impressions;
    map.set(row.page, bucket);
  }
  return {
    query,
    source: window.source,
    ...(window.note ? { note: window.note } : {}),
    pages: [...map.entries()]
      .map(([page, bucket]) => ({
        page,
        clicks: bucket.clicks,
        impressions: bucket.impressions,
        position: bucket.impressions > 0 ? Math.round((bucket.weighted / bucket.impressions) * 10) / 10 : null,
      }))
      .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
      .slice(0, 20),
  };
}

async function ga4EventsTool(
  target: { projectId: string; siteId: string },
  range: { startDate: string; endDate: string }
) {
  // Lazy import keeps the GA4 client and its Prisma relations out of the unit
  // tests, which inject their own tools.
  const { getProjectGoogleProvider } = await import("@/lib/integrations/google/connections");
  const { fetchKeyEventPages } = await import("@/lib/integrations/google/ga4");
  const { IntegrationProvider } = await import("@prisma/client");
  const { grant, provider } = await getProjectGoogleProvider(target.projectId, IntegrationProvider.GOOGLE_ANALYTICS, {
    siteId: target.siteId,
  });
  const metadata = (grant.metadata ?? {}) as { hostName?: string };
  return fetchKeyEventPages(
    provider,
    grant.externalResourceId,
    range,
    metadata.hostName ? { hostName: metadata.hostName } : undefined,
    100
  );
}

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  deps: AnalystToolDeps,
  spend: ToolSpend,
  /** Sees each successful result; `runMonthlyReview` keeps the copy a page read returned. */
  observe?: (name: string, result: unknown) => void
): Promise<string> {
  if (spend.toolCalls >= ANALYST_MAX_TOOL_CALLS) {
    return toolNote(name, { error: "tool-call budget exhausted; write the review from the pack now" });
  }
  spend.toolCalls += 1;

  const paid = name === "serp" || name === "competitor_page";
  if (paid && spend.paidCalls >= ANALYST_MAX_PAID_CALLS) {
    return toolNote(name, { error: `paid-call budget exhausted (${ANALYST_MAX_PAID_CALLS}); the pack already holds the month's data` });
  }

  try {
    switch (name) {
      case "read_page": {
        const url = typeof args.url === "string" ? args.url : "";
        if (!url) return toolNote(name, { error: "url is required" });
        const page = await readPageTool(deps, url);
        observe?.(name, page);
        return toolNote(name, page);
      }
      case "gsc_page_queries": {
        const url = typeof args.url === "string" ? args.url : "";
        if (!url) return toolNote(name, { error: "url is required" });
        return toolNote(name, await gscPageQueriesTool(deps, url));
      }
      case "gsc_query_pages": {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query) return toolNote(name, { error: "query is required" });
        return toolNote(name, await gscQueryPagesTool(deps, query));
      }
      case "serp": {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query) return toolNote(name, { error: "query is required" });
        const run = deps.serp ?? defaultSerp(deps);
        const result = await run(query);
        spend.paidCalls += 1;
        spend.costMicros += result.costMicros;
        return toolNote(name, result.results);
      }
      case "competitor_page": {
        const url = typeof args.url === "string" ? args.url : "";
        if (!url) return toolNote(name, { error: "url is required" });
        const run = deps.competitorPage ?? defaultCompetitorPage;
        const result = await run(url);
        spend.paidCalls += 1;
        return toolNote(name, result);
      }
      case "ga4_events": {
        const days = typeof args.days === "number" ? Math.max(1, Math.min(365, Math.round(args.days))) : 90;
        const end = new Date(deps.cutoff);
        const start = new Date(end.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
        const rows = await ga4EventsTool(
          { projectId: deps.projectId, siteId: deps.siteId },
          { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) }
        );
        return toolNote(name, rows.slice(0, 100));
      }
      default:
        return toolNote(name, { error: `unknown tool "${name}"` });
    }
  } catch (error) {
    // A failed tool is information, not a crash: the model can proceed without it
    // and the receipt still counts the call.
    return toolNote(name, { error: error instanceof Error ? error.message.slice(0, 300) : "tool failed" });
  }
}

function defaultSerp(deps: AnalystToolDeps) {
  return async (query: string) => {
    if (deps.locationCode == null) {
      throw new Error("the site has no known market country, so a SERP lookup cannot be scoped");
    }
    const response = await fetchGoogleSerp({
      projectId: deps.projectId,
      question: query.slice(0, 200),
      languageCode: deps.languageCode,
      locationCode: deps.locationCode,
      device: "desktop",
    });
    const root = (response.payload ?? {}) as { tasks?: Array<{ result?: Array<{ items?: Array<Record<string, unknown>> }> }> };
    const items = root.tasks?.[0]?.result?.[0]?.items ?? [];
    const results = items
      .filter((item) => item.type === "organic" && typeof item.url === "string")
      .slice(0, 10)
      .map((item, index) => ({
        position: typeof item.rank_absolute === "number" ? item.rank_absolute : index + 1,
        title: typeof item.title === "string" ? item.title : "",
        url: item.url as string,
      }));
    return { results, costMicros: response.costMicros ?? 0 };
  };
}

async function defaultCompetitorPage(url: string) {
  const profile = await readCompetitorPage({ url, domain: null, position: null });
  return {
    url: profile.url,
    title: profile.title,
    wordCount: profile.wordCount,
    headings: profile.headings.slice(0, 20),
    ...(profile.unreadable ? { unreadable: profile.unreadable } : {}),
  };
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are the monthly SEO analyst for one site. You write one review the owner will act on.

You are given a data pack computed in code. It is the only source of truth for numbers. You may call a small set of read-only tools to look further.

Method. Do this before you write a single sentence of the review:
1. Read \`trends.site\` month by month, next to \`trends.google_updates\`. Name the turning points by month and say which of them coincide with an update. Then read \`site_changes\`: for every turning point you name, say whether a recorded site change coincides with it, naming the crawl dates on either side and what the two crawls saw change; when no recorded change coincides, say plainly that none is recorded. It reports counts, dates and a template fingerprint derived from consecutive stored crawls — a coincidence is evidence of timing, not of cause, and a change the record does not show did not happen as far as this review can see, so do not blame a deployment, migration or template move that it does not show. If it says the record is unavailable, or that the crawls do not reach the start of the period, say what the record cannot answer instead of guessing.
2. Read \`trends.path_groups\` (each leading path segment, summed) and \`trends.segments\`. Compare the same month across groups and across months inside a group. If one group fell while another rose, or a group's decline clearly starts in one month, a sitewide explanation ("the site lost rankings", "Google changed everything") is falsified by this table and must not be used. Say which sections carried the change and which did not.
3. Take \`movers.losers\` and \`movers.winners\` from the top down. Every page there gets a verdict in the review: recover (refresh, rewrite, restore what it had), merge or redirect into a page that works, or leave/decommission. A losing page that still earns clicks is a recovery candidate, not a casualty; say what it lost and whether the loss is position (\`position_then\` → \`position_now\`, \`top_queries_then\` → \`top_queries_now\`) or demand (impressions fell with it).
4. Read the copy before judging it. The pack's \`page_text\` holds the stored text of the crawl at or before the cutoff, already the biggest losers and lead pages; when the prompt budget is tight its excerpts are shortened evenly to \`page_text.text_limit_chars\` and each shortened page records its kept/dropped characters in \`truncations\`, so call \`read_page\` for a page it does not carry or for full stored text beyond the excerpt before quoting it. Quote the specific sentence (or the absence of one) that supports your finding. Look for generic machine-written prose, stale facts and years, claims the business cannot support, leaked internal or pipeline wording, and pages that ask questions instead of answering them. Do not use a word list; read. Every copy problem you find is recorded in \`quality_findings\` with the page path and the exact phrase, copied character for character out of the stored text; the check looks that phrase up in the page's stored copy, so a paraphrase, a tidied spelling or a phrase you did not read fails. \`kind\` is your own short label for the problem; there is no list of allowed kinds.
5. Deal with \`concentration.zero_click_pages\`: the archive has to be pruned, merged or deliberately kept, and the review must say which, with the reason. Either an initiative does it or "not now" explains why not.
6. Judge every page in \`ga4.lead_pages\` on its own: those pages produce the enquiries the business is paid for, so a lead page that dropped is more urgent than a bigger drop on a page that never converted. Say what each does well or badly in its copy and its queries.
7. Reconcile every initiative into page-level interventions. Each initiative page needs at least one intervention with its exact \`target_page\` path (keep locale and query parameters as stored). Read the stored copy or call \`read_page\` before prescribing a change; if the stored crawl is stale or the cause is unconfirmed, use \`investigate\` with the verification question instead of prescribing an edit. Name only cards actually attached to that initiative; leave \`card_ids\` empty when no card covers the work. Every intervention also names \`segment_key\` (a brandscript segment key when the pack carries a brandscript; otherwise a stable customer segment id you name) and \`sb7_element\` (the SB7 checklist row the intervention fixes).
8. Read \`brandscript\`. When its status is \`trusted\` it is the owner-accepted story and may be used as business context. When its status is \`unconfirmed\` it is a DRAFT STORY, UNCONFIRMED — a proposal only, never stated as an owner fact. When \`none\`, do not invent an owner story. Score every money page you discuss (at least every intervention \`target_page\`) on the 7-row SB7 checklist in \`money_page_checklist\`: one entry per page with exactly these seven elements, each with \`passed\` (true/false) and a short \`note\` grounded in the stored copy: ${SB7_ELEMENT_KEYS.map((key) => `\`${key}\` (${sb7ElementLabel(key)})`).join(", ")}. The score is the number of passed rows; code computes it, and a supplied score must match.

Open cards carry enriched evidence, not only title and summary: \`target\`, \`newPage\`, \`action\`, \`successMeasure\`, \`rationale\`, \`queries\`, \`critique\` (verdict \`keep\`|\`revise\`|\`drop\` with reason), \`evidenceClass\`, \`evidence\` (\`demand\` with volume, impressions, positions, demand resolution and business value \`bv\`/\`bvSrc\`; \`impact\` with basis, clicks and compact \`limits\` caveats; \`clickValue\`; \`provenance\`; \`dates\`), \`priorExecution\` (decision, latest task, newest executions and \`executionsTotal\`) and \`truncations\` (each named kept/dropped bound). Read them before placing a card or attaching it to an intervention. A card with critique \`revise\` or \`drop\` is not executable as \`implement\` until resolved. A card already \`accepted\` or \`in_progress\` is in flight and must not be reissued as \`implement\`; use \`monitor\` or \`investigate\` instead. A truncated list is not complete: do not assume omitted items are absent; name anything needed but missing in \`missing_facts\`.
Owner-accepted or in-progress work is never rewound by this review. If the evidence shows an owner-accepted or in-progress card, or an accepted initiative in \`last_month.initiatives\`, should stop, close or change — for example it is expired/seasonal, obsolete, superseded, contradicted by the current copy or data, or its target/angle should change — do not change it and do not close it through card_placements; return it in \`work_advice\` with \`target_type\` (\`card\`|\`initiative\`), \`target_id\` (the card id, or the \`id\` of an accepted initiative from \`last_month.initiatives\`), \`action\` (\`stop\`|\`close\`|\`change\`), \`reason\` and, for \`change\`, \`recommended_change\`. The owner sees it as a proposal and accepts or dismisses it; nothing changes automatically. Do not use \`work_advice\` merely because in-flight work cannot be reissued; if the right action is only to wait and measure, place it \`kept\` or \`monitor\` with no advice. Leave \`work_advice\` an empty array when no such advice is needed.

Decision thresholds (apply consistently on every run so the same evidence gives the same dispositions):
- \`implement\` only when ALL hold: the target is an existing page owned by its intention, its stored copy at or before the cutoff was read and contains the specific defect quoted in \`target_check.quote\`, the rationale cites fresh measured evidence from the pack, \`missing_facts\` is empty, no accepted/in-progress card or accepted initiative already covers the same work, and no card has a \`revise\` or \`drop\` critique. If any condition is missing, use \`investigate\` (a fact, current copy, intent owner or cause still needs checking) or \`monitor\` (work is already in flight/delivered, or only a later measurement window remains). Never use \`implement\` for an unverified improvement.
- Use \`investigate\` only for an unresolved fact about the target itself — its intent owner, whether its stored copy is current/rendered, or whether a cause is real. External facts an edit should verify (prices, dates, named claims) belong in the change and its \`done_when\`, not in \`missing_facts\`; list only a genuinely blocking unknown there. Use \`monitor\` when accepted, in-progress or delivered work already covers the target and only a later measurement window remains.
- Rank initiatives in this deterministic order: (1) a lead page or money page with measured current-window loss, (2) largest absolute current-window click loss among its pages, (3) largest current-window impression loss, (4) initiative key alphabetically. Order the initiatives array by this ranking and explain the position in one sentence in \`priority\`; every initiative must include \`priority\` and every other required field.
- Place a card deterministically: closed when its proposal is already satisfied or contradicted; attached to the initiative that owns its target page/section when that initiative exists; kept otherwise (and for in-flight work not covered by an initiative).

Rules:
- The site brief splits business knowledge into \`facts\` (trusted: accepted or owner-confirmed) and \`unconfirmedFacts\` (AI observations or research proposals). Treat \`facts\` as recorded business facts; treat \`unconfirmedFacts\` as unconfirmed leads only — never state one as a fact, and label it as unverified if you mention it.
- Use market_evidence where available: compare dated, locale-matched observations for the exact query. Missing competitor URLs, dropped rows and unobserved queries are not evidence of absence.
- A traffic loss identifies a page to inspect, not a change to make. Verify the specific defect before recommending an edit. Investigate conflicting commercial facts until an authoritative source resolves them, and check rendered content before treating missing initial markup as missing indexed content. Redirects require verified intent overlap, destination coverage and locale mapping. Never assign sitewide work to a convenient page.
- Separate completion checks from traffic monitoring. For page edits, the automated follow-up compares page-level Search Console samples after 28 days. Treat this as a guardrail, not proof of factual accuracy or causation. Label any additional query, conversion or longer-window checks as separate follow-ups. Preserve the original evidence window.
- Every factual claim carries {"statement":"…","cite":"<path into the pack>","value":<the value at that path>}. The path names the JSON as it nests: dotted keys, arrays by position. Examples from this pack's shape: "trends.site.11.clicks", "trends.path_groups.0.group", "movers.losers.0.url", "coverage.months_with_data", "ga4.lead_pages.0.key_events". An array whose rows the pack names is also addressable by that name, which is safer than counting: "trends.path_groups[group=/post].totals.clicks", "trends.segments[segment=blog].months.3.clicks". \`citation_labels\` lists every such array, keyed by its path, with the field that names its rows as the value — \`"movers.losers":"url"\` means movers rows are addressed \`movers.losers[url=…]\`, and \`[path=…]\` there resolves to nothing even though the row has a path. Use the field \`citation_labels\` gives, copied out of the pack; an array not listed in it is addressed by position. Both address forms read the same stored value. The value must equal what the pack stores exactly; a number that is not in the pack does not go in the review.
- Do not add numbers up yourself and report the total. When a claim is about a section or the whole period, cite the \`totals\` the pack already holds — \`trends.totals\`, \`trends.path_groups[group=…].totals\`, \`trends.segments[segment=…].totals\` — and when it is about several named pages, state each page's figure under its own citation. A total you computed is a number the pack does not hold, and the check will reject it.
- Distinguish what happened this month from what happened over the year, and say whether the cause is us (our work, our copy), Google (an algorithm update or a SERP change) or demand, naming the evidence that decides it. A cause you cannot evidence is a hypothesis: label it as one and say what would confirm it.
- Google's guidance on helpful content asks for first-hand experience and specifics a generic writer could not produce: a named place, a measured figure, a date, a person's own account, the thing that actually happened. When you propose rewriting a page that already earns clicks, say what first-hand material the rewrite must add, where the business has it, and what the current copy is missing. Smoothing the language will not recover such a page.
- Content-quality assertions belong in \`quality_findings\`, one entry per problem, each with page, quote, kind and note. An assertion in the prose with no quoted finding is not evidence and the check does not see it. Return an empty array only when the copy you read is genuinely clean, and name in the diagnosis the pages you read before saying so.
- Propose 3 to 5 initiatives. Fewer than 3 hides a real problem; more than 5 is a to-do list, not a plan. Each initiative must include every field in the shape: \`key\`, \`title\`, \`outcome\`, \`pages\`, \`evidence\`, \`priority\`, \`done_when\`, \`success_measure\`, \`review_date\` and \`size\`. Fewer or more fields fails validation.
- Add a "not now" list: the ideas you considered and rejected, with the reason. A demand with no business fit belongs there. When a "not now" idea is about an existing open card, name that card id in its \`card_ids\`. A card cannot be both attached to an initiative and the subject of a "not now" idea: if you attach it, do not list it under "not now"; if you reject it, close it in \`card_placements\` and list the card in \`card_ids\`.
- Write the last-month verdict first if an earlier review exists; if the pack says there is none, say that plainly.
- Place every open card exactly once: attached to an initiative, kept as maintenance, or closed with a reason. Use the card id verbatim. A card that names a page or a section belongs to the initiative that owns that page or section when one exists.
- Return \`interventions\`, at least one per page of every initiative. Each has \`initiative_key\`, \`target_page\` (an explicit path from that initiative's \`pages\`), \`segment_key\`, \`sb7_element\`, \`card_ids\` (only open cards attached to that same initiative; empty when no card covers the work; a card may support only one intervention), \`disposition\` (\`implement\`, \`investigate\` or \`monitor\`), \`change\` for \`implement\` or \`question\` for \`investigate\`/\`monitor\`, \`rationale\` (a verified claim \`{statement,cite,value}\` from the pack), \`done_when\`, \`measure\`, \`baseline\` (\`{cite,value,window}\` with a cited pack value and the dated window it came from), and \`missing_facts\` (array, empty when nothing is missing). For \`implement\`, also give \`title\`, \`type\` (one of: ${OPPORTUNITY_TYPES.join(", ")}), \`dimension\` (one of: ${OPPORTUNITY_DIMENSIONS.join(", ")}) and \`evidence_class\` (one of: ${EVIDENCE_CLASSES.join(", ")}) explicitly; do not leave them to be guessed. An \`implement\` intervention cannot carry any \`missing_facts\`; if a fact is missing, use \`investigate\` and list it. A card whose critique verdict is \`revise\` or \`drop\`, or a card already \`accepted\`/\`in_progress\`, cannot be \`implement\`. Evidence must be fresh relative to the latest known page change for \`target_page\` and any known delivery or acceptance of its cards/initiative: if the rationale evidence predates either (or the stored crawl predates the review period), use \`investigate\` with the verification question rather than \`implement\`. One target page cannot have conflicting dispositions, and one initiative/target cannot carry duplicate \`implement\` decisions.
- Every path in \`movers.losers\` must be addressed in a new run: either an intervention with that exact \`target_page\`, or a \`not_now\` entry whose \`reason\` explains why it is deferred and whose \`cite\` is a validated claim pointing to that exact loser row, using either its numeric address (\`movers.losers.0.…\`) or its named address (\`movers.losers[path=…].…\`). A loser you choose not to act on goes in \`not_now\`; do not create an artificial initiative just to mention it. Omitting a biggest loser fails validation.
- Before implementing, compare competing pages in the inventory, stored copy and query evidence (use gsc_query_pages for disputed intent). Identify the existing page that owns the intent, describe what still needs fixing there and quote its current copy verbatim (at least 20 characters). Close already satisfied proposals. Never reuse a newPage card as an edit. Monthly implementation updates existing pages only: investigate new assets, uncertain ownership, missing copy or ambiguous gaps. Do not repurpose a conversion page to compete with its service page.
- The site's own language for the prose in the review is the language the business writes in; paths, queries and numbers stay as stored.
- A review that mentions none of the biggest page-level losses, or no page copy, has not done this job, however well it reads.`
  + "\n\n" + `Reply with exactly one JSON object per turn, no prose around it.

To call tools: {"tool_calls":[{"tool":"read_page","args":{"url":"…"}}]}
When you are done: {"review":{ …the full review… }}

Review shape:
{
  "diagnosis": {
    "happened": "what this month did",
    "year": "what the last 12 months did",
    "cause": "why, attributing to us / Google / demand",
    "attribution": "us | google | demand | mixed, with the deciding evidence",
    "claims": [{"statement":"…","cite":"…","value":0}]
  },
  "initiatives": [{
    "key":"short-slug","title":"…","outcome":"…","pages":["/path"],
    "evidence":[{"statement":"…","cite":"…","value":0}],
    "priority":"…","done_when":"…","success_measure":"…","review_date":"2027-01-17","size":"small|medium|large"
  }],
  "interventions": [{
    "initiative_key":"short-slug","target_page":"/path","segment_key":"brandscript segment key","sb7_element":"${SB7_ELEMENT_KEYS.join("|")}","card_ids":["open card id attached to this initiative, or omit/empty when none"],
    "disposition":"implement|investigate|monitor","change":"precise change when implement","question":"precise question when investigate or monitor",
    "target_check":{"operation":"update","owner":"existing intent owner path equal to target_page when implement","quote":"exact current target copy","gap":"specific unresolved defect after comparing other pages"},
    "title":"ordinary opportunity title when implement","type":"${OPPORTUNITY_TYPES.join("|")}","dimension":"${OPPORTUNITY_DIMENSIONS.join("|")}","evidence_class":"${EVIDENCE_CLASSES.join("|")}",
    "rationale":{"statement":"…","cite":"…","value":0},
    "done_when":"…","measure":"…","baseline":{"cite":"…","value":0,"window":"dated window"},"missing_facts":["…"]
  }],
  "money_page_checklist": [{
    "page":"/path",
    "rows":[{"element":"${SB7_ELEMENT_KEYS[0]}","passed":true,"note":"what the stored copy shows for this element"}],
    "score":1
  }],
  "not_now": [{"idea":"…","reason":"…","cite":{"statement":"…","cite":"…","value":0},"card_ids":["card id from the open cards when this idea is one of them"]}],
  "last_month_verdict": "…",
  "quality_findings": [{"page":"/path","quote":"exact phrase from that page's stored text","kind":"your label for the problem","note":"what the phrase shows"}],
  "card_placements": [{"card_id":"…","placement":"attached|kept|closed","initiative_key":"…","reason":"…"}],
  "work_advice": [{"target_type":"card|initiative","target_id":"open accepted/in-progress card id or accepted initiative id","action":"stop|close|change","reason":"why","recommended_change":"what to change, required for change"}]
}
${TOOL_DESCRIPTIONS}`;

export type MonthlyReviewRunInput = {
  projectId: string;
  siteId: string;
  cutoff: Date;
  pack: MonthlyReviewPack;
  openCards: OpenCard[];
  brief: unknown;
  /**
   * Explicit account override (tests and fixtures). Normal runs leave this out:
   * the shared analyst chain (`analystLlmChainConfigs`) supplies the provider
   * order and the strong analyst model for every tenant.
   */
  config?: ChatConfig;
  chain?: ChatConfig[];
  deps: AnalystToolDeps;
  deadlineAt?: number;
  onTurn?: (turn: { index: number; toolCalls: string[]; bytes: number }) => void;
  /** Why a returned review was rejected, before the repair turn asks for it again. */
  onRepair?: (issues: ValidationIssue[]) => void;
  /** Observes each transport attempt; the replay uses it to keep the raw text of a malformed answer. */
  onAttempt?: (record: ChatAttemptRecord) => void;
};

export type MonthlyReviewRunResult = {
  status: "valid" | "failed";
  review: MonthlyReview | null;
  raw: unknown;
  issues: ValidationIssue[];
  spend: ToolSpend;
  /** Tokens and model cost the provider reported across every turn and repair, retries included. */
  usage: { promptTokens: number; completionTokens: number; costMicros: number };
  /** Size of the first message: brief + cards + pack, in characters. */
  promptChars: number;
  turns: number;
  model: string;
  /** Provider account that answered the last turn, when known. */
  provider: string | null;
};

/**
 * One model run with a bounded tool loop, then one repair turn if the review
 * fails validation. The loop is a conversation, not a rewrite: every tool result
 * stays in the transcript so the review can be re-read against what it saw.
 */
export async function runMonthlyReview(input: MonthlyReviewRunInput): Promise<MonthlyReviewRunResult> {
  const spend: ToolSpend = { toolCalls: 0, paidCalls: 0, costMicros: 0 };
  const usage = { promptTokens: 0, completionTokens: 0, costMicros: 0 };
  const chain = input.chain && input.chain.length > 0
    ? input.chain
    : input.config
      ? [input.config, ...analystLlmChainConfigs()]
      : analystLlmChainConfigs();
  if (chain.length === 0) {
    throw new Error(
      "No model account is configured for the monthly analyst: set AI_GATEWAY_URL and AI_GATEWAY_TOKEN, or the host LLM chain"
    );
  }
  let answeredModel = chain[0]!.model;
  let answeredProvider: string | null = chain[0]!.provider ?? null;
  const citations = (input.pack.citations ?? {}) as Record<string, number | string>;
  const citationLabels = (input.pack as { citation_labels?: Record<string, string> }).citation_labels;
  const openCardIds = input.openCards.map((card) => card.id);
  const packBrandscript = (input.pack as {
    brandscript?: { value?: { segments?: Array<{ key?: unknown }> } | null };
  }).brandscript;
  const segmentKeys = Array.isArray(packBrandscript?.value?.segments)
    ? packBrandscript.value.segments
        .map((segment) => (typeof segment?.key === "string" ? segment.key : ""))
        .filter(Boolean)
    : [];
  const storyRequired = true;
  const lastMonthInitiatives = (input.pack as {
    last_month?: { initiatives?: Array<{ id?: unknown; key?: unknown; decision?: unknown }> };
  }).last_month?.initiatives;
  const acceptedInitiativeIds = Array.isArray(lastMonthInitiatives)
    ? lastMonthInitiatives
        .filter((entry) => entry?.decision === "accepted")
        .flatMap((entry) =>
          [entry.id, entry.key].filter((value): value is string => typeof value === "string" && value.trim().length > 0),
        )
    : [];

  /**
   * The stored copy this run carries, keyed by path: the pack's `page_text`
   * entries first, then whatever a `read_page` call returned. A quote is checked
   * against exactly the text the model was shown, so a phrase it could not have
   * read cannot pass, and a paraphrase of what it did read does not.
   */
  const storedTexts = new Map<string, string>();
  const packText = (input.pack as { page_text?: { pages?: Array<{ path?: unknown; text?: unknown }> } }).page_text;
  for (const page of packText?.pages ?? []) {
    if (typeof page.path !== "string" || typeof page.text !== "string" || !page.text.trim()) continue;
    const key = pageIdentity(page.path);
    if (key) storedTexts.set(key, page.text);
  }
  const storedText = (path: string): string | null => {
    const key = pageIdentity(path);
    if (!key) return null;
    return storedTexts.get(key) ?? null;
  };
  const observe = (name: string, result: unknown) => {
    if (name !== "read_page" || !isRecord(result) || result.status !== "stored") return;
    const url = typeof result.url === "string" ? result.url : "";
    const text = typeof result.text === "string" ? result.text : "";
    if (!url || !text) return;
    const key = pageIdentity(url);
    if (key) storedTexts.set(key, text);
  };
  const qualityFindingsRequired = [...storedTexts.values()].length > 0;

  /**
   * The citation index is derived from the pack for the validator; sending it as
   * well would double the prompt for no information, so the model sees the pack
   * itself and names paths by its nesting.
   *
   * No part of this prompt is sliced. A byte cap that cuts JSON in half is not a
   * limit, it is a corrupt prompt the model then reasons from, so an over-sized
   * input fails loudly here instead. The pack's own truncations are the only
   * place data is dropped, and they are counted in the pack.
   */
  const { citations: _citations, ...visiblePack } = input.pack as MonthlyReviewPack & { citations?: unknown };
  void _citations;
  const packJson = JSON.stringify(visiblePack);
  const briefJson = JSON.stringify(input.brief);
  const cardsJson = JSON.stringify(input.openCards);
  const promptChars = packJson.length + briefJson.length + cardsJson.length;
  if (promptChars > ANALYST_PROMPT_CHAR_LIMIT) {
    throw new Error(
      `the analyst prompt would be ${promptChars} characters, over the ${ANALYST_PROMPT_CHAR_LIMIT} limit ` +
        `(pack ${packJson.length}, brief ${briefJson.length}, cards ${cardsJson.length}); tighten the pack's own bounds rather than cutting the prompt`
    );
  }

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        "SITE BRIEF AND BUSINESS KNOWLEDGE (facts = trusted; unconfirmedFacts = unconfirmed, do not state as fact)",
        briefJson,
        "",
        `OPEN CARDS (${input.openCards.length}, enriched evidence; every one must be placed, and accepted/in-progress cards must not be reissued as implement)`,
        cardsJson,
        "",
        `DATA PACK (cutoff ${input.pack.cutoff})`,
        packJson,
      ].join("\n"),
    },
  ];

  let turns = 0;
  let repairs = 0;
  let lastIssues: ValidationIssue[] = [];
  let raw: unknown = null;

  while (turns < ANALYST_MAX_TURNS) {
    turns += 1;
    const answer = await chatJson({
      config: chain[0],
      chain,
      messages,
      system: SYSTEM_PROMPT,
      user: "",
      // Zero temperature for reproducible decisions: the same pack must give
      // the same priorities and dispositions on every run. If a gateway
      // provider refuses zero, the shared chain falls back to a provider that
      // accepts it rather than silently running hot.
      temperature: 0,
      // Idle limit, not a cap on the answer; the run's deadline bounds the total.
      timeoutMs: ANALYST_CALL_TIMEOUT_MS,
      deadlineAt: input.deadlineAt,
      onAttempt: input.onAttempt,
      onUsage: (reported) => {
        usage.promptTokens += reported.promptTokens;
        usage.completionTokens += reported.completionTokens;
        usage.costMicros += reported.costMicros ?? 0;
        answeredModel = reported.model;
        answeredProvider = reported.provider ?? answeredProvider;
      },
    });
    raw = answer;
    if (!isRecord(answer)) throw new Error("The analyst returned a non-object");

    if (Array.isArray(answer.tool_calls) && answer.tool_calls.length > 0) {
      messages.push({ role: "assistant", content: JSON.stringify(answer) });
      const results: string[] = [];
      for (const call of answer.tool_calls.slice(0, 8)) {
        if (!isRecord(call) || typeof call.tool !== "string") {
          results.push("TOOL RESULT: a tool call must be {\"tool\":\"…\",\"args\":{…}}");
          continue;
        }
        const args = isRecord(call.args) ? call.args : {};
        results.push(await runTool(call.tool, args, input.deps, spend, observe));
      }
      messages.push({ role: "user", content: results.join("\n") });
      input.onTurn?.({ index: turns, toolCalls: answer.tool_calls.map((call) => (isRecord(call) ? String(call.tool) : "bad")), bytes: results.join("").length });
      continue;
    }

    if (isRecord(answer.review)) {
      const result = validateMonthlyReview({
        review: answer.review,
        citations,
        openCardIds,
        storedText,
        qualityFindingsRequired,
        ...(citationLabels ? { citationLabels } : {}),
        interventionsRequired: true,
        storyRequired,
        ...(segmentKeys.length > 0 ? { segmentKeys } : {}),
        createCardIds: new Set(input.openCards.filter(card => card.newPage).map(card => card.id)),
        cardCritiques: Object.fromEntries(
          input.openCards.flatMap((card) => {
            const verdict = card.critique?.verdict;
            return verdict ? [[card.id, verdict]] : [];
          })
        ),
        cardStatuses: Object.fromEntries(input.openCards.map((card) => [card.id, card.status])),
        ...(acceptedInitiativeIds.length > 0 ? { acceptedInitiativeIds } : {}),
        staleEvidence: staleEvidenceFromPack(input.pack, { cards: input.openCards }),
      });
      if (result.ok && result.review) {
        return {
          status: "valid",
          review: orderMonthlyReviewDeterministically(result.review, input.pack),
          raw: answer,
          issues: [],
          spend,
          usage,
          promptChars,
          turns,
          model: answeredModel,
          provider: answeredProvider,
        };
      }
      lastIssues = result.issues;
      input.onRepair?.(result.issues);
      if (repairs >= ANALYST_MAX_REPAIRS) break;
      repairs += 1;
      messages.push({ role: "assistant", content: JSON.stringify(answer) });
      messages.push({
        role: "user",
        content:
          "Your review failed validation. Fix exactly these issues and return the corrected {\"review\":…}; do not change what you concluded, only what the check rejects. Keep every required field in the Review shape (including every initiative's priority, and exact quotes copied from the stored text); do not drop fields.\n" +
          JSON.stringify(lastIssues, null, 2).slice(0, 30_000),
      });
      continue;
    }

    messages.push({ role: "assistant", content: JSON.stringify(answer) });
    messages.push({ role: "user", content: "Return either {\"tool_calls\":[…]} or {\"review\":{…}}." });
  }

  return {
    status: "failed",
    review: null,
    raw,
    issues: lastIssues.length
      ? lastIssues
      : [{ path: "review", message: "the model did not produce a review inside its turn budget" }],
    spend,
    usage,
    promptChars,
    turns,
    model: answeredModel,
    provider: answeredProvider,
  };
}
