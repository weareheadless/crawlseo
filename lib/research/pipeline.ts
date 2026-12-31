import type { PrismaClient } from "@prisma/client";

import { BundleError, bundleKey, findBundleRun, runMonthlyBundle, type BundleRunSummary } from "@/lib/research/monthly-bundle";
import { runTopicMapStage } from "@/lib/research/topic-map-stage";
import { consumesBundle } from "@/lib/research/map-staleness";
import { topicMapKey, type TopicMap } from "@/lib/research/topic-map";
import { runOpportunitiesStage } from "@/lib/research/opportunities-stage";
import { rescoreProjectOpportunities } from "@/lib/funnel/rescore";

/**
 * One research pipeline, in the order the data requires.
 *
 * The defect this replaces: the three stages that produce a board —
 * `monthly-bundle` (paid evidence), `topic-map` (clusters) and
 * `research-opportunities` (proposals) — were three scripts and nothing
 * sequenced them. Measured on 2026-11-25, the map ran two hours before the
 * bundle on astridrincon and 37 minutes before it on casamigo, so both sites
 * got clusters built from data that did not exist yet: five service clusters
 * with zero queries, which is indistinguishable on the board from "this site
 * has no demand".
 *
 * This module is the only thing that sequences those three. Each stage keeps
 * its own existing idempotency key; the pipeline adds order and a gate, not a
 * fourth record of "already done".
 *
 * The gate is deliberately strict:
 *
 *  - A stage runs only when its predecessor produced a `COMPLETED` run.
 *  - `PARTIAL` blocks. A partial bundle on a site with volume is exactly how a
 *    map ends up empty, so continuing quietly is the defect, not the fix. A
 *    caller that has read the receipt can pass `allowPartial`.
 *  - `FAILED` stops the pipeline. It never drafts proposals from half evidence.
 *  - A gated stage is reported as `blocked` with the reason, never omitted.
 */

export type PipelineDb = PrismaClient;

export type PipelineStageName = "bundle" | "topic-map" | "opportunities";

export type PipelineStageStatus =
  | "completed"
  /** This call did nothing because a completed run already existed. Gating treats it as satisfied. */
  | "skipped"
  /** Ran, and its own receipt says the result is incomplete. Blocks downstream by default. */
  | "partial"
  | "failed"
  /** Did not run because a predecessor did not satisfy the gate. */
  | "blocked";

export type PipelineStageResult = {
  stage: PipelineStageName;
  status: PipelineStageStatus;
  runId: string | null;
  detail: string;
  /** A stored failure or refusal needs an explicit decision before trying again. */
  terminal?: boolean;
};

export type PipelineResult = {
  siteId: string;
  month: string;
  mode: "dry-run" | "execute";
  stages: PipelineStageResult[];
  /** The stage that stopped the pipeline, when one did. Null when all three ran. */
  blockedBy: PipelineStageName | null;
};

/**
 * The three stage runners, injectable so the gate can be tested without a
 * model call or a provider call. Production code never passes this; the
 * defaults below are the real stages, so there is still exactly one
 * implementation of each.
 */
export type PipelineDeps = {
  bundle: typeof runMonthlyBundle;
  topicMap: typeof runTopicMapStage;
  opportunities: typeof runOpportunitiesStage;
};

const defaultDeps: PipelineDeps = {
  bundle: runMonthlyBundle,
  topicMap: runTopicMapStage,
  opportunities: runOpportunitiesStage,
};

