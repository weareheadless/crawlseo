/**
 * Build, run and persist one monthly site review.
 *
 * This is the shared path for the replay script and the scheduled site-cycle
 * job: the same pack, the same analyst chain, the same validator, the same
 * store and card placements. Neither caller owns a second copy of that flow.
 */
import type { PrismaClient } from "@prisma/client";

import { db as defaultDb } from "@/lib/db";
import { analystLlmChainConfigs } from "@/lib/ai/provider-chain";
import type { ChatAttemptRecord, ChatConfig } from "@/lib/ai/chat";
import { DATAFORSEO_LOCATION_CODES } from "@/lib/dataforseo/locale";
import { resolveDataForSeoLocale } from "@/lib/dataforseo/client";
import { ANALYST_PROMPT_CHAR_LIMIT, runMonthlyReview } from "@/lib/reports/monthly-review-analyst";
import type {
  MonthlyReview,
  MonthlyReviewRunResult,
  ValidationIssue,
} from "@/lib/reports/monthly-review-analyst";
import {
  buildMonthlyReviewPack,
  finalizePack,
  type MonthlyReviewPack,
} from "@/lib/reports/monthly-site-review-pack";
import {
  MONTHLY_CARD_EXECUTION_LIMIT,
  buildMonthlyCardEvidence,
  type MonthlyCardEvidenceCard,
  type MonthlyCardEvidenceResult,
  type MonthlyCardEvidenceRow,
  type MonthlyCardEvidenceTruncation,
} from "@/lib/reports/monthly-card-evidence";
import { saveMonthlyReview, type PlacementResult } from "@/lib/reports/monthly-review-store";
import { buildSiteBrief, type SiteBrief } from "@/lib/site/brief";
import { draftBrandscriptForSite, type BrandscriptDraftResult } from "@/lib/brandscript/draft";
import {
  loadStoryContext,
  matchCardStory,
  readStoryQueriesByPage,
} from "@/lib/brandscript/story";

export type MonthlyReviewSiteRef = {
  id: string;
  domain: string;
  projectId: string;
};

export type MonthlyPromptPacking = {
  limitChars: number;
  /** Visible pack, brief and cards sizes that add up to `totalChars`. */
  packChars: number;
  briefChars: number;
  cardsChars: number;
  totalChars: number;
  originalTotalChars: number;
  /** True when page_text excerpts were shortened to fit the guard. */
  adapted: boolean;
  pageText: {
    /** Applied per-excerpt character cap; null when no adaptive cap was needed. */
    cap: number | null;
    pages: number;
    pagesWithText: number;
    pagesTrimmed: number;
    charsBefore: number;
    charsAfter: number;
    charsDropped: number;
  };
};

