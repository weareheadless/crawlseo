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
import { runMonthlyReview } from "@/lib/reports/monthly-review-analyst";
import type {
  MonthlyReview,
  MonthlyReviewRunResult,
  OpenCard,
  ValidationIssue,
} from "@/lib/reports/monthly-review-analyst";
import { buildMonthlyReviewPack, type MonthlyReviewPack } from "@/lib/reports/monthly-site-review-pack";
import { saveMonthlyReview, type PlacementResult } from "@/lib/reports/monthly-review-store";
import { buildSiteBrief, type SiteBrief } from "@/lib/site/brief";

export type MonthlyReviewSiteRef = {
  id: string;
  domain: string;
  projectId: string;
};

export type MonthlyReviewInputs = {
  site: MonthlyReviewSiteRef;
  brief: SiteBrief;
  pack: MonthlyReviewPack;
  openCards: OpenCard[];
};

export type MonthlySiteReviewOutcome = MonthlyReviewInputs & {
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
}): Promise<MonthlyReviewInputs> {
  const client = input.db ?? defaultDb;
  const site = (await client.site.findUnique({
    where: { id: input.siteId },
    select: { id: true, domain: true, projectId: true },
  })) as MonthlyReviewSiteRef | null;
  if (!site) throw new Error(`site not found: ${input.siteId}`);
  if (!site.projectId) throw new Error(`site ${site.domain} has no project`);

  const brief = await buildSiteBrief(client as never, site.id);
  const pack = await buildMonthlyReviewPack({
    projectId: site.projectId,
    siteId: site.id,
    cutoff: input.cutoff,
  });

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
    },
  })) as Array<{
    id: string;
    title: string;
    summary: string;
    type: string;
    dimension: string;
    status: string;
    scoreValue: number | null;
    detectedBy: string;
    firstDetectedAt: Date;
  }>;

  const openCards: OpenCard[] = cardRows.map((card) => ({
    id: card.id,
    title: card.title,
    summary: card.summary,
    type: card.type,
    dimension: card.dimension,
    status: card.status,
    scoreValue: card.scoreValue,
    detectedBy: card.detectedBy,
    firstDetectedAt: card.firstDetectedAt.toISOString().slice(0, 10),
  }));

  return { site, brief, pack, openCards };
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
    promptChars:
      JSON.stringify(inputs.pack).length +
      JSON.stringify(inputs.brief).length +
      JSON.stringify(inputs.openCards).length,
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
      pack: inputs.pack,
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
    chain,
    run,
    stored,
    elapsedMs: Date.now() - started,
  };
}

export type { MonthlyReview };
