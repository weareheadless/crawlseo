/**
 * Read-only audit of a stored monthly review against its actual page actions.
 *
 * Answers, per initiative page:
 *   - which open cards target that page (matching signals), through the
 *     canonical target helpers and exact legacy identity only;
 *   - the unique queries those cards cite;
 *   - cards missing an action or a success measure;
 *   - duplicate targets;
 *   - cards whose stored critique says revise or drop;
 *   - initiative pages with no actionable card;
 *   - open cards not assigned to an initiative or page.
 *
 * No write, no model call, no network call: database reads only.
 *
 * Usage:
 *   npx tsx scripts/audit-monthly-actions.ts --review <reviewId> [--json]
 *   npx tsx scripts/audit-monthly-actions.ts --site <siteId|domain> [--json]
 */
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

import { PrismaClient } from "@prisma/client";
import {
  OPEN_CARD_STATUSES,
  auditMonthlyActions,
  type AuditCardInput,
  type AuditInitiativeInput,
  type AuditPageReport,
  type MonthlyActionAudit,
} from "@/lib/reports/monthly-action-audit";

type Args = {
  reviewId: string | null;
  site: string | null;
  json: boolean;
};

function parseArgs(argv: string[]): Args {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) continue;
    const name = token.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      values[name] = next;
      index += 1;
    } else {
      flags.add(name);
    }
  }
  return {
    reviewId: values.review ?? null,
    site: values.site ?? null,
    json: flags.has("json"),
  };
}

type ReviewRow = {
  id: string;
  siteId: string;
  projectId: string;
  cutoff: Date;
  status: string;
  review: unknown;
  site?: { id: string; domain: string } | null;
  initiatives: Array<{
    id: string;
    key: string;
    title: string;
    decision: string;
    pages: unknown;
  }>;
};

async function loadReview(
  db: PrismaClient,
  args: Args,
): Promise<ReviewRow> {
  const select = {
    id: true,
    siteId: true,
    projectId: true,
    cutoff: true,
    status: true,
    review: true,
    site: { select: { id: true, domain: true } },
    initiatives: {
      select: { id: true, key: true, title: true, decision: true, pages: true },
      orderBy: { createdAt: "asc" as const },
    },
  };
  if (args.reviewId) {
    const row = await db.monthlySiteReview.findUnique({
      where: { id: args.reviewId },
      select,
    });
    if (!row) throw new Error(`monthly review not found: ${args.reviewId}`);
    return row as ReviewRow;
  }
  if (!args.site) throw new Error("pass --review <reviewId> or --site <siteId|domain>");
  const site = await db.site.findFirst({
    where: args.site.includes(".") ? { domain: args.site } : { id: args.site },
    select: { id: true, projectId: true, domain: true },
  });
  if (!site) throw new Error(`site not found: ${args.site}`);
  const row = await db.monthlySiteReview.findFirst({
    where: { siteId: site.id, status: "valid" },
    orderBy: { cutoff: "desc" },
    select,
  });
  if (!row) throw new Error(`no valid monthly review for ${site.domain}`);
  return row as ReviewRow;
}

function cardEvidenceRefs(recommendationDecision: unknown): string[] {
  if (!recommendationDecision || typeof recommendationDecision !== "object" || Array.isArray(recommendationDecision)) {
    return [];
  }
  const refs = (recommendationDecision as { evidenceRefs?: unknown }).evidenceRefs;
  return Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === "string" && ref.trim().length > 0) : [];
}

