import type { OutcomeVerdict, PrismaClient } from "@prisma/client";
import { queryFromDedupKey } from "@/lib/funnel/cluster-resolver";
import {
  judgeOutcome,
  type JudgedVerdict,
  type OutcomeJudgement,
  type OutcomeEvidence,
} from "@/lib/funnel/outcome-judgement";
import { openOutcomeFollowUp } from "@/lib/funnel/outcome-followup";

/** The judgement call, injectable so a test can pin the contract without a provider. */
export type JudgeFn = (input: {
  evidence: OutcomeEvidence;
  arithmetic: JudgedVerdict;
  retryReason?: string;
}) => Promise<unknown>;
/**
 * CMP-009: close the loop. Nothing the system delivers was ever measured.
 *
 * `OutcomeObservation` held **0 rows against 17 tasks**: every delivery and outcome
 * path existed in the schema and no stage wrote through it. This module is the two
 * halves that fix that:
 *
 *   1. **A baseline at acceptance**, from the latest sample — our position and the
 *      competitor URL ahead of us. Capturing it later would be measuring against a
 *      number that already moved.
 *   2. **A measurement at one moment**: for a delivered task with history after
 *      `OUTCOME_MIN_DAYS`, compare our position with the baseline and write an
 *      `OutcomeObservation` with a verdict.
 *
 * The rules that keep the verdict honest:
 *
 *  - **Arithmetic, not judgement.** `improved` is a position gain of at least
 *    `OUTCOME_MIN_MOVE` places, measured against the task's own baseline. The system
 *    never decides that its work *caused* anything: every outcome carries the
 *    limitation that algorithm changes, seasonality and competitor action are not
 *    excluded.
 *  - **`won` is a human's word.** The system's own verdict never reads `verified_win`;
 *    only a person confirming the delivery landed and the competitor was passed can
 *    record that.
 *  - **`unmeasurable`, never `unchanged`.** A task with no sample after delivery, or
 *    with no baseline, has not been measured. Reporting "no effect" for it would be a
 *    conclusion nobody earned.
 *  - **One observation per task per window.** A re-run finds the existing row.
 */

/** Days after delivery before a second sample carries real information. */
export const OUTCOME_MIN_DAYS = 28;

/** Position places of improvement that count as `improved`. */
export const OUTCOME_MIN_MOVE = 3;

/**
 * The measurement's own vocabulary.
 *
 * `improved`/`unchanged`/`declined` are the judge's directional answers.
 * `inconclusive` is a judgement that the evidence cannot support a direction — a real
 * answer, and different from never having measured.
 * `unmeasurable` is the absence of a measurement (no baseline, no after-sample, the
 * window still open). Only `inconclusive` here can reach the database as a verdict.
 */
export type Verdict = "improved" | "unchanged" | "declined" | "inconclusive" | "unmeasurable";

/**
 * The sample a measurement is taken from.
 *
 * `query` reads the query's own rank rows. `page` reads the page's Search Console
 * aggregate, which is the only measurement available for work that names a page and no
 * query — content and technical changes, which are most of a real board. Page aggregates
 * are weaker evidence about a single query, and the judgement prompt is told so.
 */
export type MeasurementScope = "query" | "page";

export type BaselineSnapshot = {
  /** Our position for the task's query, or null when it was not measured. */
  position: number | null;
  /** The competitor whose page was ahead of ours, when one is known. */
  competitorDomain: string | null;
  /** That competitor's position. */
  competitorPosition: number | null;
  /** The URL of our own page the work targets, when known. */
  url: string | null;
  /** The query the work is about. */
  query: string | null;
  /** Impressions behind the sampled position, when the source records them. */
  impressions: number | null;
  /** Clicks in the same sample. */
  clicks: number | null;
  observedAt: Date | null;
  /** True when nothing could be measured, which the task must record visibly. */
  unobserved: boolean;
  /** Why it is unobserved, in words a person can read. */
  reason: string | null;
  /** What the sample was taken from. Null when nothing could be measured. */
  scope: MeasurementScope | null;
};

export type OutcomeMeasurement = {
  taskId: string;
  query: string | null;
  /** What the sample was taken from. Null when nothing could be measured. */
  scope: MeasurementScope | null;
  baseline: BaselineSnapshot;
  /** Our position in the newest sample after delivery, or null. */
  afterPosition: number | null;
  afterImpressions: number | null;
  afterClicks: number | null;
  afterObservedAt: Date | null;
  /** Signed places gained: positive is better. Null when not measurable. */
  positionDelta: number | null;
  /** The competitor's position now, when a sample named it. Null is not zero. */
  competitorAfterPosition: number | null;
  competitorDelta: number | null;
  /** True when our position is now ahead of the competitor we were chasing. */
  passedCompetitor: boolean | null;
  verdict: Verdict;
  /** Why this verdict, in one line. */
  reason: string;
  /** The model's judgement, when one was made. Absent when nothing was measured. */
  judgement?: OutcomeJudgement;
  /** Stated on every row: this is not a causal claim. */
  limitation: string;
};

export type OutcomeDb = Pick<PrismaClient, "task" | "opportunity" | "evidenceRecord" | "outcomeObservation">;

const LIMITATION =
  "A position change between two samples is not proof this work caused it: algorithm updates, " +
  "seasonality and competitor action are not excluded.";

