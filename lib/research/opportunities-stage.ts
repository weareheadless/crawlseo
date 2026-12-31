import type { Prisma, PrismaClient } from "@prisma/client";

import {
  critiqueProposals,
  dedupeProposals,
  renderProposalBoard,
  storeProposals,
  validateProposal,
  type Proposal,
} from "@/lib/research/opportunity-generation";
import { opportunityOrder } from "@/lib/funnel/opportunity-order";
import { activeSiteEvidence } from "@/lib/funnel/evidence";
import { draftProposals, proposalIdentity } from "@/lib/research/opportunity-drafting";
import { topicMapKey, type TopicMap } from "@/lib/research/topic-map";
import { consumesBundle, usableTopicMap } from "@/lib/research/map-staleness";
import type { SiteOwner } from "@/lib/projects/site-ownership";
import { bundleKey, matchesBundleDomain } from "@/lib/research/schedule";
import {
  buildClusterEvidenceCatalogue,
  selectClusterEvidence,
} from "@/lib/research/opportunity-evidence";

/**
 * The opportunity-drafting stage, as a function rather than a script.
 *
 * Lifted out of `scripts/research-opportunities.ts` so the pipeline and the CLI
 * run one implementation. The only behaviour that changed in the move is that
 * the markdown report is written through an injected writer, so a queued run
 * with no working directory stores the same report in the `ResearchRun` and
 * writes no file.
 */

export type OpportunitiesStageDb = PrismaClient;

export type OpportunitiesStageInput = {
  siteId: string;
  month: string;
  mode: "dry-run" | "execute";
  expectedMap?: MapRevision;
  expectedSite?: SiteOwner;
  /** Only an explicit decision to work with this incomplete receipt can allow drafting. */
  allowPartial?: boolean;
  /** Required for execute, exactly as the CLI requires it. */
  approval?: string | null;
  ai?: boolean;
  refresh?: boolean;
  reports?: { write: (name: string, body: string) => Promise<void> | void } | null;
  onNote?: (message: string) => void;
};

type MapRevision = {
  runId: string;
  generatedAt: string;
  bundleRunId: string;
  bundleCompletedAt: string;
};

export type OpportunitiesStageResult = {
  status: "completed" | "skipped" | "failed";
  runId: string | null;
  detail: string;
  /** Present so the CLI can print the board without re-reading the run. */
  proposals: Proposal[];
};

/**
 * Fold a query the way the evidence selector does: case, accents and whitespace.
 * Those are facts in every language; a plural or a word order is not.
 */