export type MonthlyReviewInputs = {
  site: MonthlyReviewSiteRef;
  brief: SiteBrief;
  /** The stored/source pack, never mutated by prompt packing. */
  pack: MonthlyReviewPack;
  /** The pack the analyst reads: a copy with page_text excerpts shortened only when the prompt would exceed the guard. */
  promptPack: MonthlyReviewPack;
  /** Size accounting and page_text truncation report for this prompt. */
  packing: MonthlyPromptPacking;
  /** Open cards with their structured evidence; serialized as the analyst's OPEN CARDS block. */
  openCards: MonthlyCardEvidenceCard[];
  /** Per-card truncations, with card ids, for logs and replay reports. */
  cardEvidenceTruncations: MonthlyCardEvidenceTruncation[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Same visible pack the analyst measures: everything except the derived citation index. */
function visiblePackJson(pack: unknown): string {
  if (!isRecord(pack)) return JSON.stringify(pack);
  const visible = { ...pack };
  delete visible.citations;
  return JSON.stringify(visible);
}

/** The exact first-message size the analyst guard checks (visible pack + brief + cards). */
export function monthlyPromptChars(pack: unknown, brief: unknown, openCards: readonly unknown[]): number {
  return visiblePackJson(pack).length + JSON.stringify(brief).length + JSON.stringify(openCards).length;
}

function pagePathOf(page: Record<string, unknown>, index: number): string {
  if (typeof page.path === "string" && page.path) return page.path;
  if (typeof page.url === "string" && page.url) {
    try {
      return new URL(page.url).pathname || "/";
    } catch {
      return page.url;
    }
  }
  return `pages.${index}`;
}

type AdaptedAtCap = {
  body: Record<string, unknown>;
  summary: MonthlyPromptPacking["pageText"];
};

function adaptPackAtPageTextCap(pack: MonthlyReviewPack, cap: number): AdaptedAtCap {
  const rest: Record<string, unknown> = { ...(pack as unknown as Record<string, unknown>) };
  delete rest.citations;
  delete rest.citation_labels;
  const rawPageText = rest.page_text;
  const rawTruncations = rest.truncations;
  delete rest.page_text;
  delete rest.truncations;
  const pageText = isRecord(rawPageText) ? rawPageText : {};
  const pages = Array.isArray(pageText.pages) ? pageText.pages : [];
  const truncations: unknown[] = Array.isArray(rawTruncations)
    ? rawTruncations.map((entry) => (isRecord(entry) ? { ...entry } : entry))
    : [];

  let charsBefore = 0;
  let charsAfter = 0;
  let pagesWithText = 0;
  let pagesTrimmed = 0;
  const trimmed: Array<{ path: string; before: number }> = [];

  const nextPages = pages.map((entry, index) => {
    if (!isRecord(entry)) return entry;
    const originalText = typeof entry.text === "string" ? entry.text : null;
    if (!originalText) return { ...entry };
    charsBefore += originalText.length;
    pagesWithText += 1;
    if (originalText.length > cap) {
      pagesTrimmed += 1;
      charsAfter += cap;
      trimmed.push({ path: pagePathOf(entry, index), before: originalText.length });
      // A zero cap means the page metadata stays for coverage while the text is
      // absent; read_page still carries the full stored copy.
      return { ...entry, text: cap > 0 ? originalText.slice(0, cap) : null };
    }
    charsAfter += originalText.length;
    return { ...entry };
  });

  // Report the applied cap without hiding the earlier source-level truncation:
  // an existing per-page count is extended by the extra characters omitted now.
  for (const entry of trimmed) {
    const what = `page_text:${entry.path}`;
    const position = truncations.findIndex((candidate) => isRecord(candidate) && candidate.what === what);
    if (position >= 0) {
      const existing = truncations[position] as Record<string, unknown>;
      const previousKept = typeof existing.kept === "number" ? existing.kept : entry.before;
      const previousDropped = typeof existing.dropped === "number" ? existing.dropped : 0;
      truncations[position] = {
        ...existing,
        kept: cap,
        dropped: previousDropped + Math.max(0, previousKept - cap),
      };
    } else {
      truncations.push({ what, kept: cap, dropped: entry.before - cap });
    }
  }

  return {
    body: {
      ...rest,
      page_text: {
        ...pageText,
        text_limit_chars: cap,
        pages: nextPages,
      },
      truncations,
    },
    summary: {
      cap,
      pages: pages.length,
      pagesWithText,
      pagesTrimmed,
      charsBefore,
      charsAfter,
      charsDropped: charsBefore - charsAfter,
    },
  };
}

function finalizeAdaptedPack(body: Record<string, unknown>): MonthlyReviewPack {
  return finalizePack(body) as unknown as MonthlyReviewPack;
}

/**
 * Pack the analyst prompt under its character guard.
 *
 * The stored pack and every card stay intact: when the visible pack, brief and
 * cards exceed `limitChars` (ANALYST_PROMPT_CHAR_LIMIT by default), only the
 * largest `page_text` excerpts are lowered, evenly, to a common character cap.
 * Every page row stays (path, title, h1s, metadata) so page coverage is kept;
 * each shortened excerpt records its new kept/dropped count under the pack's
 * truncations and `page_text.text_limit_chars` records the applied cap, so the
 * analyst can call `read_page` for full copy. Citations are regenerated for
 * the adapted copy. If even a zero cap cannot fit, this throws with the exact
 * component sizes instead of truncating evidence silently.
 */
export function fitMonthlyReviewPrompt(input: {
  pack: MonthlyReviewPack;
  brief: unknown;
  openCards: readonly unknown[];
  limitChars?: number;
}): { pack: MonthlyReviewPack; packing: MonthlyPromptPacking } {
  const limitChars = input.limitChars ?? ANALYST_PROMPT_CHAR_LIMIT;
  const originalPack = input.pack;
  const briefChars = JSON.stringify(input.brief).length;
  const cardsChars = JSON.stringify(input.openCards).length;
  const originalPackChars = visiblePackJson(originalPack).length;
  const originalTotalChars = originalPackChars + briefChars + cardsChars;
  const root = originalPack as unknown as Record<string, unknown>;
  const pageText = isRecord(root.page_text) ? root.page_text : {};
  const pages = Array.isArray(pageText.pages) ? pageText.pages : [];
  const lengths = pages.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.text !== "string" || entry.text.length === 0) return [];
    return [entry.text.length];
  });
  const charsBefore = lengths.reduce((sum, length) => sum + length, 0);

  if (originalTotalChars <= limitChars) {
    return {
      pack: originalPack,
      packing: {
        limitChars,
        packChars: originalPackChars,
        briefChars,
        cardsChars,
        totalChars: originalTotalChars,
        originalTotalChars,
        adapted: false,
        pageText: {
          cap: null,
          pages: pages.length,
          pagesWithText: lengths.length,
          pagesTrimmed: 0,
          charsBefore,
          charsAfter: charsBefore,
          charsDropped: 0,
        },
      },
    };
  }

  const irreducible = (explanation: string): Error =>
    new Error(
      `the analyst prompt cannot be packed under ${limitChars} characters (${explanation}): ` +
        `pack ${originalPackChars}, brief ${briefChars}, cards ${cardsChars}, total ${originalTotalChars}, ` +
        `over by ${originalTotalChars - limitChars}`
    );

  const maxTextChars = lengths.length > 0 ? Math.max(...lengths) : 0;
  if (maxTextChars === 0) {
    throw irreducible("the pack has no page_text excerpts to shorten and the cards and brief alone are over the guard");
  }

  const build = (cap: number) => {
    const adapted = adaptPackAtPageTextCap(originalPack, cap);
    const pack = finalizeAdaptedPack(adapted.body);
    const packChars = visiblePackJson(pack).length;
    return {
      pack,
      packChars,
      totalChars: packChars + briefChars + cardsChars,
      pageText: adapted.summary,
    };
  };

  const zero = build(0);
  if (zero.totalChars > limitChars) {
    throw irreducible(
      `even with all page_text excerpts removed the prompt is ${zero.totalChars} characters ` +
        `(pack ${zero.packChars}, brief ${briefChars}, cards ${cardsChars}), over by ${zero.totalChars - limitChars}; ` +
        "card evidence is preserved, so reduce the brief or the pack's other sections"
    );
  }

  // Water-fill: lowering the cap trims only the excerpts above it, so the
  // largest pages all end at the same length and shorter pages are untouched.
  let low = 0;
  let high = maxTextChars;
  let best = zero;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    const candidate = build(mid);
    if (candidate.totalChars <= limitChars) {
      low = mid;
      best = candidate;
    } else {
      high = mid - 1;
    }
  }
  // Defensive against a one-character digit-boundary step: never return an over-limit prompt.
  if (best.totalChars > limitChars) throw irreducible("no page_text cap fit the guard");

  return {
    pack: best.pack,
    packing: {
      limitChars,
      packChars: best.packChars,
      briefChars,
      cardsChars,
      totalChars: best.totalChars,
      originalTotalChars,
      adapted: best.pageText.pagesTrimmed > 0,
      pageText: best.pageText,
    },
  };
}