/**
 * The query a task is about, from its opportunity's dedup key.
 *
 * This delegates to the codebase's single resolver rather than parsing the key again.
 * A first version of this module took `split(":")[1]` as the query, which read
 * `phase3:content_business:52ac11fcf047c488` as a query called "content_business" and
 * then reported "no sample names this query" instead of "this opportunity does not name
 * a query" — the right verdict for the wrong reason. Measured 2026-11-24: 155 live
 * opportunities carry that lane segment, 67 `cluster`, 39 `site`, 24 `technical`, and
 * the resolver rejects all of them because an internal slug is not a query.
 *
 * The cost of this strictness is stated, not hidden: a one-word query key is not
 * treated as a query, so such work is reported `unmeasurable` with the reason rather
 * than measured against a segment that might be a lane label.
 */
function queryOf(dedupKey: string): string | null {
  return queryFromDedupKey(dedupKey);
}

/**
 * The page a task is about.
 *
 * Twelve of fourteen delivered tasks on the live board name a target URL and no query,
 * because content and technical work is proposed against a page. Measuring only queries
 * therefore left most real work unmeasurable for a reason that was not about the work:
 * the evidence existed as a page aggregate and nothing read it.
 *
 * The URL comes from the task's plan, which is built from the same proposal the board
 * showed, so this is reading a decision that was already recorded — not inferring a
 * target from a path.
 */
function pageUrlOf(plan: unknown): string | null {
  const record = plan && typeof plan === "object" && !Array.isArray(plan) ? (plan as Record<string, unknown>) : null;
  if (!record) return null;
  const target = record.target;
  if (target && typeof target === "object" && !Array.isArray(target)) {
    const url = (target as Record<string, unknown>).url;
    if (typeof url === "string" && url.trim()) return url.trim();
  }
  // A plan that only carries `targetPages` names the same page.
  const pages = record.targetPages;
  if (Array.isArray(pages)) {
    const first = pages.find((value): value is string => typeof value === "string" && value.trim() !== "");
    if (first) return first.trim();
  }
  return null;
}

/**
 * A page URL that can be compared with stored evidence.
 *
 * A proposal may name a page as a path (`/abat-jour-sur-mesure`) while Search Console
 * stores absolute URLs, so a path is resolved against the site the work belongs to.
 * Measured 2026-12-03 on atelier-harmonie: its delivered change targets
 * `/abat-jour-sur-mesure`, and the path never matched a stored URL — the work was
 * reported "no page sample" for a page whose samples existed.
 *
 * This is transport, not judgement: a path on this site's own host and that path's
 * absolute URL are the same page. It refuses a path when the site is unknown rather than
 * guessing a host.
 */
export function absolutePageUrl(raw: string, siteDomain: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  const host = siteDomain.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/\.$/, "");
  if (!host) return null;
  const path = value.startsWith("/") ? value : `/${value}`;
  return `https://${host}${path}`;
}

type RankRow = {
  dimensions: unknown;
  metrics: unknown;
  observedAt: Date;
};

/**
 * The current position for one query — the *latest* measurement, never the best-ever.
 *
 * A first version of this took the minimum position across all history. Measured on
 * atelier-harmonie's `renover abat jour`: that returned **6**, taken three weeks before
 * the opportunity was even created, while the newest sample said **9.125**. A baseline
 * built from a page's best day is not a baseline — it makes every delivery look like a
 * fall and every comparison dishonest.
 *
 * Two conventions come from `rank-series.ts`, which already documents them:
 *
 *  - **A single day is not a position.** One day's Search Console row is ±2 places of
 *    noise on ~14 impressions. So all rows on the newest sampled date are folded into an
 *    impressions-weighted mean, which is what `bucketWeekly` does for a week.
 *  - **Impressions weight the mean**, because a position seen on one impression is not the
 *    same claim as one seen on 900. A row with no impression count still counts, at
 *    weight 1, so a sampled SERP (which has no impressions) is not discarded — but it
 *    never outweighs real first-party evidence on the same date.
 */
function currentPosition(
  rows: RankRow[],
  query: string,
  domain: string | null
): { position: number | null; impressions: number | null; clicks: number | null; observedAt: Date | null } {
  const wanted = domain ? domain.toLowerCase().replace(/^www\./, "") : null;
  const matching: Array<{ position: number; impressions: number; clicks: number; observedAt: Date }> = [];
  for (const row of rows) {
    const dims = (row.dimensions ?? {}) as { query?: string; domain?: string; url?: string };
    if (typeof dims.query !== "string" || dims.query.toLowerCase() !== query.toLowerCase()) continue;
    if (wanted) {
      const rowDomain = typeof dims.domain === "string" ? dims.domain.toLowerCase().replace(/^www\./, "") : null;
      if (rowDomain !== wanted) continue;
    }
    const metrics = (row.metrics ?? {}) as Record<string, { value: number | null }>;
    const position =
      metrics["first_party:position"]?.value ?? metrics["provider:position"]?.value ?? null;
    if (position == null || position <= 0) continue;
    const impressions = metrics["first_party:impressions"]?.value ?? 0;
    const clicks = metrics["first_party:clicks"]?.value ?? 0;
    matching.push({
      position,
      impressions: Number.isFinite(impressions) && impressions > 0 ? impressions : 1,
      clicks: Number.isFinite(clicks) && clicks > 0 ? clicks : 0,
      observedAt: row.observedAt,
    });
  }
  if (matching.length === 0) return { position: null, impressions: null, clicks: null, observedAt: null };

  // The newest sampled date is the current reading. `toISOString().slice(0,10)` compares
  // calendar days in UTC, which is how the rest of the pipeline stamps observations.
  const newest = matching.reduce((latest, row) => (row.observedAt > latest ? row.observedAt : latest), matching[0].observedAt);
  const day = newest.toISOString().slice(0, 10);
  const sameDay = matching.filter((row) => row.observedAt.toISOString().slice(0, 10) === day);
  const weight = sameDay.reduce((sum, row) => sum + row.impressions, 0);
  const weighted = sameDay.reduce((sum, row) => sum + row.position * row.impressions, 0);
  return {
    position: Math.round((weighted / weight) * 100) / 100,
    // A single row's impressions is the real count; the weight of 1 that keeps a
    // no-impression row in the mean must not be reported as one impression.
    impressions: sameDay.reduce((sum, row) => sum + row.impressions, 0),
    clicks: sameDay.reduce((sum, row) => sum + row.clicks, 0),
    observedAt: newest,
  };
}