function foldQuery(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function emptyList(value: unknown) {
  return Array.isArray(value) && value.length === 0;
}

function hasIdentity(value: unknown): value is Pick<Proposal, "dedupKey" | "title"> {
  const row = value as Partial<Proposal> | null;
  return typeof row?.dedupKey === "string" && !!row.dedupKey.trim() &&
    typeof row.title === "string" && !!row.title.trim();
}

// JSON from an older or interrupted run is not a typed proposal. Check both
// the containers used by consumers and the normal proposal contract.
function reusableProposal(value: unknown, domain: string): value is Proposal {
  if (!hasIdentity(value)) return false;
  const row = value as Proposal;
  return row.lane !== "timely" && typeof row.summary === "string" &&
    typeof row.action === "string" && typeof row.expectedOutcome === "string" &&
    (row.confidenceReason == null || typeof row.confidenceReason === "string") &&
    typeof row.target?.newAsset === "boolean" && (row.target.url === null || typeof row.target.url === "string") &&
    Array.isArray(row.sources) && row.sources.every((source) => typeof source?.url === "string") &&
    Array.isArray(row.evidenceRefs) && row.evidenceRefs.every((id) => typeof id === "string" && !!id.trim()) &&
    !validateProposal(row, { domain, evidenceIds: new Set(row.evidenceRefs) });
}

export async function runOpportunitiesStage(
  db: OpportunitiesStageDb,
  input: OpportunitiesStageInput
): Promise<OpportunitiesStageResult> {
  const note = input.onNote ?? (() => {});
  const startedAt = new Date();
  const { month } = input;
  const site = await db.site.findUnique({
    where: { id: input.siteId, ...input.expectedSite, project: { is: { retiredAt: null } } },
    select: { id: true, domain: true, projectId: true, retiredAt: true },
  });
  if (!site) return { status: "failed", runId: null, detail: `site ${input.siteId} not found`, proposals: [] };
  if (site.retiredAt) return { status: "failed", runId: null, detail: `site ${site.domain} is retired`, proposals: [] };
  if (!site.projectId) {
    return { status: "failed", runId: null, detail: `site ${site.domain} is not attached to a project`, proposals: [] };
  }

  // The stage drafts from the stored map. A missing map is not an empty board:
  // it is nothing to draft from, and saying so is the point of the pipeline
  // gate rather than a draft over no clusters.
  const topicRun = await db.researchRun.findFirst({
    where: { siteId: site.id, projectId: site.projectId, kind: "SEO", idempotencyKey: topicMapKey(site.id, month) },
    orderBy: { createdAt: "desc" },
  });
  if (!topicRun) {
    return {
      status: "failed",
      runId: null,
      detail: `no topic map run for ${site.domain} ${month}; the map stage must complete first`,
      proposals: [],
    };
  }
  const map = (topicRun.report as { map?: TopicMap } | null)?.map;
  if (topicRun.status !== "COMPLETED") {
    return { status: "failed", runId: null, detail: `topic map run ${topicRun.id} is ${topicRun.status}; a completed map is required`, proposals: [] };
  }
  const scope = { siteId: site.id, projectId: site.projectId, domain: site.domain, month };
  if (!usableTopicMap(map, scope) || !map.inputs) {
    return { status: "failed", runId: null, detail: `topic map run ${topicRun.id} has no usable map for ${site.domain} ${month}`, proposals: [] };
  }
  const bundleRunId = map.inputs.bundleRunId;
  const bundleCompletedAt = map.inputs.bundleCompletedAt;
  if (
    typeof bundleRunId !== "string" || !bundleRunId ||
    typeof bundleCompletedAt !== "string" || !bundleCompletedAt ||
    typeof map.generatedAt !== "string" || !map.generatedAt
  ) {
    return { status: "failed", runId: null, detail: `topic map run ${topicRun.id} has an incomplete input revision`, proposals: [] };
  }
  const bundleRun = await db.researchRun.findFirst({
    where: {
      id: bundleRunId,
      siteId: site.id,
      projectId: site.projectId,
      kind: "SEO",
      idempotencyKey: bundleKey(site.id, month),
    },
    select: { id: true, status: true, completedAt: true, updatedAt: true, report: true, brief: true },
  });
  if (
    !bundleRun || !matchesBundleDomain(bundleRun, site.domain) ||
    (bundleRun.status !== "COMPLETED" && !(input.allowPartial && bundleRun.status === "PARTIAL")) ||
    !bundleRun.completedAt ||
    !consumesBundle(map, { ...scope, bundleRunId: bundleRun.id, bundleCompletedAt: bundleRun.completedAt.toISOString() })
  ) {
    return { status: "failed", runId: null, detail: `topic map run ${topicRun.id} does not match a completed bundle input revision`, proposals: [] };
  }
  const mapRevision: MapRevision = {
    runId: topicRun.id,
    generatedAt: map.generatedAt,
    bundleRunId,
    bundleCompletedAt,
  };
  if (input.expectedMap && (
    input.expectedMap.runId !== mapRevision.runId ||
    input.expectedMap.generatedAt !== mapRevision.generatedAt ||
    input.expectedMap.bundleRunId !== mapRevision.bundleRunId ||
    input.expectedMap.bundleCompletedAt !== mapRevision.bundleCompletedAt
  )) {
    return { status: "failed", runId: null, detail: `topic map revision changed before opportunity drafting`, proposals: [] };
  }

  const key = `opportunities:${site.id}:${month}`;
  const existing = await db.researchRun.findFirst({
    where: { siteId: site.id, projectId: site.projectId, kind: "SEO", idempotencyKey: key },
  });
  const existingReport = existing?.report as {
    projectId?: string;
    mapRevision?: MapRevision;
    map?: { siteId?: string; month?: string; domain?: string };
    drafting?: { errors?: unknown; undecided?: unknown; truncations?: unknown };
    dropped?: unknown;
    proposals?: unknown;
  } | null;
  const sameScope = existingReport?.projectId === site.projectId &&
    existingReport.map?.siteId === site.id && existingReport.map.domain === site.domain &&
    existingReport.map.month === month;
  if (input.mode === "execute" && existing?.status === "COMPLETED" && !input.refresh) {
    const priorRevision = existingReport?.mapRevision;
    if (
      sameScope &&
      Array.isArray(existingReport.proposals) &&
      existingReport.proposals.every((row) => reusableProposal(row, site.domain)) &&
      emptyList(existingReport.dropped) && emptyList(existingReport.drafting?.errors) &&
      emptyList(existingReport.drafting?.undecided) && emptyList(existingReport.drafting?.truncations) &&
      priorRevision?.runId === mapRevision.runId &&
      priorRevision.generatedAt === mapRevision.generatedAt &&
      priorRevision.bundleRunId === mapRevision.bundleRunId &&
      priorRevision.bundleCompletedAt === mapRevision.bundleCompletedAt
    ) {
      return {
        status: "skipped",
        runId: existing.id,
        detail: `existing opportunity run ${existing.id} matches the current topic map revision and returned without re-drafting (pass refresh to rebuild)`,
        proposals: existingReport.proposals,
      };
    }
  }

  if (input.mode === "dry-run") {
    return { status: "skipped", runId: topicRun.id, proposals: [],
      detail: `dry run: ${map.clusters.length} topics available for drafting; no model calls or writes` };
  }
  const approval = input.approval?.trim();
  if (!approval) {
    return { status: "failed", runId: null, detail: "execute requires an approval reference", proposals: [] };
  }

  // Inference may outlive ownership, a resumed receipt or a re-built map.
  // Serialize writers on the map even when no opportunity report exists yet.
  // Read the report again after acquiring that lock, never across inference.
  const checkRevision = async (tx: Prisma.TransactionClient) => {
    const current = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT m.id FROM "ResearchRun" m
      JOIN "ResearchRun" b ON b."siteId" = m."siteId" AND b."projectId" = m."projectId"
      JOIN "Site" s ON s.id = m."siteId" AND s."projectId" = m."projectId"
      JOIN "Project" p ON p.id = s."projectId"
      WHERE s.id = ${site.id} AND p.id = ${scope.projectId} AND s.domain = ${site.domain}
        AND s."retiredAt" IS NULL AND p."retiredAt" IS NULL
        AND m.id = ${topicRun.id} AND m.kind = 'SEO' AND m.status = 'COMPLETED'
        AND m."idempotencyKey" = ${topicMapKey(site.id, month)} AND m."updatedAt" = ${topicRun.updatedAt}
        AND b.id = ${bundleRun.id} AND b.kind = 'SEO' AND b.status::text = ${bundleRun.status}
        AND b."updatedAt" = ${bundleRun.updatedAt}
        AND b."idempotencyKey" = ${bundleKey(site.id, month)} AND b."completedAt" = ${bundleRun.completedAt}
      FOR UPDATE OF m FOR SHARE OF b, s, p`;
    if (current.length !== 1) throw new Error("Site, topic map or bundle changed during drafting");
    const latest = await tx.researchRun.findFirst({
      where: { siteId: site.id, projectId: scope.projectId, kind: "SEO", idempotencyKey: key },
      select: { id: true, updatedAt: true },
    });
    if (latest?.id !== existing?.id || latest?.updatedAt.getTime() !== existing?.updatedAt.getTime()) {
      throw new Error("Opportunity report changed during drafting");
    }
  };
  const [clusters, evidenceRows, knowledge, aeoRows] = await Promise.all([
    db.demandMapCluster.findMany({
      where: {
        projectId: site.projectId,
        siteId: site.id,
        slug: { in: map.clusters.map((cluster) => cluster.slug) },
        supersededAt: null,
      },
      select: { id: true, slug: true },
    }),
    db.evidenceRecord.findMany({
      where: {
        ...activeSiteEvidence(site.projectId, site.id),
        // `competitor_rank` belongs here. A cluster whose queries were sampled
        // but whose competitors are not sent cannot produce a competitive
        // proposal.
        kind: {
          in: [
            "keyword_rank",
            "keyword_metrics",
            "serp_snapshot",
            "competitor_rank",
            "keyword_universe_membership",
          ],
        },
        supersededById: null,
      },
      select: { id: true, kind: true, dimensions: true, metrics: true, observedAt: true, producer: true },
    }),
    db.evidenceRecord.findMany({
      where: { ...activeSiteEvidence(site.projectId, site.id), kind: "knowledge_fact" },
      select: { id: true, dimensions: true },
      orderBy: { id: "asc" },
    }),
    db.evidenceRecord.findMany({
      where: {
        ...activeSiteEvidence(site.projectId, site.id),
        kind: "ai_visibility_observation",
        supersededById: null,
        dimensions: { path: ["surface"], equals: "google_ai_overview" },
      },
      select: { id: true, dimensions: true, metrics: true },
    }),
  ]);

  /**
   * What the topic review already ruled out, so a paid SERP cannot quietly
   * re-propose it. The map's own `unmapped` list carries the reason.
   */
  const excludedByReview = new Map<string, string>();
  for (const entry of map.unmapped ?? []) {
    if (entry.kind !== "excluded") continue;
    excludedByReview.set(foldQuery(entry.query), entry.reason ?? "excluded by review");
  }
  const evidenceSelection = selectClusterEvidence(map.clusters, evidenceRows, excludedByReview);
  const evidenceByCluster = evidenceSelection.idsByCluster;
  const aeoEvidence = aeoRows.flatMap((row) => {
    const dimensions = row.dimensions as { question?: string } | null;
    const metrics = row.metrics as Record<string, { value?: number }> | null;
    if (!dimensions?.question) return [];
    return [{
      id: row.id,
      question: dimensions.question,
      cited: Number(metrics?.["provider:citedCount"]?.value ?? 0),
      competitorCited: Number(metrics?.["provider:competitorCitedCount"]?.value ?? 0),
    }];
  });
  const technical = await db.opportunity.findMany({
    where: {
      projectId: site.projectId,
      siteId: site.id,
      type: { in: ["O7_technical_defect", "O8_structured_data_gap"] },
      status: { in: ["detected", "accepted", "in_progress"] },
    },
    select: { id: true, type: true, title: true, summary: true, scoreValue: true },
    orderBy: opportunityOrder(),
  });

  // Technical evidence comes from the crawl itself, not from detector rows.
  // Crawl evidence is appended per crawl, so the pack is scoped to the latest
  // crawl: otherwise a fixed defect from a previous crawl keeps being proposed
  // after the recrawl stopped finding it.
  const latestCrawl = await db.crawl.findFirst({
    where: { siteId: site.id, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { id: true },
  });
  const crawlRows = latestCrawl
    ? await db.evidenceRecord.findMany({
        where: {
          ...activeSiteEvidence(site.projectId, site.id),
          kind: "onpage_crawl",
          supersededById: null,
          dimensions: { path: ["crawlId"], equals: latestCrawl.id },
        },
        select: { id: true, kind: true, dimensions: true, observedAt: true },
        orderBy: { observedAt: "desc" },
      })
    : [];
  // Group by defect: "duplicate description on 59 pages" is one delivery, and
  // the model cannot see that from 12 individual rows.
  const byIssue = new Map<string, { id: string; kind: string; issue: string; url: string; pages: number }>();
  for (const row of crawlRows) {
    const dimensions = row.dimensions as { url?: string; issueType?: string } | null;
    if (!dimensions?.issueType || !dimensions.url) continue;
    const seen = byIssue.get(dimensions.issueType);
    if (seen) {
      seen.pages += 1;
      continue;
    }
    byIssue.set(dimensions.issueType, {
      id: row.id,
      kind: row.kind,
      issue: dimensions.issueType,
      url: dimensions.url,
      pages: 1,
    });
  }
  const technicalEvidence = [...byIssue.values()]
    .sort((a, b) => b.pages - a.pages)
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      issue: entry.issue,
      query: null,
      position: null,
      impressions: null,
      volume: null,
      url: entry.url,
      pages: entry.pages,
    }));

  // Every indexable path the site already has. The drafting call uses it to
  // tell "create this page" from "this page already exists, update it".
  const auditPages = latestCrawl
    ? await db.auditPage.findMany({
        where: { crawlId: latestCrawl.id, statusCode: 200 },
        select: { url: true },
      })
    : [];
  const existingPaths = [...new Set(auditPages.flatMap((page) => {
    try {
      return [new URL(page.url).pathname.replace(/\/+$/, "") || "/"];
    } catch {
      return [];
    }
  }))];

  const evidenceCatalogue = buildClusterEvidenceCatalogue(map.clusters, evidenceRows, evidenceByCluster);
  const draft = await draftProposals({
    map,
    marketScope: map.marketScope,
    evidenceByCluster: evidenceCatalogue,
    // Queries no topic could claim still reach the model, with who holds them.
    unfiledCompetitors: evidenceSelection.unfiled,
    aeoQuestions: aeoEvidence.map((row) => ({
      id: row.id,
      question: row.question,
      cited: row.cited,
      competitors: row.competitorCited,
    })),
    // Timely news is drafted by the weekly sweep. Monthly drafting uses the
    // topic catalogue and latest crawl and does not consume news sources.
    news: [],
    knowledgeEvidenceIds: knowledge.map((row) => row.id),
    existingPaths,
    knowledgeFacts: knowledge.map((row) => {
      const dimensions = row.dimensions as { field?: string; value?: string } | null;
      const field = dimensions?.field ?? "business fact";
      const value = dimensions?.value ?? "";
      return {
        id: row.id,
        kind: "knowledge_fact",
        query: null,
        position: null,
        impressions: null,
        volume: null,
        url: null,
        text: value ? `${field}: ${value}` : field,
      };
    }),
    technicalEvidence,
    now: new Date(),
  });
  // Identity is the asset the proposal touches, so a re-worded proposal
  // updates its row instead of adding a second one.
  const proposals = dedupeProposals(
    draft.proposals.map((proposal) => ({ ...proposal, dedupKey: proposalIdentity(proposal) }))
  );

  let critique: {
    available: boolean;
    model: string | null;
    summary: string | null;
    error: string | null;
    decisions: Map<string, { verdict: "keep" | "revise" | "drop"; reason: string }>;
  } = {
    available: false,
    model: draft.model,
    summary: null,
    error: draft.errors.length > 0 ? draft.errors.join("; ") : null,
    decisions: new Map(),
  };
  if (input.ai && proposals.length > 0) {
    critique = await critiqueProposals(proposals, map);
    if (!critique.available) note(`critique unavailable: ${critique.error ?? "unknown error"}`);
  }

  // The model's proposals are stored as drafted. Code does not merge, group or
  // re-target them; the critique is advice carried on the row, not a second
  // decision.
  const dropped: Array<{ title: string; reason: string }> = [...draft.rejected];
  const kept: Proposal[] = proposals.map((proposal) => {
    const decision = critique.decisions.get(proposal.dedupKey);
    // A critique drop is advice, not an automatic removal. The proposal stays
    // on the board with the drop reason so the owner can decide.
    return {
      ...proposal,
      critique: decision ? { verdict: decision.verdict, reason: decision.reason } : null,
    };
  });

  const evidenceIds = new Set([
    ...[...evidenceByCluster.values()].flat(),
    ...evidenceSelection.unfiled.flatMap((row) => row.competitors.map((entry) => entry.evidenceId)),
    ...knowledge.map((row) => row.id),
    ...technicalEvidence.map((row) => row.id),
    ...aeoEvidence.map((row) => row.id),
  ]);
  const firstPartyEvidenceIds = new Set([
    ...evidenceRows.filter((row) => row.producer === "search_console" || row.producer === "crawler")
      .map((row) => row.id),
    ...technicalEvidence.map((row) => row.id),
  ]);
  const draftingTruncations = [
    ...draft.truncations,
    ...evidenceSelection.truncations,
  ];
  const draftingComplete = draft.errors.length === 0
    && draft.rejected.length === 0
    && draftingTruncations.length === 0
    && draft.undecided.length === 0;
  const stored = await storeProposals(db, {
    projectId: site.projectId,
    siteId: site.id,
    domain: site.domain,
    map,
    topicMapRunId: topicRun.id,
    checkRevision,
    startedAt,
    proposals: kept,
    evidenceIds,
    firstPartyEvidenceIds,
    knowledgeEvidenceIds: knowledge.map((row) => row.id),
    clusters,
    // The same market-scope setting the topic map already resolved, which is where a
    // tenant's declared offer values live. One place an owner edits their offers.
    offers: map.marketScope,
  });
  dropped.push(...stored.dropped);
  const keptKeys = kept.map((proposal) => proposal.dedupKey);

  const complete = draftingComplete && dropped.length === 0;

  // Churn is the thing to watch on a re-run: the same asset keeps its row, but a
  // new asset for the same job looks like a fresh recommendation.
  const previousProposals = sameScope && Array.isArray(existingReport.proposals)
    ? existingReport.proposals.filter(hasIdentity) : [];
  const previousKeys = new Set(previousProposals.map((proposal) => proposal.dedupKey));
  const currentKeys = new Set(kept.map((proposal) => proposal.dedupKey));
  const changes = {
    updated: kept.filter((proposal) => previousKeys.has(proposal.dedupKey)).length,
    added: kept.filter((proposal) => !previousKeys.has(proposal.dedupKey)).map((proposal) => proposal.title),
    // Not re-proposed this run, not verified fixed. Closure has its own state.
    noLongerProposed: complete
      ? previousProposals.filter((proposal) => !currentKeys.has(proposal.dedupKey)).map((proposal) => proposal.title)
      : [],
  };

  const report = {
    version: 1,
    changes,
    projectId: site.projectId,
    map: { siteId: map.siteId, domain: map.domain, month: map.month },
    mapRevision,
    proposals: kept,
    dropped,
    drafting: {
      model: draft.model,
      summary: draft.summary,
      errors: draft.errors,
      truncations: draftingTruncations,
      notes: evidenceSelection.notes,
      undecided: draft.undecided,
    },
    critique: {
      available: critique.available,
      model: critique.model,
      summary: critique.summary,
      error: critique.error,
    },
    technical,
    stored,
    approvalReference: approval,
    generatedAt: new Date().toISOString(),
    counts: {
      proposals: kept.length,
      stored: stored.stored.length,
      dropped: dropped.length,
      byLane: kept.reduce<Record<string, number>>((acc, proposal) => {
        acc[proposal.lane] = (acc[proposal.lane] ?? 0) + 1;
        return acc;
      }, {}),
    },
  };

  const runData = {
    siteId: site.id,
    projectId: site.projectId,
    kind: "SEO" as const,
    trigger: "MANUAL" as const,
    status: complete ? "COMPLETED" as const : draft.errors.length && !kept.length ? "FAILED" as const : "PARTIAL" as const,
    title: `Opportunity proposals — ${month}`,
    brief: { month, topicMapRunId: topicRun.id, approvalReference: approval, ai: Boolean(input.ai) } as never,
    topics: kept.map((proposal) => proposal.title),
    recencyDays: 31,
    promptVersion: "opportunities-v1",
    idempotencyKey: key,
    requestedBy: "research-pipeline",
    startedAt,
    completedAt: new Date(),
    report: report as never,
    sourceCount: 0,
    findingCount: 0,
    actionCount: 0,
    costMicros: 0,
  };
  const runId = await db.$transaction(async (tx) => {
    await checkRevision(tx);
    const run = existing
      ? await tx.researchRun.update({
          where: { id: existing.id, siteId: site.id, projectId: scope.projectId,
            kind: "SEO", idempotencyKey: key, updatedAt: existing.updatedAt },
          data: runData, select: { id: true },
        })
      : await tx.researchRun.create({ data: runData, select: { id: true } });
    // Absence from a partial pass says nothing about pending work. Newer edits
    // and human decisions also survive a complete refresh.
    if (complete) {
      await tx.opportunity.updateMany({
        where: {
          projectId: scope.projectId, siteId: site.id, detectedBy: "phase3:topic-map",
          status: "detected", updatedAt: { lt: startedAt },
          ...(keptKeys.length ? { dedupKey: { notIn: keptKeys } } : {}),
        },
        data: { status: "parked", parkReason: "superseded by refreshed proposal" },
      });
    }
    return run.id;
  });

  if (input.reports) {
    await input.reports.write(
      `${site.domain}-opportunities-${month}.md`,
      renderProposalBoard({
        map,
        proposals: kept,
        dropped,
        critique: report.critique,
        drafting: report.drafting,
        changes: report.changes,
        reproposedClosed: stored.reproposedClosed,
        technical,
        generatedAt: report.generatedAt,
      })
    );
  }

  if (!complete) {
    return {
      status: "failed", runId,
      detail: `incomplete opportunity draft: ${draft.errors.length} errors, ${draftingTruncations.length} truncations, ${draft.undecided.length} undecided, ${dropped.length} dropped`,
      proposals: kept,
    };
  }
  return {
    status: "completed",
    runId,
    detail: `${kept.length} proposals, ${stored.stored.length} stored, ${dropped.length} dropped`,
    proposals: kept,
  };
}
