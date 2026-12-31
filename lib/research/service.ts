import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { ResearchActionStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { enqueueJob } from "@/lib/jobs/queue";
import { JobKind } from "@prisma/client";
import type {
  CreateResearchActionInput,
  CreateResearchRunInput,
  IngestResearchFindingInput,
  ResearchSourceInput,
  UpdateResearchActionInput,
} from "@/lib/research/types";
import { emitConnectorEvent } from "@/lib/connectors/events";
import { isExternallyManaged, isSupersededByExternalAuthority, resolveSiteAuthority } from "@/lib/research/execution-authority";
import { normalizeResearchSourceUrl, researchSourceId, synthesisSourceSelect } from "@/lib/research/evidence";
import { observationWithinRecencyWindow } from "@/lib/research/quality";
import { researchCadenceWindow, researchTaskBudgetWhere } from "@/lib/research/schedule";
import { requireActiveBundle, type BundleAuthority } from "@/lib/research/bundle-authority";
import { lockResearchDispatch, type ResearchDispatch } from "@/lib/research/dispatch-authority";
import { lockActiveSite } from "@/lib/projects/site-ownership";
import { normalizeQuery } from "@/lib/funnel/cluster-resolver";

export class ResearchServiceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ResearchServiceError";
  }
}

function json(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

export function researchActionDedupeKey(input: {
  source: string;
  kind: string;
  targetUrl?: string | null;
  primaryQuery?: string | null;
  title: string;
}): string {
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/https?:\/\/[^\s]+/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  const target = input.targetUrl ? (() => { try { const url = new URL(input.targetUrl); url.hash = ""; url.search = ""; return `${url.origin.toLowerCase()}${url.pathname.replace(/\/$/, "")}`; } catch { return normalize(input.targetUrl!); } })() : "";
  const issue = normalize(input.primaryQuery ?? "") || normalize(input.title);
  return createHash("sha256")
    .update([
      input.kind,
      target,
      issue,
    ].join(":"))
    .digest("hex")
    .slice(0, 40);
}

function nearDuplicateTitle(left: string, right: string): boolean {
  const stop = new Set([
    "a", "an", "and", "article", "at", "build", "content", "create", "for", "from", "guide", "guidance",
    "how", "improve", "in", "information", "into", "make", "of", "on", "or", "page", "section", "the", "to",
    "update", "website", "with", "write",
  ]);
  const tokens = (value: string) => new Set(value.normalize("NFKC").toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)?.filter((word) => word.length > 2 && !stop.has(word)) ?? []);
  const a = tokens(left), b = tokens(right);
  if (!a.size || !b.size) return false;
  const intersection = [...a].filter((word) => b.has(word)).length;
  // A shared specific subject on the same target and Action kind is a useful
  // paraphrase signal even when the title verbs and framing differ. Requiring
  // overlap against the shorter informative title avoids merging unrelated
  // work merely because both mention a broad topic.
  return intersection >= 1 && intersection / Math.min(a.size, b.size) >= 0.5;
}

const ACTION_TRANSITIONS: Record<string, string[]> = {
  PROPOSED: ["APPROVED", "DISMISSED", "FULFILLED", "FAILED"],
  APPROVED: ["DRAFTING", "DELIVERY_APPROVED", "DISMISSED", "FULFILLED", "FAILED"],
  DRAFTING: ["DRAFT_READY", "FULFILLED", "FAILED"],
  DRAFT_READY: ["DELIVERY_APPROVED", "DRAFTING", "DISMISSED", "FULFILLED", "FAILED"],
  DELIVERY_APPROVED: ["DELIVERING", "FULFILLED", "FAILED"],
  DELIVERING: ["DELIVERED", "FULFILLED", "FAILED"],
  DELIVERED: ["VERIFIED", "FULFILLED", "FAILED"],
  DISMISSED: [],
  VERIFIED: [],
  FULFILLED: [],
  FAILED: [],
};

export function canTransitionActionStatus(from: string, to: string): boolean {
  if (from === to) return true;
  return (ACTION_TRANSITIONS[from] ?? []).includes(to);
}

export { researchMonthBounds } from "@/lib/research/schedule";

