import { IntegrationProvider, JobKind, JobStatus, type PrismaClient } from "@prisma/client";

import { CRAWL_PAGE_CEILING } from "@/lib/crawler/page-ceiling";
import { pruneCrawlHistory } from "@/lib/crawler/retention";
import { enqueueJob } from "@/lib/jobs/queue";
import { manualMarketWindow } from "@/lib/jobs/bundle-eligibility";
import { normalizeResearchCadence } from "@/lib/research/policy";
import { bundleKey, matchesBundleDomain, researchCadenceWindow } from "@/lib/research/schedule";
import { createResearchRun } from "@/lib/research/service";
import { topicMapKey, type TopicMap } from "@/lib/research/topic-map";
import { consumesBundle } from "@/lib/research/map-staleness";
import { runTopicMap } from "@/lib/research/topic-map-run";
import { loadTopicTaxonomy } from "@/lib/research/topic-taxonomy";
import { runWeeklyRefresh } from "@/lib/research/weekly-refresh";
import { OUTCOME_MIN_DAYS, previewDeliveredOutcomes, sweepDeliveredOutcomes } from "@/lib/funnel/outcome-measurement";
import { MONTHLY_REVIEW_FIRST_MONTH, monthlyReviewJobKey, monthlyReviewWindow } from "@/lib/reports/monthly-review-schedule";
import { resolveSiteContext } from "@/lib/site/context";
import { ensureTenantAnalysis } from "@/lib/tenants/analysis";

/**
 * The site cycle: the one scheduler.
 *
 * Nothing ran on a schedule before this module: jobs were created when a human
 * hit an API route or remembered a script, so "CrawlSEO analyses every site"
 * was true only for the sites somebody operated by hand. The worker calls this
 * on a timer; the CLI calls the same function for one site.
 *
 * Stages are ordered by dependency, keyed by period so a second tick queues
 * nothing, and a stage whose dependency has not finished reports `blocked` with
 * the dependency's name instead of being silently skipped:
 *
 *   daily    knowledge (extract once from the site's own pages when missing), crawl,
 *            crawl history (keep the rows the retention rule keeps)
 *   weekly   search-console, GA4 → weekly sweep → outcomes → research (policy cadence)
 *   monthly  topic map and bundle, after MARKET research for the active policy window
 *   monthly  monthly site review, on or after the 2nd, covering the previous month
 *
 * The bundle stays paid and capped; the cycle decides when it is allowed to run,
 * never how much it spends. The initial taxonomy gates acquisition. The queued
 * pipeline then judges the acquired demand and refreshes the site's opportunities.
 */

/**
 * How long one worker run may last (crawlseo-worker.service RuntimeMaxUSec=12h).
 * A crawl started longer ago than this, with no crawl job left to run it, was
 * stopped with its worker and will never finish.
 */
const CRAWL_WORKER_RUN_MS = 12 * 60 * 60 * 1000;

export type SiteCycleCadence = "daily" | "weekly" | "monthly";
export type SiteCycleStageName = "knowledge" | "crawl" | "crawl-history" | "search-console" | "ga4" | "weekly-sweep" | "outcomes" | "research" | "topic-map" | "bundle" | "monthly-review";
export type SiteCycleStatus = "queued" | "completed" | "partial" | "skipped" | "blocked" | "failed";

export type SiteCycleStage = {
  stage: SiteCycleStageName;
  cadence: SiteCycleCadence;
  status: SiteCycleStatus;
  detail: string;
};

export type SiteCycleSite = {
  siteId: string;
  domain: string;
  week: string;
  month: string;
  stages: SiteCycleStage[];
};

export type SiteCycleOptions = {
  now?: Date;
  /** Restrict to these sites. Default: every active site attached to a project. */
  siteIds?: string[];
  /** Report what would run without writing or paying. */
  dryRun?: boolean;
};