export type PipelineInput = {
  siteId: string;
  month?: string;
  mode: "dry-run" | "execute";
  /**
   * The owner reference the paid bundle requires. Without it on `execute`, the
   * bundle is reported `blocked` and nothing paid is attempted.
   */
  approval?: string | null;
  /**
   * Re-run the topic map and the proposals even when completed runs exist.
   *
   * This is the "the evidence changed, rebuild the map" case, and it costs a
   * model call. It never re-buys the bundle: repairing a map that was built
   * before its data must not spend provider money to prove a point.
   */
  refresh?: boolean;
  /**
   * Re-judge the query tranche, even when a job map exists.
   *
   * `refresh` rebuilds the map from the verdicts it already has; this changes
   * which queries have verdicts at all. Measured 2026-11-25 on superincompetence:
   * the bundle bought 186 queries, the stored job map had judged 3, and the map
   * therefore clustered 1 — with `refresh` alone, 183 stayed deferred forever and
   * the board showed a single opportunity for a site with 186 queries of demand.
   *
   * It is separate from `refreshBundle` for the same reason `refresh` is: a
   * repair must not buy data again.
   */
  refreshJobMap?: boolean;
  /** Explicit authority to resume an incomplete bundle within its remaining allowance. */
  refreshBundle?: boolean;
  /** Queue retries and derived repairs can only read existing receipts. */
  reuseOnly?: boolean;
  checkScheduledPurchase?: () => Promise<boolean>;
  /** Bind queued work to the identity that earned its approval. */
  projectId?: string;
  domain?: string;
  /** Scheduled work retains the existing detector lifecycle. */
  opportunityProducer?: "detectors" | "drafts";
  /** Continue past a `PARTIAL` bundle. Explicit, never implicit. */
  allowPartial?: boolean;
  /** Provider caps for the bundle, when a caller wants to bound it. */
  caps?: Parameters<typeof runMonthlyBundle>[1]["caps"];
  /**
   * The market to measure in, overriding the site's own context.
   *
   * A site whose business knowledge has no market cannot plan a bundle at all —
   * inmersionfreediving is located in Playa del Carmen with a service area across
   * the Riviera Maya, and none of that is a country. Code does not map a city to
   * a country (that would be a hardcoded place list), so the missing market is
   * reported as a site gap and the caller can supply the answer explicitly.
   */
  country?: string;
  /** Same, for the language the buyers search in. */
  language?: string;
  /** Progress lines, for a CLI. */
  onNote?: (message: string) => void;
  /** Tests only: replace a stage runner. Never set in production code. */
  deps?: Partial<PipelineDeps>;
};

/** A status that satisfies the gate for the stage after it. */
function satisfiesGate(status: PipelineStageStatus): boolean {
  return status === "completed" || status === "skipped";
}

function normalizeMonth(month: string | undefined, now: Date): string {
  if (!month || !month.trim()) return now.toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month.trim())) {
    throw new Error(`month must be YYYY-MM, got "${month}"`);
  }
  return month.trim();
}

type Receipt = Pick<BundleRunSummary, "id" | "status" | "completedAt">;

/** A competing claim can return any receipt state, including a run still in flight. */
function receiptStage(receipt: Receipt, stored?: string, error?: string): PipelineStageResult {
  const base = { stage: "bundle" as const, runId: receipt.id };
  if (receipt.status === "RUNNING" || receipt.status === "QUEUED") {
    return { ...base, status: "blocked", detail: `bundle ${receipt.id} is ${receipt.status.toLowerCase()}; no new purchase` };
  }
  if (receipt.status === "FAILED") {
    return { ...base, status: "failed", terminal: true, detail: `bundle failed: ${error ?? "explicit resume required"}` };
  }
  if (!receipt.completedAt || !Number.isFinite(Date.parse(receipt.completedAt))) {
    return { ...base, status: "blocked", detail: "bundle has no usable completion timestamp" };
  }
  if (receipt.status === "PARTIAL") {
    return { ...base, status: "partial", detail: `bundle incomplete: ${error ?? "explicit resume required"}` };
  }
  if (receipt.status !== "COMPLETED") {
    return { ...base, status: "blocked", detail: `unrecognised bundle status: ${receipt.status}` };
  }
  return { ...base, status: stored ? "completed" : "skipped", detail: stored ?? `completed bundle ${receipt.id} reused; nothing paid` };
}

/**
 * Re-score the project's board and describe the movement in one clause.
 *
 * Inline and total: it never throws, because a pipeline that drafted work has not
 * failed merely because the number derived from that work could not be refreshed.
 */
async function rescoreStage(
  db: Parameters<typeof runOpportunitiesStage>[0],
  projectId: string,
  siteId: string
): Promise<string> {
  try {
    const result = await rescoreProjectOpportunities(db, { projectId, siteId, dryRun: false });
    if (result.changed === 0) return "no opportunity score changed";
    const top = result.movements[0];
    return `re-scored ${result.changed} opportunit${result.changed === 1 ? "y" : "ies"}${
      top ? `, largest ${top.delta > 0 ? "+" : ""}${top.delta} on "${top.title.slice(0, 48)}"` : ""
    }`;
  } catch (error) {
    return `re-score failed (${error instanceof Error ? error.message : String(error)}); the nightly sweep will retry`;
  }
}