export async function createResearchRun(
  siteId: string,
  input: CreateResearchRunInput,
  userId: string,
  scheduleKey?: string,
  expectedSite?: { projectId: string; domain: string },
) {
  const site = await db.site.findUnique({
    where: { id: siteId, retiredAt: null, project: { retiredAt: null } },
    select: { id: true, projectId: true, domain: true },
  });
  if (!site || !site.projectId || (expectedSite &&
    (site.projectId !== expectedSite.projectId || site.domain !== expectedSite.domain))) {
    throw new ResearchServiceError("Active site ownership changed; refresh and retry", 409);
  }
  const projectId = site.projectId;
  const isScheduled = input.trigger === "SCHEDULED";
  if (isScheduled && !scheduleKey) {
    throw new ResearchServiceError("Scheduled research requires a schedule key", 400);
  }
  if (!isScheduled && scheduleKey != null) {
    throw new ResearchServiceError("Only scheduled research may claim a schedule key", 400);
  }

  const brief = {
    topics: input.topics,
    audience: input.audience ?? null,
    market: input.market ?? null,
    language: input.language,
    questions: input.questions,
    providers: input.providers,
    recency_days: input.recencyDays,
  };

  let run: Awaited<ReturnType<typeof db.researchRun.create>>;
  try {
    run = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${site.projectId} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "Site" WHERE "id" = ${siteId} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "ResearchPolicy" WHERE "siteId" = ${siteId} FOR UPDATE`;
      const lockedSite = await tx.site.findUnique({
        where: { id: siteId, retiredAt: null, project: { retiredAt: null } },
        select: { id: true, projectId: true, domain: true },
      });
      if (!lockedSite || lockedSite.projectId !== site.projectId || lockedSite.domain !== site.domain ||
        (expectedSite && (lockedSite.projectId !== expectedSite.projectId || lockedSite.domain !== expectedSite.domain))) {
        throw new ResearchServiceError("Active site ownership changed; refresh and retry", 409);
      }
      const [policy, project] = await Promise.all([
        tx.researchPolicy.findUnique({ where: { siteId }, select: {
          monthlyBudget: true, revision: true, enabled: true, providers: true, recencyDays: true, cadence: true,
        } }),
        tx.project.findUnique({ where: { id: projectId, retiredAt: null }, select: { researchBudgetTimeZone: true } }),
      ]);
      if (!project) throw new ResearchServiceError("Active project not found", 409);
      if (policy?.enabled === false) throw new ResearchServiceError("Research is disabled by the current site policy", 409);
      const now = new Date();
      const timeZone = project.researchBudgetTimeZone ?? "UTC";
      if (isScheduled) {
        const cadence = policy?.cadence;
        if (!policy?.enabled || (cadence !== "daily" && cadence !== "weekly" && cadence !== "monthly")) {
          throw new ResearchServiceError("Scheduled research requires an enabled policy with a supported cadence", 409);
        }
        if (input.kind !== "MARKET" || scheduleKey !== researchCadenceWindow(cadence, now, timeZone).key) {
          throw new ResearchServiceError("Scheduled market research must match the current project-local cadence window", 400);
        }
      }
      // `providers` is the default set for a run that does not name one, not a
      // whitelist. Using it as a gate meant a tenant whose policy predates the
      // competitor provider could never receive competitor evidence: the analysis
      // was silently narrower for them than for everyone else, with no way to see
      // it. Every tenant gets the full analysis; only `enabled` switches it off.
      const effectiveRecencyDays = Math.min(input.recencyDays, Math.max(1, policy?.recencyDays ?? input.recencyDays));
      const budget = Math.max(0, policy?.monthlyBudget ?? 9);
      if (scheduleKey) {
        const existing = await tx.researchRun.findUnique({ where: { siteId_scheduleKey: { siteId, scheduleKey } } });
        if (existing) {
          if (existing.siteId !== siteId || existing.projectId !== site.projectId ||
            existing.kind !== input.kind || existing.trigger !== input.trigger ||
            existing.policyRevision !== (policy?.revision ?? 0)) {
            throw new ResearchServiceError("Scheduled research key belongs to a different run revision or scope", 409);
          }
          return existing;
        }
      }
      const used = await tx.researchRun.count({
        where: researchTaskBudgetWhere(siteId, projectId, now, timeZone),
      });
      if (used >= budget) throw new ResearchServiceError("Monthly research task budget is exhausted", 429);
      return tx.researchRun.create({
        data: {
          createdAt: now,
          siteId,
          projectId: site.projectId,
          ...(scheduleKey ? { scheduleKey } : {}),
          kind: input.kind,
          trigger: input.trigger,
          title: input.title,
          brief: json({ ...brief, recency_days: effectiveRecencyDays }),
          topics: json(input.topics),
          recencyDays: effectiveRecencyDays,
          policyRevision: policy?.revision ?? 0,
          providerSet: json(input.providers),
          requestedBy: userId,
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof ResearchServiceError) throw error;
    if ((error as { code?: string }).code === "P2034") throw new ResearchServiceError("Research budget changed concurrently; refresh and retry", 409);
    throw error;
  }

  try {
    if (run.status === "QUEUED") {
      await enqueueJob({
        projectId: site.projectId,
        siteId,
        kind: JobKind.RESEARCH_RUN,
        payload: { researchRunId: run.id },
        idempotencyKey: `research-run:${run.id}`,
        maxAttempts: 3,
      });
    }
  } catch {
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Project" WHERE "id" = ${site.projectId} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "Site" WHERE "id" = ${siteId} FOR UPDATE`;
      const currentSite = await tx.site.findUnique({
        where: { id: siteId, projectId: site.projectId, retiredAt: null, project: { retiredAt: null } },
        select: { id: true, domain: true },
      });
      if (!currentSite || currentSite.domain !== site.domain ||
        (expectedSite && currentSite.domain !== expectedSite.domain)) return;
      await tx.researchRun.updateMany({
        where: { id: run.id, projectId: site.projectId, siteId, status: "QUEUED" },
        data: { status: "FAILED", errorCode: "RESEARCH_JOB_ENQUEUE_FAILED", completedAt: new Date() },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    throw new ResearchServiceError("Failed to queue research run", 500);
  }

  return run;
}

export async function listResearchRuns(siteId: string, limit = 20) {
  return db.researchRun.findMany({
    where: { siteId },
    orderBy: { createdAt: "desc" },
    take: Math.max(1, Math.min(limit, 100)),
    include: { _count: { select: { sources: true, findings: true, actions: true } } },
  });
}

export async function getResearchRun(runId: string, siteId?: string) {
  const run = await db.researchRun.findFirst({
    where: { id: runId, ...(siteId ? { siteId } : {}) },
    include: {
      site: { select: { id: true, domain: true } },
      sources: { orderBy: { retrievedAt: "desc" }, take: 200 },
      findings: { orderBy: { createdAt: "asc" }, take: 200 },
      actions: {
        orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
        take: 200,
        include: { finding: { select: { evidenceSourceIds: true } } },
      },
    },
  });
  if (!run) throw new ResearchServiceError("Research run not found", 404);
  return run;
}

export async function ingestResearchFinding(
  runId: string,
  input: IngestResearchFindingInput,
) {
  const run = await db.researchRun.findUnique({
    where: { id: runId },
    select: { id: true, siteId: true },
  });
  if (!run) throw new ResearchServiceError("Research run not found", 404);

  return db.$transaction(async (tx) => {
    const sourceIds: string[] = [];
    let createdSources = 0;

    for (const source of input.sources) {
      if (source.contentHash) {
        const existing = await tx.researchSource.findFirst({
          where: { runId, contentHash: source.contentHash },
          select: { id: true },
        });
        if (existing) {
          sourceIds.push(existing.id);
          continue;
        }
      }
      const created = await tx.researchSource.create({
        data: {
          runId,
          provider: source.provider,
          url: source.url,
          title: source.title,
          author: source.author,
          community: source.community,
          publishedAt: source.publishedAt ? new Date(source.publishedAt) : undefined,
          excerpt: source.excerpt,
          contentHash: source.contentHash,
          language: source.language,
          metadata: source.metadata ? json(source.metadata) : undefined,
        },
        select: { id: true },
      });
      sourceIds.push(created.id);
      createdSources += 1;
    }

    const finding = await tx.researchFinding.create({
      data: {
        runId,
        type: input.type,
        theme: input.theme,
        primaryQuery: input.primaryQuery ?? null,
        demandQueries: input.demandQueries ?? [],
        summary: input.summary,
        confidence: input.confidence,
        sentiment: input.sentiment,
        urgency: input.urgency,
        evidenceSourceIds: json(sourceIds),
        suggestedActionKind: input.suggestedActionKind,
      },
    });

    await tx.researchRun.update({
      where: { id: runId },
      data: {
        sourceCount: { increment: createdSources },
        findingCount: { increment: 1 },
      },
    });

    return finding;
  });
}

export async function saveResearchSources(
  runId: string,
  sources: ResearchSourceInput[],
  authority?: BundleAuthority | ResearchDispatch,
  collectionReport?: Prisma.InputJsonObject,
) {
  return db.$transaction(async (tx) => {
    const bundle = authority && "attemptToken" in authority ? authority : undefined;
    if (bundle) {
      if (bundle.runId !== runId || !await lockActiveSite(tx, bundle.siteId, bundle)) {
        throw new ResearchServiceError("Bundle source owner changed", 409);
      }
      // Hold the attempt through both the shared identity and run-local writes.
      await tx.$queryRaw`SELECT id FROM "ResearchRun" WHERE id = ${runId} FOR UPDATE`;
      await requireActiveBundle(tx, bundle);
    } else if (authority) {
      await lockResearchDispatch(tx, runId, authority);
    }
    const run = await tx.researchRun.findUnique({
      where: { id: runId },
      select: { id: true, projectId: true, promptVersion: true, dispatchAttempt: true },
    });
    if (!run) throw new ResearchServiceError("Research run not found", 404);
    if (!bundle && run.promptVersion === "monthly-bundle-v1") {
      throw new ResearchServiceError("Bundle source writes require an active attempt", 409);
    }
    if (!authority && run.dispatchAttempt != null) {
      throw new ResearchServiceError("Research source writes require the current dispatch", 409);
    }
    const saved: Prisma.ResearchSourceGetPayload<{ select: typeof synthesisSourceSelect }>[] = [];
    let created = 0;

    for (const source of sources) {
      const normalizedUrl = normalizeResearchSourceUrl(source.url);
      const identity = run.projectId && normalizedUrl
        ? await tx.researchSourceIdentity.upsert({
            where: { projectId_provider_normalizedUrl: { projectId: run.projectId, provider: source.provider, normalizedUrl } },
            create: { projectId: run.projectId, provider: source.provider, sourceId: researchSourceId(source), normalizedUrl, currentHash: source.contentHash ?? null,
              queryKeys: typeof source.metadata?.query === "string" ? [source.metadata.query.trim().toLowerCase()] : [] },
            update: { sourceId: researchSourceId(source) },
          })
        : null;
      if (identity && source.metadata) {
        const keys = Array.isArray(identity.queryKeys) ? identity.queryKeys.filter((item): item is string => typeof item === "string") : [];
        const incoming = [
          ...(typeof source.metadata.query === "string" ? [source.metadata.query] : []),
          ...(Array.isArray(source.metadata.query_keys) ? source.metadata.query_keys.filter((item): item is string => typeof item === "string") : []),
        ].map((query) => query.trim().toLowerCase()).filter(Boolean);
        const merged = [...new Set([...keys, ...incoming])];
        if (merged.length !== keys.length) await tx.researchSourceIdentity.update({ where: { id: identity.id }, data: { queryKeys: merged } });
      }
      // A source already seen in an earlier run is reused, not re-fetched, but it
      // still gets a row for THIS run. Returning the earlier run's row left a new
      // run with sourceCount 0 while its report cited "source 4" — the findings
      // were real and unauditable. Dedupe lives in the identity, not in the run.
      const existing = await tx.researchSource.findFirst({
        where: source.contentHash ? { runId, contentHash: source.contentHash } : { runId, url: source.url },
        select: synthesisSourceSelect,
      });
      if (existing) {
        saved.push(existing);
        continue;
      }
      const row = await tx.researchSource.create({
        data: {
          runId,
          provider: source.provider,
          url: source.url,
          title: source.title,
          author: source.author,
          community: source.community,
          publishedAt: source.publishedAt ? new Date(source.publishedAt) : undefined,
          retrievedAt: typeof source.metadata?.retrieved_at === "string" ? new Date(source.metadata.retrieved_at) : undefined,
          excerpt: source.excerpt,
          contentHash: source.contentHash,
          language: source.language,
          metadata: source.metadata ? json(source.metadata) : undefined,
          identityId: identity?.id,
        },
        select: synthesisSourceSelect,
      });
      saved.push(row);
      created += 1;
      if (identity) await tx.researchSourceIdentity.update({ where: { id: identity.id }, data: { currentHash: source.contentHash ?? null } });
    }

    // A replacement worker needs the original coverage and failures as well as
    // the source rows. Only an ordinary dispatch owns this interim report.
    const checkpoint = authority && !bundle && collectionReport;
    if (created > 0 || checkpoint) {
      await tx.researchRun.update({
        where: { id: runId },
        data: {
          sourceCount: { increment: created },
          ...(checkpoint && { report: checkpoint }),
        },
      });
    }
    return saved;
  });
}

export async function reusableResearchSources(input: {
  projectId: string; siteId: string; provider: string; queries: string[]; recencyDays: number; excludedDomains: string[];
}) {
  const now = Date.now();
  const recencyDays = Math.max(1, Math.min(Math.floor(input.recencyDays), 730));
  const sources = await db.researchSource.findMany({
    // An identity merges sightings project-wide. Neither its current hash nor
    // its union of query keys says what this particular site observed.
    where: {
      run: { projectId: input.projectId, siteId: input.siteId },
      provider: input.provider, contentHash: { not: null },
      retrievedAt: { gte: new Date(now - recencyDays * 86_400_000) },
    },
    orderBy: [{ retrievedAt: "desc" }, { id: "asc" }],
    select: { provider: true, url: true, title: true, publishedAt: true, excerpt: true, contentHash: true, language: true, metadata: true, retrievedAt: true },
  });
  const requested = new Set(input.queries.map(normalizeQuery));
  const seen = new Set<string>();
  return sources.flatMap((source) => {
    const contentHash = source.contentHash;
    const normalizedUrl = normalizeResearchSourceUrl(source.url);
    if (!normalizedUrl || !contentHash || !observationWithinRecencyWindow(source.retrievedAt, recencyDays, now)) return [];
    const host = new URL(normalizedUrl).hostname;
    const excluded = input.excludedDomains.some((domain) => host === domain.toLowerCase() || host.endsWith(`.${domain.toLowerCase()}`));
    if (excluded) return [];
    const metadata = source.metadata && typeof source.metadata === "object" && !Array.isArray(source.metadata) ? source.metadata as Record<string, unknown> : {};
    const keys = [metadata.query, ...(Array.isArray(metadata.query_keys) ? metadata.query_keys : [])]
      .filter((key): key is string => typeof key === "string").map(normalizeQuery);
    return [...new Set(keys)].flatMap((query) => {
      if (!requested.has(query)) return [];
      const key = JSON.stringify([normalizedUrl, query]);
      if (seen.has(key)) return [];
      seen.add(key); // Latest eligible observation per URL and query within this site.
      return [{
        provider: source.provider, url: source.url, title: source.title ?? "", publishedAt: source.publishedAt?.toISOString(),
        excerpt: source.excerpt ?? "", contentHash, language: source.language ?? undefined,
        metadata: { ...metadata, query, retrieved_at: source.retrievedAt.toISOString(), reused: true },
      }];
    });
  });
}

function researchDispatchKey(siteId: string, query: string) {
  return createHash("sha256").update(JSON.stringify([siteId, normalizeQuery(query)])).digest("hex");
}

/** Same-site contenders wait for the first run to persist reusable observations. */
export async function claimResearchDispatch(projectId: string, siteId: string, provider: string, query: string): Promise<string | null> {
  const owner = randomUUID();
  const requestKey = researchDispatchKey(siteId, query);
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + 60_000);
  const inserted = await db.researchDispatchClaim.createMany({
    data: [{ projectId, provider, requestKey, owner, leaseExpiresAt }], skipDuplicates: true,
  });
  if (inserted.count === 1) return owner;
  const reclaimed = await db.researchDispatchClaim.updateMany({
    where: { projectId, provider, requestKey, leaseExpiresAt: { lte: now } },
    data: { owner, leaseExpiresAt },
  });
  return reclaimed.count === 1 ? owner : null;
}

export async function releaseResearchDispatch(projectId: string, siteId: string, provider: string, query: string, owner: string): Promise<void> {
  const requestKey = researchDispatchKey(siteId, query);
  await db.researchDispatchClaim.updateMany({ where: { projectId, provider, requestKey, owner }, data: { leaseExpiresAt: new Date(0) } });
}

export async function createResearchFinding(
  runId: string,
  input: {
    type: IngestResearchFindingInput["type"];
    theme: string;
    /** The plan question and lens the finding answers, when the run has a plan. */
    questionId?: string;
    lens?: string;
    implication?: string;
    /** Owner-facing sentences for the research feed, written by the model. */
    brief?: string | null;
    primaryQuery?: string;
    demandQueries?: string[];
    summary: string;
    confidence: number;
    sentiment?: string;
    urgency?: string;
    suggestedActionKind?: string;
    verification?: { status: string; reason: string } | null;
  },
  sourceIds: string[],
  dispatch?: ResearchDispatch,
  transaction?: Prisma.TransactionClient,
) {
  if (sourceIds.length === 0) {
    throw new ResearchServiceError("A research finding requires at least one source", 400);
  }

  const write = async (tx: Prisma.TransactionClient) => {
    if (dispatch) await lockResearchDispatch(tx, runId, dispatch);
    const existing = await tx.researchFinding.findFirst({
      where: { runId, type: input.type, theme: input.theme },
    });
    if (existing) {
      // A retry can fill absent forms or plan fields without replacing an existing decision.
      const fill: Prisma.ResearchFindingUpdateInput = {};
      if (existing.demandQueries.length === 0 && input.demandQueries?.length) {
        fill.demandQueries = input.demandQueries;
      }
      if (!existing.questionId && input.questionId) fill.questionId = input.questionId;
      if (!existing.lens && input.lens) fill.lens = input.lens;
      if (!existing.implication && input.implication) fill.implication = input.implication;
      if (!existing.brief && input.brief) fill.brief = input.brief;
      if (Object.keys(fill).length > 0) {
        return tx.researchFinding.update({ where: { id: existing.id }, data: fill });
      }
      return existing;
    }
    const finding = await tx.researchFinding.create({
      data: {
        runId,
        type: input.type,
        theme: input.theme,
        lens: input.lens ?? null,
        questionId: input.questionId ?? null,
        implication: input.implication ?? null,
        brief: input.brief ?? null,
        primaryQuery: input.primaryQuery ?? null,
        demandQueries: input.demandQueries ?? [],
        summary: input.summary,
        confidence: input.confidence,
        sentiment: input.sentiment,
        urgency: input.urgency,
        evidenceSourceIds: json(sourceIds),
        suggestedActionKind: input.suggestedActionKind,
        verification: input.verification ? json(input.verification) : undefined,
      },
    });
    await tx.researchRun.update({
      where: { id: runId },
      data: { findingCount: { increment: 1 } },
    });
    return finding;
  };
  return transaction ? write(transaction) : db.$transaction(write);
}

function mergeActionEvidence(
  existing: Prisma.JsonValue | null,
  incoming: unknown,
): Prisma.InputJsonValue {
  const base = existing && typeof existing === "object" && !Array.isArray(existing)
    ? existing as Record<string, unknown>
    : {};
  const added = incoming && typeof incoming === "object" && !Array.isArray(incoming)
    ? incoming as Record<string, unknown>
    : {};
  const merge = (left: unknown, right: unknown): unknown => {
    if (Array.isArray(left) || Array.isArray(right)) {
      const values = [...(Array.isArray(left) ? left : []), ...(Array.isArray(right) ? right : [])];
      const seen = new Set<string>();
      return values.filter((value) => {
        const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
        const identity = record && [record.id, record.source_id, record.url, record.key].find((part) => typeof part === "string" && part)
          ? String([record.id, record.source_id, record.url, record.key].find((part) => typeof part === "string" && part))
          : JSON.stringify(value);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      });
    }
    if (left && right && typeof left === "object" && typeof right === "object") {
      const result: Record<string, unknown> = { ...(left as Record<string, unknown>) };
      for (const [key, value] of Object.entries(right as Record<string, unknown>)) {
        result[key] = key in result ? merge(result[key], value) : value;
      }
      return result;
    }
    return right ?? left;
  };
  const result = merge(base, added) as Record<string, unknown>;
  const runIds = [
    ...(Array.isArray(base.research_run_ids) ? base.research_run_ids : []),
    base.research_run_id,
    ...(Array.isArray(added.research_run_ids) ? added.research_run_ids : []),
    added.research_run_id,
  ].filter((value): value is string => typeof value === "string" && Boolean(value.trim()));
  if (runIds.length) result.research_run_ids = [...new Set(runIds)];
  return json(result);
}

export async function createResearchAction(
  siteId: string,
  input: CreateResearchActionInput,
  userId: string,
  dispatch?: ResearchDispatch,
) {
  if (dispatch && (dispatch.siteId !== siteId || dispatch.runId !== input.runId)) {
    throw new ResearchServiceError("Research dispatch does not own this action", 409);
  }
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: { id: true, projectId: true },
  });
  if (!site) throw new ResearchServiceError("Site not found", 404);
  if (await isSupersededByExternalAuthority(siteId)) {
    throw new ResearchServiceError(
      "This site is superseded by a weareheadless-managed site for the same domain; owner work belongs there",
      409,
    );
  }

  if (input.runId) {
    const run = await db.researchRun.findFirst({
      where: { id: input.runId, siteId },
      select: { id: true },
    });
    if (!run) throw new ResearchServiceError("Research run not found for this site", 404);
  }

  const finding = input.findingId
    ? await db.researchFinding.findFirst({
        where: {
          id: input.findingId,
          ...(input.runId ? { runId: input.runId } : {}),
        },
        select: {
          id: true,
          theme: true,
          type: true,
          summary: true,
          confidence: true,
          lens: true,
          questionId: true,
          implication: true,
          evidenceSourceIds: true,
          runId: true,
        },
      })
    : null;
  if (input.findingId && !finding) {
    throw new ResearchServiceError("Research finding not found", 404);
  }
  if (finding && input.runId && finding.runId !== input.runId) {
    throw new ResearchServiceError("Finding does not belong to this research run", 400);
  }

  const stableIssue = finding?.theme || input.primaryQuery || input.title;
  const dedupeKey = input.dedupeKey ?? researchActionDedupeKey({
    ...input, primaryQuery: stableIssue, title: stableIssue,
  });
  const existing = await db.researchAction.findUnique({
    where: { siteId_dedupeKey: { siteId, dedupeKey } },
  });
  const terminalStatuses = new Set(["DISMISSED", "VERIFIED", "FULFILLED", "FAILED"]);
  if (existing && terminalStatuses.has(existing.status)) return { action: existing, created: false };

  // Merge the same open work item across sources (market research, keyword
  // research, GSC, crawl) instead of creating parallel queues.
  const openConflicts = await db.researchAction.findMany({
    where: {
      siteId,
      status: { notIn: ["DISMISSED", "VERIFIED", "FULFILLED", "FAILED"] },
      kind: input.kind,
      targetUrl: input.targetUrl ?? null,
    },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  const normalizedQuery = input.primaryQuery?.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const normalizedTarget = (value: string | null | undefined) => {
    if (!value) return "";
    try { const url = new URL(value); url.search = ""; url.hash = ""; return url.toString().replace(/\/$/, "").toLowerCase(); }
    catch { return value.trim().toLowerCase(); }
  };
  const openConflict = (existing && !terminalStatuses.has(existing.status) ? existing : null) ?? openConflicts.find((candidate) => {
    if (normalizedTarget(candidate.targetUrl) !== normalizedTarget(input.targetUrl)) return false;
    if (normalizedQuery && candidate.primaryQuery?.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim() === normalizedQuery) return true;
    return nearDuplicateTitle(candidate.title, input.title);
  });
  if (openConflict) {
    const merged = await db.$transaction(async (tx) => {
      if (dispatch) await lockResearchDispatch(tx, dispatch.runId, dispatch);
      const current = await tx.researchAction.findUnique({ where: { id: openConflict.id } });
      if (!current) throw new ResearchServiceError("The matching Action disappeared during deduplication", 409);
      if (current.revision !== openConflict.revision) {
        throw new ResearchServiceError("The matching Action changed during deduplication; refresh before retrying", 409);
      }
      const execution = await tx.connectorExecutionState.findUnique({
        where: { actionId_actionRevision: { actionId: current.id, actionRevision: current.revision } },
        select: { status: true, ownerDecision: true },
      });
      // Keep a candidate immutable while the owner is reviewing or after an
      // exact decision. New evidence stays on its finding and can be
      // reassessed after this execution is terminal.
      if (current.preparationStatus === "ELIGIBLE" || current.preparationStatus === "QUEUED"
          || current.preparationStatus === "READY" || execution?.ownerDecision
          || execution?.status === "preparation_ready") {
        return { action: current, created: false, merged: false, protected: true };
      }
      const mergedEvidence = mergeActionEvidence(current.evidence, input.evidence);
      const evidenceChanged = JSON.stringify(current.evidence ?? {}) !== JSON.stringify(mergedEvidence);
      const priorityChanged = input.priority !== current.priority;
      const titleChanged = current.title !== input.title;
      const recommendationChanged = current.recommendation !== input.recommendation;
      const queryChanged = (current.primaryQuery ?? null) !== (input.primaryQuery ?? null);
      const linkRun = Boolean(input.runId && !current.runId);
      const linkFinding = Boolean(input.findingId && !current.findingId);
      if (!evidenceChanged && !priorityChanged && !titleChanged && !recommendationChanged
          && !queryChanged && !linkRun && !linkFinding) {
        return { action: current, created: false, merged: false, protected: true };
      }
      const updated = await tx.researchAction.update({
        where: { id: current.id },
        data: {
          revision: { increment: 1 },
          preparationStatus: "NONE",
          preparationRequestId: null,
          localPreparationUntil: null,
          status: "PROPOSED",
          title: input.title,
          primaryQuery: input.primaryQuery,
          recommendation: input.recommendation,
          priority: input.priority,
          evidence: mergedEvidence,
          ...(linkRun ? { runId: input.runId } : {}),
          ...(linkFinding ? { findingId: input.findingId } : {}),
        },
      });
      if (site.projectId) await recordResearchActionEvent(tx, updated, site.projectId, "action.updated");
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return "protected" in merged
      ? { action: merged.action, created: false, merged: false }
      : { action: merged, created: false, merged: true };
  }

  const rawEvidence = input.evidence ?? (finding
    ? {
        finding_id: finding.id,
        theme: finding.theme,
        summary: finding.summary,
        lens: finding.lens,
        question_id: finding.questionId,
        implication: finding.implication,
        confidence: finding.confidence,
        source_ids: finding.evidenceSourceIds,
      }
    : undefined);
  const evidence = rawEvidence || finding ? {
    ...(rawEvidence && typeof rawEvidence === "object" && !Array.isArray(rawEvidence)
      ? rawEvidence as Record<string, unknown> : {}),
    ...(finding ? { finding_refs: [{ id: finding.id, run_id: finding.runId, type: finding.type,
      theme: finding.theme, summary: finding.summary, lens: finding.lens,
      question_id: finding.questionId, implication: finding.implication,
      confidence: finding.confidence, source_ids: finding.evidenceSourceIds }] } : {}),
  } : undefined;

  const action = await db.$transaction(async (tx) => {
    if (dispatch) await lockResearchDispatch(tx, dispatch.runId, dispatch);
    const created = await tx.researchAction.create({ data: {
      siteId,
      projectId: site.projectId,
      runId: input.runId ?? finding?.runId ?? null,
      findingId: finding?.id ?? null,
      source: input.source,
      kind: input.kind,
      format: input.format,
      title: input.title,
      primaryQuery: input.primaryQuery,
      targetUrl: input.targetUrl,
      recommendation: input.recommendation,
      priorityRationale: input.priorityRationale,
      evidence: evidence ? json(evidence) : undefined,
      requiredCapabilities: input.requiredCapabilities ? json(input.requiredCapabilities) : undefined,
      acceptanceCriteria: input.acceptanceCriteria ? json(input.acceptanceCriteria) : undefined,
      dependencies: input.dependencies ? json(input.dependencies) : undefined,
      reassessmentConditions: input.reassessmentConditions ? json(input.reassessmentConditions) : undefined,
      priority: input.priority,
      automationMode: input.automationMode,
      dedupeKey,
      owner: userId,
    } });
    if (created.runId) await tx.researchRun.update({ where: { id: created.runId }, data: { actionCount: { increment: 1 } } });
    if (site.projectId) await recordResearchActionEvent(tx, created, site.projectId, "action.created");
    return created;
  });

  return { action, created: true };
}

export async function listResearchActions(
  siteId: string,
  options: { status?: string; limit?: number } = {},
) {
  const status = options.status?.trim().toUpperCase();
  return db.researchAction.findMany({
    where: {
      siteId,
      ...(status ? { status: status as ResearchActionStatus } : {}),
    },
    orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
    take: Math.max(1, Math.min(options.limit ?? 50, 200)),
    include: { _count: { select: { drafts: true, deliveries: true } } },
  });
}

export async function updateResearchAction(
  actionId: string,
  input: UpdateResearchActionInput,
  userId: string,
) {
  const action = await db.researchAction.findUnique({
    where: { id: actionId },
    select: { id: true, siteId: true, projectId: true, revision: true, status: true,
      site: { select: { connectorBinding: { select: { executor: true, status: true } } } } },
  });
  if (!action) throw new ResearchServiceError("Research action not found", 404);

  if (isExternallyManaged(action.site.connectorBinding)) {
    if (["APPROVED", "DELIVERY_APPROVED"].includes(input.status ?? "")) {
      throw new ResearchServiceError("The weareheadless platform owns exact owner approval for this site", 409);
    }
    throw new ResearchServiceError("This Action is managed in the weareheadless platform and cannot be changed here", 409);
  }

  if (input.status && !canTransitionActionStatus(action.status, input.status)) {
    throw new ResearchServiceError(
      `Cannot move action from ${action.status} to ${input.status}`,
      409,
    );
  }

  const updated = await db.$transaction(async (tx) => {
    const next = await tx.researchAction.update({ where: {
      id: actionId, siteId: action.siteId, projectId: action.projectId, revision: action.revision, status: action.status,
      site: { retiredAt: null, connectorBinding: { isNot: { status: "ACTIVE", executor: { not: "crawlseo-agent" } } } },
    }, data: {
      ...(input.status ? transitionFields(input.status, userId) : {}),
      ...(input.automationMode ? { automationMode: input.automationMode } : {}),
      ...(input.owner !== undefined ? { owner: input.owner } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
    } });
    if (action.projectId) await recordResearchActionEvent(tx, next, action.projectId, "action.updated");
    return next;
  });
  return updated;
}

function transitionFields(status: ResearchActionStatus, userId: string) {
  const now = new Date();
  return {
    status,
    ...(status === "APPROVED" ? { approvedBy: userId, approvedAt: now } : {}),
    ...(status === "DELIVERED" ? { deliveredAt: now } : {}),
    ...(status === "VERIFIED" ? { verifiedAt: now } : {}),
  };
}

/** The publication receipt is durable even if a newer action now owns the page. */
export async function recordVerifiedPublication(
  action: { id: string; siteId: string; projectId?: string | null; revision: number; targetUrl: string | null; status: ResearchActionStatus },
  liveUrl: string,
  userId: string,
) {
  const paths: Partial<Record<ResearchActionStatus, ResearchActionStatus[]>> = {
    PROPOSED: ["APPROVED", "DELIVERY_APPROVED", "DELIVERING", "DELIVERED", "VERIFIED"],
    APPROVED: ["DELIVERY_APPROVED", "DELIVERING", "DELIVERED", "VERIFIED"],
    DRAFTING: ["DRAFT_READY", "DELIVERY_APPROVED", "DELIVERING", "DELIVERED", "VERIFIED"],
    DRAFT_READY: ["DELIVERY_APPROVED", "DELIVERING", "DELIVERED", "VERIFIED"],
    DELIVERY_APPROVED: ["DELIVERING", "DELIVERED", "VERIFIED"],
    DELIVERING: ["DELIVERED", "VERIFIED"],
    DELIVERED: ["VERIFIED"],
    VERIFIED: [],
  };
  const path = paths[action.status];
  if (!path) return false;
  const where = {
    id: action.id, siteId: action.siteId, projectId: action.projectId, revision: action.revision, targetUrl: action.targetUrl, status: action.status,
    site: {
      retiredAt: null,
      OR: [{ connectorBinding: null }, { connectorBinding: { status: "ACTIVE", executor: "crawlseo-agent" } }],
    },
  } satisfies Prisma.ResearchActionWhereUniqueInput;
  return db.$transaction(async (tx) => {
    const current = await tx.researchAction.findUnique({
      where,
      select: {
        projectId: true,
        site: { select: { id: true, projectId: true, domain: true, connectorBinding: { select: { status: true, executor: true } } } },
      },
    });
    if (!current || current.projectId !== current.site.projectId || (await resolveSiteAuthority(current.site, tx)).managed) return false;
    if (!path.length) {
      if (liveUrl !== action.targetUrl) await tx.researchAction.update({ where, data: { targetUrl: liveUrl } });
      return true;
    }
    let previous = action.status;
    let targetUrl = action.targetUrl;
    for (const status of path) {
      if (!canTransitionActionStatus(previous, status)) throw new ResearchServiceError("Invalid publication transition", 409);
      const next = await tx.researchAction.update({
        where: { ...where, status: previous, targetUrl },
        data: { ...transitionFields(status, userId), targetUrl: liveUrl },
      });
      if (current.projectId) await recordResearchActionEvent(tx, next, current.projectId, "action.updated");
      previous = status;
      targetUrl = liveUrl;
    }
    return true;
  }, { isolationLevel: "Serializable" });
}

async function recordResearchActionEvent(
  tx: Prisma.TransactionClient,
  action: { id: string; siteId: string; revision: number; title: string; recommendation: string; status: string; priority: number },
  projectId: string,
  type: string,
) {
  await emitConnectorEvent(tx, {
    projectId,
    siteId: action.siteId,
    actionId: action.id,
    actionRevision: action.revision,
    type,
    payload: { actionId: action.id, revision: action.revision, title: action.title,
      recommendation: action.recommendation, status: action.status.toLowerCase(), priority: action.priority },
  });
}
export {
  AI_VISIBILITY_CAPABILITY_VERSION,
  AI_VISIBILITY_UNKNOWN_REASON,
  providerCapabilityMatrixSchema,
  providerCapabilitySchema,
  visibilityFromAccessSignals,
} from "./ai-visibility-capabilities";
export type { ProviderCapabilityMatrix } from "./ai-visibility-capabilities";
