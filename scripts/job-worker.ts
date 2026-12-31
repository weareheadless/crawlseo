import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { JobKind, SyncSource, SyncStatus } from "@prisma/client";
import { db } from "@/lib/db";
import {
  claimNextJob,
  completeJob,
  completeSyncRun,
  createSyncRun,
  deferJob,
  failJob,
  failSyncRun,
  heartbeatJob,
  startSyncRun,
} from "@/lib/jobs/queue";
import { syncGSCDataForProject, syncGSCDataForSite } from "@/lib/workers/gsc-sync";
import { syncGA4DataForProject } from "@/lib/workers/ga4-sync";
import { syncVitalsForProject, syncVitalsForSite } from "@/lib/workers/vitals-sync";
import { runSiteCrawl } from "@/lib/crawler/engine";
import { refreshFunnelForSite } from "@/lib/funnel/backfill";
import { runSeoResearch } from "@/lib/dataforseo/research";
import { runPrelaunchResearch } from "@/lib/dataforseo/prelaunch-runner";
import { runArticleKeywordResearch } from "@/lib/dataforseo/article-research";
import { runResearchRun } from "@/lib/research/runner";
import { runPipelineJob } from "@/lib/jobs/research-pipeline-job";
import { runAgentTask } from "@/lib/agent-tasks/runner";
import { resumeWixPageDelivery, runWixPageTask } from "@/lib/agent-tasks/wix-page";
import { reconcileEditorialArticleTask } from "@/lib/editorial-service/article-task";
import { loadEnvConfig } from "@next/env";
import { bridgeKeywordRunToEvidence, releaseBridgedRunResult } from "@/lib/dataforseo/research-evidence";
import { syncArticleRunToResearchRun } from "@/lib/dataforseo/run-shadow";
import { bridgePrelaunchRunToEvidence, bridgeSeoResearchRunToEvidence } from "@/lib/dataforseo/seo-research-evidence";
import { runJoinFollowUps } from "@/lib/funnel/join-runner";
import { ensureTenantAnalysis } from "@/lib/tenants/analysis";
import { runSiteCycle } from "@/lib/jobs/site-cycle";
import { BundleError, runMonthlyBundle } from "@/lib/research/monthly-bundle";
import { runMonthlySiteReview } from "@/lib/reports/monthly-review-run";
import { reapStaleResearchRuns } from "@/lib/research/recovery";
import { formatPlanCollision, refreshPlanForSite } from "@/lib/plan/refresh";

loadEnvConfig(process.cwd());

const workerId = `${hostname()}:${process.pid}:${randomUUID()}`;
const pollMs = Math.max(250, Number(process.env.JOB_WORKER_POLL_MS ?? 1000));
const leaseSeconds = Math.max(30, Number(process.env.JOB_WORKER_LEASE_SECONDS ?? 120));

// Startup recovers whatever the previous worker died holding. The periodic pass
// is a repair, not a scheduler: ten minutes is long enough that it never adds
// work to a healthy claim loop, and short enough that a run orphaned by this
// process is cleared well inside its own grace period.
const RESEARCH_RECOVERY_INTERVAL_MS = 10 * 60 * 1000;
let lastResearchRecoveryAt = 0;

async function recoverResearchRuns(moment: "startup" | "periodic"): Promise<void> {
  // Stamped before the await so one slow pass cannot stack another behind it.
  lastResearchRecoveryAt = Date.now();
  try {
    const result = await reapStaleResearchRuns(db);
    const changed = result.reconciled + result.failed;
    // A healthy fleet has nothing to report every ten minutes; startup always
    // states the counts so a restart says what it inherited.
    if (moment === "startup" || changed > 0 || result.claimsReleased > 0) {
      console.log(
        `[CrawlSEO worker] research recovery (${moment}): ${result.examined} examined, ${result.reconciled} reconciled, ${result.failed} failed, ${result.claimsReleased} claim(s) released`
      );
    }
    if (result.details.length > 0) {
      console.log(`[CrawlSEO worker] research recovery details`, JSON.stringify(result.details));
    }
  } catch (error) {
    console.error("[CrawlSEO worker] research recovery failed", error instanceof Error ? error.message : "unknown");
  }
}

function payloadOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value ? value : fallback;
}

function integer(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
}