async function resolveEvidenceQueries(
  db: PrismaClient,
  cards: AuditCardInput[],
): Promise<Map<string, string[]>> {
  const refsByCard = new Map<string, string[]>();
  const allRefs = new Set<string>();
  for (const card of cards) {
    const refs = cardEvidenceRefs(card.recommendationDecision);
    if (refs.length === 0) continue;
    refsByCard.set(card.id, refs);
    for (const ref of refs) allRefs.add(ref);
  }
  const queriesByEvidence = new Map<string, string>();
  if (allRefs.size > 0) {
    const rows = await db.evidenceRecord.findMany({
      where: { id: { in: [...allRefs] } },
      select: { id: true, dimensions: true },
    });
    for (const row of rows) {
      const dimensions = row.dimensions as { query?: unknown } | null;
      if (typeof dimensions?.query === "string" && dimensions.query.trim()) {
        queriesByEvidence.set(row.id, dimensions.query);
      }
    }
  }
  const byCard = new Map<string, string[]>();
  for (const [cardId, refs] of refsByCard) {
    const queries = refs
      .map((ref) => queriesByEvidence.get(ref))
      .filter((query): query is string => Boolean(query));
    if (queries.length > 0) byCard.set(cardId, queries);
  }
  return byCard;
}

function pageLine(page: AuditPageReport): string {
  const signals = page.matchingSignals;
  const types = Object.entries(signals.cardTypes)
    .map(([type, count]) => `${type}=${count}`)
    .join(",") || "none";
  const flags = [
    `cards=${signals.cards}`,
    `attachedHere=${signals.attachedToInitiative}`,
    `attachedElsewhere=${signals.attachedElsewhere}`,
    `queries=${signals.uniqueQueries}`,
    `actionReady=${signals.actionReady}`,
    `actionGaps=${page.actionGaps.length}`,
    `measureGaps=${page.measureGaps.length}`,
    `duplicateTarget=${page.duplicateTargets.length > 1 ? "yes" : "no"}`,
    `critiqueConflicts=${signals.critiqueConflicts}`,
    `missingActions=${page.missingActions ? "YES" : "no"}`,
    `noMatchingSignals=${page.noMatchingSignals ? "YES" : "no"}`,
    `types=${types}`,
  ];
  return `    ${page.pageKey ?? page.page} ${flags.join(" ")}`;
}

