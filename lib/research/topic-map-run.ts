import type { PrismaClient } from "@prisma/client";

import { knowledgeFieldList, knowledgeFieldText } from "@/lib/projects/business-knowledge-facts";
import { readBrandscriptStory, trustedStorySegments } from "@/lib/brandscript/story";
import { demandCandidateSince, researchCandidateQueries } from "@/lib/research/demand-candidates";
import { bundleKey, matchesBundleDomain } from "@/lib/research/schedule";
import { matchesMapScope } from "@/lib/research/map-staleness";
import { lockActiveSite, type SiteOwner } from "@/lib/projects/site-ownership";
import {
  buildQueryLandingPages,
  evaluateJobMapRefreshGate,
  loadJobMap,
  proposeJobMap,
  saveJobMap,
  type JobMap,
  type JobMapInput,
  type JobMapIssue,
  type JobMapRefreshGate,
} from "@/lib/research/job-map";
import { settleStoryMapJobs, type StoryMapSettlement } from "@/lib/research/story-map-settle";
import { loadStoryPageTraffic, storyPageVerdictIssues } from "@/lib/research/story-pages";
import {
  buildTopicMap,
  loadTopicMapData,
  storeTopicMap,
  synthesizeTopicMap,
  topicMapChecksum,
  topicMapKey,
  type TopicMap,
  type TopicMapData,
} from "@/lib/research/topic-map";
import { projectTopicTaxonomy, saveTopicTaxonomy, type TopicTaxonomy } from "@/lib/research/topic-taxonomy";
import { recordTaxonomyApproval } from "@/lib/research/taxonomy-review";
import { providerCountry } from "@/lib/site/context";
import { formatPlanCollision, refreshPlanForSite } from "@/lib/plan/refresh";
import { cleanQuery } from "@/lib/funnel/query-hygiene";

/**
 * One semantic pass over a site's demand: the job map decides the jobs and their
 * topic fields, the taxonomy is its projection, and the map is built from both.
 *
 * The CLI (`scripts/research-topic-map.ts`) and the worker's site cycle call
 * this same function, so an automatic map and a hand-run one cannot diverge.
 * The library does not write files or print: the CLI renders the artefacts, the
 * scheduler records the run.
 *
 * `approval` records who accepted the taxonomy. `auto:<source>` means the model
 * approved it and a person has not reviewed it yet; the stored review marker
 * keeps that visible until someone acknowledges it.
 */

export type RunTopicMapInput = {
  siteId: string;
  expectedSite?: SiteOwner;
  month?: string;
  mode: "dry-run" | "execute";
  /** Stored with the run. `auto:` prefixes are treated as not human-reviewed. */
  approval?: string | null;
  /** Run the one synthesis review of the finished map. */
  ai?: boolean;
  /** Rebuild a map that already completed for this month. */
  refresh?: boolean;
  /** Propose a new job map even when one is stored. */
  refreshJobMap?: boolean;
  now?: Date;
};

export type RunTopicMapResult = {
  status: "planned" | "completed" | "existing";
  month: string;
  site: { id: string; domain: string; projectId: string };
  /** Absent when an existing run was reused. */
  jobMap: JobMap | null;
  taxonomy: TopicTaxonomy | null;
  map: TopicMap | null;
  runId: string | null;
  report: unknown;
  stored: { created: number; updated: number; superseded: number; memberships: number } | null;
  approvalReference: string | null;
  /** Non-fatal facts the operator should see (rejected rows, unassigned queries). */
  warnings: string[];
  /** The save gate's verdict for a refresh; null when an existing run was reused. */
  jobMapRefresh: JobMapRefreshGate | null;
};

type TopicMapRunDb = PrismaClient;

export class TopicMapRunError extends Error {
  constructor(message: string, readonly exitCode = 4) {
    super(message);
    this.name = "TopicMapRunError";
  }
}

