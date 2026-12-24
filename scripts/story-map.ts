/**
 * Propose the job map for one site and report the computed story attribution.
 *
 *   npx tsx scripts/story-map.ts --site <siteId> --dry-run [--no-search-console] [--out result.json]
 *   npx tsx scripts/story-map.ts --site <siteId> [--out result.json]
 *
 * `--dry-run` runs the same job-map call as a monthly refresh, judges pages
 * against the settled jobs, computes the story attribution from the trusted
 * story, the latest crawl's indexable pages and 90 days of Search Console
 * query × page impressions, and writes only the result JSON (stdout or
 * `--out`); it does not write the database. `--no-search-console` drops
 * Search Console rows from both the job-map input and the attribution evidence
 * to simulate a new site: jobs come from the research forms only and every
 * non-utility page still gets segments from its page-job verdict.
 *
 * Without `--dry-run` it runs the monthly refresh path, saving the job map
 * (including its page-job verdicts), its projected taxonomy and topic map like
 * the scheduler; attribution is computed at plan refresh and never stored.
 */
import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";
import { writeFile } from "node:fs/promises";

import { loadJobMap, proposeJobMap, type JobMap } from "@/lib/research/job-map";
import { settleStoryMapJobs } from "@/lib/research/story-map-settle";
import {
  attributeStoryPages,
  loadStoryPageTraffic,
  storyPageVerdictIssues,
  type StoryPageAttribution,
  type StoryPageStatus,
} from "@/lib/research/story-pages";
import {
  buildJobMapProposalContext,
  jobMapRefreshGate,
  runTopicMap,
} from "@/lib/research/topic-map-run";

type Args = {
  siteId: string;
  dryRun: boolean;
  noSearchConsole: boolean;
  out: string | null;
};

function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      values.set(arg.slice(2, equals), arg.slice(equals + 1));
      continue;
    }
    const name = arg.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      flags.add(name);
      continue;
    }
    values.set(name, next);
    index += 1;
  }
  const siteId = (values.get("site") ?? "").trim();
  if (!siteId) throw new Error("--site <siteId> is required");
  return {
    siteId,
    dryRun: flags.has("dry-run"),
    noSearchConsole: flags.has("no-search-console"),
    out: values.get("out")?.trim() || null,
  };
}

const STATUS_ORDER: StoryPageStatus[] = [
  "ranking",
  "not_ranking",
  "wrong_audience",
  "unjudged",
  "off_story",
  "utility",
  "excluded",
];