export async function runResearchPipeline(
  db: PipelineDb,
  input: PipelineInput
): Promise<PipelineResult> {
  const note = input.onNote ?? (() => {});
  const deps: PipelineDeps = { ...defaultDeps, ...input.deps };
  const month = normalizeMonth(input.month, new Date());
  const stages: PipelineStageResult[] = [];

  const site = await db.site.findUnique({
    where: { id: input.siteId, project: { is: { retiredAt: null } } },
    select: { id: true, domain: true, projectId: true, retiredAt: true },
  });
  if (!site) throw new Error(`site ${input.siteId} not found`);
  if (site.retiredAt) throw new Error(`site ${site.domain} is retired`);
  if (!site.projectId) throw new Error(`site ${site.domain} is not attached to a project`);
  if (input.projectId && input.projectId !== site.projectId) throw new Error("pipeline project changed");
  if (input.domain !== undefined && input.domain !== site.domain) throw new Error("pipeline domain changed");
  const expectedSite = { projectId: site.projectId, domain: site.domain };

  /**
   * Always report all three stages. A pipeline that returns two rows because it
   * stopped reads as a shorter pipeline, and the whole point of this module is
   * that a stop is visible: the stage that did not run is present with the
   * reason, at the position it would have occupied.
   */
  const order: PipelineStageName[] = ["bundle", "topic-map", "opportunities"];
  const finish = (blockedBy: PipelineStageName | null): PipelineResult => {
    for (const stage of order) {
      if (stages.some((entry) => entry.stage === stage)) continue;
      stages.push({
        stage,
        status: "blocked",
        runId: null,
        detail: blockedBy
          ? `not run: ${blockedBy} did not produce a usable result`
          : "not run: a previous stage did not produce a usable result",
      });
    }
    stages.sort((a, b) => order.indexOf(a.stage) - order.indexOf(b.stage));
    return { siteId: site.id, month, mode: input.mode, stages, blockedBy };
  };

  const key = bundleKey(site.id, month);
  const approval = input.approval?.trim();
  let receipt: Receipt | null = null;
  try {
    receipt = await findBundleRun(db, site.id, key, site.projectId, site.domain);
    const resume = Boolean(!input.reuseOnly && input.refreshBundle &&
      (receipt?.status === "PARTIAL" || receipt?.status === "FAILED"));
    if (receipt && !resume) {
      stages.push(receiptStage(receipt));
    } else if (input.reuseOnly || (input.mode === "execute" && !approval)) {
      stages.push({ stage: "bundle", status: "blocked", runId: receipt?.id ?? null,
        detail: input.reuseOnly ? "no receipt to reuse; a retry cannot purchase evidence" : "execute requires an approval reference" });
    } else {
      const result = await deps.bundle(db, {
        siteId: site.id, ...expectedSite, month, mode: input.mode, approval, resume,
        checkScheduledPurchase: input.checkScheduledPurchase,
        caps: input.caps, country: input.country, language: input.language,
      });
      const row = result.receipt;
      const base = { stage: "bundle" as const, runId: result.runId };
      if (result.status === "planned" && input.mode === "dry-run") {
        stages.push({ ...base, status: "completed", detail: "dry run: plan built, nothing paid" });
      } else if (result.status === "refused" || result.status === "failed") {
        stages.push({ ...base, status: result.status === "failed" ? "failed" : "blocked",
          terminal: true, detail: `bundle ${result.status}: ${result.error ?? "see receipt"}` });
      } else if (!row || !row.runId || row.runId !== result.runId || row.idempotencyKey !== key ||
        (row.month && row.month !== month) || (receipt && receipt.id !== row.runId) ||
        (result.status !== "existing" && result.status.toUpperCase() !== row.status)) {
        stages.push({ ...base, status: "blocked", detail: "missing or inconsistent bundle receipt" });
      } else {
        receipt = { id: row.runId, status: row.status, completedAt: row.completedAt };
        stages.push(receiptStage(receipt, result.status === "existing" ? undefined :
          `bundle stored, ${result.paidCalls} paid calls, $${(result.totalCostMicros / 1_000_000).toFixed(4)}`, result.error));
      }
    }
  } catch (error) {
    const refused = error instanceof BundleError;
    stages.push({ stage: "bundle", status: refused ? "blocked" : "failed", terminal: refused,
      runId: receipt?.id ?? null, detail: `${refused ? `bundle refused (${error.exitCode})` : "bundle did not run"}: ${error instanceof Error ? error.message : String(error)}` });
  }

  const bundleStage = stages[0];
  if (bundleStage.status === "partial" && !input.allowPartial) {
    note(`bundle is partial, so the topic map does not run; pass allowPartial to continue`);
    return finish("bundle");
  }
  if (!satisfiesGate(bundleStage.status) && bundleStage.status !== "partial") {
    return finish("bundle");
  }

  const scope = { siteId: site.id, ...expectedSite, month };
  const expected = receipt?.completedAt
    ? { ...scope, bundleRunId: receipt.id, bundleCompletedAt: receipt.completedAt }
    : null;
  const existing = await db.researchRun.findFirst({
    where: { siteId: site.id, projectId: site.projectId, idempotencyKey: topicMapKey(site.id, month) },
    select: { id: true, status: true, report: true },
  });
  const priorMap = (existing?.report as { map?: TopicMap } | null)?.map;
  const needsJudgment = !expected || existing?.status !== "COMPLETED" || !consumesBundle(priorMap, expected);
  const refresh = Boolean(input.refresh || input.refreshJobMap || needsJudgment);
  if (input.mode === "dry-run") {
    stages.push({
      stage: "topic-map",
      status: refresh ? "blocked" : "skipped",
      runId: existing?.id ?? null,
      detail: refresh ? "dry run: mapping may require a model call" : "the current map would be reused",
    });
    stages.push({ stage: "opportunities", status: "blocked", runId: null, detail: "dry run: proposals are not evaluated" });
    return finish(refresh ? "topic-map" : null);
  }
  if (!expected) return finish("bundle");
  if (refresh && existing) note(`rebuilding map ${existing.id} against bundle ${expected.bundleRunId} at ${expected.bundleCompletedAt}`);
  const topic = await deps.topicMap(db, {
    siteId: site.id, expectedSite, month, mode: "execute", approval, refresh,
    refreshJobMap: needsJudgment || input.refreshJobMap, onNote: note,
  });
  const { map, runId } = topic;
  if (topic.jobMapRefresh?.status === "refused" || topic.status === "failed" || !runId || !consumesBundle(map, expected)) {
    stages.push({ stage: "topic-map", status: "failed", runId,
      detail: topic.jobMapRefresh?.status === "refused" ? `job map refresh refused: ${topic.detail}`
        : topic.status === "failed" ? topic.detail : "no usable map for this site and bundle revision" });
    return finish("topic-map");
  }
  stages.push({ stage: "topic-map", status: topic.status, runId, detail: topic.detail });

  if (input.opportunityProducer === "detectors") {
    const { refreshFunnelForSite } = await import("@/lib/funnel/backfill");
    const detection = await refreshFunnelForSite(db, site.id, { detectedBy: "bundle-job", expectedSite });
    stages.push({ stage: "opportunities", status: "completed", runId: null,
      detail: `detectors: ${detection.created} created, ${detection.updated} updated, ${detection.disabled.length} unavailable` });
    return finish(null);
  }

  const opportunityStage = await deps.opportunities(db, {
    siteId: site.id,
    expectedSite,
    month,
    mode: "execute",
    approval: input.approval,
    refresh: input.refresh,
    allowPartial: input.allowPartial,
    expectedMap: { runId, generatedAt: map.generatedAt, bundleRunId: expected.bundleRunId, bundleCompletedAt: expected.bundleCompletedAt },
    onNote: note,
  });
  // Re-score before reporting, so a board read seconds after the pipeline is current.
  // The drafting stage writes `scoreValue` once; a bundle that just supplied
  // impressions changes what that score should be, and nothing else would recompute
  // it. A re-score failure must not fail the pipeline — the work is drafted and the
  // board is merely stale, which the nightly sweep will fix — so it is reported on the
  // stage's detail rather than thrown.
  const rescore = opportunityStage.status === "completed" ? await rescoreStage(db, site.projectId, site.id) : null;

  stages.push({
    stage: "opportunities",
    status:
      opportunityStage.status === "completed"
        ? "completed"
        : opportunityStage.status === "skipped"
          ? "skipped"
          : "failed",
    runId: opportunityStage.runId,
    detail: [opportunityStage.detail, rescore]
      .filter(Boolean)
      .join("; "),
  });

  return finish(satisfiesGate(stages[2].status) ? null : "opportunities");
}
