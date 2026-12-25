/**
 * Refresh and read the plan for one site (SPEC §3).
 *
 *   npx tsx scripts/plan.ts --site <siteId> --dry-run [--out plan.json]
 *       [--segment-order <key,key,...>] [--story-map-file <story-map dry-run json>]
 *       [--no-search-console]
 *   npx tsx scripts/plan.ts --site <siteId> [--out result.json]
 *
 * `--dry-run` computes the would-be PlanItem rows and the ordered plan and
 * writes only a JSON file (`--out`, default `plan-<siteId>-dry-run.json`); it
 * never queries the PlanItem table (which may not exist in production yet) and
 * writes nothing to the database. `--segment-order` reorders the trusted
 * story's segments in memory only. `--story-map-file` reads the job map from a
 * phase 1 dry-run file instead of the stored one. `--no-search-console` reads no
 * Search Console data, as on a new site; demand falls back to stored keyword
 * volume, labelled an estimate.
 *
 * Without `--dry-run` it refreshes the hole items and reads the plan, writing
 * the database. There is no model call and no tenant branch.
 */
import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";
import { readFile, writeFile } from "node:fs/promises";

import { loadPlanCards } from "@/lib/plan/cards";
import { loadPlanContext } from "@/lib/plan/context";
import { formatPlanCollision, refreshPlanForSite, type PlanRefreshOptions } from "@/lib/plan/refresh";
import { readPlanForSite } from "@/lib/plan/read";
import { buildHolePreviewRecords } from "@/lib/plan/view";
import { buildPlanReadFromContext } from "@/lib/plan/view";
import type { JobMap } from "@/lib/research/job-map";
import type { PlanItemView, PlanReadResult } from "@/lib/plan/types";

type Args = {
  siteId: string;
  dryRun: boolean;
  noSearchConsole: boolean;
  segmentOrder: string[] | null;
  storyMapFile: string | null;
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
  const segmentOrderRaw = values.get("segment-order")?.trim() ?? "";
  const segmentOrder = segmentOrderRaw
    ? segmentOrderRaw.split(",").map((entry) => entry.trim()).filter(Boolean)
    : null;
  if (segmentOrder && segmentOrder.length === 0) throw new Error("--segment-order needs at least one segment key");
  return {
    siteId,
    dryRun: flags.has("dry-run"),
    noSearchConsole: flags.has("no-search-console"),
    segmentOrder,
    storyMapFile: values.get("story-map-file")?.trim() || null,
    out: values.get("out")?.trim() || null,
  };
}

function extractJobMapFromFile(raw: unknown): JobMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("story map file is not a JSON object");
  const record = raw as Record<string, unknown>;
  const proposal = record.proposal && typeof record.proposal === "object"
    ? (record.proposal as Record<string, unknown>)
    : null;
  const jobMap = proposal?.jobMap ?? record.jobMap ?? null;
  if (!jobMap || typeof jobMap !== "object" || Array.isArray(jobMap)) {
    throw new Error("story map file has no jobMap (expected proposal.jobMap or jobMap)");
  }
  return jobMap as JobMap;
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const value = key(item);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

function summarize(read: PlanReadResult) {
  return {
    total: read.items.length,
    planned: read.plan.length,
    outside: read.outside.length,
    byHole: countBy(read.items, (item) => item.hole ?? "(none)"),
    byRole: countBy(read.items, (item) => item.role),
    bySegment: countBy(read.plan, (item) => item.segment ?? "(none)"),
    byStatus: countBy(read.items, (item) => item.status),
    slots: read.slots.length,
    linkCoverage: read.linkCoverage,
  };
}

function compactItem(item: PlanItemView) {
  return {
    key: item.key,
    segment: item.segment,
    role: item.role,
    status: item.status,
    pages: item.pages.length,
    demand: item.demand,
    urgency: item.urgency,
    measure: item.measure,
    baseline: item.baseline,
    currentValue: item.currentValue,
    targetUrl: item.targetUrl,
    newPage: item.newPage,
    jobSlug: item.jobSlug,
    pagePaths: item.pages.map((page) => page.path),
  };
}

