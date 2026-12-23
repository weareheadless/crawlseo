import type { PrismaClient } from "@prisma/client";

import { decisionView } from "@/lib/opportunities/decision-view";
import { ExecutionError, withExecutions, type ExecutionRecord } from "@/lib/opportunities/external-execution";
import {
  decisionReady,
  readReviewDecisionContext,
  selectReviewCard,
  type ReviewDecisionContext,
} from "@/lib/platform/decision-ready";
import {
  sortCardsInReviewOrder,
  type ReviewCardOrder,
} from "@/lib/opportunities/card-order";
import {
  buildStorySlice,
  loadStoryContext,
  matchCardStory,
  readStoryQueriesByPage,
  type StoryLabel,
  type StorySlice,
} from "@/lib/brandscript/story";

/**
 * The queries a page is actually seen for, from Search Console.
 *
 * ## Why this is read rather than derived
 *
 * A work brief that says "strengthen this page for its head terms" without naming them is
 * not actionable: the executor either guesses which terms matter or rebuilds the query set
 * from scratch. Both are waste. The queries are a *stored fact* — Search Console recorded
 * each one against this exact page — so reading them is arithmetic, not judgement.
 *
 * The first version of this brief returned `queries: []` for these rows, because it only
 * looked at structured fields on the opportunity itself and the producing detector had left
 * the queries in prose. That is the honest null for that source, but it was the wrong source:
 * the measurement existed all along, keyed by page.
 *
 * Anchoring on the page URL is what makes this safe. It is not inferring which query belongs
 * to which topic — that would be the semantic judgement this codebase forbids — it is asking
 * Search Console "which queries returned this URL", which is a fact it recorded. When the
 * page is a proposal with no URL yet there is nothing to read, and the brief says so.
 */

export type PageQuery = {
  query: string;
  impressions: number;
  clicks: number;
  /** Impression-weighted average position, or null when a query had no impressions. */
  position: number | null;
};

/** How many queries a brief carries. Ordered by impressions, so this is a head, not a cap. */
export const BRIEF_QUERY_LIMIT = 25;

/**
 * Read the queries a page earns impressions for.
 *
 * Weighted by impressions rather than a plain average: a query seen once at position 80 and
 * once at position 3 is not "position 41", and reporting it that way would make a winnable
 * term look hopeless.
 */
export async function readPageQueries(
  db: Pick<PrismaClient, "keyword">,
  siteId: string,
  pageUrl: string | null,
  options: { windowDays?: number; limit?: number } = {}
): Promise<{ queries: PageQuery[]; windowDays: number; totalQueries: number }> {
  const windowDays = options.windowDays ?? 28;
  const limit = options.limit ?? BRIEF_QUERY_LIMIT;
  if (!pageUrl) return { queries: [], windowDays, totalQueries: 0 };

  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const rows = await db.keyword.findMany({
    where: { siteId, page: pageUrl, date: { gte: since } },
    select: { query: true, clicks: true, impressions: true, position: true },
  });

  const byQuery = new Map<string, { clicks: number; impressions: number; weightedPosition: number }>();
  for (const row of rows) {
    const current = byQuery.get(row.query) ?? { clicks: 0, impressions: 0, weightedPosition: 0 };
    current.clicks += row.clicks;
    current.impressions += row.impressions;
    current.weightedPosition += row.position * row.impressions;
    byQuery.set(row.query, current);
  }

  const queries = [...byQuery.entries()]
    .map(([query, value]) => ({
      query,
      impressions: value.impressions,
      clicks: value.clicks,
      position: value.impressions > 0
        ? Math.round((value.weightedPosition / value.impressions) * 10) / 10
        : null,
    }))
    .sort((a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query));

  return { queries: queries.slice(0, limit), windowDays, totalQueries: queries.length };
}

/** The window the board's evidence summary is measured over. */
export const BOARD_EVIDENCE_WINDOW_DAYS = 28;

/**
 * The strongest query a page earns impressions for, as the board row shows it.
 *
 * A row that says "Measured" and nothing else asks the owner to trust a label. The fact the
 * measurement is made of — the query, its impressions, clicks and position — is already
 * stored, so the board carries it. One query per page is a summary, not a cap: the brief still
 * holds the head of the page's query list.
 */
export type BoardEvidence = {
  query: string;
  impressions: number;
  clicks: number;
  position: number | null;
  windowDays: number;
};

