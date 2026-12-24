import { chatJson } from "@/lib/ai/chat";
import { contentWriterConfig } from "@/lib/ai-seo/writer";
import {
  pageTypeFromRules,
  storyMapPathKey,
  type Job,
  type JobMap,
  type PageJobVerdict,
  type StoryMapCallUsage,
  type StoryMapPageType,
} from "@/lib/research/job-map";

/**
 * The page-job judgement: for every indexable page in this cycle's tranche,
 * the one settled job whose searches the page is written to answer, or null
 * with `utility` or `no_job`.
 *
 * A page's segments come from its intent jobs, never from traffic. Search
 * Console only reports whether it ranks and for whom; this call gives every
 * page the job it is meant to answer so a page with no impressions yet is
 * still in the plan.
 */

/**
 * Pages per page-job call. One call over a whole tranche (Susi's 388 pages took
 * 62k of a provider's 65k output tokens) can end at the output limit with no
 * answer; a batch keeps each call far below it.
 */
export const PAGE_JOB_BATCH_SIZE = 100;

export type PageJobPage = {
  url: string;
  path?: string;
  title: string;
  h1?: string;
  description?: string;
};

export type PageJobTrancheEntry = {
  path: string;
  title: string;
  h1: string;
  description: string;
  pageType: StoryMapPageType;
};

export type PageJobTrancheSelection = {
  /** Pages sent to the model this cycle. */
  tranche: PageJobTrancheEntry[];
  /** Previous verdicts kept because path, title and job still exist. */
  carried: PageJobVerdict[];
  /** Eligible pages left for a later cycle by an explicit `limit`; 0 without one. */
  deferred: number;
  /** Pages skipped because a settled job names them as that job's own page. */
  skippedJobPages: number;
  /** Listing pages skipped: a listing page is never judged against a job. */
  skippedListingPages: number;
  /** Jobs that handed a page to a job new in this map; their pages are judged again. */
  splitJobs: string[];
  /** Previous verdicts on a split job sent back to the model instead of carried. */
  rejudgedSplit: number;
};

/**
 * Jobs of the previous map that handed a page to a job new in this map. The
 * new job's page belonged to the old job, as its own page or by its page-job
 * verdict, so any other page judged against the old job (a translation, a
 * record of the new job's product, place or type) may now answer the new job.
 */
export function splitPageJobs(input: {
  jobs: readonly Pick<Job, "slug" | "page">[];
  previousJobs: readonly Pick<Job, "slug" | "page">[];
  previous: readonly PageJobVerdict[];
}): Set<string> {
  const previousSlugs = new Set(input.previousJobs.map((job) => job.slug));
  const previousOwner = new Map<string, string>();
  for (const job of input.previousJobs) {
    const path = job.page ? storyMapPathKey(job.page) : "";
    if (path) previousOwner.set(path, job.slug);
  }
  for (const verdict of input.previous) {
    const path = storyMapPathKey(verdict.path);
    if (path && verdict.job && !previousOwner.has(path)) previousOwner.set(path, verdict.job);
  }
  const split = new Set<string>();
  for (const job of input.jobs) {
    if (previousSlugs.has(job.slug) || !job.page) continue;
    const owner = previousOwner.get(storyMapPathKey(job.page));
    if (owner && owner !== job.slug) split.add(owner);
  }
  return split;
}

/**
 * Choose this cycle's page-job tranche. A page keeps its verdict while its
 * path is still indexable, its title is unchanged and its job still exists
 * and was not split; a retitled page, one whose job was retired and one whose
 * job handed a page to a new job (see `splitPageJobs`) are re-judged. A job's
 * own page is that job's page and is never judged here.
 */