function writeSummary(read: PlanReadResult): void {
  if (read.reason) {
    process.stderr.write(`plan: ${read.reasonCode ?? "empty"} — ${read.reason}\n`);
    return;
  }
  const summary = summarize(read);
  process.stderr.write(
    `plan: ${summary.total} item(s), ${summary.planned} in plan, ${summary.outside} outside\n` +
    `by hole: ${JSON.stringify(summary.byHole)}\n` +
    `by role: ${JSON.stringify(summary.byRole)}\n` +
    `by segment: ${JSON.stringify(summary.bySegment)}\n` +
    `by status: ${JSON.stringify(summary.byStatus)}\n` +
    `link coverage: ${summary.linkCoverage.pagesWithSegments} pages with segments, ` +
    `${summary.linkCoverage.complete} complete, ` +
    `${summary.linkCoverage.linksNotStored} links not stored, ` +
    `${summary.linkCoverage.linksOutsideCrawl} links to pages outside the crawl\n` +
    `first ten\x3a\n` +
    read.items.slice(0, 10).map((item) =>
      `  ${item.key} | seg ${item.segment ?? "(outside)"} | role ${item.role} | pages ${item.pages.length} | ` +
      `demand ${item.demand.value ?? "-"} ${item.demand.label} | urgency ${item.urgency} | ` +
      `measure ${item.measure} | baseline ${JSON.stringify(item.baseline)}`
    ).join("\n") + "\n"
  );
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
    const nowIso = now.toISOString();

    let jobMapOverride: JobMap | undefined;
    if (args.storyMapFile) {
      const parsed = JSON.parse(await readFile(args.storyMapFile, "utf8")) as unknown;
      jobMapOverride = extractJobMapFromFile(parsed);
    }
    const options: PlanRefreshOptions = {
      now,
      noSearchConsole: args.noSearchConsole,
      ...(args.storyMapFile ? { jobMapOverride, hasJobMapOverride: true } : {}),
      segmentOrderOverride: args.segmentOrder,
    };

    let output: Record<string, unknown>;
    if (args.dryRun) {
      const loaded = await loadPlanContext(db, {
        siteId: site.id,
        projectId: site.projectId,
        now,
        noSearchConsole: args.noSearchConsole,
        jobMapOverride,
        hasJobMapOverride: Boolean(args.storyMapFile),
        segmentOrderOverride: args.segmentOrder,
      });
      if (!loaded.ok) {
        const read = {
          reason: loaded.reason,
          reasonCode: loaded.code,
          items: [],
          plan: [],
          outside: [],
          cards: [],
          slots: [],
          linkCoverage: { pagesWithSegments: 0, complete: 0, linksNotStored: 0, linksOutsideCrawl: 0 },
          storySegments: [],
          jobs: [],
          meta: { hasSearchConsole: false, current28: null, previous28: null, evidence90: null, crawlId: null, crawlDate: null },
          generatedAt: nowIso,
        } satisfies PlanReadResult;
        output = {
          dryRun: true,
          site: siteRef,
          generatedAt: nowIso,
          options: {
            segmentOrder: args.segmentOrder,
            storyMapFile: args.storyMapFile,
            noSearchConsole: args.noSearchConsole,
          },
          reason: read.reason,
          reasonCode: read.reasonCode,
          storySegments: [],
          meta: read.meta,
          summary: summarize(read),
          wouldBeItems: [],
          slots: [],
          linkCoverage: { pagesWithSegments: 0, complete: 0, linksNotStored: 0, linksOutsideCrawl: 0 },
          plan: [],
          outside: [],
          cards: [],
          items: [],
        };
        writeSummary(read);
      } else {
        const ctx = loaded.context;
        const records = buildHolePreviewRecords(ctx, {
          projectId: site.projectId,
          siteId: site.id,
          now,
        });
        const cards = await loadPlanCards(
          db as never,
          ctx,
          site.projectId,
          now
        );
        const read = buildPlanReadFromContext(ctx, records, nowIso, cards);
        const wouldBeItems = records.map((record) => ({
          key: record.key,
          hole: record.hole,
          segment: record.segment,
          role: record.role,
          targetUrl: record.targetUrl,
          newPage: record.newPage,
          jobSlug: record.jobSlug,
          pages: record.pages,
          source: record.source,
          measure: record.measure,
          baseline: record.baseline,
          doneWhen: record.doneWhen,
          status: record.status,
        }));
        output = {
          dryRun: true,
          site: siteRef,
          generatedAt: nowIso,
          options: {
            segmentOrder: args.segmentOrder,
            storyMapFile: args.storyMapFile,
            noSearchConsole: args.noSearchConsole,
          },
          reason: null,
          reasonCode: null,
          storySegments: read.storySegments,
          meta: read.meta,
          summary: summarize(read),
          wouldBeItems,
          slots: read.slots,
          linkCoverage: read.linkCoverage,
          plan: read.plan,
          outside: read.outside,
          cards: read.cards,
          items: read.items,
          topTen: read.items.slice(0, 10).map(compactItem),
        };
        writeSummary(read);
      }
    } else {
      const refresh = await refreshPlanForSite(db, site.id, options);
      const read = await readPlanForSite(db, site.id, options);
      output = {
        dryRun: false,
        site: siteRef,
        generatedAt: nowIso,
        options: {
          segmentOrder: args.segmentOrder,
          storyMapFile: args.storyMapFile,
          noSearchConsole: args.noSearchConsole,
        },
        refresh,
        reason: read.reason,
        reasonCode: read.reasonCode,
        storySegments: read.storySegments,
        meta: read.meta,
        summary: summarize(read),
        slots: read.slots,
        linkCoverage: read.linkCoverage,
        plan: read.plan,
        outside: read.outside,
        cards: read.cards,
        items: read.items,
        topTen: read.items.slice(0, 10).map(compactItem),
      };
      writeSummary(read);
      for (const collision of refresh.collisions) {
        process.stderr.write(`plan: collision ${formatPlanCollision(collision)}\n`);
      }
    }

    const json = `${JSON.stringify(output, null, 2)}\n`;
    const outPath = args.out ?? (args.dryRun ? `plan-${site.id}-dry-run.json` : null);
    if (outPath) {
      await writeFile(outPath, json, "utf8");
      process.stderr.write(`result: ${outPath}\n`);
    } else {
      process.stdout.write(json);
    }
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith("plan.ts")) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  });
}