/**
 * Read one evidence summary per page for a board page.
 *
 * Two bounded reads rather than one per row: a grouped read picks the heaviest query for each
 * page, then the chosen query's own rows are read to weight its position by impressions. The
 * first version of the brief learned that a plain average makes a winnable term look hopeless;
 * the same arithmetic is applied here.
 */
export async function readPageEvidence(
  db: Pick<PrismaClient, "keyword">,
  siteId: string,
  pageUrls: (string | null | undefined)[],
  windowDays = BOARD_EVIDENCE_WINDOW_DAYS
): Promise<Map<string, BoardEvidence>> {
  const pages = [...new Set(pageUrls.filter((url): url is string => typeof url === "string" && url.length > 0))];
  const found = new Map<string, BoardEvidence>();
  if (!pages.length) return found;

  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const grouped = await db.keyword.groupBy({
    by: ["page", "query"],
    where: { siteId, page: { in: pages }, date: { gte: since } },
    _sum: { clicks: true, impressions: true },
  });

  const heads = new Map<string, { query: string; clicks: number; impressions: number }>();
  for (const row of grouped) {
    const page = row.page;
    if (!page) continue;
    const impressions = row._sum.impressions ?? 0;
    const clicks = row._sum.clicks ?? 0;
    const current = heads.get(page);
    if (
      !current ||
      impressions > current.impressions ||
      (impressions === current.impressions && row.query.localeCompare(current.query) < 0)
    ) {
      heads.set(page, { query: row.query, clicks, impressions });
    }
  }
  if (!heads.size) return found;

  const detail = await db.keyword.findMany({
    where: {
      siteId,
      date: { gte: since },
      OR: [...heads.entries()].map(([page, head]) => ({ page, query: head.query })),
    },
    select: { page: true, query: true, impressions: true, position: true },
  });
  const weighted = new Map<string, { impressions: number; total: number }>();
  for (const row of detail) {
    if (!row.page) continue;
    const current = weighted.get(row.page) ?? { impressions: 0, total: 0 };
    current.impressions += row.impressions;
    current.total += (row.position ?? 0) * row.impressions;
    weighted.set(row.page, current);
  }

  for (const [page, head] of heads) {
    const position = weighted.get(page);
    found.set(page, {
      query: head.query,
      impressions: head.impressions,
      clicks: head.clicks,
      position:
        position && position.impressions > 0
          ? Math.round((position.total / position.impressions) * 10) / 10
          : null,
      windowDays,
    });
  }
  return found;
}

/**
 * The opportunity board for one project, as an external executor sees it.
 *
 * ## Why this does not reuse `listConnectorOpportunities`
 *
 * That function is correct for what it serves — the weareheadless runtime — but it sits behind
 * `requireConnectorSite`, which demands an *active* `ConnectorBinding` with a specific
 * executor. An MCP client is not that executor, and tying the board to one integration's
 * binding state would mean the board went dark whenever the binding was transferred or
 * suspended. The read is therefore project-scoped, which is the boundary the credential
 * actually carries.
 *
 * ## What it adds over the connector list
 *
 * Each row carries its delivery history, so "done" is checkable rather than asserted, and
 * the anchor (`pageUrl`, `queries`, `newPage`) so a client knows which page and which
 * queries the work is about without parsing a title. The title reads `Duplicate title on
 * https://…`; splitting that string to recover the URL is the guessing this project bans.
 */

/** A recommendation field, or null when it is absent or blank. Never a default. */
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export type BoardFilters = {
  siteId: string;
  /** One workflow state, or every state when omitted. */
  status?: "detected" | "accepted" | "in_progress" | "delivered" | "parked" | "rejected" | "closed";
  /** Only rows whose evidence class matches. */
  evidenceClass?: "measured" | "estimated" | "technical" | "hypothesis";
  /** Only one detector's rows (`O3_content_gap`, …). */
  type?: string;
  /** Only rows still on the board: detected, accepted or in progress. */
  open?: boolean;
  /**
   * Only rows a person can act on now — the same contract check the product's own to-do list
   * uses. It is a filter over the board's own order, not a re-sort: a measurement still comes
   * before a projection.
   */
  ready?: boolean;
  limit: number;
  cursor?: string;
  /**
   * Rows from another source that share this board's order and filters.
   */
  extraRows?: BoardRow[];
  /** Card ids that belong to an initiative and must not also appear as rows. */
  excludeIds?: string[];
  /**
   * Monthly-review order. When present, attached cards come first in the
   * review's initiative order, then by the card's existing order, then cards
   * not attached. Without a valid review this is omitted and the board keeps
   * its evidence-then-score order.
   */
  cardOrder?: ReviewCardOrder;
  /**
   * Cards the latest valid review assigned to investigate or monitor, keyed by
   * card id. Read from the stored review when omitted so every board caller
   * withholds their executable action consistently.
   */
  reviewDecisionBlocks?: Map<string, "investigate" | "monitor">;
  /** Full latest-review context; when omitted, read from the database. */
  reviewContext?: ReviewDecisionContext;
};