export type MonthlySiteReviewOutcome = MonthlyReviewInputs & {
  /** Draft brandscript created before the analyst when none existed; null when skipped or saving is off. */
  brandscriptDraft?: BrandscriptDraftResult | null;
  chain: ChatConfig[];
  run: MonthlyReviewRunResult;
  stored: (Awaited<ReturnType<typeof saveMonthlyReview>> & { placements?: PlacementResult }) | null;
  elapsedMs: number;
};

export type RunMonthlySiteReviewInput = {
  db?: PrismaClient;
  siteId: string;
  cutoff: Date;
  /** Optional model override for every provider in the analyst chain (replay tooling). */
  model?: string;
  /** Whole-run deadline; defaults to 45 minutes. */
  deadlineMinutes?: number;
  deadlineAt?: number;
  /** Persist the review, initiatives and card placements. Default true. */
  save?: boolean;
  /** Called once the pack/cards are built and before the analyst starts. */
  onInputs?: (inputs: MonthlyReviewInputs) => void;
  onChain?: (chain: ChatConfig[]) => void;
  onAttempt?: (record: ChatAttemptRecord) => void;
  onTurn?: (turn: { index: number; toolCalls: string[]; bytes: number }) => void;
  onRepair?: (issues: ValidationIssue[]) => void;
};