function countBy(
  records: readonly StoryPageAttribution[],
  key: (row: StoryPageAttribution) => string
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const record of records) {
    const value = key(record);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return Object.fromEntries(
    [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
  );
}

function summarizeAttribution(records: readonly StoryPageAttribution[], jobMap: JobMap) {
  const byStatusCounts = countBy(records, (row) => row.status);
  const pagesByStatus: Record<string, number> = {};
  for (const status of STATUS_ORDER) pagesByStatus[status] = byStatusCounts[status] ?? 0;
  for (const [status, count] of Object.entries(byStatusCounts)) {
    if (!(status in pagesByStatus)) pagesByStatus[status] = count;
  }
  const pagesByFirstSegment = countBy(records, (row) => row.segments[0] ?? "(none)");
  const byImpressions = (left: StoryPageAttribution, right: StoryPageAttribution) =>
    right.impressions - left.impressions ||
    right.judgedImpressions - left.judgedImpressions ||
    left.path.localeCompare(right.path);
  const offStory = records.filter((row) => row.status === "off_story").sort(byImpressions);
  const wrongAudience = records.filter((row) => row.status === "wrong_audience").sort(byImpressions);
  const notRankingCounts = new Map<string, number>();
  for (const job of jobMap.jobs) notRankingCounts.set(job.slug, 0);
  for (const row of records) {
    if (row.status !== "not_ranking") continue;
    const key = row.job ?? "(none)";
    notRankingCounts.set(key, (notRankingCounts.get(key) ?? 0) + 1);
  }
  const notRankingByJob = Object.fromEntries(
    [...notRankingCounts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
  );
  return { pagesByStatus, pagesByFirstSegment, offStory, wrongAudience, notRankingByJob };
}

function formatPageList(records: readonly StoryPageAttribution[]): string[] {
  return records.map((row) =>
    `  ${row.path} — ${row.impressions} impressions (${row.judgedImpressions} judged), status ${row.status}, role ${row.role}, job ${row.job ?? "(none)"}, segments ${JSON.stringify(row.segments)}, reason ${JSON.stringify(row.reason)}`
  );
}

function compactAttribution(row: StoryPageAttribution) {
  return {
    path: row.path,
    impressions: row.impressions,
    judgedImpressions: row.judgedImpressions,
    role: row.role,
    job: row.job,
    segments: row.segments,
    status: row.status,
    reason: row.reason,
  };
}

export async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.DATABASE_URL) loadEnvConfig(process.cwd());
  const db = new PrismaClient();
  try {
    const site = await db.site.findUnique({
      where: { id: args.siteId },
      select: { id: true, domain: true, projectId: true, retiredAt: true },
    });
    if (!site) throw new Error(`site ${args.siteId} not found`);
    if (site.retiredAt) throw new Error(`site ${site.domain} is retired`);
    if (!site.projectId) throw new Error(`site ${site.domain} is not attached to a project`);
    const siteRef = { id: site.id, domain: site.domain, projectId: site.projectId };
    const now = new Date();
    const month = now.toISOString().slice(0, 7);

    let output: Record<string, unknown>;
    let failed = false;
    if (args.dryRun) {
      const previous = await loadJobMap(db, site.id);
      const context = await buildJobMapProposalContext(db, siteRef, month, now, previous, {
        noSearchConsole: args.noSearchConsole,
      });
      const proposed = await proposeJobMap(context.input);
      let jobMap = proposed.jobMap;
      let settlement: Awaited<ReturnType<typeof settleStoryMapJobs>> | null = null;
      let traffic: Awaited<ReturnType<typeof loadStoryPageTraffic>> = [];
      if (jobMap) {
        traffic = args.noSearchConsole ? [] : await loadStoryPageTraffic(db, site.id);
        settlement = await settleStoryMapJobs({
          proposalInput: context.input,
          jobMap,
          pages: context.rawData.indexablePages ?? context.input.pages,
          previousPageJobs: args.noSearchConsole ? [] : previous?.pageJobs ?? [],
          previousJobs: args.noSearchConsole ? [] : previous?.jobs ?? [],
          traffic,
          now,
        });
        jobMap = settlement.jobMap;
      }
      const pageJobsProposal = settlement?.pageJobsProposal ?? null;
      const noJobRevision = settlement?.noJobRevision ?? null;
      const segmentKeys = (context.input.story?.segments ?? []).map((segment) => segment.key);
      const attribution = jobMap
        ? attributeStoryPages({
            jobMap,
            segmentKeys,
            pages: context.rawData.indexablePages ?? [],
            traffic,
          })
        : [];
      const summary = jobMap
        ? summarizeAttribution(attribution, jobMap)
        : { pagesByStatus: {}, pagesByFirstSegment: {}, offStory: [], wrongAudience: [], notRankingByJob: {} };
      const gate = jobMapRefreshGate({ proposal: context.input, proposed, settlement });
      const jobIssues = [
        ...(proposed.jobIssues ?? []),
        ...(settlement?.jobIssues ?? []),
      ];
      const attributionIssues = jobMap
        ? storyPageVerdictIssues({
            jobMap,
            pages: context.rawData.indexablePages ?? context.input.pages,
          })
        : [];
      const pageJobsIssues = [
        ...(pageJobsProposal?.issues ?? []),
        ...(noJobRevision?.rejudgeIssues ?? []),
        ...attributionIssues,
      ];
      const pageJobsCall = pageJobsProposal?.pageJobsCall ?? null;
      failed = gate.status === "refused";
      output = {
        dryRun: true,
        noSearchConsole: args.noSearchConsole,
        site: siteRef,
        month,
        generatedAt: now.toISOString(),
        story: context.input.story,
        attribution,
        attributionSummary: {
          pagesByStatus: summary.pagesByStatus,
          pagesByFirstSegment: summary.pagesByFirstSegment,
          offStoryCount: summary.offStory.length,
          offStoryTop10: summary.offStory.slice(0, 10).map(compactAttribution),
          wrongAudienceCount: summary.wrongAudience.length,
          wrongAudienceTop10: summary.wrongAudience.slice(0, 10).map(compactAttribution),
          notRankingByJob: summary.notRankingByJob,
        },
        pageJobsCall,
        pageJobsIssues,
        attributionIssues,
        noJobRevision,
        jobMapRefresh: gate,
        proposal: {
          error: proposed.error,
          model: proposed.model,
          rejected: proposed.rejected,
          unassigned: proposed.unassigned,
          jobIssuesBefore: proposed.jobIssuesBefore,
          jobIssues,
          jobMapCall: proposed.jobMapCall ?? null,
          verdictCall: proposed.verdictCall ?? null,
          retiredJobs: proposed.retiredJobs ?? [],
          retirements: [
            ...(proposed.retirements ?? []),
            ...(noJobRevision?.retirements ?? []),
          ],
          jobMap,
        },
      };
      process.stderr.write(
        `${site.domain}${args.noSearchConsole ? " (no Search Console)" : ""}: ${attribution.length} indexable pages attributed\n` +
        `pages by status: ${JSON.stringify(summary.pagesByStatus)}\n` +
        `pages by first segment: ${JSON.stringify(summary.pagesByFirstSegment)}\n` +
        `not_ranking by job: ${JSON.stringify(summary.notRankingByJob)}\n` +
        `off_story (${summary.offStory.length} total, top 10 by impressions):\n` +
        `${formatPageList(summary.offStory.slice(0, 10)).join("\n") || "  (none)"}\n` +
        `wrong_audience (${summary.wrongAudience.length} total, top 10 by impressions):\n` +
        `${formatPageList(summary.wrongAudience.slice(0, 10)).join("\n") || "  (none)"}\n` +
        (pageJobsCall
          ? `page-job call: calls=${pageJobsCall.calls}, first=${pageJobsCall.firstDurationMs}ms, total=${pageJobsCall.totalDurationMs}ms, tranche=${pageJobsCall.trancheSize}, carried=${pageJobsCall.carried}, deferred=${pageJobsCall.deferred}, skippedJobPages=${pageJobsCall.skippedJobPages}, skippedListingPages=${pageJobsCall.skippedListingPages}, rejudgedSplit=${pageJobsCall.rejudgedSplit} (${pageJobsCall.splitJobs.join(", ") || "no split job"}), reproposed=${pageJobsCall.reproposed}, reason=${JSON.stringify(pageJobsCall.reproposalReason)}\n`
          : "page-job call: none\n") +
        (noJobRevision
          ? `no_job revision: pages=${noJobRevision.pages.length}, stillNoJob=${noJobRevision.stillNoJob}, jobMapCall=${JSON.stringify(noJobRevision.jobMapCall)}, rejudgeCall=${JSON.stringify(noJobRevision.rejudgeCall)}, verdictRefresh=${JSON.stringify(noJobRevision.verdictRefresh)}, jobIssues=${noJobRevision.issues.length}, rejudgeIssues=${noJobRevision.rejudgeIssues.length}, error=${JSON.stringify(noJobRevision.error)}, rejudgeError=${JSON.stringify(noJobRevision.rejudgeError)}\n`
          : "no_job revision: none\n") +
        `retired stored jobs: ${JSON.stringify(proposed.retiredJobs ?? [])}\n` +
        `job retirements: ${JSON.stringify([...(proposed.retirements ?? []), ...(noJobRevision?.retirements ?? [])])}\n` +
        `save gate: ${gate.status}${gate.issues.length ? ` (${gate.issues.length} issue(s): ${gate.issues.map((row) => `${row.title} — ${row.reason}`).join("; ")})` : ""}\n` +
        (pageJobsProposal?.error ? `page-job error: ${pageJobsProposal.error}\n` : "") +
        (attributionIssues.length > 0
          ? `attribution issues (${attributionIssues.length}): ${attributionIssues.map((row) => `${row.title} — ${row.reason}`).join("; ")}\n`
          : "") +
        (pageJobsIssues.length > 0 ? `page-job issues remaining: ${pageJobsIssues.length}\n` : "") +
        (noJobRevision?.issues.length ? `no-job revision issues remaining: ${noJobRevision.issues.length}\n` : "")
      );
    } else {
      const result = await runTopicMap(db, {
        siteId: site.id,
        month,
        mode: "execute",
        approval: "cli:story-map",
        refreshJobMap: true,
        refresh: true,
      });
      failed = result.status !== "completed" || !result.jobMap || result.jobMapRefresh?.status === "refused";
      output = {
        dryRun: false,
        site: siteRef,
        month,
        generatedAt: now.toISOString(),
        status: result.status,
        runId: result.runId,
        warnings: result.warnings,
        jobMapRefresh: result.jobMapRefresh,
        jobMap: result.jobMap,
      };
      process.stderr.write(
        `${site.domain}: ${result.status}; job map ${result.jobMap ? `${result.jobMap.jobs.length} jobs, ${result.jobMap.pageJobs.length} page-job verdicts` : "not written"}` +
        `${result.jobMapRefresh?.status === "refused" ? `; save gate refused (${result.jobMapRefresh.issues.length} issue(s))` : ""}\n`
      );
    }

    const json = JSON.stringify(output, null, 2);
    if (args.out) {
      await writeFile(args.out, `${json}\n`, "utf8");
      process.stderr.write(`result: ${args.out}\n`);
    } else {
      process.stdout.write(`${json}\n`);
    }
    if (failed) process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith("story-map.ts")) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  });
}