function sourceDateRange(payload: Record<string, unknown>): { startDate: string; endDate: string } | undefined {
  const startDate = typeof payload.periodStart === "string" ? payload.periodStart : undefined;
  const endDate = typeof payload.periodEnd === "string" ? payload.periodEnd : undefined;
  if (!startDate && !endDate) return undefined;
  if (!startDate || !endDate || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw new JobExecutionError("SOURCE_DATE_RANGE_INVALID");
  }
  return { startDate, endDate };
}

class JobExecutionError extends Error {
  readonly code: string;
  readonly defer: boolean;

  constructor(code: string, defer = false) {
    super(code);
    this.code = code;
    this.defer = defer;
  }
}

async function executeJob(
  job: NonNullable<Awaited<ReturnType<typeof claimNextJob>>>,
  syncRunId: string
): Promise<void> {
  const payload = payloadOf(job.payload);
  const projectId = job.projectId;

  switch (job.kind) {
    case JobKind.GSC_SYNC: {
      if (!job.siteId) throw new JobExecutionError("GSC_SITE_REQUIRED");
      const dateRange = sourceDateRange(payload);
      const result = projectId
        ? await syncGSCDataForProject(projectId, job.siteId, integer(payload.daysBack, 90), syncRunId, dateRange)
        : await syncGSCDataForSite(text(payload.userId, ""), job.siteId, integer(payload.daysBack, 90), syncRunId, dateRange);
      if (!result.success) throw new JobExecutionError("GSC_SYNC_FAILED");
      return;
    }
    case JobKind.GA4_SYNC:
      if (!job.siteId) throw new JobExecutionError("GA4_SITE_REQUIRED");
      if (!projectId) throw new JobExecutionError("GA4_PROJECT_REQUIRED");
      if (!(await syncGA4DataForProject(projectId, job.siteId, syncRunId, sourceDateRange(payload))).success) {
        throw new JobExecutionError("GA4_SYNC_FAILED");
      }
      return;
    case JobKind.CRAWL: {
      if (!job.siteId) throw new JobExecutionError("CRAWL_SITE_REQUIRED");
      const site = await db.site.findFirst({
        where: { id: job.siteId, ...(projectId ? { projectId } : {}) },
        select: { domain: true },
      });
      if (!site) throw new JobExecutionError("SITE_NOT_FOUND");
      const crawlId = typeof payload.crawlId === "string" ? payload.crawlId : undefined;
      await runSiteCrawl(job.siteId, site.domain, { crawlId });
      // Wave 6 cutover: the crawl now feeds the funnel directly. The legacy
      // action producer is retired; its table stays frozen and readable.
      try {
        await refreshFunnelForSite(db, job.siteId, { detectedBy: "crawl-job" });
      } catch (error) {
        console.error("[CrawlSEO worker] funnel refresh after crawl failed", error);
      }
      // Join free why legs from business knowledge. The how-leg collections are
      // paid, so the automatic path spends nothing; a human runs the script with a
      // ceiling when a how leg is worth collecting.
      if (projectId) {
        try {
          const joins = await runJoinFollowUps(db as never, { projectId, siteId: job.siteId, maxSpendMicros: 0 });
          if (joins.joined.length > 0) {
            console.log(`[CrawlSEO worker] joined ${joins.joined.length} missing leg(s) for ${job.siteId}`);
          }
        } catch (error) {
          console.error("[CrawlSEO worker] join follow-ups failed", error);
        }
      }
      // Keep the plan's hole items current after the crawl that defines its
      // pages and internal links. A plan failure never fails the crawl.
      try {
        const plan = await refreshPlanForSite(db, job.siteId);
        if (plan.status === "refreshed") {
          console.log(
            `[CrawlSEO worker] plan refreshed for ${job.siteId}: ${plan.created} created, ${plan.updated} updated, ${plan.completed} done, ${plan.closed} closed, ${plan.reopened} reopened`
          );
          for (const collision of plan.collisions) {
            console.log(`[CrawlSEO worker] plan collision ${formatPlanCollision(collision)}`);
          }
        }
      } catch (error) {
        console.error("[CrawlSEO worker] plan refresh after crawl failed", error);
      }
      return;
    }
    case JobKind.VITALS_SYNC:
      if (!job.siteId) throw new JobExecutionError("VITALS_SITE_REQUIRED");
      if (projectId) {
        await syncVitalsForProject(projectId, job.siteId, integer(payload.limit, 5));
      } else {
        await syncVitalsForSite(text(payload.userId, ""), job.siteId, integer(payload.limit, 5));
      }
      return;
    case JobKind.SEO_RESEARCH: {
      if (!projectId) throw new JobExecutionError("SEO_RESEARCH_PROJECT_REQUIRED");
      const researchRunId = text(payload.researchRunId, "");
      if (!researchRunId) throw new JobExecutionError("SEO_RESEARCH_RUN_REQUIRED");
      if (!job.siteId) {
        await runPrelaunchResearch(projectId, researchRunId);
        // Project-scoped prelaunch runs have no site. Their results now live in
        // the run report (no task rows), so the bridge reads the report.
        try {
          await bridgePrelaunchRunToEvidence(db as never, { projectId, researchRunId });
        } catch (error) {
          console.error("[CrawlSEO worker] prelaunch evidence bridge failed", error);
        }
        return;
      }
      try {
        const result = await runSeoResearch(projectId, job.siteId, researchRunId);
        if (result.status === "WAITING_FOR_SOURCES") {
          throw new JobExecutionError("SEO_RESEARCH_WAITING_FOR_SOURCES", true);
        }
      } catch (error) {
        if (error instanceof Error && error.name === "ResearchNotFoundError") {
          throw new JobExecutionError("SEO_RESEARCH_NOT_FOUND");
        }
        throw error;
      }
      // Wave 6: project completed task results into funnel evidence so the run
      // tables stop being the only home of this data.
      try {
        const bridged = await bridgeSeoResearchRunToEvidence(db as never, { projectId, siteId: job.siteId, researchRunId });
        if (bridged.skipped.length > 0) {
          console.warn(`[CrawlSEO worker] seo research evidence skipped ${bridged.skipped.length} task(s) for run ${researchRunId}`);
        }
      } catch (error) {
        console.error("[CrawlSEO worker] seo research evidence bridge failed", error);
      }
      return;
    }
    case JobKind.RESEARCH_RUN: {
      if (!job.siteId) throw new JobExecutionError("RESEARCH_SITE_REQUIRED");
      // The monthly cycle queues the ordered research pipeline on the same job
      // kind, so no schema change is needed. It carries `pipeline: "monthly"`
      // and no research run id, because there is no single run to execute.
      if (text(payload.pipeline, "") === "monthly") {
        const outcome = await runPipelineJob(db, {
          siteId: job.siteId,
          month: typeof payload.month === "string" ? payload.month : undefined,
          approval: typeof payload.approval === "string" ? payload.approval : null,
        });
        console.log(
          `[CrawlSEO worker] research pipeline for site ${job.siteId}: ${outcome.status} — ${outcome.detail}`
        );
        // A blocked stage needs an approval reference, which no retry supplies.
        // A failed stage is a real fault and is retried; a partial is reported.
        if (outcome.status === "failed" && !outcome.terminal) {
          throw new JobExecutionError("RESEARCH_PIPELINE_FAILED");
        }
        return;
      }
      const researchRunId = text(payload.researchRunId, "");
      if (!researchRunId) throw new JobExecutionError("RESEARCH_RUN_ID_REQUIRED");
      await runResearchRun(researchRunId);
      // A scheduled run is the monthly one: collect the how leg for the gaps it
      // found, inside a bounded share of the monthly allowance. Manual runs stay
      // free so a test does not spend.
      const scheduled = await db.researchRun.findUnique({
        where: { id: researchRunId },
        select: { trigger: true, projectId: true, siteId: true, brief: true },
      });
      // The scheduled pass runs the same tenant pipeline every other entry point
      // runs, so a monthly run and a manual one cannot diverge.
      if (scheduled?.siteId) {
        try {
          const analysis = await ensureTenantAnalysis(db as never, scheduled.siteId, {
            apply: true,
            maxJoinSpendMicros: 300_000,
            maxAcquisitionSpendMicros: 300_000,
          });
          const joins = analysis.steps.find((step) => step.step === "joins");
          const acquisition = analysis.steps.find((step) => step.step === "acquisition");
          console.log(
            `[CrawlSEO worker] tenant analysis after scheduled run: acquisition ${acquisition?.detail ?? "not run"}; ${joins?.detail ?? "no join step"}`
          );
        } catch (error) {
          console.error("[CrawlSEO worker] scheduled tenant analysis failed", error);
        }
      }
      return;
    }
    case JobKind.BUNDLE: {
      if (!job.siteId) throw new JobExecutionError("BUNDLE_SITE_REQUIRED");
      const month = text(payload.month, "");
      if (!month) throw new JobExecutionError("BUNDLE_MONTH_REQUIRED");
      let result: Awaited<ReturnType<typeof runMonthlyBundle>>;
      try {
        result = await runMonthlyBundle(db, {
          siteId: job.siteId,
          month,
          mode: "execute",
          approval: text(payload.approval, `scheduled:site-cycle:${month}`),
        });
      } catch (error) {
        // A refusal is a fact about the tenant (no market, no credentials, over
        // cap), not a transient crash. Reporting it as JOB_EXECUTION_FAILED hid
        // the reason from the cycle and from the owner; the message is the point.
        if (error instanceof BundleError) {
          throw new JobExecutionError(`BUNDLE_REFUSED_${error.exitCode}: ${error.message.slice(0, 200)}`);
        }
        throw error;
      }
      if (result.status === "failed" || result.status === "refused") {
        // A refused bundle (budget, credentials, plan) is not retried blindly:
        // the plan is rebuilt on the next cycle with the current facts.
        throw new JobExecutionError(`BUNDLE_${result.error?.slice(0, 80) || result.status.toUpperCase()}`);
      }
      if (result.runId) {
        try {
          await refreshFunnelForSite(db, job.siteId, { detectedBy: "bundle-job" });
        } catch (error) {
          console.error("[CrawlSEO worker] funnel refresh after bundle failed", error);
        }
      }
      return;
    }
    case JobKind.MONTHLY_REVIEW: {
      if (!job.siteId) throw new JobExecutionError("MONTHLY_REVIEW_SITE_REQUIRED");
      const cutoffRaw = text(payload.cutoff, "");
      const cutoff = new Date(cutoffRaw);
      if (!cutoffRaw || Number.isNaN(cutoff.getTime())) {
        throw new JobExecutionError("MONTHLY_REVIEW_CUTOFF_REQUIRED");
      }
      let outcome: Awaited<ReturnType<typeof runMonthlySiteReview>>;
      try {
        outcome = await runMonthlySiteReview({
          db,
          siteId: job.siteId,
          cutoff,
          save: true,
        });
      } catch (error) {
        throw new JobExecutionError(
          `MONTHLY_REVIEW_FAILED: ${error instanceof Error ? error.message.slice(0, 180) : "failed"}`
        );
      }
      if (outcome.run.status !== "valid") {
        // The failed run is already stored with its pack and issue; mark the
        // job failed so the cycle retries it once.
        throw new JobExecutionError(
          `MONTHLY_REVIEW_INVALID: ${outcome.run.issues[0]?.message.slice(0, 160) ?? "review did not validate"}`
        );
      }
      return;
    }
    case JobKind.AGENT_TASK: {
      if (!job.siteId) throw new JobExecutionError("AGENT_SITE_REQUIRED");
      const agentTaskId = text(payload.agentTaskId, "");
      if (!agentTaskId) throw new JobExecutionError("AGENT_TASK_ID_REQUIRED");
      const agentTask = await db.agentTask.findUnique({ where: { id: agentTaskId }, select: { kind: true } });
      if (agentTask?.kind === "wix_page") await runWixPageTask(agentTaskId);
      else await runAgentTask(agentTaskId);
      return;
    }
    case JobKind.EDITORIAL_ARTICLE: {
      const agentTaskId = text(payload.agentTaskId, "");
      if (!agentTaskId) throw new JobExecutionError("AGENT_TASK_ID_REQUIRED");
      const outcome = await reconcileEditorialArticleTask(agentTaskId);
      // Editorial is slow on purpose: it fetches, writes and verifies. Polling
      // is not a failed attempt, so it is deferred rather than retried.
      if (outcome === "waiting") throw new JobExecutionError("EDITORIAL_STILL_WRITING", true);
      return;
    }
    case JobKind.WIX_DELIVERY: {
      if (!job.siteId) throw new JobExecutionError("AGENT_SITE_REQUIRED");
      const agentTaskId = text(payload.agentTaskId, "");
      if (!agentTaskId) throw new JobExecutionError("AGENT_TASK_ID_REQUIRED");
      await resumeWixPageDelivery(agentTaskId);
      return;
    }
    case JobKind.ARTICLE_KEYWORD_RESEARCH: {
      if (!projectId) throw new JobExecutionError("ARTICLE_RESEARCH_PROJECT_REQUIRED");
      if (!job.siteId) throw new JobExecutionError("ARTICLE_RESEARCH_SITE_REQUIRED");
      const researchRunId = text(payload.articleResearchRunId, "");
      if (!researchRunId) throw new JobExecutionError("ARTICLE_RESEARCH_RUN_REQUIRED");
      try {
        await runArticleKeywordResearch(projectId, job.siteId, researchRunId);
      } catch (error) {
        if (error instanceof Error && error.name === "ArticleResearchNotFoundError") {
          throw new JobExecutionError("ARTICLE_RESEARCH_NOT_FOUND");
        }
        throw error;
      }
      // Wave 6: project the stored keyword data into funnel evidence so the
      // demand map and detectors can use it. Additive; the legacy run row stays.
      try {
        const stored = await db.articleKeywordResearchRun.findUnique({
          where: { id: researchRunId },
          select: { id: true, siteId: true, projectId: true, providerTaskId: true, costMicros: true, result: true, language: true, country: true, completedAt: true, requestedAt: true },
        });
        if (stored) {
          const bridged = await bridgeKeywordRunToEvidence(db as never, stored);
          if (bridged.skipped > 0) {
            console.warn(`[CrawlSEO worker] keyword evidence skipped ${bridged.skipped} row(s): run ${stored.id} has no recorded cost`);
          }
          // One home for raw provider data: once the payload is in the evidence
          // store, drop the duplicate copy from the run row.
          if (bridged.stored > 0) await releaseBridgedRunResult(db as never, stored);
          // DS-02 step 2: dual-write the final state into the unified run table so
          // the later read switch needs no backfill.
          const shadowSource = await db.articleKeywordResearchRun.findUnique({
            where: { id: researchRunId },
            select: {
              id: true, projectId: true, siteId: true, idempotencyKey: true, ideaSummary: true, seed: true,
              kind: true, language: true, country: true, providerLanguageCode: true, providerLocationCode: true,
              status: true, providerTaskId: true, costMicros: true, errorCode: true, requestedAt: true,
              attemptedAt: true, completedAt: true, parentRunId: true,
            },
          });
          if (shadowSource) await syncArticleRunToResearchRun(db as never, shadowSource);
        }
      } catch (error) {
        console.error("[CrawlSEO worker] keyword evidence bridge failed", error);
      }
      return;
    }
  }
}