export type BoardRow = {
  id: string;
  /** CrawlSEO's order: 1..n over the rows this request matches, before limit. */
  rank: number;
  title: string;
  summary: string;
  status: string;
  type: string;
  evidenceClass: string;
  /**
   * The detector's strength for a card. For a monthly initiative row this is
   * the highest score among its attached cards, or null when none has one.
   */
  score: number | null;
  pageUrl: string | null;
  newPage: boolean | null;
  queries: string[];
  /** The change the validated recommendation asks for, and how the owner will know it worked. */
  action: string | null;
  successMeasure: string | null;
  /** Both of those present, on an open row, with a page: a contract check, not a judgement. */
  decisionReady: boolean;
  /** The strongest measured query for the row's page, or null when nothing was measured. */
  evidence: BoardEvidence | null;
  executions: ExecutionRecord[];
  firstDetectedAt: string;
  updatedAt: string;
  /** The monthly initiative this card is attached to, when its latest review attached it. */
  initiativeId?: string;
  /** The attached initiative's key, title and the review's "why first" text. */
  initiativeKey?: string;
  initiativeTitle?: string;
  initiativePriority?: string;
  /** Deterministic brandscript segment/story label; information only, never a gate. */
  story?: StoryLabel | null;
};

/**
 * The whole board's shape, in one call.
 *
 * `counts` is the project, not the page and not the filter: a client shows "42 new, 827 set
 * aside" beside a list of 25, and a count of the page would make those labels lie. `matched`
 * is the number the current filter matches, so "showing 25 of 42" is arithmetic rather than a
 * guess.
 */
export type Board = {
  schemaVersion: "1.0";
  projectId: string;
  siteId: string;
  domain: string;
  opportunities: BoardRow[];
  counts: {
    total: number;
    /** Rows a person can act on now, across the whole project. */
    ready: number;
    byStatus: Record<string, number>;
    byClass: Record<string, number>;
    byType: Record<string, number>;
  };
  matched: number;
  nextCursor: string | null;
};

/**
 * The order the board uses: evidence class, then score, then oldest first.
 *
 * Deliberately the same order as the product's own board. A client that re-sorted by score
 * alone would put a projection above a measurement, which is the inversion the evidence
 * class exists to prevent — so the order is applied here rather than left to the caller.
 */
const CLASS_RANK: Record<string, number> = { measured: 0, estimated: 1, technical: 2, hypothesis: 3 };

/** The statuses that are still work: everything except parked, rejected, delivered and closed. */
const OPEN_STATUSES = ["detected", "accepted", "in_progress"];