/**
 * The newest reading for one page, from Search Console's page aggregate.
 *
 * Page aggregates are stored as `gsc_page` evidence with the URL in `dimensions`. They
 * are weaker evidence about one query than that query's own position, and the judgement
 * prompt says so; they are the only measurement for work that names a page and no query.
 *
 * The same two conventions as `currentPosition`: the newest sampled *day* is the current
 * reading, and the same-day rows are impressions-weighted. Unlike a query, a page has one
 * row per window, so the weighted mean is usually that row.
 */
function currentPage(
  rows: RankRow[],
  url: string
): { position: number | null; impressions: number | null; clicks: number | null; observedAt: Date | null } {
  const wanted = normalizePageUrl(url);
  const matching: Array<{ position: number; impressions: number; clicks: number; observedAt: Date }> = [];
  for (const row of rows) {
    const dims = (row.dimensions ?? {}) as { url?: string };
    if (typeof dims.url !== "string") continue;
    if (normalizePageUrl(dims.url) !== wanted) continue;
    const metrics = (row.metrics ?? {}) as Record<string, { value: number | null }>;
    const position = metrics["first_party:position"]?.value ?? null;
    if (position == null || position <= 0) continue;
    const impressions = metrics["first_party:impressions"]?.value ?? 0;
    const clicks = metrics["first_party:clicks"]?.value ?? 0;
    matching.push({
      position,
      impressions: Number.isFinite(impressions) && impressions > 0 ? impressions : 1,
      clicks: Number.isFinite(clicks) && clicks > 0 ? clicks : 0,
      observedAt: row.observedAt,
    });
  }
  if (matching.length === 0) return { position: null, impressions: null, clicks: null, observedAt: null };

  const newest = matching.reduce((latest, row) => (row.observedAt > latest ? row.observedAt : latest), matching[0].observedAt);
  const day = newest.toISOString().slice(0, 10);
  const sameDay = matching.filter((row) => row.observedAt.toISOString().slice(0, 10) === day);
  const weight = sameDay.reduce((sum, row) => sum + row.impressions, 0);
  const weighted = sameDay.reduce((sum, row) => sum + row.position * row.impressions, 0);
  return {
    position: Math.round((weighted / weight) * 100) / 100,
    impressions: sameDay.reduce((sum, row) => sum + row.impressions, 0),
    clicks: sameDay.reduce((sum, row) => sum + row.clicks, 0),
    observedAt: newest,
  };
}

/**
 * Two spellings of one page are one page.
 *
 * Only facts: scheme and `www` differ between the crawl, Search Console and a proposal,
 * and a trailing slash is the same document. Path case is left alone — that is a server's
 * decision, not ours.
 */