function normalizeQuery(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function monthOf(value: string | undefined, now: Date): string {
  const month = value?.trim() || now.toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new TopicMapRunError("month must be YYYY-MM", 2);
  return month;
}

export type JobMapProposalContext = {
  input: JobMapInput;
  rawData: TopicMapData;
  formQueries: string[];
};

/**
 * The exact job-map input a monthly refresh sends: measured demand plus
 * research forms, the latest crawl's indexable pages and the trusted story.
 */
export async function buildJobMapProposalContext(
  db: TopicMapRunDb,
  site: { id: string; domain: string; projectId: string },
  month: string,
  now: Date,
  previous: JobMap | null,
  options: { noSearchConsole?: boolean } = {}
): Promise<JobMapProposalContext> {
  const rawData = await loadTopicMapData(db, site.id, month, null, site);
  // A new site has no measured query and still knows what buyers ask: the research
  // findings already named it. They enter the job map as unmeasured hypotheses
  // (zero impressions, no volume), so the first taxonomy is not blocked on a
  // bundle that has not run yet. The bundle then measures what the taxonomy claims.
  const researchForms = await researchCandidateQueries(db, {
    projectId: site.projectId,
    siteId: site.id,
    since: demandCandidateSince(now),
    taxonomy: null,
    limit: Infinity,
  });
  const formQueries = [...researchForms.candidates, ...researchForms.unclaimed];
  // `--no-search-console` simulates a new site: measured GSC queries are dropped
  // from the job-map input, so jobs come from the research forms only.
  const measuredQueries = options.noSearchConsole ? [] : rawData.queries;
  const cleanedMeasured = measuredQueries.flatMap((row) => {
    const query = cleanQuery(row.query);
    return query ? [{ ...row, query }] : [];
  });
  const seenQuery = new Set(cleanedMeasured.map((row) => normalizeQuery(row.query)));
  const demandQueries = cleanedMeasured.map((query) => ({
    query: query.query,
    impressions: query.impressions,
    volume: query.volume,
  }));
  for (const form of formQueries) {
    const key = normalizeQuery(form);
    if (seenQuery.has(key)) continue;
    seenQuery.add(key);
    demandQueries.push({ query: form, impressions: 0, volume: null });
  }
  const story = await readBrandscriptStory(db, site.projectId);
  const storySegments = trustedStorySegments(story);
  const pages = (rawData.indexablePages ?? rawData.pages.map((page) => ({
    url: page.url,
    path: page.path,
    title: page.title,
    h1: page.h1,
    wordCount: page.wordCount,
  }))).map((page) => ({
    url: page.url,
    path: page.path,
    title: page.title,
    h1: page.h1,
    wordCount: page.wordCount,
    ...(page.description ? { description: page.description } : {}),
  }));
  const queryLandingPages = options.noSearchConsole
    ? undefined
    : buildQueryLandingPages(
        (rawData.pageQueries ?? []).map((row) => ({
          query: row.query,
          page: row.url,
          impressions: row.impressions,
        })),
        pages
      );
  const input: JobMapInput = {
    domain: site.domain,
    language: rawData.context.language,
    country: providerCountry(rawData.context),
    market: rawData.context.market,
    audienceMarket: rawData.context.audienceMarket,
    audienceCountry: rawData.context.audienceCountry,
    audienceCountries: rawData.context.audienceCountries,
    audienceLanguages: rawData.context.audienceLanguages,
    business: {
      name: knowledgeFieldText(rawData.fields, "businessName"),
      services: knowledgeFieldList(rawData.fields, "services"),
      location: knowledgeFieldText(rawData.fields, "location"),
      serviceArea: knowledgeFieldList(rawData.fields, "serviceArea"),
      audience: rawData.context.audience ?? knowledgeFieldText(rawData.fields, "audienceMotivations"),
      audienceMotivations: knowledgeFieldList(rawData.fields, "audienceMotivations"),
      differentiators: knowledgeFieldList(rawData.fields, "differentiators"),
      concerns: knowledgeFieldList(rawData.fields, "concerns"),
    },
    offers: rawData.marketScope.offers,
    pages,
    ...(queryLandingPages && Object.keys(queryLandingPages).length > 0 ? { queryLandingPages } : {}),
    story: storySegments ? { segments: storySegments } : null,
    queries: demandQueries,
    // Simulating a new site means there is no stored job map to revise.
    previous: options.noSearchConsole ? null : previous,
  };
  return { input, rawData, formQueries };
}

/** Collect the save gate's verdict from a proposal and its settlement. */
export function jobMapRefreshGate(input: {
  proposal: JobMapInput;
  proposed: Awaited<ReturnType<typeof proposeJobMap>>;
  settlement: StoryMapSettlement | null;
}): JobMapRefreshGate {
  const jobMap = input.settlement?.jobMap ?? input.proposed.jobMap;
  const callErrors: JobMapIssue[] = [];
  if (!input.proposed.jobMap) {
    callErrors.push({ title: "job map call", reason: input.proposed.error ?? "no usable job map" });
  } else if (input.proposed.error) {
    callErrors.push({ title: "verdict call", reason: input.proposed.error });
  }
  const first = input.settlement?.pageJobsProposal;
  if (first?.error) callErrors.push({ title: "page-job call", reason: first.error });
  const revision = input.settlement?.noJobRevision;
  if (revision?.error) callErrors.push({ title: "no_job revision call", reason: revision.error });
  if (revision?.rejudgeError) callErrors.push({ title: "no_job re-judge call", reason: revision.rejudgeError });
  if (revision?.verdictRefresh.error) {
    callErrors.push({ title: "verdict refresh call", reason: revision.verdictRefresh.error });
  }
  return evaluateJobMapRefreshGate({
    jobMap,
    proposal: input.proposal,
    callErrors,
    retirements: [
      ...(input.proposed.retirements ?? []),
      ...(input.settlement?.noJobRevision?.retirements ?? []),
    ],
  });
}

export async function runTopicMap(db: TopicMapRunDb, input: RunTopicMapInput): Promise<RunTopicMapResult> {
  const now = input.now ?? new Date();
  const month = monthOf(input.month, now);
  const site = await db.site.findUnique({
    where: { id: input.siteId, project: { is: { retiredAt: null } } },
    select: {
      id: true,
      domain: true,
      projectId: true,
      retiredAt: true,
      siteProfile: { select: { projectId: true } },
    },
  });
  if (!site) throw new TopicMapRunError(`site ${input.siteId} not found`, 2);
  if (site.retiredAt) throw new TopicMapRunError(`site ${site.domain} is retired`, 2);
  if (!site.projectId) throw new TopicMapRunError(`site ${site.domain} is not attached to a project`, 2);
  if (input.expectedSite && (input.expectedSite.projectId !== site.projectId || input.expectedSite.domain !== site.domain)) {
    throw new TopicMapRunError("topic map site changed before mapping", 2);
  }
  if (site.siteProfile?.projectId && site.siteProfile.projectId !== site.projectId) {
    throw new TopicMapRunError("site profile belongs to another project", 2);
  }

  const siteRef = { id: site.id, domain: site.domain, projectId: site.projectId };
  const scope = { siteId: site.id, projectId: site.projectId, domain: site.domain, month };
  const key = topicMapKey(site.id, month);
  const existing = await db.researchRun.findFirst({ where: { siteId: site.id, idempotencyKey: key } });
  if (existing && existing.projectId !== site.projectId) {
    throw new TopicMapRunError("topic map belongs to another project");
  }
  if (existing && existing.status === "COMPLETED" && !input.refresh) {
    if (!matchesMapScope((existing.report as { map?: TopicMap } | null)?.map, scope)) {
      throw new TopicMapRunError("stored topic map does not match the active site", 2);
    }
    return {
      status: "existing", month, site: siteRef, jobMap: null, taxonomy: null, map: null,
      runId: existing.id, report: existing.report ?? null, stored: null,
      approvalReference: (existing.brief as { approvalReference?: string } | null)?.approvalReference ?? null,
      warnings: [], jobMapRefresh: null,
    };
  }

  const warnings: string[] = [];
  let jobMap: JobMap | null = await loadJobMap(db, site.id);
  const previousJobMap = jobMap;
  const proposalContext = await buildJobMapProposalContext(db, siteRef, month, now, jobMap);
  const rawData: TopicMapData = proposalContext.rawData;
  const formQueries = proposalContext.formQueries;
  const priorInputs = (existing?.report as { map?: TopicMap } | null)?.map?.inputs;
  const newMeasurements = rawData.bundle && (
    priorInputs?.bundleRunId !== rawData.bundle.runId ||
    priorInputs?.bundleCompletedAt !== rawData.bundle.completedAt?.toISOString()
  );
  let jobMapRefresh: JobMapRefreshGate | null = null;
  if (!jobMap || input.refreshJobMap || newMeasurements) {
    const proposed = await proposeJobMap(proposalContext.input);
    const settlement = proposed.jobMap
      ? await settleStoryMapJobs({
          proposalInput: proposalContext.input,
          jobMap: proposed.jobMap,
          pages: proposalContext.rawData.indexablePages ?? proposalContext.input.pages,
          previousPageJobs: previousJobMap?.pageJobs ?? [],
          previousJobs: previousJobMap?.jobs ?? [],
          loadTraffic: () => loadStoryPageTraffic(db, site.id),
          now,
        })
      : null;
    for (const retired of proposed.retiredJobs ?? []) {
      warnings.push(`stored format job ${retired.slug} retired; queries released for re-judging: ${retired.queries.join(", ") || "(none)"}`);
    }
    for (const retirement of [
      ...(proposed.retirements ?? []),
      ...(settlement?.noJobRevision?.retirements ?? []),
    ]) {
      warnings.push(
        `job ${retirement.slug} retired into ${retirement.successor}; queries moved: ${retirement.queries.join(", ") || "(none)"}; verdicts moved: ${retirement.verdicts.join(", ") || "(none)"}`
      );
    }
    for (const row of proposed.rejected) warnings.push(`job map row skipped: ${row.title} — ${row.reason}`);
    for (const row of proposed.jobIssues ?? []) warnings.push(`job contract issue: ${row.title} — ${row.reason}`);
    if (proposed.jobIssuesBefore?.length) {
      warnings.push(`job map first pass had ${proposed.jobIssuesBefore.length} contract issue(s); one re-proposal was run`);
    }
    if (proposed.unassigned.length > 0) {
      warnings.push(`job map left ${proposed.unassigned.length} tranche queries unassigned: ${proposed.unassigned.slice(0, 10).join(", ")}`);
    }
    if (settlement) {
      for (const row of settlement.jobIssues ?? []) warnings.push(`job contract issue: ${row.title} — ${row.reason}`);
      const pageJobsProposal = settlement.pageJobsProposal;
      if (pageJobsProposal.error) warnings.push(`page-job call failed: ${pageJobsProposal.error}`);
      for (const row of pageJobsProposal.issues) warnings.push(`page-job issue: ${row.title} — ${row.reason}`);
      if (pageJobsProposal.pageJobsCall.reproposed) {
        const reason = pageJobsProposal.pageJobsCall.reproposalReason;
        warnings.push(
          `page-job first pass was incomplete; one re-proposal ran` +
          (reason
            ? ` (missing pages ${reason.missingPages.length}, unexpected ${reason.unexpectedPages}, duplicates ${reason.duplicatePages}, invalid ${reason.invalidVerdicts})`
            : "")
        );
      }
      if (pageJobsProposal.pageJobsCall.deferred > 0) {
        warnings.push(`page-job tranche deferred ${pageJobsProposal.pageJobsCall.deferred} indexable page(s) to a later cycle`);
      }
      const noJobRevision = settlement.noJobRevision;
      if (noJobRevision) {
        if (noJobRevision.error) warnings.push(`job-map revision for no_job pages failed: ${noJobRevision.error}`);
        for (const row of noJobRevision.issues) warnings.push(`job-map revision issue: ${row.title} — ${row.reason}`);
        if (noJobRevision.rejudgeError) warnings.push(`page-job re-judge for no_job pages failed: ${noJobRevision.rejudgeError}`);
        for (const row of noJobRevision.rejudgeIssues) warnings.push(`page-job re-judge issue: ${row.title} — ${row.reason}`);
        if (noJobRevision.verdictRefresh.error) warnings.push(`verdict refresh for re-judged pages failed: ${noJobRevision.verdictRefresh.error}`);
        for (const row of noJobRevision.verdictRefresh.rejected) warnings.push(`verdict refresh issue: ${row.title} — ${row.reason}`);
      }
    }
    const gate = jobMapRefreshGate({ proposal: proposalContext.input, proposed, settlement });
    jobMapRefresh = gate;
    if (gate.status === "refused") {
      const detail = gate.issues.map((row) => `${row.title} — ${row.reason}`).join("; ");
      warnings.push(`job map refresh refused (${gate.issues.length} issues): ${detail}`);
      if (previousJobMap && !rawData.bundle) {
        // Keep the stored map and still build this month's taxonomy and topic
        // map from it, so the completed run stops the cycle re-proposing.
        jobMap = previousJobMap;
      } else {
        throw new TopicMapRunError(`job map refresh refused for ${site.domain}: ${detail || "no usable job map"}`);
      }
    } else {
      const finalMap = settlement?.jobMap ?? proposed.jobMap;
      if (!finalMap) {
        throw new TopicMapRunError(`could not propose a job map for ${site.domain}: no usable job map`);
      }
      jobMap = finalMap;
    }
  }
  if (!jobMap) {
    throw new TopicMapRunError(`could not propose a job map for ${site.domain}: no usable job map`);
  }
  for (const issue of storyPageVerdictIssues({
    jobMap,
    pages: rawData.indexablePages ?? [],
  })) {
    warnings.push(`story page issue: ${issue.title} — ${issue.reason}`);
  }

  const taxonomy = projectTopicTaxonomy(jobMap);
  const data = await loadTopicMapData(db, site.id, month, taxonomy, siteRef);
  if (rawData.bundle?.runId !== data.bundle?.runId ||
      rawData.bundle?.completedAt?.getTime() !== data.bundle?.completedAt?.getTime()) {
    throw new TopicMapRunError("bundle changed while judging demand; retry against the current revision");
  }
  const map = buildTopicMap(data, taxonomy.topics, undefined, jobMap);
  if (!matchesMapScope(map, scope)) throw new TopicMapRunError("site changed while mapping demand");

  if (input.mode === "dry-run") {
    return {
      status: "planned", month, site: siteRef, jobMap, taxonomy, map, runId: existing?.id ?? null,
      report: null, stored: null, approvalReference: input.approval ?? null, warnings, jobMapRefresh,
    };
  }

  if (input.ai) {
    map.ai = await synthesizeTopicMap(map, map.business);
    if (!map.ai.available) warnings.push(`AI review unavailable: ${map.ai.error ?? "unknown error"}`);
  }

  const automatic = input.approval?.startsWith("auto:") || input.approval?.startsWith("scheduled:site-cycle:");
  const reportBase = {
    version: 1,
    // How the job map was seeded, so "the taxonomy came from research" is visible
    // in the run rather than inferred from the topics.
    demandInput: { measuredQueries: rawData.queries.length, researchForms: formQueries.length },
    map,
    checksum: topicMapChecksum(map),
    approvalReference: input.approval ?? null,
    ai: map.ai,
    note: map.ai.available
      ? "One context-synthesis review was run. The provider does not report token usage to this client, so no AI cost is recorded against the DataForSEO budget."
      : "No AI review was run; the deterministic map is stored as-is.",
  };
  const runData = {
    siteId: site.id,
    projectId: site.projectId,
    kind: "SEO" as const,
    trigger: (automatic ? "SCHEDULED" : "MANUAL") as "SCHEDULED" | "MANUAL",
    status: "COMPLETED" as const,
    title: `Topic map — ${month}`,
    brief: {
      month,
      taxonomy: "stored-v1",
      ai: Boolean(input.ai),
      approvalReference: input.approval ?? null,
      demandInput: { measuredQueries: rawData.queries.length, researchForms: formQueries.length },
    } as never,
    topics: map.clusters.map((cluster) => cluster.name) as never,
    recencyDays: 31,
    promptVersion: "topic-map-v1",
    idempotencyKey: key,
    requestedBy: automatic ? "site-cycle" : "research-topic-map-cli",
    startedAt: now,
    completedAt: now,
    sourceCount: map.counts.news,
    findingCount: 0,
    actionCount: 0,
    costMicros: 0,
  };
  // All model calls finish before taking locks. Share the bundle's first-claim
  // lock for an absent receipt and lock an existing receipt against resume.
  const { runId, stored, report } = await db.$transaction(async (tx) => {
    const receiptKey = bundleKey(site.id, month);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${receiptKey}))`;
    const receipts = await tx.$queryRaw<Array<{
      id: string; completedAt: Date | null; status: string; projectId: string | null; report: unknown; brief: unknown;
    }>>`
      SELECT id, "completedAt", status, "projectId", report, brief FROM "ResearchRun"
      WHERE "siteId" = ${site.id} AND "idempotencyKey" = ${receiptKey} FOR UPDATE`;
    const receipt = receipts[0];
    if (receipts.length > 1 || (receipt && (
      receipt.projectId !== siteRef.projectId || !matchesBundleDomain(receipt, siteRef.domain) || !receipt.completedAt ||
      (receipt.status !== "COMPLETED" && receipt.status !== "PARTIAL")
    )) || rawData.bundle?.runId !== receipt?.id ||
        rawData.bundle?.completedAt?.getTime() !== receipt?.completedAt?.getTime()) {
      throw new TopicMapRunError("bundle changed while judging demand; retry against the current revision");
    }
    if (!await lockActiveSite(tx, site.id, siteRef)) throw new TopicMapRunError("site changed or retired while mapping demand");
    const profiles = await tx.$queryRaw<Array<{ id: string; projectId: string | null }>>`
      SELECT id, "projectId" FROM "SiteProfile" WHERE "siteId" = ${site.id} FOR UPDATE`;
    if (profiles[0]?.projectId && profiles[0].projectId !== siteRef.projectId) {
      throw new TopicMapRunError("site profile ownership changed while mapping demand");
    }
    const current = await loadJobMap(tx, site.id);
    if (current?.generatedAt !== previousJobMap?.generatedAt) {
      throw new TopicMapRunError("job map changed while judging demand; retry against the current map");
    }
    if (jobMapRefresh?.status === "saved") await saveJobMap(tx, site.id, jobMap);
    await saveTopicTaxonomy(tx, site.id, taxonomy);
    const stored = await storeTopicMap(tx, map);
    const report = { ...reportBase, stored };
    const data = { ...runData, report: report as never };
    const run = existing
      ? await tx.researchRun.update({
          where: { id: existing.id, siteId: site.id, projectId: siteRef.projectId, updatedAt: existing.updatedAt },
          data, select: { id: true },
        })
      : await tx.researchRun.create({ data, select: { id: true } });
    await recordTaxonomyApproval(tx, site.id, {
      approvedBy: input.approval ?? "cli", runId: run.id, month, generatedAt: taxonomy.generatedAt, now,
    });
    return { runId: run.id, stored, report };
  }, { timeout: 120_000 });

  // The job map is the plan's input: keep its hole items current after a
  // successful execute-mode refresh. A plan failure never fails the map run.
  try {
    const plan = await db.$transaction(async (tx) => {
      if (!await lockActiveSite(tx, site.id, siteRef)) throw new TopicMapRunError("site changed or retired before plan refresh");
      return refreshPlanForSite(tx, site.id, { now, expectedSite: siteRef });
    }, { timeout: 120_000 });
    for (const collision of plan.collisions) {
      warnings.push(`plan collision ${formatPlanCollision(collision)}`);
    }
  } catch (error) {
    warnings.push(`plan refresh failed: ${error instanceof Error ? error.message : "unknown error"}`);
  }

  return {
    status: "completed", month, site: siteRef, jobMap, taxonomy, map, runId,
    report, stored, approvalReference: input.approval ?? null, warnings, jobMapRefresh,
  };
}