export async function loadMonthlyReviewInputs(input: {
  db?: PrismaClient;
  siteId: string;
  cutoff: Date;
  /**
   * Use an already-built pack (stored replay verification) instead of rebuilding
   * it. It stays unchanged as `pack`; prompt packing may produce a separate
   * `promptPack` copy, and no provider call is made for either.
   */
  pack?: MonthlyReviewPack;
  /** Use an already-built site brief when the caller has one. */
  brief?: SiteBrief;
}): Promise<MonthlyReviewInputs> {
  const client = input.db ?? defaultDb;
  const site = (await client.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, domain: true, projectId: true },
  })) as MonthlyReviewSiteRef | null;
  if (!site) throw new Error(`site not found: ${input.siteId}`);
  if (!site.projectId) throw new Error(`site ${site.domain} has no project`);

  const brief = input.brief ?? (await buildSiteBrief(client as never, site.id));
  const pack = input.pack ?? (await buildMonthlyReviewPack({
    projectId: site.projectId,
    siteId: site.id,
    cutoff: input.cutoff,
  }));

  const cardRows = (await client.opportunity.findMany({
    where: {
      projectId: site.projectId,
      status: { in: ["detected", "accepted", "in_progress"] },
      firstDetectedAt: { lte: input.cutoff },
    },
    orderBy: [{ firstDetectedAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      title: true,
      summary: true,
      type: true,
      dimension: true,
      status: true,
      scoreValue: true,
      detectedBy: true,
      firstDetectedAt: true,
      dedupKey: true,
      evidenceClass: true,
      scoreInputs: true,
      recommendationDecision: true,
      lastScoredAt: true,
      decidedBy: true,
      decidedAt: true,
      parkReason: true,
      opportunityExecutions: {
        where: { createdAt: { lte: input.cutoff } },
        orderBy: { createdAt: "desc" },
        take: MONTHLY_CARD_EXECUTION_LIMIT,
        select: {
          id: true,
          executorKind: true,
          executorId: true,
          workKind: true,
          commitSha: true,
          pullRequestUrl: true,
          deployedUrl: true,
          note: true,
          resultingStatus: true,
          createdAt: true,
        },
      },
      tasks: {
        where: { updatedAt: { lte: input.cutoff } },
        orderBy: { updatedAt: "desc" },
        take: 1,
        select: { id: true, status: true, updatedAt: true, humanConfirmedAt: true },
      },
      _count: {
        select: {
          opportunityExecutions: { where: { createdAt: { lte: input.cutoff } } },
          tasks: { where: { updatedAt: { lte: input.cutoff } } },
        },
      },
    },
  })) as unknown as MonthlyCardEvidenceRow[];

  const cardEvidence: MonthlyCardEvidenceResult = buildMonthlyCardEvidence(cardRows);
  // Story labels are information on every card the analyst sees: match the
  // card's declared/measured queries to segment search stages and use the
  // stored taxonomy only for the page's money/content stage.
  const storyContext = await loadStoryContext(client as never, {
    projectId: site.projectId,
    siteId: site.id,
  });
  const absoluteTarget = (target: string | undefined): string | null => {
    if (!target) return null;
    if (/^https?:\/\//i.test(target)) return target;
    return `https://${site.domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}${target.startsWith("/") ? target : `/${target}`}`;
  };
  const cardTargets = cardEvidence.cards.map((card) => absoluteTarget(card.target));
  const cardQueriesByPage = storyContext.story.status === "none"
    ? new Map<string, string[]>()
    : await readStoryQueriesByPage(client as never, site.id, cardTargets);
  const openCards = cardEvidence.cards.map((card, index) => {
    if (storyContext.story.status === "none") return card;
    const targetUrl = cardTargets[index] ?? null;
    const queries = [
      ...(targetUrl ? cardQueriesByPage.get(targetUrl) ?? [] : []),
      ...(card.queries ?? []),
    ];
    const label = matchCardStory({
      story: storyContext.story,
      queries,
      pageUrl: card.target ?? targetUrl,
      moneyPages: storyContext.moneyPages,
      contentPages: storyContext.contentPages,
    });
    return label ? { ...card, story: label } : card;
  });
  const fitted = fitMonthlyReviewPrompt({
    pack,
    brief,
    openCards,
  });

  return {
    site,
    brief,
    pack,
    promptPack: fitted.pack,
    packing: fitted.packing,
    openCards,
    cardEvidenceTruncations: cardEvidence.truncations,
  };
}

async function locationCodeFor(projectId: string, brief: SiteBrief): Promise<number | null> {
  const country = (brief.audienceCountry ?? brief.country ?? "").toUpperCase();
  if (!country) return null;
  const known = DATAFORSEO_LOCATION_CODES[country];
  if (known) return known;
  try {
    return (await resolveDataForSeoLocale(projectId, brief.language, country)).locationCode;
  } catch {
    return null;
  }
}

function failedRunResult(
  error: unknown,
  inputs: MonthlyReviewInputs,
  chain: ChatConfig[]
): MonthlyReviewRunResult {
  return {
    status: "failed",
    review: null,
    raw: null,
    issues: [
      {
        path: "run",
        message: error instanceof Error ? error.message.slice(0, 500) : "the analyst run failed",
      },
    ],
    spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
    usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
    promptChars: monthlyPromptChars(inputs.promptPack, inputs.brief, inputs.openCards),
    turns: 0,
    model: chain[0]?.model ?? "",
    provider: null,
  };
}

export async function runMonthlySiteReview(input: RunMonthlySiteReviewInput): Promise<MonthlySiteReviewOutcome> {
  const client = input.db ?? defaultDb;
  const onAttempt = input.onAttempt;
  const started = Date.now();

  const analystChain = analystLlmChainConfigs();
  if (analystChain.length === 0) {
    throw new Error(
      "No model account is configured: set AI_GATEWAY_URL and AI_GATEWAY_TOKEN, or the host LLM chain (/SOCIAL/configs/llm.env)"
    );
  }
  const model = (input.model ?? "").trim();
  const chain = model
    ? analystChain.map((config) => ({ ...config, model }))
    : analystChain;

  // A site with no brandscript yet gets an unconfirmed AI draft before the
  // analyst runs. Never blocks the review: a draft failure is reported on the
  // outcome and the analyst continues. Saving off (replay tooling) writes
  // nothing, so it does not draft.
  let brandscriptDraft: BrandscriptDraftResult | null = null;
  if (input.save !== false) {
    try {
      brandscriptDraft = await draftBrandscriptForSite({
        db: client as never,
        siteId: input.siteId,
        dryRun: false,
        force: false,
      });
    } catch (error) {
      brandscriptDraft = {
        status: "failed",
        reason: error instanceof Error ? error.message.slice(0, 400) : "brandscript draft failed",
        documentId: null,
        revision: null,
        written: false,
        brandscript: null,
        provenanceNote: null,
        directCtaOwnerDeclared: false,
        droppedProofLines: [],
        issues: [],
        model: null,
        provider: null,
        usage: { promptTokens: 0, completionTokens: 0, costMicros: null },
        truncations: [],
        inputsSummary: null,
      };
    }
  }

  const inputs = await loadMonthlyReviewInputs({ db: client, siteId: input.siteId, cutoff: input.cutoff });
  input.onInputs?.(inputs);
  input.onChain?.(chain);

  const locationCode = await locationCodeFor(inputs.site.projectId, inputs.brief);
  const deadlineAt = input.deadlineAt ?? started + (input.deadlineMinutes ?? 45) * 60_000;

  let run: MonthlyReviewRunResult;
  try {
    run = await runMonthlyReview({
      projectId: inputs.site.projectId,
      siteId: inputs.site.id,
      cutoff: input.cutoff,
      pack: inputs.promptPack,
      openCards: inputs.openCards,
      brief: inputs.brief,
      chain,
      onAttempt,
      deps: {
        db: client as never,
        projectId: inputs.site.projectId,
        siteId: inputs.site.id,
        cutoff: input.cutoff,
        languageCode: inputs.brief.language,
        locationCode,
      },
      deadlineAt,
      onTurn: input.onTurn,
      onRepair: input.onRepair,
    });
  } catch (error) {
    run = failedRunResult(error, inputs, chain);
  }

  let stored: MonthlySiteReviewOutcome["stored"] = null;
  if (input.save !== false) {
    stored = await saveMonthlyReview({
      db: client as never,
      projectId: inputs.site.projectId,
      siteId: inputs.site.id,
      cutoff: input.cutoff,
      periodStart: new Date(`${inputs.pack.period.start}T00:00:00.000Z`),
      pack: inputs.pack,
      run,
    });
  }

  return {
    ...inputs,
    brandscriptDraft,
    chain,
    run,
    stored,
    elapsedMs: Date.now() - started,
  };
}

export type { MonthlyReview };
