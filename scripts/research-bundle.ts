/**
 * One monthly evidence bundle for one site.
 *
 *   npx tsx scripts/research-bundle.ts --site <siteId> --month 2026-11 --dry-run
 *   npx tsx scripts/research-bundle.ts --site <siteId> --month 2026-11 \
 *     --execute --approval <owner-reference> [--resume]
 *
 * Dry run is read-only: it selects the queries/questions, estimates the provider
 * calls and prints the storage plan. Execute is the only mode that can spend, and
 * it refuses without an approval reference, a configured DataForSEO credential
 * and a cap that covers the estimate.
 */

import { loadEnvConfig } from "@next/env";
import { PrismaClient } from "@prisma/client";

import {
  BundleError,
  runMonthlyBundle,
  type BundlePlan,
  type BundleResult,
} from "@/lib/research/monthly-bundle";

import { researchArgs, ResearchCliError } from "./research-cli";

function parseArgs(argv: string[]) {
  const { common, flag, value } = researchArgs(argv, "bundle");
  const numberValue = (name: string): number | undefined => {
    const raw = value(name);
    if (raw === undefined) return undefined;
    const number = Number(raw);
    if (!Number.isFinite(number)) throw new BundleError(`--${name} must be a number`, 2);
    return number;
  };

  const capUsd = numberValue("cap-usd");
  return {
    ...common,
    caps: {
      keywordQueries: numberValue("keyword-queries"),
      serpQueries: numberValue("serp-queries"),
      aeoQuestions: numberValue("aeo-questions"),
      newsItems: numberValue("news-items"),
      capMicros: capUsd === undefined ? undefined : Math.round(capUsd * 1_000_000),
    },
    resume: flag("resume"),
    json: flag("json"),
  };
}

