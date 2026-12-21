/**
 * The monthly analyst run (§2 of docs/opportunities-improvement-plan.md).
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
import { readCitation } from "@/lib/reports/monthly-site-review-pack";
import type { MonthlyReviewPack } from "@/lib/reports/monthly-site-review-pack";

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
  not_now: Array<{ idea: string; reason: string; cite?: ReviewClaim; card_ids?: string[] }>;
  last_month_verdict: string;
  /** Copy problems, each quoting the page; empty when the sampled copy was clean. */
  quality_findings: QualityFinding[];
  card_placements: CardPlacement[];
};

/** A quote shorter than this proves nothing: it could match by accident. */
export const QUALITY_QUOTE_MIN_CHARS = 20;

export type OpenCard = {
  id: string;
  title: string;
  summary: string;
  type: string;
  dimension: string;
  status: string;
  scoreValue: number | null;
  detectedBy: string;
  firstDetectedAt: string;
};

export type ValidationIssue = { path: string; message: string };

const SIZES = new Set(["small", "medium", "large"]);
const PLACEMENTS = new Set(["attached", "kept", "closed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

  const ok = issues.length === 0 && diagnosis !== null;
  return {
    ok,
    issues,
    review: ok
      ? {
          diagnosis: diagnosis as MonthlyReview["diagnosis"],
          initiatives,
          not_now: notNow,
          last_month_verdict: review.last_month_verdict as string,
          quality_findings: findings,
          card_placements: placements,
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
 * The one path a URL or a path denotes, without the trailing slash.
 *
 * Tools are asked for a page and must answer about *that* page. A database
 * `endsWith` match says only that two URLs share a tail, so `/es/blog/a` answers
 * a request for `/blog/a` — a different page, in a different language, and the
 * analyst quotes copy it did not mean to judge. The exact pathname is the fact.
 */
function pathKey(value: string): string | null {
  let path = value.trim();
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  if (!path.startsWith("/")) return null;
  path = path.replace(/\/+$/, "");
  return path || "/";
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
  // Candidates are the pages whose URL *ends* with the path, which every exact
  // match does and which keeps unrelated pages out of the window. `contains`
  // would drown the root page in every URL on the site and `take` would then cut
  // it off, so a page the crawl holds would be reported missing.
  const pages = (await deps.db.auditPage.findMany({
    where: {
      crawlId: crawl.id,
      OR: [{ url: { endsWith: path } }, { url: { endsWith: `${path}/` } }],
    },
    take: 40,
    select: { url: true, title: true, h1s: true, wordCount: true, contentText: true },
  })) as Array<{ url: string; title: string | null; h1s: unknown; wordCount: number; contentText: string | null }>;
  const exact = pages.filter((page) => pathKey(page.url) === path);
  if (exact.length === 0) {
    // Say which pages do share the tail, so the next call is a deliberate one.
    const similar = pages
      .map((page) => pathKey(page.url))
      .filter((other): other is string => Boolean(other) && other !== path)
      .slice(0, 5);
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
  const rows = window.rows.filter((row) => row.page && pathKey(row.page) === path);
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
4. Read the copy before judging it. The pack's \`page_text\` holds the stored text of the crawl at or before the cutoff, already the biggest losers and lead pages; use \`read_page\` for a page it does not carry. Quote the specific sentence (or the absence of one) that supports your finding. Look for generic machine-written prose, stale facts and years, claims the business cannot support, leaked internal or pipeline wording, and pages that ask questions instead of answering them. Do not use a word list; read. Every copy problem you find is recorded in \`quality_findings\` with the page path and the exact phrase, copied character for character out of the stored text; the check looks that phrase up in the page's stored copy, so a paraphrase, a tidied spelling or a phrase you did not read fails. \`kind\` is your own short label for the problem; there is no list of allowed kinds.
5. Deal with \`concentration.zero_click_pages\`: the archive has to be pruned, merged or deliberately kept, and the review must say which, with the reason. Either an initiative does it or "not now" explains why not.
6. Judge every page in \`ga4.lead_pages\` on its own: those pages produce the enquiries the business is paid for, so a lead page that dropped is more urgent than a bigger drop on a page that never converted. Say what each does well or badly in its copy and its queries.

Rules:
- Every factual claim carries {"statement":"…","cite":"<path into the pack>","value":<the value at that path>}. The path names the JSON as it nests: dotted keys, arrays by position. Examples from this pack's shape: "trends.site.11.clicks", "trends.path_groups.0.group", "movers.losers.0.url", "coverage.months_with_data", "ga4.lead_pages.0.key_events". An array whose rows the pack names is also addressable by that name, which is safer than counting: "trends.path_groups[group=/post].totals.clicks", "trends.segments[segment=blog].months.3.clicks". \`citation_labels\` lists every such array, keyed by its path, with the field that names its rows as the value — \`"movers.losers":"url"\` means movers rows are addressed \`movers.losers[url=…]\`, and \`[path=…]\` there resolves to nothing even though the row has a path. Use the field \`citation_labels\` gives, copied out of the pack; an array not listed in it is addressed by position. Both address forms read the same stored value. The value must equal what the pack stores exactly; a number that is not in the pack does not go in the review.
- Do not add numbers up yourself and report the total. When a claim is about a section or the whole period, cite the \`totals\` the pack already holds — \`trends.totals\`, \`trends.path_groups[group=…].totals\`, \`trends.segments[segment=…].totals\` — and when it is about several named pages, state each page's figure under its own citation. A total you computed is a number the pack does not hold, and the check will reject it.
- Distinguish what happened this month from what happened over the year, and say whether the cause is us (our work, our copy), Google (an algorithm update or a SERP change) or demand, naming the evidence that decides it. A cause you cannot evidence is a hypothesis: label it as one and say what would confirm it.
- Google's guidance on helpful content asks for first-hand experience and specifics a generic writer could not produce: a named place, a measured figure, a date, a person's own account, the thing that actually happened. When you propose rewriting a page that already earns clicks, say what first-hand material the rewrite must add, where the business has it, and what the current copy is missing. Smoothing the language will not recover such a page.
- Content-quality assertions belong in \`quality_findings\`, one entry per problem, each with page, quote, kind and note. An assertion in the prose with no quoted finding is not evidence and the check does not see it. Return an empty array only when the copy you read is genuinely clean, and name in the diagnosis the pages you read before saying so.
- Propose 3 to 5 initiatives. Fewer than 3 hides a real problem; more than 5 is a to-do list, not a plan. Each says the outcome (a measurable end state), the pages, the cited evidence, why it comes first, what "done" looks like, a success measure, a review date and a size.
- Add a "not now" list: the ideas you considered and rejected, with the reason. A demand with no business fit belongs there. When a "not now" idea is about an existing open card, name that card id in its \`card_ids\`. A card cannot be both attached to an initiative and the subject of a "not now" idea: if you attach it, do not list it under "not now"; if you reject it, close it in \`card_placements\` and list the card in \`card_ids\`.
- Write the last-month verdict first if an earlier review exists; if the pack says there is none, say that plainly.
- Place every open card exactly once: attached to an initiative, kept as maintenance, or closed with a reason. Use the card id verbatim. A card that names a page or a section belongs to the initiative that owns that page or section when one exists.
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
  "not_now": [{"idea":"…","reason":"…","cite":{"statement":"…","cite":"…","value":0},"card_ids":["card id from the open cards when this idea is one of them"]}],
  "last_month_verdict": "…",
  "quality_findings": [{"page":"/path","quote":"exact phrase from that page's stored text","kind":"your label for the problem","note":"what the phrase shows"}],
  "card_placements": [{"card_id":"…","placement":"attached|kept|closed","initiative_key":"…","reason":"…"}]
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

  /**
   * The stored copy this run carries, keyed by path: the pack's `page_text`
   * entries first, then whatever a `read_page` call returned. A quote is checked
   * against exactly the text the model was shown, so a phrase it could not have
   * read cannot pass, and a paraphrase of what it did read does not.
   */
  const storedTexts = new Map<string, string>();
  const packText = (input.pack as { page_text?: { pages?: Array<{ path?: unknown; text?: unknown }> } }).page_text;
  for (const page of packText?.pages ?? []) {
    if (typeof page.path === "string" && typeof page.text === "string" && page.text.trim()) storedTexts.set(page.path, page.text);
  }
  const storedText = (path: string): string | null => {
    const direct = storedTexts.get(path);
    if (direct !== undefined) return direct;
    const bare = path.length > 1 ? path.replace(/\/+$/, "") : path;
    return storedTexts.get(bare) ?? storedTexts.get(`${bare}/`) ?? null;
  };
  const observe = (name: string, result: unknown) => {
    if (name !== "read_page" || !isRecord(result) || result.status !== "stored") return;
    const url = typeof result.url === "string" ? result.url : "";
    const text = typeof result.text === "string" ? result.text : "";
    if (!url || !text) return;
    let path = url;
    try {
      path = new URL(url).pathname || "/";
    } catch {
      if (!path.startsWith("/")) path = `/${path}`;
    }
    storedTexts.set(path, text);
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
        "SITE BRIEF AND BUSINESS KNOWLEDGE",
        briefJson,
        "",
        `OPEN CARDS (${input.openCards.length}, every one must be placed)`,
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
      temperature: 0.2,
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
      });
      if (result.ok) {
        return {
          status: "valid",
          review: result.review,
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
          "Your review failed validation. Fix exactly these issues and return the corrected {\"review\":…}; do not change what you concluded, only what the check rejects.\n" +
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
