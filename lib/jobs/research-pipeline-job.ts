import type { PrismaClient } from "@prisma/client";

import { runResearchPipeline, type PipelineResult } from "@/lib/research/pipeline";

export type PipelineJobDb = PrismaClient;

export type PipelineJobResult = {
  status: "completed" | "partial" | "blocked" | "failed";
  /** True when retrying this job cannot change the outcome. */
  terminal: boolean;
  result: PipelineResult;
  detail: string;
};

export async function runPipelineJob(
  db: PipelineJobDb,
  input: {
    siteId: string;
    projectId?: string;
    domain?: string;
    month?: string;
    approval?: string | null;
    /** Only the first claim of the monthly BUNDLE job may buy evidence. */
    purchaseAllowed?: boolean;
    checkScheduledPurchase?: () => Promise<boolean>;
  }
): Promise<PipelineJobResult> {
  const result = await runResearchPipeline(db, {
    siteId: input.siteId,
    projectId: input.projectId,
    domain: input.domain,
    month: input.month,
    mode: "execute",
    approval: input.approval,
    reuseOnly: input.purchaseAllowed !== true || !input.checkScheduledPurchase,
    checkScheduledPurchase: input.checkScheduledPurchase,
    opportunityProducer: "detectors",
    onNote: (message) => console.log(`[CrawlSEO worker] pipeline: ${message}`),
  });

  const summary = result.stages.map((stage) => `${stage.stage}=${stage.status}`).join(" ");
  // Downstream "blocked" rows are consequences. Keep the cause first so even
  // the short queue error field carries the provider or validation reason.
  for (const stage of result.stages) {
    if (stage.status === "skipped" || stage.status === "completed") continue;
    return {
      status: stage.status,
      terminal: stage.terminal ?? stage.status !== "failed",
      result,
      detail: `${stage.stage}: ${stage.detail}; ${summary}`,
    };
  }
  return { status: "completed", terminal: true, result, detail: summary };
}