export function selectPageJobTranche(input: {
  jobMap: Pick<JobMap, "jobs" | "pageTypeRules">;
  pages: readonly PageJobPage[];
  previous: readonly PageJobVerdict[];
  /** The jobs the previous verdicts were judged against; without them no job counts as split. */
  previousJobs?: readonly Pick<Job, "slug" | "page">[];
  /** Judge at most this many pages now; the rest wait for a later cycle. Default: every page. */
  limit?: number;
}): PageJobTrancheSelection {
  const limit = input.limit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, input.limit);
  const jobSlugs = new Set(input.jobMap.jobs.map((job) => job.slug));
  const jobOwnedPaths = new Set(
    input.jobMap.jobs.flatMap((job) => (job.page ? [storyMapPathKey(job.page)] : []))
  );
  const previousByPath = new Map<string, PageJobVerdict>();
  for (const verdict of input.previous) {
    const path = storyMapPathKey(verdict.path);
    if (path) previousByPath.set(path, verdict);
  }
  const split = input.previousJobs
    ? splitPageJobs({ jobs: input.jobMap.jobs, previousJobs: input.previousJobs, previous: input.previous })
    : new Set<string>();
  let rejudgedSplit = 0;

  const carried: PageJobVerdict[] = [];
  const pending: PageJobTrancheEntry[] = [];
  const seen = new Set<string>();
  let skippedJobPages = 0;
  let skippedListingPages = 0;
  for (const page of input.pages) {
    const path = storyMapPathKey(page.url || page.path || "");
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const pageType = pageTypeFromRules(path, input.jobMap.pageTypeRules);
    if (pageType === "listing") {
      skippedListingPages += 1;
      continue;
    }
    if (jobOwnedPaths.has(path)) {
      skippedJobPages += 1;
      continue;
    }
    const title = (page.title ?? "").trim();
    const prior = previousByPath.get(path);
    const priorSplit = Boolean(prior?.job && split.has(prior.job));
    if (
      prior &&
      !priorSplit &&
      (prior.title ?? "").trim() === title &&
      (prior.job === null || jobSlugs.has(prior.job))
    ) {
      carried.push({
        ...prior,
        path,
        title,
        ...(prior.job === null ? { reason: prior.reason.toLowerCase() } : {}),
      });
      continue;
    }
    if (priorSplit) rejudgedSplit += 1;
    pending.push({
      path,
      title,
      h1: (page.h1 ?? "").trim(),
      description: (page.description ?? "").trim(),
      pageType,
    });
  }

  const tranche = pending.slice(0, limit);
  return {
    tranche,
    carried,
    deferred: pending.length - tranche.length,
    skippedJobPages,
    skippedListingPages,
    splitJobs: [...split].sort(),
    rejudgedSplit,
  };
}

export type PageJobIssue = { title: string; reason: string };

export type PageJobsReproposalReason = {
  missingPages: string[];
  unexpectedPages: number;
  duplicatePages: number;
  invalidVerdicts: number;
};

export type PageJobsCallInfo = {
  /** Duration of the first page-job call (one transport attempt or failure). */
  firstDurationMs: number;
  /** Total time spent in page-job calls, including any re-proposal. */
  totalDurationMs: number;
  /** Page-job calls made across batches, re-proposals and retried halves. */
  calls: number;
  /** Transport attempts observed across the page-job calls. */
  attempts: number;
  /** Tranche batches of at most `PAGE_JOB_BATCH_SIZE` pages. */
  batches: number;
  /** Batches whose call failed and were sent once more as two halves. */
  retriedBatches: number;
  /** Whether any batch re-proposed after a failed contract. */
  reproposed: boolean;
  /** What failed in the first proposals that re-proposed, summed over batches. */
  reproposalReason: PageJobsReproposalReason | null;
  /** Pages sent to the model this cycle. */
  trancheSize: number;
  /** Previous verdicts carried unchanged. */
  carried: number;
  /** Eligible indexable pages left for a later cycle by an explicit limit; 0 without one. */
  deferred: number;
  /** Pages skipped because a settled job names them as its own page. */
  skippedJobPages: number;
  /** Listing pages skipped: a listing page is not judged against a job. */
  skippedListingPages: number;
  /** Jobs that handed a page to a new job; their carried pages were judged again. */
  splitJobs: string[];
  /** Pages of split jobs sent to the model instead of carried. */
  rejudgedSplit: number;
  /** Provider usage for each page-job call response. */
  usage: StoryMapCallUsage[];
};