export async function processNextJob(options: { jobId?: string } = {}): Promise<boolean> {
  const job = await claimNextJob(workerId, leaseSeconds, options.jobId);
  if (!job) return false;

  let syncRun: Awaited<ReturnType<typeof createSyncRun>>;
  try {
    if (job.siteId) syncRun = await createSyncRun({ ...job, siteId: job.siteId });
    else syncRun = { id: "", jobId: job.id, siteId: "", source: SyncSource.DATAFORSEO, status: SyncStatus.PENDING, startedAt: null, finishedAt: null, attempt: job.attempts, errorCode: null, errorText: null, metadata: {}, createdAt: new Date(), updatedAt: new Date() };
  } catch {
    await failJob(job, workerId, "SYNC_RUN_CREATE_FAILED");
    return true;
  }
  let ownershipLost = false;
  let heartbeatInFlight: Promise<void> | undefined;
  const tick = async () => {
    try {
      if ((await heartbeatJob(job.id, workerId, leaseSeconds)) === false) {
        ownershipLost = true;
        clearInterval(heartbeat);
      }
    } catch {
      console.warn("[CrawlSEO worker] job heartbeat failed; will retry on the next tick if still running");
    }
  };
  const heartbeat = setInterval(() => {
    if (heartbeatInFlight) return;
    heartbeatInFlight = tick().finally(() => {
      heartbeatInFlight = undefined;
    });
  }, Math.max(10_000, Math.floor((leaseSeconds * 1000) / 3)));

  try {
    try {
      if (syncRun.id) await startSyncRun(syncRun.id);
      if (ownershipLost) return true;
      await executeJob(job, syncRun.id);
    } finally {
      clearInterval(heartbeat);
      // The last tick may still report that another worker owns the job.
      await heartbeatInFlight;
    }
    if (ownershipLost) return true;
    if (syncRun.id) await completeSyncRun(syncRun.id);
    await completeJob(job.id, workerId);
  } catch (error) {
    if (ownershipLost) return true;
    const code = error instanceof JobExecutionError ? error.code : "JOB_EXECUTION_FAILED";
    if (error instanceof JobExecutionError && error.defer) {
      if (syncRun.id) await failSyncRun(syncRun.id, code, code).catch(() => undefined);
      // A waiting editorial post is reviewed by a person soon; poll it on a
      // short leash instead of the two-minute default for background syncs.
      await deferJob(job, workerId, code, job.kind === JobKind.EDITORIAL_ARTICLE ? 30 : 120);
    } else {
      if (syncRun.id) await failSyncRun(syncRun.id, code, code).catch(() => undefined);
      await failJob(job, workerId, code);
    }
  }
  return true;
}