function printText(report: MonthlyActionAudit): void {
  const summary = report.summary;
  console.log("Monthly action audit (read-only)");
  if (report.site) console.log(`Site: ${report.site.domain} (${report.site.id})`);
  console.log(
    `Review: ${report.review.id} cutoff=${report.review.cutoff ?? "?"} status=${report.review.status} placements=${report.review.placementCount}`,
  );
  console.log(
    `Summary: openCards=${summary.openCards} initiatives=${summary.initiatives} pages=${summary.pages} ` +
      `pagesWithSignals=${summary.pagesWithMatchingSignals} pagesMissingActions=${summary.pagesMissingActions} ` +
      `pagesWithoutSignals=${summary.pagesWithoutMatchingSignals} actionGapCards=${summary.actionGapCards} ` +
      `measureGapCards=${summary.measureGapCards} actionReadyCards=${summary.actionReadyCards} ` +
      `uniqueQueries=${summary.uniqueQueries} duplicateTargetGroups=${summary.duplicateTargetGroups} ` +
      `duplicateTargetCards=${summary.duplicateTargetCards} critiqueConflicts=${summary.critiqueConflicts} ` +
      `unassignedCards=${summary.unassignedCards} identityFallbackCards=${summary.identityFallbackCards}`,
  );

  const allPages = report.initiatives.flatMap((initiative) =>
    initiative.pages.map((page) => ({ initiative: initiative.key, page })),
  );
  const missing = allPages.filter(({ page }) => page.missingActions);
  const noSignals = allPages.filter(({ page }) => page.noMatchingSignals);
  console.log("");
  console.log("Top gaps:");
  console.log(`  Missing actions (${missing.length} pages):`);
  for (const { initiative, page } of missing.slice(0, 12)) {
    console.log(`    ${page.pageKey ?? page.page} [${initiative}] cards=${page.cards.length} queries=${page.uniqueQueries.length}`);
  }
  if (missing.length > 12) console.log(`    ... and ${missing.length - 12} more`);
  console.log(`  No matching signals (${noSignals.length} pages):`);
  for (const { initiative, page } of noSignals.slice(0, 12)) {
    console.log(`    ${page.pageKey ?? page.page} [${initiative}]`);
  }
  if (noSignals.length > 12) console.log(`    ... and ${noSignals.length - 12} more`);
  console.log(`  Duplicate target groups (${report.duplicateTargets.length}):`);
  for (const group of report.duplicateTargets.slice(0, 12)) {
    console.log(
      `    ${group.targetPath} cards=${group.cards} actionable=${group.actionableCards} ` +
        `types=${Object.entries(group.cardTypes).map(([type, count]) => `${type}=${count}`).join(",")} ` +
        `initiatives=${group.initiativeKeys.join(",") || "none"}`,
    );
  }
  if (report.duplicateTargets.length > 12) {
    console.log(`    ... and ${report.duplicateTargets.length - 12} more`);
  }
  console.log(`  Critique conflicts (${report.critiqueConflicts.length}):`);
  for (const conflict of report.critiqueConflicts) {
    console.log(`    [${conflict.verdict}] ${conflict.cardId} ${conflict.type} ${conflict.targetPath ?? "no-target"} — ${conflict.reason}`);
  }
  console.log(`  Unassigned cards (${report.unassignedCards.total}): ${JSON.stringify(report.unassignedCards.byReason)}`);

  console.log("");
  console.log("Per initiative page:");
  for (const initiative of report.initiatives) {
    console.log(`  [${initiative.key}] ${initiative.title} (decision=${initiative.decision ?? "?"})`);
    for (const page of initiative.pages) {
      console.log(pageLine(page));
      if (page.uniqueQueries.length > 0) {
        console.log(`      queries: ${page.uniqueQueries.join(" | ")}`);
      }
      if (page.critiqueConflicts.length > 0) {
        console.log(
          `      critique: ${page.critiqueConflicts
            .map((conflict) => `${conflict.cardId}[${conflict.verdict}]`)
            .join(",")}`,
        );
      }
    }
    if (initiative.cardsOutsideListedPages.length > 0) {
      console.log(
        `    cards outside listed pages: ${initiative.cardsOutsideListedPages
          .map((card) => `${card.cardId}:${card.targetPath ?? "no-target"}`)
          .join(", ")}`,
      );
    }
  }
  if (report.unassignedCards.cards.length > 0) {
    console.log("");
    console.log("Unassigned card details:");
    for (const card of report.unassignedCards.cards) {
      console.log(
        `  ${card.cardId} ${card.type} [${card.reasons.join(",")}] target=${card.targetPath ?? "none"} initiative=${card.initiativeKey ?? "none"}`,
      );
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const db = new PrismaClient();
  try {
    const review = await loadReview(db, args);
    if (review.status !== "valid") {
      throw new Error(`monthly review ${review.id} is ${review.status}, not valid; no audit report is published`);
    }
    const cardRows = await db.opportunity.findMany({
      where: {
        projectId: review.projectId,
        status: { in: [...OPEN_CARD_STATUSES] },
      },
      orderBy: [{ firstDetectedAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        title: true,
        type: true,
        status: true,
        dedupKey: true,
        initiativeId: true,
        recommendationDecision: true,
        scoreInputs: true,
      },
    });
    const cards: AuditCardInput[] = cardRows as AuditCardInput[];
    const evidenceQueriesByCard = await resolveEvidenceQueries(db, cards);
    const report = auditMonthlyActions({
      site: review.site ?? null,
      review: {
        id: review.id,
        cutoff: review.cutoff,
        status: review.status,
        review: review.review,
      },
      initiatives: review.initiatives.map((initiative) => initiative as AuditInitiativeInput),
      cards,
      evidenceQueriesByCard,
    });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else printText(report);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
