/**
 * Replay the page decision on a stored topic map, without writing anything.
 *
 *   npx tsx scripts/replay-page-decisions.ts --site <siteId> --month 2026-11
 *   npx tsx scripts/replay-page-decisions.ts --site <siteId> --month 2026-11 --match tulum,playa,cozumel
 *
 * The monthly board used to draft from the one page a topic had been assigned,
 * so a second page selling the same need was invisible. This prints, for the
 * selected clusters, every candidate page the map now carries, the decision the
 * model makes about which page owns the query set, and the proposals that follow
 * from it. Nothing is stored: no proposal, no task, no delivery.
 */

import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";

import { draftClusterProposals, proposalIdentity, type DraftInput } from "@/lib/research/opportunity-drafting";
import { loadJobMap } from "@/lib/research/job-map";
import { buildTopicMap, loadTopicMapData } from "@/lib/research/topic-map";
import { loadTopicTaxonomy } from "@/lib/research/topic-taxonomy";
import {
  buildClusterEvidenceCatalogue,
  buildClusterEvidenceIds,
} from "@/lib/research/opportunity-evidence";

loadEnvConfig(process.cwd());

type Args = { siteId: string; month?: string; match?: string[]; json: boolean };

function parseArgs(argv: string[]): Args {
  const args: Args = { siteId: "", json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--site") args.siteId = argv[++index] ?? "";
    else if (value === "--month") args.month = argv[++index];
    else if (value === "--match") {
      args.match = (argv[++index] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    } else if (value === "--json") args.json = true;
  }
  if (!args.siteId) throw new Error("--site <siteId> is required");
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const db = new PrismaClient();
  try {
    const site = await db.site.findUnique({
      where: { id: args.siteId },
      select: { id: true, domain: true, projectId: true },
    });
    if (!site?.projectId) throw new Error(`site ${args.siteId} is not attached to a project`);
    const month = args.month ?? new Date().toISOString().slice(0, 7);

    const jobMap = await loadJobMap(db, site.id);
    if (!jobMap) throw new Error(`no job map stored for ${site.domain}`);
    const taxonomy = await loadTopicTaxonomy(db, site.id);
    if (!taxonomy) throw new Error(`no approved taxonomy stored for ${site.domain}`);
    const raw = await loadTopicMapData(db, site.id, month, taxonomy);
    const map = buildTopicMap(raw, taxonomy.topics, new Date(), jobMap);

    const wanted = (args.match ?? []).map((value) => value.toLowerCase());
    const clusters = wanted.length === 0
      ? map.clusters
      : map.clusters.filter((cluster) => {
          const haystack = `${cluster.slug} ${cluster.name}`.toLowerCase();
          return wanted.some((value) => haystack.includes(value));
        });
    if (clusters.length === 0) throw new Error("no cluster matched");

    const [rankRows, metricRows, serpRows] = await Promise.all([
      db.evidenceRecord.findMany({
        where: { projectId: site.projectId, siteId: site.id, kind: "keyword_rank", supersededById: null },
        select: { id: true, kind: true, dimensions: true, metrics: true, observedAt: true },
      }),
      db.evidenceRecord.findMany({
        where: { projectId: site.projectId, siteId: site.id, kind: "keyword_metrics", supersededById: null },
        select: { id: true, kind: true, dimensions: true, metrics: true, observedAt: true },
      }),
      db.evidenceRecord.findMany({
        where: { projectId: site.projectId, siteId: site.id, kind: "serp_snapshot", supersededById: null },
        select: { id: true, kind: true, dimensions: true, metrics: true, observedAt: true },
      }),
    ]);
    const evidenceRows = [...rankRows, ...metricRows, ...serpRows];
    const evidenceIds = buildClusterEvidenceIds(clusters, evidenceRows);
    const catalogue = buildClusterEvidenceCatalogue(clusters, evidenceRows, evidenceIds);

    const latestCrawl = await db.crawl.findFirst({
      where: { siteId: site.id, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { id: true },
    });
    const auditPages = latestCrawl
      ? await db.auditPage.findMany({ where: { crawlId: latestCrawl.id, statusCode: 200 }, select: { url: true } })
      : [];
    const existingPaths = [...new Set(auditPages.flatMap((page) => {
      try {
        return [new URL(page.url).pathname.replace(/\/+$/, "") || "/"];
      } catch {
        return [];
      }
    }))];

    const selectedMap = { ...map, clusters };
    const input: DraftInput = {
      map: selectedMap,
      marketScope: map.marketScope,
      evidenceByCluster: catalogue,
      aeoQuestions: [],
      news: [],
      knowledgeEvidenceIds: [],
      existingPaths,
      knowledgeFacts: [],
      technicalEvidence: [],
      now: new Date(),
    };

    const result = await draftClusterProposals(input);
    const proposals = result.proposals.map((proposal) => ({ ...proposal, dedupKey: proposalIdentity(proposal) }));

    if (args.json) {
      process.stdout.write(`${JSON.stringify({
        site: site.domain,
        month,
        clusters: clusters.map((cluster) => ({
          slug: cluster.slug,
          name: cluster.name,
          candidates: cluster.candidatePages ?? [],
          dropped: cluster.candidatePagesDropped ?? 0,
        })),
        decisions: result.pageDecisions,
        undecided: result.undecided,
        rejected: result.rejected,
        errors: result.errors,
        proposals,
        summary: result.summary,
        model: result.model,
      }, null, 2)}\n`);
      return;
    }

    const lines: string[] = [];
    lines.push(`${site.domain} — ${month} — page decision replay (nothing stored)`);
    for (const cluster of clusters) {
      lines.push("");
      lines.push(`## ${cluster.name} (${cluster.slug})`);
      lines.push("");
      lines.push("| Candidate page | Owner | Type | Words | Queries | Impressions | Position | Listed because |");
      lines.push("|---|---|---|---:|---:|---:|---:|---|");
      for (const page of cluster.candidatePages ?? []) {
        lines.push(
          `| ${page.path} | ${page.isOwner ? "yes" : ""} | ${page.type} | ${page.wordCount} | ${page.queries} | ${page.impressions} | ${page.position == null ? "—" : page.position.toFixed(1)} | ${page.reason} |`
        );
      }
      if ((cluster.candidatePagesDropped ?? 0) > 0) {
        lines.push(`| _${cluster.candidatePagesDropped} more not sent_ | | | | | | | |`);
      }
    }
    lines.push("");
    lines.push("## Decisions");
    if (result.pageDecisions.length === 0) lines.push("none");
    for (const decision of result.pageDecisions) {
      lines.push("");
      lines.push(`- ${decision.topicSlug}: ${decision.owner} owns the query set`);
      for (const page of decision.pages) {
        lines.push(`  - ${page.url} — ${page.job} (${page.intent}, ${page.intervention})`);
      }
    }
    if (result.undecided.length > 0) {
      lines.push("");
      lines.push(`Undecided: ${result.undecided.join(", ")}`);
    }
    lines.push("");
    lines.push("## Proposals");
    if (proposals.length === 0) lines.push("none");
    for (const proposal of proposals) {
      lines.push("");
      lines.push(`- [${proposal.lane}/${proposal.kind}] ${proposal.title}`);
      lines.push(`  target: ${proposal.target.url ?? "new asset"}${proposal.target.section ? ` (${proposal.target.section})` : ""}`);
      lines.push(`  action: ${proposal.action}`);
      lines.push(`  confidence: ${proposal.confidence ?? "n/a"}${proposal.confidenceReason ? ` — ${proposal.confidenceReason}` : ""}`);
    }
    if (result.rejected.length > 0) {
      lines.push("");
      lines.push("## Rejected");
      for (const row of result.rejected) lines.push(`- ${row.title} — ${row.reason}`);
    }
    if (result.errors.length > 0) {
      lines.push("");
      lines.push("## Errors");
      for (const row of result.errors) lines.push(`- ${row}`);
    }
    if (result.summary) {
      lines.push("");
      lines.push(`Drafting note: ${result.summary}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