export type PageJobParseResult = {
  verdicts: PageJobVerdict[];
  issues: PageJobIssue[];
  missingPages: string[];
  unexpectedPages: number;
  duplicatePages: number;
  invalidVerdicts: number;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function summarizeIssues(result: PageJobParseResult): PageJobsReproposalReason {
  return {
    missingPages: result.missingPages,
    unexpectedPages: result.unexpectedPages,
    duplicatePages: result.duplicatePages,
    invalidVerdicts: result.invalidVerdicts,
  };
}

/** Check one page-job proposal against the tranche's pages and settled jobs. */
export function parsePageJobVerdicts(
  record: Record<string, unknown>,
  tranche: readonly PageJobTrancheEntry[],
  jobSlugs: ReadonlySet<string>,
  judgedAt: string
): PageJobParseResult {
  const issues: PageJobIssue[] = [];
  const verdicts: PageJobVerdict[] = [];
  const byPath = new Map(tranche.map((entry) => [entry.path, entry]));
  const seenPaths = new Set<string>();
  const answered = new Set<string>();
  let unexpectedPages = 0;
  let duplicatePages = 0;
  let invalidVerdicts = 0;

  if (!Array.isArray(record.pageJobs)) {
    issues.push({ title: "pageJobs", reason: "pageJobs must be an array of page-job verdicts" });
    invalidVerdicts += 1;
  }
  const rows = Array.isArray(record.pageJobs) ? record.pageJobs : [];
  for (const raw of rows) {
    const row = asRecord(raw);
    const rawPath = text(row.path);
    if (!rawPath) {
      issues.push({ title: "pageJobs", reason: "page-job verdict is missing its path" });
      invalidVerdicts += 1;
      continue;
    }
    const path = storyMapPathKey(rawPath);
    const entry = byPath.get(path);
    if (!entry) {
      issues.push({ title: rawPath, reason: "page is not in this page-job tranche" });
      unexpectedPages += 1;
      continue;
    }
    if (seenPaths.has(path)) {
      issues.push({ title: rawPath, reason: "page is answered more than once" });
      duplicatePages += 1;
      continue;
    }
    seenPaths.add(path);
    const rawJob = row.job;
    let job: string | null;
    if (rawJob === null) {
      job = null;
    } else if (typeof rawJob === "string" && rawJob.trim()) {
      job = rawJob.trim();
      if (!jobSlugs.has(job)) {
        issues.push({ title: rawPath, reason: `job "${job}" is not one of the settled jobs` });
        invalidVerdicts += 1;
        continue;
      }
    } else {
      issues.push({ title: rawPath, reason: "job must be a settled job slug or null" });
      invalidVerdicts += 1;
      continue;
    }
    const rawReason = text(row.reason);
    if (!rawReason) {
      issues.push({ title: rawPath, reason: "page-job verdict is missing a reason" });
      invalidVerdicts += 1;
      continue;
    }
    let reason = rawReason.slice(0, 400);
    let note: string | undefined;
    if (job === null) {
      const normalized = rawReason.toLowerCase();
      if (normalized !== "utility" && normalized !== "no_job") {
        issues.push({ title: rawPath, reason: "a null job needs reason utility or no_job" });
        invalidVerdicts += 1;
        continue;
      }
      const rawNote = text(row.note);
      if (!rawNote) {
        issues.push({ title: rawPath, reason: "a null job needs a note saying what kind of page it is or who searches it" });
        invalidVerdicts += 1;
        continue;
      }
      reason = normalized;
      note = rawNote.slice(0, 400);
    }
    answered.add(path);
    verdicts.push({ path, title: entry.title, job, reason, ...(note ? { note } : {}), judgedAt });
  }

  const missingPages = tranche.map((entry) => entry.path).filter((path) => !answered.has(path));
  for (const path of missingPages) {
    issues.push({ title: path, reason: "page is missing its page-job verdict" });
  }
  return { verdicts, issues, missingPages, unexpectedPages, duplicatePages, invalidVerdicts };
}

const PAGE_JOBS_SYSTEM = [
  "You match each supplied indexable page to the one settled job whose searches the page is written to answer.",
  "Judge every page by its own title, h1 and meta description only. Never judge it by its URL folder or by its neighbouring pages.",
  "The path identifies the page: copy each supplied path character for character. Never add, remove, translate, extend or shorten any part of a path from the title or page type.",
  "Each job has slug, statement, stage, segments and page. A job's own page (its page field) is that job's page and is not in this tranche.",
  "For every supplied page return one row: path (exactly one of the supplied paths), job (one supplied job slug, or null), reason, and note.",
  "When a page is written to answer a job's searches, set job to that single job slug and give a short reason naming those searches; omit note or set it to an empty string.",
  "A page the business published to answer a research need for a story segment's hero (a guide, an agenda of makers or events, a comparison) answers that segment's research job when the supplied jobs include one.",
  "A catalog record (pageType product) does the buy job of what it sells: every product page answers the buy job for that product. Choose the supplied job at stage buy whose statement matches what the product is for; if no supplied buy job matches, choose the closest supplied job that sells that offer and never no_job for a product the business sells.",
  "A category page (pageType category) lists one offer or the catalog as a whole: assign it to the job for the offer it lists; when it covers the whole catalog or business, assign the brand's job if the supplied jobs include one.",
  "Set job to null with reason exactly utility for a utility page: legal, account, cart, search or thank-you. Give note as one sentence saying what kind of utility page it is.",
  "A page that only lists articles (a blog index, category, archive or tag page) is utility.",
  "A page about the business itself (about, team, reviews or testimonials) answers the brand job.",
  "A page goes to a job with segments whenever its text answers that job's need at any stage (research, guide or offer); a job without segments takes a page only when no job with segments fits.",
  "Set job to null with reason exactly no_job only when the page's topic is not covered by any supplied job or offer, such as an unrelated article or event. Give note as one sentence naming the page's topic and who searches it, and why no supplied job or story segment covers it.",
  "Return every supplied page exactly once. Never invent a job slug or a page path.",
  "Return exactly one JSON object: { pageJobs: [{ path, job, reason, note }] }.",
].join("\n");

export async function proposePageJobs(input: {
  jobMap: JobMap;
  pages: readonly PageJobPage[];
  previous: readonly PageJobVerdict[];
  /** The jobs the previous verdicts were judged against (the stored map's jobs). */
  previousJobs?: readonly Pick<Job, "slug" | "page">[];
  now?: Date;
  /** When supplied, judge only these paths (the no_job pages sent back to the job map). */
  onlyPaths?: readonly string[];
}): Promise<{
  pageJobs: PageJobVerdict[];
  issues: PageJobIssue[];
  error: string | null;
  pageJobsCall: PageJobsCallInfo;
  /** Paths sent to the model in this call. */
  sentPaths: string[];
}> {
  const only = input.onlyPaths
    ? new Set(input.onlyPaths.map((path) => storyMapPathKey(path)).filter(Boolean))
    : null;
  const scopedPages = only
    ? input.pages.filter((page) => only.has(storyMapPathKey(page.url || page.path || "")))
    : input.pages;
  const selection = selectPageJobTranche({
    jobMap: input.jobMap,
    pages: scopedPages,
    previous: input.previous,
    previousJobs: input.previousJobs,
  });
  const pageJobsCall: PageJobsCallInfo = {
    firstDurationMs: 0,
    totalDurationMs: 0,
    calls: 0,
    attempts: 0,
    batches: 0,
    retriedBatches: 0,
    reproposed: false,
    reproposalReason: null,
    trancheSize: selection.tranche.length,
    carried: selection.carried.length,
    deferred: selection.deferred,
    skippedJobPages: selection.skippedJobPages,
    skippedListingPages: selection.skippedListingPages,
    splitJobs: selection.splitJobs,
    rejudgedSplit: selection.rejudgedSplit,
    usage: [],
  };
  const sortVerdicts = (verdicts: PageJobVerdict[]) =>
    [...verdicts].sort((left, right) => left.path.localeCompare(right.path));

  if (selection.tranche.length === 0) {
    return { pageJobs: sortVerdicts(selection.carried), issues: [], error: null, pageJobsCall, sentPaths: [] };
  }

  const config = contentWriterConfig();
  if (!config) {
    return {
      pageJobs: sortVerdicts(selection.carried),
      issues: [],
      error: "No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)",
      pageJobsCall,
      sentPaths: selection.tranche.map((entry) => entry.path),
    };
  }

  const now = (input.now ?? new Date()).toISOString();
  const jobSlugs = new Set(input.jobMap.jobs.map((job) => job.slug));
  const jobs = input.jobMap.jobs.map((job) => ({
    slug: job.slug,
    statement: job.statement,
    stage: job.stage,
    segments: job.segments,
    page: job.page,
  }));
  const message = (cause: unknown) =>
    cause instanceof Error ? cause.message.slice(0, 300) : String(cause).slice(0, 300);

  const run = async (pages: readonly PageJobTrancheEntry[], extra?: Record<string, unknown>) => {
    const startedAt = Date.now();
    pageJobsCall.calls += 1;
    const first = pageJobsCall.calls === 1;
    try {
      const parsed = await chatJson({
        config,
        system: PAGE_JOBS_SYSTEM,
        user: JSON.stringify(extra ? { jobs, pages, correction: extra } : { jobs, pages }),
        temperature: 0.2,
        attempts: 3,
        timeoutMs: 600_000,
        jsonMode: false,
        onAttempt: () => {
          pageJobsCall.attempts += 1;
        },
        onUsage: (usage) => {
          pageJobsCall.usage.push({ ...usage, maxOutputTokens: config.maxOutputTokens ?? null });
        },
      });
      return parsePageJobVerdicts(asRecord(parsed), pages, jobSlugs, now);
    } finally {
      const elapsed = Date.now() - startedAt;
      if (first) pageJobsCall.firstDurationMs = elapsed;
      pageJobsCall.totalDurationMs += elapsed;
    }
  };

  type BatchOutcome = { verdicts: PageJobVerdict[]; issues: PageJobIssue[]; error: string | null };

  /** One batch: a call, and one re-proposal when its contract fails. */
  const judge = async (pages: readonly PageJobTrancheEntry[]): Promise<BatchOutcome> => {
    const first = await run(pages);
    if (first.issues.length === 0) return { verdicts: first.verdicts, issues: [], error: null };
    pageJobsCall.reproposed = true;
    const reason = summarizeIssues(first);
    const summed = pageJobsCall.reproposalReason;
    pageJobsCall.reproposalReason = summed
      ? {
          missingPages: [...summed.missingPages, ...reason.missingPages],
          unexpectedPages: summed.unexpectedPages + reason.unexpectedPages,
          duplicatePages: summed.duplicatePages + reason.duplicatePages,
          invalidVerdicts: summed.invalidVerdicts + reason.invalidVerdicts,
        }
      : reason;
    let corrected: PageJobParseResult;
    try {
      corrected = await run(pages, {
        reason: "The first page-job verdict list was incomplete or failed its contract.",
        issues: first.issues,
        instruction:
          "Return one page-job verdict for every supplied page exactly once, copying each path character for character from the supplied pages. Set job to a supplied slug or null with reason utility or no_job; for a null job also give note saying what kind of utility page it is or, for no_job, the page's topic, who searches it and why no supplied job or story segment covers it.",
      });
    } catch (cause) {
      return { verdicts: first.verdicts, issues: first.issues, error: message(cause) };
    }
    if (corrected.verdicts.length === 0 && first.verdicts.length > 0) {
      return { verdicts: first.verdicts, issues: first.issues, error: null };
    }
    // A corrected row wins; a page the correction omitted keeps its valid
    // first-pass verdict so one bad retry never drops a page.
    const byPath = new Map<string, PageJobVerdict>();
    for (const row of first.verdicts) byPath.set(row.path, row);
    for (const row of corrected.verdicts) byPath.set(row.path, row);
    const answered = new Set(byPath.keys());
    const issues = corrected.issues.filter(
      (issue) =>
        issue.reason !== "page is missing its page-job verdict" || !answered.has(storyMapPathKey(issue.title))
    );
    return { verdicts: [...byPath.values()], issues, error: null };
  };

  /**
   * A batch whose call fails (an empty answer at the output limit, a timeout)
   * is sent once more as two halves; a half that fails again is the run's error.
   */
  const judgeBatch = async (pages: readonly PageJobTrancheEntry[]): Promise<BatchOutcome> => {
    try {
      return await judge(pages);
    } catch {
      pageJobsCall.retriedBatches += 1;
      const middle = Math.ceil(pages.length / 2);
      const halves = pages.length > 1 ? [pages.slice(0, middle), pages.slice(middle)] : [pages];
      const outcome: BatchOutcome = { verdicts: [], issues: [], error: null };
      for (const half of halves) {
        try {
          const judged = await judge(half);
          outcome.verdicts.push(...judged.verdicts);
          outcome.issues.push(...judged.issues);
          outcome.error ??= judged.error;
        } catch (cause) {
          const reason = message(cause);
          outcome.issues.push({ title: "pageJobs", reason });
          outcome.error ??= reason;
        }
      }
      return outcome;
    }
  };

  const verdicts: PageJobVerdict[] = [];
  const issues: PageJobIssue[] = [];
  let error: string | null = null;
  for (let index = 0; index < selection.tranche.length; index += PAGE_JOB_BATCH_SIZE) {
    pageJobsCall.batches += 1;
    const judged = await judgeBatch(selection.tranche.slice(index, index + PAGE_JOB_BATCH_SIZE));
    verdicts.push(...judged.verdicts);
    issues.push(...judged.issues);
    error ??= judged.error;
  }

  return {
    pageJobs: sortVerdicts([...selection.carried, ...verdicts]),
    issues,
    error,
    pageJobsCall,
    sentPaths: selection.tranche.map((entry) => entry.path),
  };
}