export async function readOpportunityBoard(
  db: Pick<PrismaClient, "opportunity" | "opportunityExecution" | "site" | "keyword"> &
    Partial<Pick<PrismaClient, "businessKnowledgeDocument" | "siteProfile">>,
  projectId: string,
  filters: BoardFilters
): Promise<Board> {
  const site = await db.site.findFirst({
    where: { id: filters.siteId, projectId, retiredAt: null },
    select: { id: true, domain: true },
  });
  if (!site) throw new ExecutionError("Project site not found", 404);

  const loadedContext =
    filters.reviewContext ??
    (await readReviewDecisionContext(db, { projectId, siteId: site.id, siteDomain: site.domain }));
  const reviewContext: ReviewDecisionContext = filters.reviewDecisionBlocks
    ? { ...loadedContext, blocks: filters.reviewDecisionBlocks }
    : loadedContext;

  // Fetched whole and sorted in memory: the class ordering is a declared rank, not a
  // Postgres enum order, and the enum's own order is alphabetical rather than best-first.
  // The filters are applied after the sort for the same reason — a filtered page must be a
  // slice of the board's own order, never a re-sorted subset. The whole set is read so the
  // counts and the "ready" tally are the project's, not the page's.
  const excluded = new Set(filters.excludeIds ?? []);
  const rows = (await db.opportunity.findMany({
    where: { projectId },
    select: {
      id: true,
      title: true,
      summary: true,
      status: true,
      type: true,
      dedupKey: true,
      evidenceClass: true,
      scoreValue: true,
      scoreInputs: true,
      recommendationDecision: true,
      detectedBy: true,
      initiativeId: true,
      firstDetectedAt: true,
      updatedAt: true,
    },
  })).filter((row) => !excluded.has(row.id));

  const groupedIds = new Set<string>();
  const orderedRows = rows
    .sort((a, b) => {
      const classDelta = (CLASS_RANK[a.evidenceClass] ?? 9) - (CLASS_RANK[b.evidenceClass] ?? 9);
      if (classDelta !== 0) return classDelta;
      const scoreDelta = (b.scoreValue ?? 0) - (a.scoreValue ?? 0);
      if (scoreDelta !== 0) return scoreDelta;
      return a.firstDetectedAt.getTime() - b.firstDetectedAt.getTime();
    })
    .map((row) => {
      const anchored = withExecutions(row, []);
      // The decision has been stored in three shapes; the view reads all of them, and the
      // board's own anchor still wins when it has one.
      const view = decisionView(row.recommendationDecision);
      const selection = selectReviewCard(reviewContext, row);
      const executable = selection.executable;
      if (selection.groupedAction) groupedIds.add(row.id);
      const worth = ((row.scoreInputs ?? {}) as { worth?: Record<string, unknown> }).worth ?? {};
      const action = executable ? view.action : null;
      const successMeasure = executable ? view.successMeasure ?? text(worth.successMeasure) : null;
      const projected = {
        id: row.id,
        title: row.title,
        summary: row.summary,
        status: row.status,
        type: row.type,
        evidenceClass: row.evidenceClass,
        score: row.scoreValue,
        pageUrl: anchored.pageUrl ?? view.pageUrl,
        newPage: anchored.newPage ?? view.newPage,
        queries: anchored.queries,
        action,
        successMeasure,
        executions: anchored.executions,
        firstDetectedAt: row.firstDetectedAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
      return {
        ...projected,
        decisionReady: decisionReady(
          { ...projected, scoreInputs: row.scoreInputs, reviewBlocked: selection.reviewBlocked },
          row.recommendationDecision,
          reviewContext.targetExistence,
        ),
      };
    });

  const combined = [...orderedRows, ...(filters.extraRows ?? [])];
  const orderedBase = filters.cardOrder
    ? sortCardsInReviewOrder(combined, filters.cardOrder)
    : combined.sort((a, b) => {
        const classDelta = (CLASS_RANK[a.evidenceClass] ?? 9) - (CLASS_RANK[b.evidenceClass] ?? 9);
        if (classDelta !== 0) return classDelta;
        const scoreDelta = (b.score ?? 0) - (a.score ?? 0);
        if (scoreDelta !== 0) return scoreDelta;
        return Date.parse(a.firstDetectedAt) - Date.parse(b.firstDetectedAt);
      });
  const reviewedOrder = reviewContext.hasInterventions
    ? [
        ...orderedBase.filter((row) => groupedIds.has(row.id)),
        ...orderedBase.filter((row) => !groupedIds.has(row.id)),
      ]
    : orderedBase;
  const ordered = reviewedOrder.map((row) => {
    const context = filters.cardOrder?.cards.get(row.id);
    if (!context) return row;
    return {
      ...row,
      initiativeId: context.initiativeId,
      initiativeKey: context.initiativeKey,
      initiativeTitle: context.initiativeTitle,
      initiativePriority: context.initiativePriority,
    };
  });

  const matched = ordered
    .filter(
      (row) =>
        (!filters.status || row.status === filters.status) &&
        (!filters.open || OPEN_STATUSES.includes(row.status)) &&
        (!filters.evidenceClass || row.evidenceClass === filters.evidenceClass) &&
        (!filters.type || row.type === filters.type) &&
        (!filters.ready || row.decisionReady)
    )
    .map((row, index) => ({ ...row, rank: index + 1 }));

  const start = filters.cursor ? matched.findIndex((row) => row.id === filters.cursor) + 1 : 0;
  if (filters.cursor && start === 0) throw new ExecutionError("Opportunity cursor does not belong to this project", 400);
  const page = matched.slice(start, start + filters.limit);

  // Evidence is read for this page of rows only, in two bounded reads. It is the measurement
  // behind the label, so a row can say "390 impressions, #29" instead of "Measured".
  const evidenceByPage = await readPageEvidence(db, site.id, page.map((row) => row.pageUrl));
  const pageUrls = page.map((row) => row.pageUrl);
  const [storyContext, storyQueriesByPage] = await Promise.all([
    loadStoryContext(db, { projectId, siteId: site.id }),
    readStoryQueriesByPage(db, site.id, pageUrls),
  ]);

  // Delivery history is read for the page, not for the project. Reading it beside every row
  // made the board take seconds on a project with a thousand findings; the list shows a page.
  const deliveries = page.length
    ? await db.opportunityExecution.findMany({
        where: { opportunityId: { in: page.map((row) => row.id) } },
        orderBy: { createdAt: "desc" },
        select: {
          id: true, opportunityId: true, executorKind: true, executorId: true, workKind: true,
          commitSha: true, pullRequestUrl: true, deployedUrl: true,
          note: true, resultingStatus: true, createdAt: true,
        },
      })
    : [];
  const deliveriesByRow = new Map<string, ExecutionRecord[]>();
  for (const delivery of deliveries) {
    const list = deliveriesByRow.get(delivery.opportunityId) ?? [];
    if (list.length < 5) {
      list.push({ ...delivery, createdAt: delivery.createdAt.toISOString() });
      deliveriesByRow.set(delivery.opportunityId, list);
    }
  }

  const tally = (key: "status" | "evidenceClass" | "type") => {
    const grouped: Record<string, number> = {};
    for (const row of ordered) grouped[row[key]] = (grouped[row[key]] ?? 0) + 1;
    return grouped;
  };

  return {
    schemaVersion: "1.0",
    projectId,
    siteId: site.id,
    domain: site.domain,
    opportunities: page.map((row) => {
      const evidence = row.pageUrl ? evidenceByPage.get(row.pageUrl) ?? null : null;
      const queries = [
        ...(row.pageUrl ? storyQueriesByPage.get(row.pageUrl) ?? [] : []),
        ...(Array.isArray(row.queries) ? row.queries : []),
        ...(evidence?.query ? [evidence.query] : []),
      ];
      return {
        ...row,
        evidence,
        story: matchCardStory({
          story: storyContext.story,
          queries,
          pageUrl: row.pageUrl,
          moneyPages: storyContext.moneyPages,
          contentPages: storyContext.contentPages,
        }),
        executions: deliveriesByRow.get(row.id) ?? row.executions,
      };
    }),
    counts: {
      total: ordered.length,
      ready: ordered.filter((row) => row.decisionReady).length,
      byStatus: tally("status"),
      byClass: tally("evidenceClass"),
      byType: tally("type"),
    },
    matched: matched.length,
    nextCursor: start + filters.limit < matched.length ? page.at(-1)?.id ?? null : null,
  };
}

/** What an executor needs before pushing work for one opportunity. */
export type WorkBrief = {
  schemaVersion: "1.0";
  opportunityId: string;
  title: string;
  summary: string;
  status: string;
  /** The page the work is about, and whether it exists. */
  pageUrl: string | null;
  newPage: boolean | null;
  queries: string[];
  /** The change the recommendation asks for, from the validated decision. */
  action: string | null;
  /** How the owner will know it worked. */
  successMeasure: string | null;
  /** Whether the stored decision currently authorises executable work. */
  decisionReady?: boolean;
  /** Why this is worth doing, in the producer's own words. */
  rationale: string | null;
  /** Pages the score was computed against. */
  targetPages: string[];
  /**
   * What the page is actually seen for, from Search Console, heaviest first.
   *
   * Empty when the page does not exist yet — a proposal has no measured queries, and saying
   * so is better than listing the queries the model guessed it might rank for.
   */
  pageQueries: PageQuery[];
  /** How many distinct queries the page earned impressions for, before the display limit. */
  pageQueryCount: number;
  /** The measurement window for `pageQueries`, so a reader knows what "28 days" means here. */
  pageQueryWindowDays: number;
  executions: ExecutionRecord[];
  /**
   * A monthly initiative, when this brief is one rather than a single card.
   * The one outcome spans several pages; these fields carry the plan the owner
   * accepted so the platform can render one instruction for all of it.
   */
  initiativeId?: string;
  outcome?: string;
  pages?: string[];
  doneWhen?: string;
  reviewDate?: string;
  editorialRules?: string[];
  attachedCards?: Array<{ id: string; title: string; status: string; type?: string | null }>;
  size?: string;
  priority?: string;
  /** Deterministic brandscript segment/story label; information only, never a gate. */
  story?: StoryLabel | null;
  /** Matched brandscript slice, CTA, trusted proof pool and prohibited claims. */
  brandscript?: StorySlice | null;
};

/**
 * One opportunity as a work brief.
 *
 * Reads only what the row recorded. `action` and `successMeasure` come from the validated
 * recommendation, never from the summary text, and are null when the row predates that
 * contract — a brief that invented them would be worse than one that says it does not know.
 */
export async function readWorkBrief(
  db: Pick<PrismaClient, "opportunity" | "opportunityExecution" | "keyword" | "site"> &
    Partial<Pick<PrismaClient, "businessKnowledgeDocument" | "siteProfile">>,
  projectId: string,
  opportunityId: string
): Promise<WorkBrief> {
  const row = await db.opportunity.findFirst({
    where: { id: opportunityId, projectId },
    select: {
      id: true,
      title: true,
      summary: true,
      status: true,
      dedupKey: true,
      type: true,
      scoreInputs: true,
      recommendationDecision: true,
      detectedBy: true,
      initiativeId: true,
    },
  });
  if (!row) throw new ExecutionError("Opportunity not found in this project", 404);

  const anchored = withExecutions(row, []);
  // Three decision shapes exist in the table; this is the one reader that knows them all.
  const view = decisionView(row.recommendationDecision);
  // The queries belong to the page, and the measurement is keyed by site, so the site is
  // resolved from the opportunity's project rather than passed in by the caller.
  const site = await db.site.findFirst({
    where: { projectId },
    select: { id: true, domain: true },
    orderBy: { createdAt: "asc" },
  });
  const reviewContext = await readReviewDecisionContext(
    db,
    site ? { projectId, siteId: site.id, siteDomain: site.domain } : { projectId },
  );
  const selection = selectReviewCard(reviewContext, row);
  const executable = selection.executable;
  const measured = site
    ? await readPageQueries(db, site.id, anchored.pageUrl)
    : { queries: [], windowDays: 28, totalQueries: 0 };
  const worth = ((row.scoreInputs ?? {}) as { worth?: Record<string, unknown> }).worth ?? {};
  const executions = await listExecutions(db, projectId, opportunityId);
  const doneWhen = executable
    ? text((row.recommendationDecision as { doneWhen?: unknown } | null)?.doneWhen)
    : null;
  const action = executable ? view.action : null;
  const successMeasure = executable ? view.successMeasure ?? text(worth.successMeasure) : null;
  const storyContext = await loadStoryContext(db, { projectId, siteId: site?.id ?? null });
  const storyQueries = [...measured.queries.map((entry) => entry.query), ...anchored.queries];
  const story = matchCardStory({
    story: storyContext.story,
    queries: storyQueries,
    pageUrl: anchored.pageUrl ?? view.pageUrl,
    moneyPages: storyContext.moneyPages,
    contentPages: storyContext.contentPages,
  });
  const brandscript =
    storyContext.story.status === "none"
      ? null
      : buildStorySlice({
          story: storyContext.story,
          trustedFields: storyContext.trustedFields,
          queries: storyQueries,
          segmentKey: story?.segmentKey ?? null,
        });

  return {
    schemaVersion: "1.0",
    opportunityId: row.id,
    title: row.title,
    summary: row.summary,
    status: row.status,
    pageUrl: anchored.pageUrl,
    newPage: anchored.newPage ?? view.newPage,
    queries: anchored.queries,
    action,
    ...(doneWhen ? { doneWhen } : {}),
    successMeasure,
    decisionReady: decisionReady(
      {
        status: row.status,
        pageUrl: anchored.pageUrl,
        newPage: anchored.newPage ?? view.newPage,
        action,
        successMeasure,
        scoreInputs: row.scoreInputs,
        reviewBlocked: selection.reviewBlocked,
      },
      row.recommendationDecision,
      reviewContext.targetExistence,
    ),
    rationale: view.rationale ?? text(worth.offerFitRationale) ?? text(worth.needRationale),
    targetPages: Array.isArray(worth.targetPages) ? (worth.targetPages as string[]) : [],
    pageQueries: measured.queries,
    pageQueryCount: measured.totalQueries,
    pageQueryWindowDays: measured.windowDays,
    story,
    brandscript,
    executions,
  };
}

async function listExecutions(
  db: Pick<PrismaClient, "opportunityExecution">,
  projectId: string,
  opportunityId: string
): Promise<ExecutionRecord[]> {
  const rows = await db.opportunityExecution.findMany({
    where: { opportunityId, projectId },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  return rows.map((row) => ({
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
  }));
}
