/**
 * Phase 3 opportunity proposals for one site/month.
 *
 *   npx tsx scripts/research-opportunities.ts --site <siteId> --month 2026-11 --dry-run
 *   npx tsx scripts/research-opportunities.ts --site <siteId> --month 2026-11 \
 *     --execute --approval <reference> [--ai] [--refresh]
 *
 * This is a thin wrapper. The stage itself lives in
 * `lib/research/opportunities-stage.ts` so this script and the pipeline
 * (`scripts/research-pipeline.ts`) run one implementation of "draft the
 * proposals from the stored map". What is left here is argument parsing,
 * printing and where the report file goes.
 *
 * Dry run checks the stored map and receipt without model calls or writes.
 * Execute drafts and stores proposals. `--ai` adds an advisory critique.
 */

import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { runOpportunitiesStage } from "@/lib/research/opportunities-stage";
import type { Proposal } from "@/lib/research/opportunity-generation";
import { researchArgs, ResearchCliError } from "./research-cli";


function printProposals(proposals: Proposal[]): void {
  for (const proposal of proposals) {
    process.stdout.write(
      `- [${proposal.lane}/${proposal.kind}] ${proposal.title} · ${proposal.effort}/${proposal.confidence} · target ${proposal.target.url ?? (proposal.target.newAsset ? "new asset" : "none")}\n`
    );
    process.stdout.write(`    ${proposal.summary}\n`);
    if (proposal.whyNow) process.stdout.write(`    why now: ${proposal.whyNow}\n`);
    process.stdout.write(`    action: ${proposal.action}\n`);
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { common, flag, value } = researchArgs(argv, "opportunities");
  loadEnvConfig(process.cwd());
  const db = new PrismaClient();
  try {
    const month = common.month ?? new Date().toISOString().slice(0, 7);
    const requestedOut = value("out");
    let reportPath: string | null = null;
    const result = await runOpportunitiesStage(db, {
      siteId: common.siteId,
      month,
      mode: common.mode,
      approval: common.approval,
      ai: flag("ai"),
      refresh: flag("refresh"),
      allowPartial: flag("allow-partial"),
      onNote: (message) => process.stderr.write(`${message}\n`),
      reports: common.mode === "execute" ? {
        write: async (name, body) => {
          const target = requestedOut ?? path.join("docs", name);
          await writeFile(target, body, "utf8");
          reportPath = target;
        },
      } : undefined,
    });

    if (result.status === "failed") {
      if (flag("json")) process.stdout.write(`${JSON.stringify({ ...result, reportPath }, null, 2)}\n`);
      else process.stderr.write(`${result.detail}${result.runId ? `\nrun: ${result.runId}` : ""}${reportPath ? `\nreport: ${reportPath}` : ""}\n`);
      process.exitCode = 4;
      return;
    }

    if (result.status === "skipped") {
      if (flag("json")) {
        const info = common.mode === "dry-run"
          ? { status: "planned", topicMapRunId: result.runId, detail: result.detail }
          : { status: "existing", runId: result.runId, detail: result.detail };
        process.stdout.write(`${JSON.stringify({ ...info, reportPath }, null, 2)}\n`);
      } else {
        process.stdout.write(`${result.detail}\n`);
      }
      process.exitCode = 0;
      return;
    }

    if (flag("json")) {
      process.stdout.write(`${JSON.stringify({ status: "completed", runId: result.runId, proposals: result.proposals, detail: result.detail, reportPath }, null, 2)}\n`);
    } else {
      printProposals(result.proposals);
      process.stdout.write(`${result.detail}\nrun: ${result.runId}${reportPath ? `\nreport: ${reportPath}` : ""}\n`);
    }
    process.exitCode = 0;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith("research-opportunities.ts")) main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof ResearchCliError ? 2 : 1;
});