export function normalizePageUrl(raw: string): string {
  let value = raw.trim();
  value = value.replace(/^https?:\/\//i, "");
  value = value.replace(/^www\./i, "");
  const hash = value.indexOf("#");
  if (hash >= 0) value = value.slice(0, hash);
  const query = value.indexOf("?");
  if (query >= 0) value = value.slice(0, query);
  if (value.length > 1 && value.endsWith("/")) value = value.slice(0, -1);
  return value.toLowerCase();
}

/**
 * Read the baseline for a task from the evidence that already exists.
 *
 * Our position comes from our own rank evidence; the competitor ahead of us comes from
 * CMP-003's `competitor_rank` rows, taking the domain immediately above us. When the
 * query has no sample, the baseline is `unobserved` **with a reason**, which the task
 * records visibly — the issue requires that rather than an invented number.
 *
 * When the opportunity names no query but the task names a page, the baseline is read
 * from that page's aggregate instead, and the returned snapshot says which. A page
 * baseline is not a second opinion on a query baseline: for work proposed against a page
 * it is the only measurement that exists.
 */
export async function readBaseline(
  db: OutcomeDb,
  input: { projectId: string; dedupKey: string; siteDomain: string; at?: Date; pageUrl?: string | null }
): Promise<BaselineSnapshot> {
  const query = queryOf(input.dedupKey);
  const empty = (reason: string): BaselineSnapshot => ({
    position: null,
    competitorDomain: null,
    competitorPosition: null,
    url: null,
    query,
    impressions: null,
    clicks: null,
    observedAt: null,
    unobserved: true,
    reason,
    scope: null,
  });

  /**
   * A page-scoped baseline for work whose opportunity names no query.
   *
   * The page URL is a recorded decision (the task's plan), not an inference, and the
   * sample is the page's own Search Console aggregate bounded to `at` so it describes
   * the world when the work was accepted.
   */
  if (!query && input.pageUrl) {
    const absolute = absolutePageUrl(input.pageUrl, input.siteDomain);
    if (!absolute) {
      return empty("The opportunity names a page path but the site domain is unknown, so the page cannot be matched to a sample.");
    }
    const rows = await db.evidenceRecord.findMany({
      where: {
        projectId: input.projectId,
        kind: "gsc_page",
        supersededById: null,
        ...(input.at ? { observedAt: { lte: input.at } } : {}),
      },
      select: { dimensions: true, metrics: true, observedAt: true },
    });
    const page = currentPage(rows, absolute);
    if (page.position == null) {
      return {
        ...empty("No Search Console page sample names this page, so there is nothing to measure against."),
        url: absolute,
      };
    }
    return {
      position: page.position,
      competitorDomain: null,
      competitorPosition: null,
      url: absolute,
      query: null,
      impressions: page.impressions,
      clicks: page.clicks,
      observedAt: page.observedAt,
      unobserved: false,
      reason: null,
      scope: "page",
    };
  }

  if (!query) {
    return empty("The opportunity does not name a query or a page, so there is nothing to measure.");
  }

  /**
   * The baseline describes the world **at acceptance**.
   *
   * `at` bounds the read so re-running a baseline for an older acceptance returns the same
   * number rather than the newest sample. Without the bound a baseline computed today and
   * recomputed next month would silently move, and the "before" in a before/after report
   * would be whatever was newest when someone last looked.
   */
  const observedAtFilter = input.at ? { lte: input.at } : undefined;
  const [ranks, competitors] = await Promise.all([
    db.evidenceRecord.findMany({
      where: { projectId: input.projectId, kind: "keyword_rank", supersededById: null, observedAt: observedAtFilter },
      select: { dimensions: true, metrics: true, observedAt: true },
    }),
    db.evidenceRecord.findMany({
      where: { projectId: input.projectId, kind: "competitor_rank", supersededById: null, observedAt: observedAtFilter },
      select: { dimensions: true, metrics: true, observedAt: true },
    }),
  ]);

  const ours = currentPosition(ranks, query, null);
  // "Ahead of us" is a competitor at a better position than our own. When we have no
  // position, the best-placed competitor is the page to beat.
  let ahead: { domain: string; position: number; observedAt: Date } | null = null;
  for (const row of competitors) {
    const dims = (row.dimensions ?? {}) as { query?: string; domain?: string };
    if (typeof dims.query !== "string" || dims.query.toLowerCase() !== query.toLowerCase()) continue;
    if (typeof dims.domain !== "string") continue;
    const metrics = (row.metrics ?? {}) as Record<string, { value: number | null }>;
    const position = metrics["provider:position"]?.value ?? null;
    if (position == null || position <= 0) continue;
    if (ours.position != null && position >= ours.position) continue;
    if (!ahead || position < ahead.position) {
      ahead = { domain: dims.domain, position, observedAt: row.observedAt };
    }
  }

  if (ours.position == null && !ahead) {
    return empty(
      "No sample names this query, so neither our position nor a competitor's was measured."
    );
  }

  const targetUrl =
    ranks
      .map((row) => (row.dimensions ?? {}) as { query?: string; url?: string })
      .find((dims) => typeof dims.url === "string" && dims.query?.toLowerCase() === query.toLowerCase())?.url ?? null;

  const observedAt =
    ours.observedAt && ahead?.observedAt
      ? ours.observedAt > ahead.observedAt
        ? ours.observedAt
        : ahead.observedAt
      : (ours.observedAt ?? ahead?.observedAt ?? null);

  return {
    position: ours.position,
    competitorDomain: ahead?.domain ?? null,
    competitorPosition: ahead?.position ?? null,
    url: targetUrl,
    query,
    impressions: ours.impressions,
    clicks: ours.clicks,
    observedAt,
    unobserved: false,
    reason: null,
    scope: "query",
  };
}

/**
 * Record the baseline on a task.
 *
 * Called when a task is accepted, in the same transaction, so a task can never exist
 * without either a baseline or a recorded reason it has none.
 */
export async function captureBaseline(
  db: Pick<PrismaClient, "baseline">,
  input: { taskId: string; baseline: BaselineSnapshot; at?: Date }
): Promise<void> {
  await db.baseline.create({
    data: {
      taskId: input.taskId,
      observedAt: input.baseline.observedAt ?? input.at ?? new Date(),
      metrics: {
        unobserved: input.baseline.unobserved,
        reason: input.baseline.reason,
        query: input.baseline.query,
        position: input.baseline.position,
        competitorDomain: input.baseline.competitorDomain,
        competitorPosition: input.baseline.competitorPosition,
        url: input.baseline.url,
      } as never,
    },
  });
}

/**
 * Measure one delivered task.
 *
 * `now` is passed rather than read so the 28-day gate can be tested at its boundary.
 * The row's `afterObservedAt` is the newest sample's own timestamp, not `now`: the
 * measurement describes when the sample was taken.
 *
 * ## Two scopes, because work is proposed two ways
 *
 * A task's opportunity either names a query (a winnable-rank or search-intent play) or a
 * page (content, technical, AEO). Measuring only queries left most delivered work
 * `unmeasurable` for a reason that was not about the work. The scope is decided by what
 * the opportunity names: query first, then the task's target page. Nothing is inferred
 * from a URL's shape.
 *
 * ## The verdict is judged, not thresholded
 *
 * The arithmetic here produces a delta and an evidence bundle; `judgeOutcome` decides
 * what it means. A fixed band cannot tell a real 4-place move on 500 impressions from a
 * 4-place wobble on 3, and it is the *judgement* that has to make that call. When no
 * model is configured the measurement is `unjudged`, never a guessed verdict.
 */
export async function measureOutcome(
  db: OutcomeDb,
  input: {
    taskId: string;
    projectId: string;
    /** When the work was delivered. */
    deliveredAt: Date;
    now?: Date;
    /** Injected in tests; production uses the configured model. */
    judge?: JudgeFn;
    /** Injected in tests; production uses `contentWriterConfig().model`. */
    modelName?: string | null;
  }
): Promise<OutcomeMeasurement> {
  const now = input.now ?? new Date();
  const task = await db.task.findUnique({
    where: { id: input.taskId },
    select: {
      id: true,
      plan: true,
      opportunity: {
        select: {
          dedupKey: true,
          projectId: true,
          title: true,
          summary: true,
          recommendationDecision: true,
          project: { select: { sites: { select: { domain: true }, take: 1 } } },
        },
      },
      baselines: { orderBy: { observedAt: "asc" }, select: { metrics: true, observedAt: true }, take: 1 },
    },
  });
  if (!task || !task.opportunity) throw new Error("task not found");
  const dedupKey = task.opportunity.dedupKey;
  const query = queryOf(dedupKey);
  const pageUrl = pageUrlOf(task.plan);
  const siteDomain = task.opportunity.project?.sites?.[0]?.domain ?? "";

  const stored = (task.baselines[0]?.metrics ?? null) as {
    unobserved?: boolean;
    reason?: string | null;
    query?: string | null;
    position?: number | null;
    competitorDomain?: string | null;
    competitorPosition?: number | null;
    url?: string | null;
    impressions?: number | null;
    clicks?: number | null;
    scope?: MeasurementScope | null;
  } | null;

  /**
   * The baseline, in order of preference:
   *
   *  1. the row captured at acceptance, which is the honest one;
   *  2. a snapshot reconstructed from dated evidence taken at or before delivery, for
   *     work accepted before baselines were captured;
   *  3. `unobserved` with the reason.
   *
   * (2) is a reconstruction, not a backfill: it reads the sample that existed when the
   * work was delivered, so it cannot show a change that had not happened yet. It is
   * flagged `retrospectiveBaseline` so the judgement can discount it.
   */
  let baseline: BaselineSnapshot;
  let scope: MeasurementScope | null;
  let retrospective = false;
  if (stored) {
    baseline = {
      position: stored.position ?? null,
      competitorDomain: stored.competitorDomain ?? null,
      competitorPosition: stored.competitorPosition ?? null,
      url: stored.url ?? null,
      query: stored.query ?? query,
      impressions: stored.impressions ?? null,
      clicks: stored.clicks ?? null,
      observedAt: task.baselines[0].observedAt,
      unobserved: stored.unobserved === true,
      reason: stored.reason ?? null,
      scope: stored.scope ?? (stored.query ? "query" : null),
    };
    scope = baseline.scope;
  } else {
    const reconstructed = await readBaseline(db, {
      projectId: task.opportunity.projectId ?? input.projectId,
      dedupKey,
      siteDomain,
      at: input.deliveredAt,
      pageUrl,
    });
    baseline = reconstructed;
    scope = reconstructed.scope;
    retrospective = reconstructed.scope != null && !reconstructed.unobserved;
    if (!scope) {
      baseline = {
        ...reconstructed,
        reason:
          reconstructed.reason ??
          "The opportunity names neither a query nor a page, so there is nothing to measure this work against.",
      };
    }
  }

  const base = {
    taskId: input.taskId,
    query,
    scope,
    baseline,
    competitorAfterPosition: null,
    competitorDelta: null,
    passedCompetitor: null,
    limitation: LIMITATION,
  };

  if (baseline.unobserved || baseline.position == null) {
    return {
      ...base,
      afterPosition: null,
      afterImpressions: null,
      afterClicks: null,
      afterObservedAt: null,
      positionDelta: null,
      verdict: "unmeasurable",
      reason:
        baseline.reason ??
        "The baseline has no measured position, so no change can be claimed for this work.",
    };
  }

  // The gate: a second sample inside four weeks measures noise, and a task measured too
  // early would be permanently marked as having failed.
  const daysSince = Math.floor((now.getTime() - input.deliveredAt.getTime()) / 86_400_000);
  if (daysSince < OUTCOME_MIN_DAYS) {
    return {
      ...base,
      afterPosition: null,
      afterImpressions: null,
      afterClicks: null,
      afterObservedAt: null,
      positionDelta: null,
      verdict: "unmeasurable",
      reason: `${daysSince} days since delivery; a change is measured at ${OUTCOME_MIN_DAYS} days.`,
    };
  }

  const projectId = task.opportunity.projectId ?? input.projectId;
  const since = new Date(input.deliveredAt.getTime() + OUTCOME_MIN_DAYS * 86_400_000);
  /**
   * The after-sample must be **newer than the baseline's own observation**, not merely
   * inside the window.
   *
   * Measured 2026-11-24: a task whose baseline was the newest stored sample read that same
   * row back as its "after" and reported `unchanged` — a verdict manufactured from zero new
   * data. The baseline is taken at acceptance from the latest sample, so any run where no
   * new sample has landed since then would have produced exactly this. Nothing moved
   * because nothing was measured, which is `unmeasurable`, not `unchanged`.
   */
  const baselineObservedAt = baseline.observedAt;
  const floor: { gte: Date } | { gt: Date } =
    baselineObservedAt && baselineObservedAt > since ? { gt: baselineObservedAt } : { gte: since };

  const measuredOnPage = scope === "page";
  // A relative target is resolved against this site so it can match stored evidence; an
  // absolute one is used as given.
  const targetUrl = baseline.url ?? (pageUrl ? absolutePageUrl(pageUrl, siteDomain) : null);

  let after: { position: number | null; impressions: number | null; clicks: number | null; observedAt: Date | null };
  let competitors: RankRow[] = [];
  if (measuredOnPage) {
    if (!targetUrl) {
      return {
        ...base,
        afterPosition: null,
        afterImpressions: null,
        afterClicks: null,
        afterObservedAt: null,
        positionDelta: null,
        verdict: "unmeasurable",
        reason: "The page baseline names no URL, so there is nothing to re-read.",
      };
    }
    const pages = await db.evidenceRecord.findMany({
      where: { projectId, kind: "gsc_page", supersededById: null, observedAt: floor },
      select: { dimensions: true, metrics: true, observedAt: true },
    });
    after = currentPage(pages, targetUrl);
  } else {
    const [ranks, competitorRows] = await Promise.all([
      db.evidenceRecord.findMany({
        where: { projectId, kind: "keyword_rank", supersededById: null, observedAt: floor },
        select: { dimensions: true, metrics: true, observedAt: true },
      }),
      db.evidenceRecord.findMany({
        where: { projectId, kind: "competitor_rank", supersededById: null, observedAt: floor },
        select: { dimensions: true, metrics: true, observedAt: true },
      }),
    ]);
    after = currentPosition(ranks, query ?? "", null);
    competitors = competitorRows;
  }

  if (after.position == null) {
    // Two different reasons. "Nothing new since the baseline" is not the same claim as
    // "the window closed and no sample arrived", and only the second is about time.
    const subject = measuredOnPage ? `page "${targetUrl}"` : `"${query ?? "this query"}"`;
    const reason =
      "gt" in floor
        ? `No sample of ${subject} was taken after the baseline (${baselineObservedAt!.toISOString().slice(0, 10)}), so there is nothing new to compare.`
        : `No sample of ${subject} was taken ${OUTCOME_MIN_DAYS} days after delivery, so there is nothing to compare.`;
    return {
      ...base,
      afterPosition: null,
      afterImpressions: null,
      afterClicks: null,
      afterObservedAt: null,
      positionDelta: null,
      verdict: "unmeasurable",
      reason,
    };
  }

  // A smaller position number is better, so a gain is baseline − after.
  const delta = Math.round((baseline.position - after.position) * 100) / 100;

  // The competitor's movement comes from the same window, and stays null when no sample
  // named it: an absent comparison is not "they did not move".
  let competitorAfterPosition: number | null = null;
  if (!measuredOnPage && baseline.competitorDomain) {
    competitorAfterPosition = currentPosition(competitors, query ?? "", baseline.competitorDomain).position;
  }
  const competitorDelta =
    competitorAfterPosition != null && baseline.competitorPosition != null
      ? Math.round((baseline.competitorPosition - competitorAfterPosition) * 100) / 100
      : null;
  const passedCompetitor =
    competitorAfterPosition != null && after.position < competitorAfterPosition
      ? true
      : competitorAfterPosition != null
        ? false
        : null;

  /**
   * The judgement is the model's. It receives the two samples, the traffic behind them,
   * the competitor's move, the elapsed window and the change that was shipped, and returns
   * a verdict, a confidence and a reason.
   */
  const plan = (task.plan ?? null) as Record<string, unknown> | null;
  const decision = (task.opportunity.recommendationDecision ?? null) as Record<string, unknown> | null;
  const judged = await judgeOutcome(
    {
      siteDomain,
      title: task.opportunity.title,
      action:
        (typeof decision?.action === "string" && decision.action) ||
        (typeof plan?.action === "string" && plan.action) ||
        task.opportunity.summary ||
        "",
      successMeasure:
        (typeof decision?.expectedOutcome === "string" && decision.expectedOutcome) ||
        (typeof plan?.successMeasure === "string" && plan.successMeasure) ||
        null,
      lane:
        (typeof decision?.lane === "string" && decision.lane) ||
        (typeof plan?.lane === "string" && plan.lane) ||
        null,
      query,
      url: targetUrl,
      daysSinceDelivery: daysSince,
      baseline: {
        position: baseline.position,
        impressions: baseline.impressions,
        clicks: baseline.clicks,
        observedAt: baseline.observedAt,
      },
      after: {
        position: after.position,
        impressions: after.impressions,
        clicks: after.clicks,
        observedAt: after.observedAt,
      },
      positionDelta: delta,
      competitor: {
        domain: baseline.competitorDomain,
        positionBefore: baseline.competitorPosition,
        positionAfter: competitorAfterPosition,
        delta: competitorDelta,
      },
      retrospectiveBaseline: retrospective,
      measuredOn: measuredOnPage ? "page" : "query",
    },
    { minMove: OUTCOME_MIN_MOVE, judge: input.judge }
  );

  const verdict: Verdict =
    judged.verdict === "improved"
      ? "improved"
      : judged.verdict === "declined"
        ? "declined"
        : judged.verdict === "unchanged"
          ? "unchanged"
          : "inconclusive";

  const movement =
    delta > 0
      ? `${Math.abs(delta)} places better`
      : delta < 0
        ? `${Math.abs(delta)} places worse`
        : "no change in position";

  return {
    ...base,
    afterPosition: after.position,
    afterImpressions: after.impressions,
    afterClicks: after.clicks,
    afterObservedAt: after.observedAt,
    positionDelta: delta,
    competitorAfterPosition,
    competitorDelta,
    passedCompetitor,
    verdict,
    reason: `${movement} over ${daysSince} days (${judged.verdict}, ${judged.confidence} confidence). ${judged.reasoning}`,
    judgement: judged,
  };
}

/**
 * Write an outcome, once per task per window.
 *
 * The window is the delivery date: a re-run for the same task and the same
 * `afterObservedAt` finds the existing row rather than adding a second opinion. The
 * verdict written here is never `verified_win` — that is a person's confirmation, which
 * `confirmOutcomeWin` records separately.
 */
export async function storeOutcome(
  db: Pick<PrismaClient, "outcomeObservation">,
  input: { measurement: OutcomeMeasurement; deliveredAt: Date }
): Promise<{ id: string; created: boolean }> {
  const m = input.measurement;
  // Unmeasurable work is not written as an observation: a row with no before/after would
  // look like a measured outcome in every count that reads the table. The reason travels
  // on the measurement instead.
  if (m.verdict === "unmeasurable" || m.afterObservedAt == null) {
    return { id: "", created: false };
  }
  /**
   * A judgement made without a model is not a verdict.
   *
   * Writing it would put "inconclusive" in the table for a reason that is about
   * configuration, not evidence, and the sweep would then never retry it. Leaving the row
   * unwritten keeps the task measurable: the next sweep, with a model configured, gets to
   * make the call.
   */
  if (m.judgement?.unjudged) {
    return { id: "", created: false };
  }
  const existing = await db.outcomeObservation.findFirst({
    where: { taskId: m.taskId, afterObservedAt: m.afterObservedAt },
    select: { id: true },
  });
  if (existing) return { id: existing.id, created: false };

  /**
   * The verdict column, written straight through.
   *
   * This used to read `improved ? "no_effect" : declined ? "regression" : "no_effect"`,
   * which stored a measured improvement as "no effect" — the loop's answer was thrown away
   * at the last step, so every count that reads this column (the site overview, the work
   * page, the board) reported a win as nothing happened. The enum now carries `improved`
   * and `inconclusive`, so the measurement's own word is what gets stored.
   */
  const verdict: OutcomeVerdict =
    m.verdict === "improved"
      ? "improved"
      : m.verdict === "declined"
        ? "regression"
        : m.verdict === "unchanged"
          ? "no_effect"
          : "inconclusive";
  const created = await db.outcomeObservation.create({
    data: {
      taskId: m.taskId,
      baselineMetrics: {
        position: m.baseline.position,
        impressions: m.baseline.impressions,
        clicks: m.baseline.clicks,
        competitorDomain: m.baseline.competitorDomain,
        competitorPosition: m.baseline.competitorPosition,
        query: m.baseline.query,
        url: m.baseline.url,
        observedAt: m.baseline.observedAt?.toISOString() ?? null,
        scope: m.scope,
        limitation: m.limitation,
      } as never,
      baselineObservedAt: m.baseline.observedAt ?? input.deliveredAt,
      afterMetrics: {
        position: m.afterPosition,
        impressions: m.afterImpressions,
        clicks: m.afterClicks,
        competitorPosition: m.competitorAfterPosition,
        positionDelta: m.positionDelta,
        competitorDelta: m.competitorDelta,
        passedCompetitor: m.passedCompetitor,
        verdict: m.verdict,
        reason: m.reason,
        limitation: m.limitation,
        scope: m.scope,
        // The judgement is kept whole: the reasoning, the confidence, the model that
        // made the call and the arithmetic it was given. A later reader can see why.
        judgement: m.judgement
          ? {
              verdict: m.judgement.verdict,
              confidence: m.judgement.confidence,
              reasoning: m.judgement.reasoning,
              whatWouldSettleIt: m.judgement.whatWouldSettleIt,
              model: m.judgement.model,
              arithmeticVerdict: m.judgement.arithmeticVerdict,
              unjudged: m.judgement.unjudged,
            }
          : null,
      } as never,
      afterObservedAt: m.afterObservedAt,
      verdict,
      measuredBy: m.judgement?.model ? `judge:${m.judgement.model}` : "judge",
    },
    select: { id: true },
  });
  return { id: created.id, created: true };
}

/**
 * A human confirms the delivery landed and the competitor was passed.
 *
 * This is the only path to `verified_win`. The system's own measurement never writes it,
 * because "we think this worked" and "a person checked" are different claims.
 */
export async function confirmOutcomeWin(
  db: Pick<PrismaClient, "outcomeObservation" | "task">,
  input: { taskId: string; confirmedBy: string; now?: Date }
): Promise<{ id: string }> {
  if (!input.confirmedBy || input.confirmedBy.trim() === "") {
    throw new Error("confirming a win requires the person who verified it");
  }
  const now = input.now ?? new Date();
  const existing = await db.outcomeObservation.findFirst({
    where: { taskId: input.taskId },
    orderBy: { createdAt: "desc" },
    select: { id: true, verdict: true, afterMetrics: true },
  });
  if (!existing) {
    throw new Error("this task has no measured outcome; a win cannot be confirmed before one exists");
  }
  if (existing.verdict === "verified_win") return { id: existing.id };
  await db.outcomeObservation.update({
    where: { id: existing.id },
    data: {
      verdict: "verified_win",
      afterMetrics: {
        ...((existing.afterMetrics ?? {}) as Record<string, unknown>),
        confirmedBy: input.confirmedBy,
        confirmedAt: now.toISOString(),
      } as never,
    },
  });
  return { id: existing.id };
}

export type OutcomeSweep = {
  measured: number;
  /** The window is open; a sample is still to come, so time will resolve it. */
  waiting: number;
  /** The window closed with no sample. Final, and never reported as "unchanged". */
  unmeasurable: number;
  /**
   * Delivered with no baseline to measure against: accepted before CMP-009 captured
   * one, and the opportunity named no query or page to reconstruct one from. These stay
   * unmeasured and say why rather than waiting for a sample that cannot help.
   */
  unbaselined: number;
  alreadyMeasured: number;
  /** Judged, and the evidence could not support a direction. A real answer. */
  inconclusive: number;
  /** Judged without a model configured, so no verdict was assigned. */
  unjudged: number;
  /** Follow-up rows opened because a measurement said the work did not help. */
  followUps: number;
  tasks: Array<{ taskId: string; verdict: Verdict | "waiting" | "unbaselined" | "unjudged"; reason: string }>;
};

/**
 * What a sweep would look at, without writing or calling a model.
 *
 * Used by the site cycle's dry run. It reports only what can be said from the
 * task rows themselves — who is already measured, which delivered tasks are past
 * the 28-day gate and which are still inside it. Whether a task has a usable
 * baseline is decided by `measureOutcome`, not guessed here.
 */
export type OutcomePreview = {
  delivered: number;
  alreadyMeasured: number;
  withinWindow: number;
  due: Array<{ taskId: string; title: string; daysSinceDelivery: number }>;
};

export async function previewDeliveredOutcomes(
  db: OutcomeDb,
  input: { projectId: string; now?: Date; limit?: number }
): Promise<OutcomePreview> {
  const now = input.now ?? new Date();
  const tasks = await db.task.findMany({
    where: {
      status: "delivered",
      opportunity: { projectId: input.projectId },
    },
    select: {
      id: true,
      title: true,
      updatedAt: true,
      outcomeObservations: { select: { id: true }, take: 1 },
    },
    orderBy: { updatedAt: "asc" },
    ...(input.limit ? { take: input.limit } : {}),
  });

  const preview: OutcomePreview = { delivered: tasks.length, alreadyMeasured: 0, withinWindow: 0, due: [] };
  for (const task of tasks) {
    if (task.outcomeObservations.length > 0) {
      preview.alreadyMeasured += 1;
      continue;
    }
    const daysSinceDelivery = Math.floor((now.getTime() - task.updatedAt.getTime()) / 86_400_000);
    if (daysSinceDelivery < OUTCOME_MIN_DAYS) {
      preview.withinWindow += 1;
    } else {
      preview.due.push({ taskId: task.id, title: task.title, daysSinceDelivery });
    }
  }
  return preview;
}

/**
 * Sweep every delivered task in one project.
 *
 * The counters are deliberately separate. "Waiting" is not "unchanged": a task inside its
 * 28-day window has not been measured, and counting it as no-effect would make the board
 * report a conclusion nobody earned. "Inconclusive" is not "unmeasurable" either: the
 * first is a judgement that the evidence cannot decide, the second is the absence of a
 * measurement.
 *
 * Only tasks in `delivered` are swept. `verified_outcome` rows already have their
 * observation, and re-measuring them would add a second opinion to a closed question.
 */

export async function sweepDeliveredOutcomes(
  db: OutcomeDb,
  input: { projectId: string; now?: Date; limit?: number; judge?: JudgeFn }
): Promise<OutcomeSweep> {
  const now = input.now ?? new Date();
  const tasks = await db.task.findMany({
    where: {
      status: "delivered",
      opportunity: { projectId: input.projectId },
    },
    select: {
      id: true,
      updatedAt: true,
      outcomeObservations: { select: { id: true } },
    },
    orderBy: { updatedAt: "asc" },
    ...(input.limit ? { take: input.limit } : {}),
  });

  const sweep: OutcomeSweep = {
    measured: 0,
    waiting: 0,
    unmeasurable: 0,
    unbaselined: 0,
    alreadyMeasured: 0,
    inconclusive: 0,
    unjudged: 0,
    followUps: 0,
    tasks: [],
  };

  for (const task of tasks) {
    // A task with an observation already has its answer for this window.
    if (task.outcomeObservations.length > 0) {
      sweep.alreadyMeasured += 1;
      continue;
    }
    const measurement = await measureOutcome(db, {
      taskId: task.id,
      projectId: input.projectId,
      // `updatedAt` is when the task last moved, which is its delivery for a delivered
      // task with no later edit. The window is measured from that.
      deliveredAt: task.updatedAt,
      now,
      judge: input.judge,
    });

    if (measurement.verdict === "unmeasurable") {
      // Three states that must not be conflated:
      //  - `waiting` — the window is open and a sample is still to come. Time resolves it.
      //  - `unbaselined` — the task was accepted before a baseline was captured, or its
      //    opportunity names no query. No amount of waiting produces a measurement, and
      //    the ticket forbids backfilling one.
      //  - `unmeasurable` — the window closed and no sample arrived. Also final.
      const daysSince = Math.floor((now.getTime() - task.updatedAt.getTime()) / 86_400_000);
      const unbaselined = !measurement.baseline.position || measurement.baseline.unobserved;
      if (unbaselined) {
        sweep.unbaselined += 1;
        sweep.tasks.push({ taskId: task.id, verdict: "unbaselined", reason: measurement.reason });
      } else if (daysSince < OUTCOME_MIN_DAYS) {
        sweep.waiting += 1;
        sweep.tasks.push({ taskId: task.id, verdict: "waiting", reason: measurement.reason });
      } else {
        sweep.unmeasurable += 1;
        sweep.tasks.push({ taskId: task.id, verdict: "unmeasurable", reason: measurement.reason });
      }
      continue;
    }

    const stored = await storeOutcome(db, { measurement, deliveredAt: task.updatedAt });
    if (stored.created) sweep.measured += 1;
    else sweep.alreadyMeasured += 1;
    // Reported apart so an operator can see the difference between "the model said it
    // could not tell" and "no model was configured".
    if (measurement.verdict === "inconclusive") {
      if (measurement.judgement?.unjudged) sweep.unjudged += 1;
      else sweep.inconclusive += 1;
    }
    // A measurement that says the work did not help is not the end of the row: without a
    // follow-up the next cycle proposes the same thing again with no memory of having
    // tried it. The follow-up is `detected`, so a person still decides.
    if (stored.created) {
      const followUp = await openOutcomeFollowUp(db as never, {
        projectId: input.projectId,
        taskId: task.id,
        measurement,
      }).catch(() => ({ created: false as const, reason: "follow-up failed" }));
      if (followUp.created) sweep.followUps += 1;
    }
    sweep.tasks.push({ taskId: task.id, verdict: measurement.verdict, reason: measurement.reason });
  }

  return sweep;
}