export async function main(): Promise<void> {
  // Drain-only: wake timers start the worker to pick up due jobs and exit as
  // soon as the queue is empty. No startup recovery, no site cycle schedule and
  // no periodic repair: the scheduled worker owns all of those.
  const drainOnly = process.env.CRAWLSEO_WORKER_DRAIN_ONLY === "1";
  console.error(`[CrawlSEO worker] ${workerId} started${drainOnly ? " (drain-only)" : ""}`);
  let stopping = false;
  let cycleTimer: ReturnType<typeof setInterval> | undefined;
  let cycleInFlight: Promise<void> | undefined;
  // Linux's drain timer can see Job rows, but not a site cycle. SIGURG is
  // advisory (ignored by default, including by the tsx parent). Only accept
  // it between polls, and require another empty claim before exiting.
  const cooperativeDrain = !drainOnly && process.platform === "linux";
  let idle = false;
  let drainRequested = false;
  const requestDrain = () => {
    if (idle && !cycleInFlight && !stopping) drainRequested = true;
  };
  const stop = () => {
    stopping = true;
    clearInterval(cycleTimer);
    cycleTimer = undefined;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  if (cooperativeDrain) process.on("SIGURG", requestDrain);

  // The site cycle runs from the worker, not from a script someone remembers to
  // run. Every site gets the same stages: daily knowledge, weekly crawl/search
  // console/sweep, research at the owner's cadence, and the monthly bundle once
  // the month's research has finished. A running cycle is never re-entered.
  const cycleEveryMs = Number(process.env.MONTHLY_CYCLE_INTERVAL_MS ?? 6 * 60 * 60 * 1000);
  const runCycle = async () => {
    try {
      const results = await runSiteCycle(db);
      const queued = results.flatMap((site) => site.stages.filter((stage) => stage.status === "queued").map((stage) => `${site.domain}:${stage.stage}`));
      const failed = results.flatMap((site) => site.stages.filter((stage) => stage.status === "failed").map((stage) => `${site.domain}:${stage.stage}=${stage.detail}`));
      if (queued.length || failed.length) {
        console.log(`[CrawlSEO worker] site cycle: ${queued.length} queued, ${failed.length} failed`, JSON.stringify({ queued, failed }));
      }
    } catch (error) {
      console.error("[CrawlSEO worker] site cycle failed", error instanceof Error ? error.message : "unknown");
    }
  };
  const startCycle = () => {
    if (stopping || cycleInFlight) return;
    drainRequested = false;
    cycleInFlight = runCycle().finally(() => {
      cycleInFlight = undefined;
    });
  };
  try {
    // Recover first, then schedule: the runs a dead worker left behind are what
    // would otherwise keep their windows from ever being queued again.
    if (!drainOnly) {
      await recoverResearchRuns("startup");
      if (!stopping) {
        cycleTimer = setInterval(startCycle, Math.max(60_000, cycleEveryMs));
        cycleTimer.unref?.();
        startCycle();
      }
    }

    while (!stopping) {
      if (!drainOnly && Date.now() - lastResearchRecoveryAt >= RESEARCH_RECOVERY_INTERVAL_MS) {
        drainRequested = false;
        await recoverResearchRuns("periodic");
        if (stopping) break;
      }
      const worked = await processNextJob();
      if (worked) {
        drainRequested = false;
      } else {
        if (stopping || drainOnly || drainRequested) break;
        idle = true;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        idle = false;
      }
    }
  } finally {
    stop();
    try {
      await cycleInFlight;
    } finally {
      try {
        await db.$disconnect();
      } finally {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
        if (cooperativeDrain) process.off("SIGURG", requestDrain);
      }
    }
  }
  console.error(`[CrawlSEO worker] ${workerId} stopped`);
}

if (process.argv[1]?.endsWith("job-worker.ts")) {
  main().catch((error) => {
    console.error("[CrawlSEO worker] fatal error", error instanceof Error ? error.message : "unknown");
    process.exit(1);
  });
}
