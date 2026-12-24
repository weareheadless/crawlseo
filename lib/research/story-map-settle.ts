import { normalizeQuery } from "@/lib/funnel/cluster-resolver";
import {
  buildQueryLandingPages,
  pageTypeFromRules,
  refreshVerdictsForJobMap,
  reviseJobMapForNoJobPages,
  storyMapPathKey,
  sweepListingJobPages,
  type Job,
  type JobMap,
  type JobMapInput,
  type JobMapIssue,
  type JobMapNoJobPage,
  type JobMapRevisionInfo,
  type JobRetirement,
  type PageJobVerdict,
  type VerdictCallInfo,
} from "@/lib/research/job-map";
import {
  proposePageJobs,
  type PageJobIssue,
  type PageJobPage,
  type PageJobsCallInfo,
} from "@/lib/research/page-jobs";

export type NoJobVerdictRefresh = {
  /** Queries on the re-judged pages sent back to the verdict call. */
  queries: string[];
  /** Before and after for every query whose verdict changed. */
  changes: Array<{
    query: string;
    before: { verdict: string; job: string | null } | null;
    after: { verdict: string; job: string | null };
  }>;
  rejected: Array<{ title: string; reason: string }>;
  error: string | null;
  verdictCall: VerdictCallInfo | null;
};

export type NoJobRevisionResult = {
  pages: JobMapNoJobPage[];
  jobMapCall: JobMapRevisionInfo | null;
  issuesBefore: JobMapIssue[];
  issues: JobMapIssue[];
  error: string | null;
  rejudgeCall: PageJobsCallInfo | null;
  rejudgeIssues: PageJobIssue[];
  rejudgeError: string | null;
  stillNoJob: number;
  /** Searches landing on the re-judged pages, judged against the revised jobs. */
  verdictRefresh: NoJobVerdictRefresh;
  /** Jobs merged into their successor during this revision. */
  retirements: JobRetirement[];
};

const EMPTY_VERDICT_REFRESH: NoJobVerdictRefresh = {
  queries: [],
  changes: [],
  rejected: [],
  error: null,
  verdictCall: null,
};

export type StoryMapSettlement = {
  jobMap: JobMap;
  pageJobsProposal: Awaited<ReturnType<typeof proposePageJobs>>;
  noJobRevision: NoJobRevisionResult | null;
  /** Warnings from the final listing-page claim sweep over the settled map. */
  jobIssues: JobMapIssue[];
};

function sortVerdicts(verdicts: Iterable<PageJobVerdict>): PageJobVerdict[] {
  return [...verdicts].sort((left, right) => left.path.localeCompare(right.path));
}

/** A leading locale segment such as /en, /es or /pt-br. */
const LOCALE_PREFIX = /^\/[a-z]{2}(?:-[a-z]{2})?(?=\/|$)/i;

/** The path without its locale prefix, so a translation reads as its original. */
function pathWithoutLocale(key: string): string {
  return key.replace(LOCALE_PREFIX, "") || "/";
}

/**
 * Category and service pages the page-job call judged to a broader job whose own
 * page is another page. SPEC §2: a product, service or place with its own
 * category or service page is its own job, so these pages go to the revision
 * with the no_job pages. A translation of a job's own page is that job's page,
 * not a fold, and a page no job could own (home, action, listing) never counts.
 */
export function foldedOwnPages(jobMap: JobMap, pageJobs: readonly PageJobVerdict[]): PageJobVerdict[] {
  const rules = jobMap.pageTypeRules ?? [];
  const ownPage = new Map<string, string>();
  const ownBase = new Set<string>();
  for (const job of jobMap.jobs) {
    if (!job.page) continue;
    const key = storyMapPathKey(job.page);
    if (!key) continue;
    ownPage.set(job.slug, key);
    ownBase.add(pathWithoutLocale(key));
  }
  const brand = new Set(jobMap.jobs.filter((job) => job.topic.kind === "brand").map((job) => job.slug));
  return pageJobs.filter((verdict) => {
    if (!verdict.job || brand.has(verdict.job)) return false;
    const key = storyMapPathKey(verdict.path);
    if (!key) return false;
    const type = pageTypeFromRules(key, rules);
    if (type !== "category" && type !== "service") return false;
    const jobPage = ownPage.get(verdict.job);
    if (!jobPage || jobPage === key) return false;
    return !ownBase.has(pathWithoutLocale(key));
  });
}