function usd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(6)}`;
}

function formatCost(input: {
  actualMicros?: number | null;
  committedMicros?: number;
  uncertainMicros?: number;
}): string {
  const uncertainMicros = input.uncertainMicros ?? 0;
  if (uncertainMicros > 0) {
    const committedMicros = input.committedMicros ??
      (input.actualMicros == null ? undefined : input.actualMicros + uncertainMicros);
    return `actual unknown · committed ${committedMicros == null ? "unknown" : usd(committedMicros)} · uncertain ${usd(uncertainMicros)}`;
  }
  if (input.actualMicros == null) {
    return `actual unknown · committed ${input.committedMicros == null ? "unknown" : usd(input.committedMicros)} · uncertain ${usd(uncertainMicros)}`;
  }
  return `actual ${input.actualMicros == null ? "unknown" : usd(input.actualMicros)}`;
}

function printPlan(plan: BundlePlan): void {
  process.stdout.write(`${plan.domain} (${plan.siteId})\n`);
  process.stdout.write(
    `month ${plan.month} · locale ${plan.locale.languageCode}:${plan.locale.locationCode} (${plan.locale.marketSource} market) · key ${plan.idempotencyKey}\n`
  );
  process.stdout.write(
    `existing bundle: ${plan.existingRun ? `${plan.existingRun.status} (${plan.existingRun.id})` : "none"}\n`
  );
  process.stdout.write(`credentials: ${plan.credentials ? "configured" : "missing"}\n`);
  const budget = plan.budget;
  process.stdout.write(
    `budget: period ${budget.period} · allowance ${usd(budget.allowanceMicros)}${
      budget.defaulted ? " (default)" : ""
    } · committed ${usd(budget.committedMicros)} · remaining ${usd(budget.remainingMicros)}\n`
  );
  process.stdout.write(
    `caps: keywords ${plan.caps.keywordQueries} · discovery ${plan.caps.discoverySeeds} · serp ${plan.caps.serpQueries} · aeo ${plan.caps.aeoQuestions} · news ${plan.caps.newsItems} · bundle ${usd(plan.caps.capMicros)}\n`
  );

  process.stdout.write(
    `coverage: ${plan.coverage.keywordQueriesAvailable} queries · ${plan.coverage.unmeasuredKeywordQueries} never measured · ${plan.coverage.keywordQueriesOmitted} get no paid call this month · ${plan.coverage.serpQueriesOmitted} get no SERP snapshot · ${plan.coverage.discoverySeedsOmitted} discovery seeds not sent · ${plan.coverage.queriesDroppedTooLong} too long for the keyword API\n`
  );

  printList("keyword queries", plan.selected.keywordQueries);
  printList("discovery seeds", plan.selected.discoverySeeds);
  printList("serp queries", plan.selected.serpQueries);
  printList("aeo questions", plan.selected.aeoQuestions);
  printList("news queries", plan.selected.newsQueries);

  process.stdout.write(
    `reuse: keywords ${plan.reuse.keywordQueries.length} · discovery products ${plan.reuse.discoverySources.length} · serp ${plan.reuse.serpQueries.length} · aeo ${plan.reuse.aeoQuestions.length}\n`
  );
  process.stdout.write("expected paid calls:\n");
  if (plan.paidCalls.length === 0) {
    process.stdout.write("  none (everything selected is already stored for this month)\n");
  } else {
    for (const call of plan.paidCalls) {
      process.stdout.write(
        `  ${call.section} · ${call.operation} · ${call.units.length} unit(s) · ~${usd(call.estimatedMicros)}\n`
      );
      if (call.units.length <= 3) {
        for (const unit of call.units) process.stdout.write(`    - ${unit}\n`);
      }
    }
    process.stdout.write(`  total ~${usd(plan.estimatedMicros)} (cap ${usd(plan.caps.capMicros)})\n`);
  }

  process.stdout.write("storage plan:\n");
  for (const entry of plan.storage) {
    process.stdout.write(`  ${entry.table}: ${entry.purpose}\n`);
  }
  for (const warning of plan.warnings) process.stdout.write(`warning: ${warning}\n`);
}

function printList(label: string, values: string[]): void {
  process.stdout.write(`${label} (${values.length}):\n`);
  if (values.length === 0) {
    process.stdout.write("  none\n");
    return;
  }
  values.forEach((value, index) => process.stdout.write(`  ${index + 1}. ${value}\n`));
}

type StoredReport = {
  receiptSummary?: boolean;
  completeReportRunId?: string;
  omittedCount?: number;
  omittedFieldCounts?: Record<string, number>;
  omittedSections?: number;
  bundle?: {
    status?: string;
    actualMicros?: number | null;
    committedMicros?: number;
    uncertainMicros?: number;
    paidCalls?: number;
    month?: string;
    approvalReference?: string;
  };
  sections?: Array<{
    name: string;
    status: string;
    stored: number;
    reused: number;
    costMicros: number;
    uncertainMicros?: number;
    error?: string;
  }>;
  counts?: {
    evidenceByKind?: Record<string, number>;
    runEvidenceByKind?: Record<string, number>;
    monthEvidenceByKind?: Record<string, number>;
    newsSources?: number;
  };
};

function printStoredReport(report: StoredReport | undefined): void {
  if (report?.receiptSummary) {
    process.stdout.write(
      `receipt summary: ${report.omittedCount ?? 0} field(s)/item(s) omitted; complete stored report is run ${report.completeReportRunId ?? "unknown"}\n`
    );
  }
  if (!report?.bundle) return;
  process.stdout.write(
    `stored bundle: ${report.bundle.status ?? "unknown"} · month ${report.bundle.month ?? "?"} · ${formatCost({
      actualMicros: report.bundle.actualMicros,
      committedMicros: report.bundle.committedMicros,
      uncertainMicros: report.bundle.uncertainMicros,
    })} · paid calls ${report.bundle.paidCalls ?? 0}\n`
  );
  if (report.bundle.approvalReference) {
    process.stdout.write(`approval: ${report.bundle.approvalReference}\n`);
  }
  if (report.sections) {
    process.stdout.write("stored sections:\n");
    for (const section of report.sections) {
      const error = section.error ? ` · ${section.error}` : "";
      process.stdout.write(
        `  ${section.name}: ${section.status} · stored ${section.stored} · reused ${section.reused} · ${formatCost({
        actualMicros: section.costMicros,
          committedMicros: section.costMicros,
          uncertainMicros: section.uncertainMicros,
        })}${error}\n`
      );
    }
  }
  if (report.counts?.monthEvidenceByKind) {
    process.stdout.write("evidence by kind (bundle month):\n");
    for (const [kind, count] of Object.entries(report.counts.monthEvidenceByKind)) {
      process.stdout.write(`  ${kind}: ${count}\n`);
    }
  }
  if (report.counts?.runEvidenceByKind) {
    process.stdout.write("evidence stored by this bundle:\n");
    for (const [kind, count] of Object.entries(report.counts.runEvidenceByKind)) {
      process.stdout.write(`  ${kind}: ${count}\n`);
    }
  }
  if (report.counts?.newsSources !== undefined) {
    process.stdout.write(`news/event sources: ${report.counts.newsSources}\n`);
  }
}

function printResult(result: BundleResult): void {
  process.stdout.write(`\nstatus: ${result.status}\n`);
  if (result.runId) process.stdout.write(`run: ${result.runId}\n`);
  if (result.status === "existing") {
    printStoredReport(result.receipt?.report as StoredReport | undefined);
    process.stdout.write("no paid calls were made; the stored bundle receipt is returned above\n");
    if (result.error) process.stdout.write(`note: ${result.error}\n`);
    return;
  }
  if (result.status === "planned") {
    process.stdout.write("dry run only: no provider calls, no writes\n");
    return;
  }

  const report = result.receipt?.report as
    | {
        receiptSummary?: boolean;
        completeReportRunId?: string;
        omittedCount?: number;
        bundle?: {
          actualMicros?: number | null;
          committedMicros?: number;
          uncertainMicros?: number;
        };
        counts?: {
          evidenceByKind?: Record<string, number>;
          runEvidenceByKind?: Record<string, number>;
          monthEvidenceByKind?: Record<string, number>;
          newsSources?: number;
        };
      }
    | undefined;
  if (report?.receiptSummary) {
    process.stdout.write(
      `receipt summary: ${report.omittedCount ?? 0} field(s)/item(s) omitted; complete stored report is run ${report.completeReportRunId ?? result.runId ?? "unknown"}\n`
    );
  }
  const actualMicros = report?.bundle && Object.hasOwn(report.bundle, "actualMicros")
    ? report.bundle.actualMicros
    : result.totalCostMicros;
  const committedMicros = report?.bundle?.committedMicros ?? result.totalCostMicros;
  process.stdout.write(
    `cost: ${formatCost({
      actualMicros,
      committedMicros,
      uncertainMicros: report?.bundle?.uncertainMicros,
    })} · paid calls: ${result.paidCalls}\n`
  );
  process.stdout.write("sections:\n");
  for (const section of result.sections) {
    const error = section.error ? ` · ${section.error}` : "";
    process.stdout.write(
      `  ${section.name}: ${section.status} · stored ${section.stored} · reused ${section.reused} · ${formatCost({
        actualMicros: section.costMicros,
        committedMicros: section.costMicros,
        uncertainMicros: section.uncertainMicros,
      })}${error}\n`
    );
  }
  if (report?.counts?.evidenceByKind) {
    process.stdout.write("evidence by kind (site total):\n");
    for (const [kind, count] of Object.entries(report.counts.evidenceByKind)) {
      process.stdout.write(`  ${kind}: ${count}\n`);
    }
  }
  if (report?.counts?.monthEvidenceByKind) {
    process.stdout.write("evidence by kind (bundle month):\n");
    for (const [kind, count] of Object.entries(report.counts.monthEvidenceByKind)) {
      process.stdout.write(`  ${kind}: ${count}\n`);
    }
  }
  if (report?.counts?.runEvidenceByKind) {
    process.stdout.write("evidence stored by this run:\n");
    for (const [kind, count] of Object.entries(report.counts.runEvidenceByKind)) {
      process.stdout.write(`  ${kind}: ${count}\n`);
    }
  }
  if (report?.counts?.newsSources !== undefined) {
    process.stdout.write(`news/event sources: ${report.counts.newsSources}\n`);
  }
  if (result.error) process.stdout.write(`error: ${result.error}\n`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  loadEnvConfig(process.cwd());
  const db = new PrismaClient();
  try {
    const result = await runMonthlyBundle(db, {
      siteId: args.siteId,
      month: args.month,
      mode: args.mode,
      approval: args.approval,
      resume: args.resume,
      caps: args.caps,
      language: args.language,
      country: args.country,
    });

    if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      printPlan(result.plan);
      printResult(result);
    }
    process.exitCode = result.exitCode;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith("research-bundle.ts")) main().catch((error) => {
  if (error instanceof BundleError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.exitCode;
    return;
  }
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof ResearchCliError ? 2 : 1;
});