function monthKey(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function runSiteCycle(db: PrismaClient, opts: SiteCycleOptions = {}): Promise<SiteCycleSite[]> {
  const now = opts.now ?? new Date();
  // Writes that act on how old a stored row is use a clock no later than the real
  // one: a run with a future clock may preview them, never perform them early.
  const actNow = new Date(Math.min(now.getTime(), Date.now()));
  const month = monthKey(now);

  const sites = await db.site.findMany({
    where: {
      retiredAt: null,
      project: { is: { retiredAt: null } },
      ...(opts.siteIds?.length ? { id: { in: opts.siteIds } } : {}),
    },
    select: {
      id: true,
      domain: true,
      projectId: true,
      userId: true,
      researchPolicy: { select: { enabled: true, cadence: true, revision: true } },
      project: { select: { researchBudgetTimeZone: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  const results: SiteCycleSite[] = [];

  for (const site of sites) {
    const stages: SiteCycleStage[] = [];
    const push = (stage: SiteCycleStageName, cadence: SiteCycleCadence, status: SiteCycleStatus, detail: string) => {
      stages.push({ stage, cadence, status, detail });
    };
    if (!site.projectId) {
      push("research", "weekly", "blocked", "blocked: site has no active project");
      results.push({ siteId: site.id, domain: site.domain, week: "", month, stages });
      continue;
    }
    const timeZone = site.project?.researchBudgetTimeZone ?? "UTC";
    const week = researchCadenceWindow("weekly", now, timeZone).key;
    const activeSite = {
      id: site.id, retiredAt: null, projectId: site.projectId, domain: site.domain,
      project: { is: { retiredAt: null } },
    };
    const cadence = normalizeResearchCadence(site.researchPolicy?.cadence);
    const researchCadence = cadence === "manual" ? "weekly" : cadence;

    // 0. Knowledge. A new site has no profile, no knowledge and no topics; every
    //    later stage either needs them or would produce a plan that fits any site
    //    in the market. Extraction is free and idempotent (it keeps a usable
    //    document), so the daily stage is the gate rather than a reminder.
    let knowledgeReady = true;
    if (opts.dryRun) {
      push("knowledge", "daily", "skipped", "would ensure a usable business-knowledge document");
    } else {
      try {
        const analysis = await ensureTenantAnalysis(db, site.id, {
          apply: true,
          bootstrapOnly: true,
          skipResearch: true,
          requestedBy: "site-cycle",
          now,
        });
        const invalidSite = analysis.steps.find((entry) =>
          (entry.step === "site-records" && entry.status !== "ok") ||
          (entry.step === "site-context" && entry.status === "failed"));
        if (analysis.retired || analysis.siteId !== site.id || analysis.projectId !== site.projectId ||
          analysis.domain !== site.domain || invalidSite || !await db.site.findUnique({ where: activeSite, select: { id: true } })) {
          throw new Error(invalidSite?.detail ?? "Active site ownership or domain changed during bootstrap");
        }
        const knowledge = analysis.steps.find((step) => step.step === "business-knowledge");
        knowledgeReady = knowledge?.status === "ok" || knowledge?.status === "fixed";
        push("knowledge", "daily", knowledgeReady ? "completed" : "failed", knowledge?.detail ?? "knowledge step not reported");
      } catch (error) {
        push("knowledge", "daily", "failed", error instanceof Error ? error.message.slice(0, 160) : "tenant bootstrap failed");
        // An unresolved identity must not start a crawl, prune history or run
        // the previous owner's jobs. An ordinary knowledge gap still allows a crawl.
        push("research", researchCadence, "blocked", "blocked: site bootstrap failed");
        push("topic-map", "monthly", "blocked", "blocked: site bootstrap failed");
        push("bundle", "monthly", "blocked", "blocked: site bootstrap failed");
        push("monthly-review", "monthly", "blocked", "blocked: site bootstrap failed");
        results.push({ siteId: site.id, domain: site.domain, week, month, stages });
        continue;
      }
    }

    // 1. Crawl. Page-level evidence has to be current before the funnel scores it.
    // A crawl costs nothing at the provider, so it runs daily: a page that changed
    // today is evidence the board cannot see tomorrow. It covers the whole site up
    // to the crawler's ceiling, one polite request at a time.
    const day = researchCadenceWindow("daily", now, timeZone).key;
    const crawlKey = `cycle:${day}:crawl`;
    const crawlJob = await db.job.findUnique({
      where: { siteId_kind_idempotencyKey: { siteId: site.id, kind: JobKind.CRAWL, idempotencyKey: crawlKey } },
      select: { id: true, status: true },
    });
    // A crawl that started yesterday and has not finished is still the freshest
    // evidence this site can have. Queueing another would only split the worker
    // and the site's rate limit between two walks of the same pages.
    const crawlRunning = crawlJob
      ? null
      : await db.crawl.findFirst({
          where: { siteId: site.id, status: { in: ["PENDING", "RUNNING"] } },
          orderBy: { startedAt: "desc" },
          select: { id: true, startedAt: true },
        });
    // A worker stopped mid-crawl (its run ends at 12 h) leaves the crawl PENDING
    // or RUNNING forever once its job runs out of attempts, and that row would
    // keep the site from being crawled again. A crawl is in progress while a
    // crawl job for the site is queued or running, or while a crawl started
    // without a job is younger than a worker run; any other open crawl is
    // marked failed and today's crawl is queued.
    const crawlOrphaned = crawlRunning
      ? !(await db.job.findFirst({
          where: { siteId: site.id, kind: JobKind.CRAWL, status: { in: [JobStatus.PENDING, JobStatus.RUNNING] } },
          select: { id: true },
        })) &&
        !(crawlRunning.startedAt && actNow.getTime() - crawlRunning.startedAt.getTime() < CRAWL_WORKER_RUN_MS)
      : false;
    if (crawlJob) {
      push("crawl", "daily", "skipped", `already ${crawlJob.status.toLowerCase()} today`);
    } else if (crawlRunning && !crawlOrphaned) {
      push("crawl", "daily", "skipped", `crawl ${crawlRunning.id} is queued or running`);
    } else if (opts.dryRun) {
      push("crawl", "daily", "queued", crawlOrphaned ? `would mark crawl ${crawlRunning!.id} failed (no job runs it) and queue` : "would queue");
    } else {
      try {
        const orphaned = crawlOrphaned
          ? await db.crawl.updateMany({
              where: {
                siteId: site.id,
                status: { in: ["PENDING", "RUNNING"] },
                OR: [{ startedAt: null }, { startedAt: { lt: new Date(actNow.getTime() - CRAWL_WORKER_RUN_MS) } }],
              },
              data: { status: "FAILED", finishedAt: actNow },
            })
          : { count: 0 };
        const crawl = await db.crawl.create({
          data: { siteId: site.id, status: "PENDING", maxPages: CRAWL_PAGE_CEILING },
          select: { id: true },
        });
        await enqueueJob({
          projectId: site.projectId,
          siteId: site.id,
          kind: JobKind.CRAWL,
          payload: { crawlId: crawl.id },
          idempotencyKey: crawlKey,
        });
        push(
          "crawl",
          "daily",
          "queued",
          orphaned.count > 0 ? `crawl ${crawl.id}; ${orphaned.count} crawl(s) no job runs marked failed` : `crawl ${crawl.id}`
        );
      } catch (error) {
        push("crawl", "daily", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
      }
    }

    // 1b. Crawl history. The monthly review compares consecutive crawls, so the
    // last two calendar months keep every crawl's pages, links and issues and an
    // older month keeps them for its first and last crawl. Every other crawl keeps
    // its summary row only (lib/crawler/retention.ts).
    try {
      // A cycle run with a future clock may preview a prune, never perform one.
      const pruneAt = opts.dryRun ? now : actNow;
      const prune = await pruneCrawlHistory(db, pruneAt, { siteIds: [site.id], dryRun: opts.dryRun });
      const { crawls, pages, links, issues } = prune.totals;
      if (crawls === 0) {
        push("crawl-history", "daily", "skipped", "every stored crawl is one the history keeps");
      } else {
        const rows = `${pages} pages, ${links} links and ${issues} issues of ${crawls} older crawls`;
        push("crawl-history", "daily", opts.dryRun ? "queued" : "completed", opts.dryRun ? `would remove ${rows}` : `removed ${rows}`);
      }
    } catch (error) {
      push("crawl-history", "daily", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
    }

    // 2. Search Console: the first-party demand the funnel scores against.
    const gscKey = `cycle:${week}:search-console`;
    const gscJob = await db.job.findUnique({
      where: { siteId_kind_idempotencyKey: { siteId: site.id, kind: JobKind.GSC_SYNC, idempotencyKey: gscKey } },
      select: { id: true, status: true },
    });
    if (gscJob) {
      push("search-console", "weekly", "skipped", `already ${gscJob.status.toLowerCase()} this week`);
    } else if (opts.dryRun) {
      push("search-console", "weekly", "queued", "would queue");
    } else {
      try {
        await enqueueJob({
          projectId: site.projectId,
          siteId: site.id,
          kind: JobKind.GSC_SYNC,
          payload: { daysBack: 90 },
          idempotencyKey: gscKey,
        });
        push("search-console", "weekly", "queued", "90 days back");
      } catch (error) {
        push("search-console", "weekly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
      }
    }

    // GA4 is optional. Queue the existing weekly worker only when this active
    // project/site has an eligible grant on an active Google connection.
    const ga4Key = `cycle:${week}:ga4`;
    try {
      const ga4Grant = await db.integrationGrant.findFirst({
        where: {
          projectId: site.projectId,
          provider: IntegrationProvider.GOOGLE_ANALYTICS,
          siteId: site.id,
          status: { in: ["ACTIVE", "UNVERIFIED", "ERROR"] },
          project: {
            status: "ACTIVE",
            workspace: { status: "ACTIVE" },
          },
          connection: { status: "ACTIVE" },
        },
        select: { id: true },
      });
      if (!ga4Grant) {
        push("ga4", "weekly", "skipped", "no active GA4 grant for this project/site");
      } else {
        const ga4Job = await db.job.findUnique({
          where: {
            siteId_kind_idempotencyKey: {
              siteId: site.id,
              kind: JobKind.GA4_SYNC,
              idempotencyKey: ga4Key,
            },
          },
          select: { id: true, status: true },
        });
        if (ga4Job) {
          push("ga4", "weekly", "skipped", `already ${ga4Job.status.toLowerCase()} this week`);
        } else if (opts.dryRun) {
          push("ga4", "weekly", "queued", "would queue");
        } else {
          await enqueueJob({
            projectId: site.projectId,
            siteId: site.id,
            kind: JobKind.GA4_SYNC,
            payload: {},
            idempotencyKey: ga4Key,
          });
          push("ga4", "weekly", "queued", "weekly GA4 refresh");
        }
      }
    } catch (error) {
      push("ga4", "weekly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
    }

    // 3. Weekly sweep: refresh first-party evidence, bounded news, timely items.
    //    Free (no provider calls) and idempotent by week.
    if (!knowledgeReady) {
      push("weekly-sweep", "weekly", "blocked", "blocked: knowledge is not usable");
    } else if (opts.dryRun) {
      push("weekly-sweep", "weekly", "queued", "would run");
    } else {
      try {
        const sweep = await runWeeklyRefresh(db, { siteId: site.id, mode: "execute", now });
        const status = sweep.status === "partial" ? "partial" : sweep.status === "existing" ? "skipped" : "completed";
        const coverage = `${sweep.gaps?.length ?? 0} input gap(s), ${sweep.news.omitted ?? 0} omitted source(s)`;
        push("weekly-sweep", "weekly", status,
          `${sweep.week}: ${sweep.news.stored} source(s), ${sweep.timely.stored} timely proposal(s), ${coverage}` +
          (status === "partial" ? `; incomplete draft, run ${sweep.runId}` : ""));
      } catch (error) {
        push("weekly-sweep", "weekly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
      }
    }

    // 4. Outcomes: a delivered task is measured once its 28-day window has closed,
    //    by comparing the newest Search Console sample with the baseline captured at
    //    acceptance. The sweep is idempotent (one observation per task per window),
    //    so running it weekly here is what replaces the missing scheduler, and a
    //    task that is too early waits rather than being marked unchanged.
    if (!site.projectId) {
      push("outcomes", "weekly", "skipped", "no project attached to this site");
    } else if (opts.dryRun) {
      try {
        const preview = await previewDeliveredOutcomes(db, { projectId: site.projectId, siteId: site.id, now });
        const due = preview.due.map((task) => `${task.taskId} (${task.daysSinceDelivery}d)`);
        push(
          "outcomes",
          "weekly",
          "queued",
          `would inspect ${preview.delivered} delivered task(s): ${preview.due.length} due, ` +
            `${preview.withinWindow} inside ${OUTCOME_MIN_DAYS}-day window, ${preview.alreadyMeasured} already measured` +
            (due.length ? `; due: ${due.slice(0, 10).join(", ")}${due.length > 10 ? ` +${due.length - 10} more` : ""}` : ""),
        );
      } catch (error) {
        push("outcomes", "weekly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
      }
    } else {
      try {
        const sweep = await sweepDeliveredOutcomes(db, { projectId: site.projectId, siteId: site.id, now });
        const hasWork = sweep.tasks.length > 0 || sweep.alreadyMeasured > 0;
        push(
          "outcomes",
          "weekly",
          hasWork ? "completed" : "skipped",
          `${sweep.tasks.length} delivered checked: ${sweep.measured} measured, ${sweep.waiting} waiting, ` +
            `${sweep.unbaselined} unbaselined, ${sweep.unmeasurable} unmeasurable, ${sweep.inconclusive} inconclusive, ` +
            `${sweep.unjudged} unjudged, ${sweep.alreadyMeasured} already measured, ${sweep.followUps} follow-up(s)`,
        );
      } catch (error) {
        push("outcomes", "weekly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
      }
    }

    // 5. Research, at the cadence the owner declared. A manual cadence is a
    //    decision, not a failure, and it is reported as one.
    const researchNoPolicy = !site.researchPolicy;
    const policyRevision = site.researchPolicy?.revision ?? 0;
    const researchDisabled = site.researchPolicy?.enabled === false;
    // The period key is shared with the operator script, so a manual backfill and
    // the scheduler cannot create two runs for the same window. Do not date-filter
    // the lookup: a local cadence window can straddle UTC month boundaries.
    const researchKey = researchNoPolicy || cadence === "manual" ? null : researchCadenceWindow(cadence, now, timeZone).key;
    const keyedRun = !researchNoPolicy && !researchDisabled && researchKey
      ? await db.researchRun.findFirst({
          where: { siteId: site.id, projectId: site.projectId, scheduleKey: researchKey },
          select: { id: true, kind: true, trigger: true, status: true, startedAt: true, completedAt: true, errorCode: true, policyRevision: true, dispatchJobKey: true, dispatchAttempt: true, updatedAt: true },
        })
      : null;
    const existingRun = keyedRun?.kind === "MARKET" && keyedRun.trigger === "SCHEDULED" &&
      keyedRun.policyRevision === policyRevision ? keyedRun : null;
    const scheduledSite = {
      ...activeSite,
      researchPolicy: { is: { enabled: true, revision: policyRevision, cadence } },
    };
    // A run whose worker died (a deploy reload, an OOM kill) keeps its RUNNING
    // state because nothing writes the terminal one. The schedule key is unique,
    // so that window would never run again and the dry run would keep reporting
    // "already running" for a process that no longer exists. An old run with no
    // live job of its own is lost; a run started by hand from the CLI has no job
    // either, so the grace period is what keeps this from touching a live one.
    const RUNNING_RUN_GRACE_MS = 2 * 60 * 60 * 1000;
    let lostResetChanged = false;
    if (
      knowledgeReady && !opts.dryRun &&
      existingRun?.status === "RUNNING" &&
      existingRun.startedAt &&
      actNow.getTime() - existingRun.startedAt.getTime() > RUNNING_RUN_GRACE_MS
    ) {
      const liveJob = await db.job.findFirst({
        where: {
          siteId: site.id,
          projectId: site.projectId,
          kind: JobKind.RESEARCH_RUN,
          status: { in: ["PENDING", "RUNNING"] },
          idempotencyKey: existingRun.dispatchJobKey ?? `research-run:${existingRun.id}`,
          payload: { equals: { researchRunId: existingRun.id } },
        },
        select: { id: true },
      });
      if (!liveJob) {
        const completedAt = new Date();
        const reset = await db.researchRun.updateMany({
          where: {
            id: existingRun.id, siteId: site.id, projectId: site.projectId,
            kind: "MARKET", trigger: "SCHEDULED", status: "RUNNING",
            scheduleKey: researchKey, policyRevision, startedAt: existingRun.startedAt,
            dispatchAttempt: existingRun.dispatchAttempt, dispatchJobKey: existingRun.dispatchJobKey,
            updatedAt: existingRun.updatedAt,
            site: { is: scheduledSite },
          },
          data: { status: "FAILED", errorCode: "WORKER_LOST", completedAt, updatedAt: completedAt },
        });
        if (reset.count > 0) Object.assign(existingRun, { status: "FAILED", errorCode: "WORKER_LOST", completedAt, updatedAt: completedAt });
        else lostResetChanged = true;
      }
    }
    const marketRun = existingRun ?? (!researchNoPolicy && !researchDisabled && cadence === "manual"
      ? await db.researchRun.findFirst({
          where: {
            siteId: site.id, projectId: site.projectId, kind: "MARKET", policyRevision, ...manualMarketWindow(now),
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, status: true, errorCode: true },
        })
      : null);
    const partialResearch = marketRun?.status === "PARTIAL"
      ? `; MARKET research run ${marketRun.id} is partial${marketRun.errorCode ? ` (${marketRun.errorCode})` : ""}`
      : "";
    if (!knowledgeReady) {
      push("research", researchCadence, "blocked", "blocked: knowledge is not usable");
    } else if (researchDisabled) {
      push("research", researchCadence, "skipped", "research disabled by the owner");
    } else if (researchNoPolicy) {
      push("research", researchCadence, "skipped", "no research policy: scheduled research is not permitted");
    } else if (!researchKey) {
      push("research", researchCadence, "skipped", `manual cadence: no scheduled run${partialResearch}`);
    } else if (keyedRun && !existingRun) {
      // createResearchRun dedupes by site and key; re-enqueuing this row cannot
      // turn it into MARKET research.
      push("research", researchCadence, "failed", `run ${keyedRun.id} holds ${researchKey} but is not scheduled MARKET research for policy revision ${policyRevision}`);
    } else if (existingRun && lostResetChanged) {
      push("research", researchCadence, "blocked", `blocked: run ${existingRun.id} changed during lost-worker reset`);
    } else if (existingRun && existingRun.status !== "FAILED") {
      const detail = existingRun.status === "PARTIAL" && existingRun.errorCode ? ` (${existingRun.errorCode})` : "";
      push("research", researchCadence, "skipped", `run ${existingRun.id} already ${existingRun.status.toLowerCase()} in ${researchKey}${detail}`);
    } else if (existingRun) {
      // A failed scheduled run used to end research for the whole window: its
      // schedule key is unique, so nothing could ever retry it. One bounded retry
      // keeps the cycle alive without looping on a provider that keeps refusing.
      const retryKey = `research-run:${existingRun.id}:retry`;
      const matchesRetry = (job: {
        siteId: string | null; projectId: string | null; kind: JobKind;
        idempotencyKey: string; maxAttempts: number; payload: unknown;
      }) => job.siteId === site.id && job.projectId === site.projectId &&
        job.kind === JobKind.RESEARCH_RUN && job.idempotencyKey === retryKey &&
        job.maxAttempts === 1 && typeof job.payload === "object" && job.payload !== null &&
        !Array.isArray(job.payload) && Object.keys(job.payload).length === 1 &&
        "researchRunId" in job.payload && job.payload.researchRunId === existingRun.id;
      const retryJob = await db.job.findUnique({
        where: { siteId_kind_idempotencyKey: { siteId: site.id, kind: JobKind.RESEARCH_RUN, idempotencyKey: retryKey } },
        select: { status: true, lastErrorCode: true, id: true, siteId: true, projectId: true, kind: true, idempotencyKey: true, payload: true, maxAttempts: true },
      });
      if (retryJob) {
        const exactRetryJob = matchesRetry(retryJob);
        const retryLive = retryJob.status === "PENDING" || retryJob.status === "RUNNING";
        const reason = retryJob.lastErrorCode ? ` (${retryJob.lastErrorCode})` : "";
        push("research", researchCadence, retryLive && exactRetryJob ? "skipped" : "failed",
          exactRetryJob
            ? `retry for run ${existingRun.id} already ${retryJob.status.toLowerCase()}${reason}`
            : `retry job for run ${existingRun.id} does not match the scheduled retry contract`);
      } else if (opts.dryRun) {
        push("research", researchCadence, "queued", `would retry failed run ${existingRun.id}`);
      } else {
        try {
          // A crash or queue conflict must leave the failed run eligible for a
          // later tick. Commit the reset and its only retry job together.
          const queued = await db.$transaction(async (tx) => {
            const claim = await tx.researchRun.updateMany({
              where: {
                id: existingRun.id, siteId: site.id, projectId: site.projectId,
                kind: "MARKET", trigger: "SCHEDULED", scheduleKey: researchKey, policyRevision, status: "FAILED",
                dispatchAttempt: existingRun.dispatchAttempt, dispatchJobKey: existingRun.dispatchJobKey,
                updatedAt: existingRun.updatedAt,
                site: { is: scheduledSite },
              },
              data: { status: "QUEUED", errorCode: null, completedAt: null, startedAt: null, dispatchJobKey: retryKey },
            });
            if (claim.count === 0) return false;
            const job = await enqueueJob({
              projectId: site.projectId,
              siteId: site.id,
              kind: JobKind.RESEARCH_RUN,
              payload: { researchRunId: existingRun.id },
              idempotencyKey: retryKey,
              maxAttempts: 1,
            }, tx);
            // enqueueJob can return an existing job even after the lookup.
            if (!matchesRetry(job)) throw new Error(`retry job for run ${existingRun.id} does not match the scheduled retry contract`);
            if (job.status !== "PENDING" && job.status !== "RUNNING") {
              throw new Error(`retry for run ${existingRun.id} already ${job.status.toLowerCase()}`);
            }
            return true;
          });
          if (queued) {
            existingRun.status = "QUEUED";
            push("research", researchCadence, "queued", `retrying failed run ${existingRun.id}`);
          } else {
            push("research", researchCadence, "skipped", `run ${existingRun.id} changed before retry`);
          }
        } catch (error) {
          push("research", researchCadence, "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
        }
      }
    } else if (opts.dryRun) {
      push("research", researchCadence, "queued", `would queue for ${researchKey}`);
    } else {
      // Re-read the profile: the bootstrap above may have derived topics in this
      // same pass, and the site row was loaded before it ran.
      const freshProfile = await db.siteProfile.findUnique({
        where: { siteId: site.id, OR: [{ projectId: site.projectId }, { projectId: null }], site: { is: scheduledSite } },
        select: { topics: true, audience: true },
      });
      const topics = Array.isArray(freshProfile?.topics)
        ? (freshProfile.topics as unknown[]).filter((topic): topic is string => typeof topic === "string" && topic.trim().length > 0)
        : [];
      if (topics.length === 0) {
        push("research", researchCadence, "skipped", "no research topics: the run has nothing to ask about");
      } else {
        try {
          const context = await resolveSiteContext(db, site.id);
          if (context.siteId !== site.id || context.projectId !== site.projectId || context.domain !== site.domain ||
            !await db.site.findUnique({ where: scheduledSite, select: { id: true } })) {
            throw new Error("Active site ownership or policy changed; refresh and retry");
          }
          const run = await createResearchRun(site.id, {
            title: `Scheduled market research — ${researchKey}`,
            kind: "MARKET",
            trigger: "SCHEDULED",
            topics,
            audience: typeof freshProfile?.audience === "string" ? freshProfile.audience : undefined,
            market: context.market ?? undefined,
            language: context.language,
            questions: [],
            recencyDays: 90,
            providers: ["reddit", "news", "competitor"],
          }, site.userId ?? "site-cycle", researchKey, { projectId: site.projectId, domain: site.domain });
          const status = run.status === "QUEUED" ? "queued" : run.status === "COMPLETED" ? "completed"
            : run.status === "FAILED" ? "failed" : "skipped";
          push("research", researchCadence, status, `run ${run.id} returned ${run.status} for ${researchKey}`);
        } catch (error) {
          push("research", researchCadence, "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
        }
      }
    }

    // 6. Topic map and taxonomy, monthly, before the bundle: the taxonomy decides
    //    which queries the bundle may buy, so refreshing it after the spend would
    //    apply this month's decision next month. It waits for qualifying research
    //    because research forms are a legitimate seed for it: a site with no
    //    measured query still knows what buyers ask. The map is approved
    //    automatically (the model proposes the job map, the taxonomy is its
    //    projection) and the review marker asks a person to read it.
    const researchBlock = researchDisabled || marketRun?.status === "COMPLETED" || marketRun?.status === "PARTIAL"
      ? null
      : marketRun
        ? `blocked: MARKET research run ${marketRun.id} is ${marketRun.status.toLowerCase()}`
        : researchKey
          ? `blocked: no scheduled MARKET research for ${researchKey}`
          : `blocked: no manual MARKET research for ${month}`;
    const topicMapIdempotency = topicMapKey(site.id, month);
    const bundleJobKey = `cycle:${month}:bundle`;
    const readBundleJob = (idempotencyKey: string) => db.job.findUnique({
      where: { siteId_kind_idempotencyKey: { siteId: site.id, kind: JobKind.BUNDLE, idempotencyKey } },
      select: { status: true, lastErrorCode: true, updatedAt: true },
    });
    const [existingTopicMap, existingBundle, bundleJob] = await Promise.all([
      db.researchRun.findFirst({
        where: { siteId: site.id, projectId: site.projectId, idempotencyKey: topicMapIdempotency },
        select: { id: true, status: true, report: true },
      }),
      db.researchRun.findFirst({
        where: { siteId: site.id, idempotencyKey: bundleKey(site.id, month) },
        select: { id: true, projectId: true, status: true, completedAt: true, errorCode: true, report: true, brief: true },
      }),
      readBundleJob(bundleJobKey),
    ]);
    const currentMap = existingBundle?.status === "COMPLETED" && existingBundle.completedAt &&
      matchesBundleDomain(existingBundle, site.domain) &&
      existingTopicMap?.status === "COMPLETED" && site.projectId === existingBundle.projectId && site.projectId &&
      consumesBundle((existingTopicMap.report as { map?: TopicMap } | null)?.map, {
        siteId: site.id, projectId: site.projectId, domain: site.domain, month,
        bundleRunId: existingBundle.id, bundleCompletedAt: existingBundle.completedAt.toISOString(),
      });
    const completedCrawl = await db.crawl.findFirst({
      where: { siteId: site.id, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { id: true },
    });
    const [measuredDemand, researchFindings] = site.projectId
      ? await Promise.all([
          db.evidenceRecord.count({
            where: { projectId: site.projectId, siteId: site.id, kind: { in: ["keyword_rank", "keyword_metrics"] }, supersededById: null },
          }),
          db.evidenceRecord.count({
            where: { projectId: site.projectId, siteId: site.id, kind: "research_finding", supersededById: null },
          }),
        ])
      : [0, 0];

    let taxonomyBlock: string | null = null;
    if (existingBundle) {
      // Once a receipt exists only the pipeline can rebuild the map. In
      // particular a partial run must never bypass its explicit approval gate.
      push("topic-map", "monthly", currentMap ? "skipped" : "blocked", currentMap
        ? `topic map ${existingTopicMap!.id} consumes the current bundle`
        : `waiting for the pipeline to map bundle ${existingBundle.id} (${existingBundle.status.toLowerCase()})`);
    } else if (existingTopicMap?.status === "COMPLETED") {
      try {
        if (await loadTopicTaxonomy(db, site.id)) {
          push("topic-map", "monthly", "skipped", `topic map ${existingTopicMap.id} already completed for ${month}${partialResearch}`);
        } else {
          taxonomyBlock = `topic map ${existingTopicMap.id} has no usable taxonomy`;
          push("topic-map", "monthly", "failed", taxonomyBlock);
        }
      } catch (error) {
        taxonomyBlock = `could not verify the taxonomy for topic map ${existingTopicMap.id}`;
        push("topic-map", "monthly", "failed", `${taxonomyBlock}: ${error instanceof Error ? error.message.slice(0, 160) : "failed"}`);
      }
    } else if (!knowledgeReady) {
      push("topic-map", "monthly", "blocked", "blocked: knowledge is not usable");
    } else if (!completedCrawl) {
      taxonomyBlock = "no completed crawl to map pages from";
      push("topic-map", "monthly", "blocked", `blocked: ${taxonomyBlock}`);
    } else if (researchBlock) {
      push("topic-map", "monthly", "blocked", researchBlock);
    } else if (measuredDemand === 0 && researchFindings === 0) {
      taxonomyBlock = "no measured demand or research finding to model yet";
      push("topic-map", "monthly", "skipped", taxonomyBlock);
    } else if (opts.dryRun) {
      push("topic-map", "monthly", "queued", `would rebuild the taxonomy for ${month}${partialResearch}`);
    } else {
      try {
        const map = await runTopicMap(db, {
          siteId: site.id,
          expectedSite: { projectId: site.projectId, domain: site.domain },
          month,
          mode: "execute",
          approval: `auto:site-cycle:${month}`,
          ai: true,
          refreshJobMap: true,
          now,
        });
        const usableTaxonomy = map.status === "existing"
          ? await loadTopicTaxonomy(db, site.id)
          : map.status === "completed" && map.taxonomy?.topics.length;
        if (!usableTaxonomy) {
          taxonomyBlock = "topic map produced no usable taxonomy";
          push("topic-map", "monthly", "failed", taxonomyBlock);
        } else if (map.jobMapRefresh?.status === "refused") {
          push(
            "topic-map",
            "monthly",
            "failed",
            `job map refresh refused (${map.jobMapRefresh.issues.length} issues); topic map built from the stored job map${partialResearch}`
          );
        } else {
          push("topic-map", "monthly", map.status === "existing" ? "skipped" : "completed",
            map.map
              ? `${map.map.clusters.length} cluster(s), ${map.taxonomy?.topics.length ?? 0} topic(s), auto-approved for review${partialResearch}`
              : `existing run ${map.runId}${partialResearch}`);
        }
      } catch (error) {
        taxonomyBlock = "topic map failed to produce a usable taxonomy";
        push("topic-map", "monthly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
      }
    }

    // 7. Monthly bundle. It measures demand, so it runs after qualifying research
    //    has named that demand and after the taxonomy that gates it was refreshed.
    //    Research disabled is a declared state, and then the bundle runs from
    //    first-party demand alone.
    if (existingBundle) {
      const { id, status, completedAt, errorCode } = existingBundle;
      const reason = errorCode ?? bundleJob?.lastErrorCode;
      if (!site.projectId || existingBundle.projectId !== site.projectId) {
        push("bundle", "monthly", "failed", `bundle ${id} belongs to another project`);
      } else if (!matchesBundleDomain(existingBundle, site.domain)) {
        push("bundle", "monthly", "failed", `bundle ${id} belongs to another domain`);
      } else if (status === "RUNNING" || status === "QUEUED") {
        push("bundle", "monthly", "blocked", `bundle ${id} is ${status.toLowerCase()}; no new purchase`);
      } else if (status !== "COMPLETED") {
        push("bundle", "monthly", status === "FAILED" ? "failed" : "blocked",
          `bundle ${id} is ${status.toLowerCase()}${reason ? ` (${reason})` : ""}; explicit resume required`);
      } else if (!completedAt) {
        push("bundle", "monthly", "failed", `bundle ${id} has no completion timestamp`);
      } else if (bundleJob?.status === "PENDING" || bundleJob?.status === "RUNNING") {
        push("bundle", "monthly", "skipped", `bundle pipeline already ${bundleJob.status.toLowerCase()}`);
      } else if (currentMap && bundleJob?.status === "COMPLETED" && bundleJob.updatedAt >= completedAt) {
        push("bundle", "monthly", "skipped", `pipeline completed for bundle ${id}`);
      } else {
        // A resume changes completedAt in place. Give each revision one bounded
        // repair, including a detector failure after the map was saved.
        const repairKey = `${bundleJobKey}:repair:${id}:${completedAt.toISOString()}`;
        try {
          const repair = await readBundleJob(repairKey);
          if (repair?.status === "FAILED" || (repair?.status === "COMPLETED" && !currentMap)) {
            push("bundle", "monthly", "failed", `repair for ${id} failed: ${repair.lastErrorCode ?? "no current map; inspect pipeline"}`);
          } else if (repair) {
            push("bundle", "monthly", "skipped", `repair for ${id} already ${repair.status.toLowerCase()}`);
          } else if (!knowledgeReady) {
            push("bundle", "monthly", "blocked", "blocked: knowledge is not usable");
          } else {
            if (!opts.dryRun) {
              await enqueueJob({
                projectId: site.projectId, siteId: site.id, kind: JobKind.BUNDLE,
                payload: { month, domain: site.domain, approval: `scheduled:site-cycle:${month}`, reuseOnly: true },
                idempotencyKey: repairKey, maxAttempts: 2,
              });
            }
            push("bundle", "monthly", "queued", `${opts.dryRun ? "would queue " : ""}reuse-only repair for ${id}`);
          }
        } catch (error) {
          push("bundle", "monthly", "failed", error instanceof Error ? error.message.slice(0, 160) : "repair failed");
        }
      }
    } else if (bundleJob?.status === "FAILED") {
      // A refusal (no market, no credentials, over cap) is a decision for the
      // owner, not something to retry: report it with its reason.
      push("bundle", "monthly", "failed", `bundle refused for ${month}: ${bundleJob.lastErrorCode ?? "unknown reason"}`);
    } else if (bundleJob?.status === "COMPLETED") {
      push("bundle", "monthly", "failed", `bundle job completed for ${month} without a receipt`);
    } else if (bundleJob) {
      push("bundle", "monthly", "skipped", `bundle job already ${bundleJob.status.toLowerCase()} for ${month}`);
    } else if (!knowledgeReady) {
      push("bundle", "monthly", "blocked", "blocked: knowledge is not usable");
    } else if (researchBlock) {
      push("bundle", "monthly", "blocked", researchBlock);
    } else if (taxonomyBlock) {
      push("bundle", "monthly", "blocked", `blocked: ${taxonomyBlock}`);
    } else if (opts.dryRun) {
      push("bundle", "monthly", "queued", `would queue for ${month} once a usable taxonomy is ready${partialResearch}`);
    } else {
      try {
        await enqueueJob({
          projectId: site.projectId,
          siteId: site.id,
          kind: JobKind.BUNDLE,
          payload: {
            month, approval: `scheduled:site-cycle:${month}`,
            domain: site.domain, policyRevision, marketRunId: marketRun?.id ?? null,
          },
          idempotencyKey: bundleJobKey,
          maxAttempts: 2,
        });
        push("bundle", "monthly", "queued", `month ${month}${partialResearch}`);
      } catch (error) {
        push("bundle", "monthly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
      }
    }

    // 8. Monthly site review. It reads the previous calendar month, so it waits
    //    for the month to close and runs from the 2nd in the site's timezone. It
    //    is a queued job like the bundle: the analyst is a long model run and
    //    must not block the cycle or other stages. Only a valid review whose
    //    cutoff reaches the reviewed month's last day is that month's review: a
    //    mid-month run (a replay, a manual re-run) does not cover the month and
    //    must not stop the full one. A failure is stored with the review and
    //    retried once on the next cycle.
    const reviewWindow = monthlyReviewWindow(now, timeZone);
    const reviewJobKey = monthlyReviewJobKey(reviewWindow.cycleMonth);
    const reviewRetryKey = `${reviewJobKey}:retry`;
    const cutoffDay = reviewWindow.cutoff.toISOString().slice(0, 10);
    const [existingReview, reviewJob, reviewRetryJob] = await Promise.all([
      db.monthlySiteReview.findFirst({
        where: {
          siteId: site.id,
          status: "valid",
          // A review that reaches the month's last day (or a later month) stands:
          // the schedule never reviews backwards past it. Compared from the start
          // of that day so a date-only cutoff and an end-of-day cutoff both count.
          cutoff: { gte: new Date(`${cutoffDay}T00:00:00.000Z`) },
        },
        orderBy: { cutoff: "desc" },
        select: { id: true, cutoff: true },
      }),
      // Look the job up by its month-scoped key without an enum filter: the key
      // is unique to this stage, and a read-only cycle must work before a
      // deploy has added the new JobKind value to the database enum.
      db.job.findFirst({
        where: { siteId: site.id, idempotencyKey: reviewJobKey },
        select: { status: true, lastErrorCode: true },
      }),
      db.job.findFirst({
        where: { siteId: site.id, idempotencyKey: reviewRetryKey },
        select: { status: true, lastErrorCode: true },
      }),
    ]);
    const reviewPayload = {
      month: reviewWindow.cycleMonth,
      reviewedMonth: reviewWindow.reviewedMonth,
      cutoff: reviewWindow.cutoff.toISOString(),
    };

    if (reviewWindow.reviewedMonth < MONTHLY_REVIEW_FIRST_MONTH) {
      push(
        "monthly-review",
        "monthly",
        "skipped",
        `scheduled reviews start with ${MONTHLY_REVIEW_FIRST_MONTH}; ${reviewWindow.reviewedMonth} is not backfilled`
      );
    } else if (!reviewWindow.eligible) {
      push(
        "monthly-review",
        "monthly",
        "skipped",
        `runs on or after the 2nd (local date ${reviewWindow.localDate})`
      );
    } else if (existingReview) {
      push(
        "monthly-review",
        "monthly",
        "skipped",
        `review ${existingReview.id} already valid for ${reviewWindow.reviewedMonth} (cutoff ${existingReview.cutoff.toISOString().slice(0, 10)})`
      );
    } else if (!knowledgeReady) {
      push("monthly-review", "monthly", "blocked", "blocked: knowledge is not usable");
    } else if (!completedCrawl) {
      push("monthly-review", "monthly", "blocked", "blocked: no completed crawl to review");
    } else if (reviewRetryJob) {
      if (reviewRetryJob.status === "FAILED") {
        push(
          "monthly-review",
          "monthly",
          "failed",
          `review failed for ${reviewWindow.reviewedMonth}: ${reviewRetryJob.lastErrorCode ?? "unknown reason"}`
        );
      } else if (reviewRetryJob.status === "COMPLETED") {
        push(
          "monthly-review",
          "monthly",
          "failed",
          `review job completed for ${reviewWindow.cycleMonth} without a valid ${reviewWindow.reviewedMonth} review`
        );
      } else {
        push(
          "monthly-review",
          "monthly",
          "skipped",
          `retry job already ${reviewRetryJob.status.toLowerCase()} for ${reviewWindow.reviewedMonth}`
        );
      }
    } else if (reviewJob) {
      if (reviewJob.status === "FAILED") {
        if (opts.dryRun) {
          push("monthly-review", "monthly", "queued", `would retry failed review for ${reviewWindow.reviewedMonth}`);
        } else {
          try {
            await enqueueJob({
              projectId: site.projectId,
              siteId: site.id,
              kind: JobKind.MONTHLY_REVIEW,
              payload: reviewPayload,
              idempotencyKey: reviewRetryKey,
              maxAttempts: 1,
            });
            push("monthly-review", "monthly", "queued", `retrying failed review for ${reviewWindow.reviewedMonth}`);
          } catch (error) {
            push("monthly-review", "monthly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
          }
        }
      } else if (reviewJob.status === "COMPLETED") {
        push(
          "monthly-review",
          "monthly",
          "failed",
          `review job completed for ${reviewWindow.reviewedMonth} without a valid review`
        );
      } else {
        push(
          "monthly-review",
          "monthly",
          "skipped",
          `review job already ${reviewJob.status.toLowerCase()} for ${reviewWindow.reviewedMonth}`
        );
      }
    } else if (opts.dryRun) {
      push(
        "monthly-review",
        "monthly",
        "queued",
        `would queue ${reviewWindow.reviewedMonth} review (cutoff ${cutoffDay})`
      );
    } else {
      try {
        await enqueueJob({
          projectId: site.projectId,
          siteId: site.id,
          kind: JobKind.MONTHLY_REVIEW,
          payload: reviewPayload,
          idempotencyKey: reviewJobKey,
          maxAttempts: 1,
        });
        push(
          "monthly-review",
          "monthly",
          "queued",
          `review ${reviewWindow.reviewedMonth} (cutoff ${cutoffDay})`
        );
      } catch (error) {
        push("monthly-review", "monthly", "failed", error instanceof Error ? error.message.slice(0, 160) : "failed");
      }
    }

    results.push({ siteId: site.id, domain: site.domain, week, month, stages });
  }

  return results;
}