/**
 * Settle the page-job verdicts after a job map. Pages this page-job call leaves
 * no_job, and category or service pages it folded into a broader job
 * (`foldedOwnPages`), go back once to the job map as pagesWithoutJob; the
 * revision adds the jobs they answer, then only those pages are re-judged against the revised
 * jobs. A page that is still no_job remains stored as no_job and attribution
 * reports it off_story with basis no_job and reason no_job.
 */
export async function settleStoryMapJobs(input: {
  proposalInput: JobMapInput;
  jobMap: JobMap;
  pages: readonly PageJobPage[];
  previousPageJobs: readonly PageJobVerdict[];
  /** The stored map's jobs, so pages of a job split by a new job are judged again. */
  previousJobs?: readonly Pick<Job, "slug" | "page">[];
  /** Search Console query × page rows for the revised pages' verdict refresh. */
  traffic?: readonly { query: string; page: string; impressions: number }[];
  /** Lazily read traffic only when a no_job revision runs. */
  loadTraffic?: () => Promise<readonly { query: string; page: string; impressions: number }[]>;
  now?: Date;
}): Promise<StoryMapSettlement> {
  const first = await proposePageJobs({
    jobMap: input.jobMap,
    pages: input.pages,
    previous: input.previousPageJobs,
    previousJobs: input.previousJobs,
    now: input.now,
  });
  const sent = new Set(first.sentPaths.map((path) => storyMapPathKey(path)));
  const finish = (jobMap: JobMap, noJobRevision: NoJobRevisionResult | null): StoryMapSettlement => {
    const swept = sweepListingJobPages(jobMap);
    return {
      jobMap: { ...jobMap, jobs: swept.jobs },
      pageJobsProposal: first,
      noJobRevision,
      jobIssues: swept.warnings,
    };
  };
  const noJobVerdicts = first.pageJobs.filter(
    (verdict) =>
      sent.has(storyMapPathKey(verdict.path)) &&
      verdict.job === null &&
      verdict.reason.toLowerCase() === "no_job"
  );
  const folded = foldedOwnPages(input.jobMap, first.pageJobs);
  if (noJobVerdicts.length === 0 && folded.length === 0) {
    return finish({ ...input.jobMap, pageJobs: sortVerdicts(first.pageJobs) }, null);
  }

  const pageByPath = new Map<string, PageJobPage>();
  for (const page of input.pages) {
    const key = storyMapPathKey(page.url || page.path || "");
    if (key && !pageByPath.has(key)) pageByPath.set(key, page);
  }
  const toRevisionPage = (verdict: PageJobVerdict, foldedInto?: string): JobMapNoJobPage => {
    const page = pageByPath.get(storyMapPathKey(verdict.path));
    return {
      path: verdict.path,
      title: (page?.title ?? verdict.title ?? "").trim(),
      h1: (page?.h1 ?? "").trim(),
      description: (page?.description ?? "").trim(),
      ...(foldedInto ? { foldedInto } : {}),
    };
  };
  const noJobPages: JobMapNoJobPage[] = [
    ...noJobVerdicts.map((verdict) => toRevisionPage(verdict)),
    ...folded.map((verdict) => toRevisionPage(verdict, verdict.job ?? undefined)),
  ];
  const noJobOnlyKeys = new Set(noJobVerdicts.map((verdict) => storyMapPathKey(verdict.path)));
  const revision = await reviseJobMapForNoJobPages({
    proposal: input.proposalInput,
    jobMap: { ...input.jobMap, pageJobs: first.pageJobs },
    pages: noJobPages,
    now: input.now,
  });
  if (!revision.jobMap) {
    return finish(
      { ...input.jobMap, pageJobs: sortVerdicts(first.pageJobs) },
      {
        pages: noJobPages,
        jobMapCall: revision.revisionCall,
        issuesBefore: revision.issuesBefore,
        issues: revision.issues,
        error: revision.error,
        rejudgeCall: null,
        rejudgeIssues: [],
        rejudgeError: null,
        stillNoJob: noJobVerdicts.length,
        verdictRefresh: { ...EMPTY_VERDICT_REFRESH, queries: [] },
        retirements: revision.retirements,
      }
    );
  }

  const revised = revision.jobMap;
  const rejudge = await proposePageJobs({
    jobMap: revised,
    pages: input.pages,
    previous: [],
    now: input.now,
    onlyPaths: noJobPages.map((page) => page.path),
  });
  const noJobKeys = new Set(noJobPages.map((page) => storyMapPathKey(page.path)));
  const jobOwnedKeys = new Set(
    revised.jobs.flatMap((job) => (job.page ? [storyMapPathKey(job.page)] : []))
  );

  // The pages sent back to the revision have just gained their jobs. Judge the
  // searches landing on those pages against the revised jobs in this run, so a
  // query judged context or noise before the job existed can become its demand.
  let verdictRefresh: NoJobVerdictRefresh = { ...EMPTY_VERDICT_REFRESH };
  let finalVerdicts = revised.verdicts;
  if (noJobKeys.size > 0) {
    const traffic = input.traffic ?? (input.loadTraffic ? await input.loadTraffic() : []);
    const pageQueries = new Map<string, { query: string; impressions: number }>();
    for (const row of traffic) {
      if (!row.query || !row.page || !Number.isFinite(row.impressions) || row.impressions <= 0) continue;
      const key = storyMapPathKey(row.page);
      if (!noJobKeys.has(key)) continue;
      const queryKey = normalizeQuery(row.query);
      if (!queryKey) continue;
      const existing = pageQueries.get(queryKey);
      if (existing) {
        existing.impressions += row.impressions;
      } else {
        pageQueries.set(queryKey, { query: row.query, impressions: row.impressions });
      }
    }
    if (pageQueries.size > 0) {
      const proposalByQuery = new Map(
        input.proposalInput.queries.map((query) => [normalizeQuery(query.query), query])
      );
      const verdictByQuery = new Map(
        revised.verdicts.map((verdict) => [normalizeQuery(verdict.query), verdict])
      );
      const landingPages = buildQueryLandingPages(traffic, input.pages.map((page) => ({
        url: page.url,
        path: page.path ?? storyMapPathKey(page.url),
        title: page.title,
      })));
      const queries = [...pageQueries.entries()].map(([queryKey, row]) => {
        const proposal = proposalByQuery.get(queryKey);
        return {
          query: verdictByQuery.get(queryKey)?.query ?? proposal?.query ?? row.query,
          impressions: proposal?.impressions ?? row.impressions,
          volume: proposal?.volume ?? null,
          page: landingPages[queryKey] ?? null,
        };
      });
      const refresh = await refreshVerdictsForJobMap({
        proposal: input.proposalInput,
        jobMap: revised,
        queries,
        now: input.now,
      });
      const updated = new Map(revised.verdicts.map((verdict) => [normalizeQuery(verdict.query), verdict]));
      const changes: NoJobVerdictRefresh["changes"] = [];
      for (const verdict of refresh.verdicts) {
        const key = normalizeQuery(verdict.query);
        const before = updated.get(key);
        if (
          !before ||
          before.verdict !== verdict.verdict ||
          before.job !== verdict.job
        ) {
          changes.push({
            query: verdict.query,
            before: before ? { verdict: before.verdict, job: before.job } : null,
            after: { verdict: verdict.verdict, job: verdict.job },
          });
        }
        updated.set(key, verdict);
      }
      finalVerdicts = [...updated.values()];
      verdictRefresh = {
        queries: queries.map((query) => query.query),
        changes,
        rejected: refresh.rejected,
        error: refresh.error,
        verdictCall: refresh.verdictCall.calls > 0 ? refresh.verdictCall : null,
      };
    }
  }
  const revisedSlugs = new Set(revised.jobs.map((job) => job.slug));
  const revisionRetirements = new Map(
    (revision.retirements ?? []).map((retirement) => [retirement.slug, retirement])
  );
  const revisionSuccessors = new Map(
    (revision.retirements ?? []).map((retirement) => [retirement.slug, retirement.successor])
  );
  const merged = new Map<string, PageJobVerdict>();
  for (const verdict of first.pageJobs) {
    const key = storyMapPathKey(verdict.path);
    if (!key || noJobKeys.has(key)) continue;
    const remapped = verdict.job && revisionSuccessors.has(verdict.job)
      ? { ...verdict, job: revisionSuccessors.get(verdict.job) as string }
      : verdict;
    if (remapped.job === null || revisedSlugs.has(remapped.job)) merged.set(key, remapped);
  }
  for (const verdict of rejudge.pageJobs) {
    const key = storyMapPathKey(verdict.path);
    if (!key || jobOwnedKeys.has(key)) continue;
    merged.set(key, verdict);
  }
  // A folded page the revision gave no job of its own and the re-judge did not
  // answer keeps the job it was judged to.
  for (const verdict of folded) {
    const key = storyMapPathKey(verdict.path);
    if (!key || jobOwnedKeys.has(key) || merged.has(key) || !verdict.job) continue;
    const job = revisionSuccessors.get(verdict.job) ?? verdict.job;
    if (revisedSlugs.has(job)) merged.set(key, { ...verdict, job });
  }
  // A page owned by a job at the start of the no-job revision was skipped by the
  // first page-job call. If the revision retires that job or moves it to another
  // page, keep the page answered: follow the job to its retirement successor
  // when it retired, and store the answer as a page-job without another model
  // call. Home, action and listing pages keep the attribution rule for their
  // type instead.
  const revisedJobOwnedKeys = new Set(
    revised.jobs.flatMap((job) => (job.page ? [storyMapPathKey(job.page)] : []))
  );
  const approvedNow = (input.now ?? new Date()).toISOString();
  for (const oldJob of input.jobMap.jobs) {
    if (!oldJob.page) continue;
    const key = storyMapPathKey(oldJob.page);
    if (!key) continue;
    if (revisedJobOwnedKeys.has(key) || merged.has(key)) continue;
    const pageType = pageTypeFromRules(key, revised.pageTypeRules ?? input.jobMap.pageTypeRules ?? []);
    if (pageType === "home" || pageType === "action" || pageType === "listing") continue;
    const retirement = revisionRetirements.get(oldJob.slug);
    const successor = retirement?.successor ?? revisionSuccessors.get(oldJob.slug) ?? null;
    const targetSlug = successor ?? oldJob.slug;
    if (!revisedSlugs.has(targetSlug)) continue;
    const reason = retirement
      ? retirement.reason?.trim()
        ? `${oldJob.slug} retired into ${targetSlug}: ${retirement.reason.trim()}`
        : `${oldJob.slug} retired into ${targetSlug}`
      : `${oldJob.slug} owned this page before the no_job revision`;
    const page = pageByPath.get(key);
    merged.set(key, {
      path: key,
      title: (page?.title ?? "").trim(),
      job: targetSlug,
      reason: reason.slice(0, 400),
      judgedAt: approvedNow,
    });
  }
  const finalPageJobs = sortVerdicts(merged.values());
  const stillNoJob = noJobPages.filter((page) => {
    const key = storyMapPathKey(page.path);
    if (!noJobOnlyKeys.has(key)) return false;
    if (jobOwnedKeys.has(key)) return false;
    const verdict = merged.get(key);
    return !verdict || verdict.job === null;
  }).length;
  return finish(
    { ...revised, verdicts: finalVerdicts, pageJobs: finalPageJobs },
    {
      pages: noJobPages,
      jobMapCall: revision.revisionCall,
      issuesBefore: revision.issuesBefore,
      issues: revision.issues,
      error: revision.error,
      rejudgeCall: rejudge.pageJobsCall,
      rejudgeIssues: rejudge.issues,
      rejudgeError: rejudge.error,
      stillNoJob,
      verdictRefresh,
      retirements: revision.retirements,
    }
  );
}
