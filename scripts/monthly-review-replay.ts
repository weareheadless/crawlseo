/**
 * Blind replay of the monthly review for one site as of one date.
 *
 * This is the acceptance harness for the monthly review (docs/SPEC.md): it
 * builds the data pack exactly as the scheduled job would, hands it to a strong
 * model with the read-only tools, validates the answer, stores it, and writes the
 * review to markdown so a human can judge it against SPEC's checks.
 *
 * Two rules make the replay honest, and the script enforces both:
 *
 * 1. Nothing dated after the cutoff is read. The crawl is the latest one finished
 *    at or before it, GA4 ranges end at it, GSC rows end at it. "Our page" is
 *    always the stored crawl, never the live site, so the review cannot see what
 *    was fixed after the month it is reviewing.
 * 2. The review is written to a database clone, not production. `saveMonthlyReview`
 *    writes rows, so the script refuses a DATABASE_URL whose database is the
 *    production one unless `--allow-production-db` is passed explicitly.
 *
 * Usage:
 *   npx tsx scripts/monthly-review-replay.ts \
 *     --site www.susimacdonald.com --cutoff 2026-12-17 \
 *     [--model openai/gpt-6.2-sol] [--out <file.md>, default <os tmpdir>/crawlseo-replays/] \
 *     [--dry-pack] [--no-write] [--allow-production-db] [--minutes 45]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { db } from "@/lib/db";
import type { MonthlyReview, OpenCard } from "@/lib/reports/monthly-review-analyst";
import { loadMonthlyReviewInputs, runMonthlySiteReview } from "@/lib/reports/monthly-review-run";

type Args = {
  site: string;
  cutoff: string;
  /** Optional model override; empty uses each provider's shared analyst model. */
  model: string;
  out: string | null;
  dryPack: boolean;
  write: boolean;
  allowProductionDb: boolean;
  minutes: number;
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
    site: values.site ?? "www.susimacdonald.com",
    cutoff: values.cutoff ?? "2026-12-17",
    model: values.model ?? process.env.REPLAY_MODEL ?? "",
    out: values.out ?? null,
    dryPack: flags.has("dry-pack"),
    write: !flags.has("no-write"),
    allowProductionDb: flags.has("allow-production-db"),
    minutes: Number(values.minutes ?? "45"),
  };
}

function databaseName(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.pathname.replace(/^\//, "") || null;
  } catch {
    return null;
  }
}

function cutoffDate(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`--cutoff must be YYYY-MM-DD, got ${value}`);
  return new Date(`${value}T23:59:59.999Z`);
}

function money(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

function claimLines(title: string, claims: Array<{ statement: string; cite: string; value: number | string | boolean }>, depth = 0): string[] {
  if (claims.length === 0) return [];
  const pad = "  ".repeat(depth);
  const lines = [`${pad}**${title}**`];
  for (const claim of claims) {
    lines.push(`${pad}- ${claim.statement} _(\`${claim.cite}\` = ${JSON.stringify(claim.value)})_`);
  }
  lines.push("");
  return lines;
}

function reviewMarkdown(input: {
  site: string;
  cutoff: string;
  model: string;
  review: MonthlyReview;
  pack: {
    period?: { start?: string; months?: string[] };
    coverage?: { months_with_data?: number; gsc_first_day?: string | null };
    brandscript?: { status?: string; label?: string };
  };
  spend: { toolCalls: number; paidCalls: number; costMicros: number };
  usage: { promptTokens: number; completionTokens: number; costMicros: number };
  turns: number;
  openCards: OpenCard[];
}): string {
  const { review } = input;
  const lines: string[] = [];
  lines.push(`# Monthly review — ${input.site} — as of ${input.cutoff}`);
  lines.push("");
  lines.push(`- Model: \`${input.model}\``);
  lines.push(`- Turns: ${input.turns}; tool calls: ${input.spend.toolCalls} (${input.spend.paidCalls} paid); DataForSEO cost: ${money(input.spend.costMicros)}`);
  lines.push(
    `- Model cost: ${money(input.usage.costMicros)} (${input.usage.promptTokens} prompt / ${input.usage.completionTokens} completion tokens)`
  );
  lines.push(`- Pack period: ${input.pack.period?.start ?? "?"} … ${input.cutoff}; months with GSC data: ${input.pack.coverage?.months_with_data ?? "?"}; first GSC day: ${input.pack.coverage?.gsc_first_day ?? "?"}`);
  lines.push(`- Open cards carried into the run: ${input.openCards.length}`);
  if (input.pack.brandscript) {
    lines.push(`- Brandscript: ${input.pack.brandscript.label ?? "unknown"} (status ${input.pack.brandscript.status ?? "unknown"})`);
  }
  lines.push("");
  lines.push("## Diagnosis");
  lines.push("");
  lines.push(`**What happened.** ${review.diagnosis.happened}`);
  lines.push("");
  lines.push(`**The year.** ${review.diagnosis.year}`);
  lines.push("");
  lines.push(`**Cause.** ${review.diagnosis.cause}`);
  lines.push("");
  lines.push(`**Attribution.** ${review.diagnosis.attribution}`);
  lines.push("");
  lines.push(...claimLines("Claims", review.diagnosis.claims));
  lines.push("## Initiatives");
  lines.push("");
  review.initiatives.forEach((initiative, index) => {
    lines.push(`### ${index + 1}. ${initiative.title} _(${initiative.size}, \`${initiative.key}\`)_`);
    lines.push("");
    lines.push(`**Outcome.** ${initiative.outcome}`);
    lines.push("");
    lines.push(`**Pages.** ${initiative.pages.map((page) => `\`${page}\``).join(", ") || "—"}`);
    lines.push("");
    lines.push(`**Priority.** ${initiative.priority}`);
    lines.push("");
    lines.push(`**Done when.** ${initiative.done_when}`);
    lines.push("");
    lines.push(`**Success measure.** ${initiative.success_measure}`);
    lines.push("");
    lines.push(`**Review date.** ${initiative.review_date}`);
    lines.push("");
    if (initiative.evidence.length > 0) {
      lines.push("**Evidence.**");
      for (const claim of initiative.evidence) {
        lines.push(`- ${claim.statement} _(\`${claim.cite}\` = ${JSON.stringify(claim.value)})_`);
      }
      lines.push("");
    }
  });
  const checklistByPage = new Map(
    (review.money_page_checklist ?? []).map((entry) => [entry.page.replace(/\/+$/, "") || "/", entry]),
  );
  lines.push("## Money-page SB7 checklist");
  lines.push("");
  if (!review.money_page_checklist || review.money_page_checklist.length === 0) {
    lines.push("No money-page checklist was recorded.");
  } else {
    for (const entry of review.money_page_checklist) {
      lines.push(`- \`${entry.page}\` — ${entry.score}/7 passed`);
      for (const row of entry.rows) {
        lines.push(`  - ${row.passed ? "PASS" : "MISS"} \`${row.element}\`: ${row.note}`);
      }
    }
  }
  lines.push("");
  lines.push("## Interventions");
  lines.push("");
  if (review.interventions.length === 0) {
    lines.push("No structured intervention was recorded.");
  } else {
    for (const item of review.interventions) {
      const checklist = checklistByPage.get(item.target_page.replace(/\/+$/, "") || "/");
      lines.push(
        `- **${item.disposition}** \`${item.target_page}\` — segment \`${item.segment_key ?? "—"}\`, SB7 \`${item.sb7_element ?? "—"}\`` +
          `${checklist ? `, checklist ${checklist.score}/7` : ", checklist —"}`,
      );
      if (item.title) lines.push(`  - Title: ${item.title}`);
      if (item.change) lines.push(`  - Change: ${item.change}`);
      if (item.question) lines.push(`  - Question: ${item.question}`);
      lines.push(`  - Rationale: ${item.rationale.statement} _(\`${item.rationale.cite}\` = ${JSON.stringify(item.rationale.value)})_`);
      lines.push(`  - Done when: ${item.done_when}`);
      lines.push(`  - Measure: ${item.measure}`);
    }
  }
  lines.push("");
  lines.push("## Owner work advice");
  lines.push("");
  const workAdvice = review.work_advice ?? [];
  if (workAdvice.length === 0) {
    lines.push("The analyst gave no stop, close or change advice on owner-accepted or in-progress work.");
  } else {
    for (const item of workAdvice) {
      lines.push(
        `- **${item.action}** ${item.target_type} \`${item.target_id}\` — analyst suggests ${item.action === "change" ? "changing" : "stopping"}: ${item.reason}` +
          `${item.recommended_change ? ` Suggested change: ${item.recommended_change}` : ""}`,
      );
    }
  }
  lines.push("");
  lines.push("## Not now");
  lines.push("");
  for (const item of review.not_now) {
    lines.push(`- **${item.idea}** — ${item.reason}${item.cite ? ` _(\`${item.cite.cite}\` = ${JSON.stringify(item.cite.value)})_` : ""}`);
  }
  lines.push("");
  lines.push("## Content quality");
  lines.push("");
  if (review.quality_findings.length === 0) {
    lines.push("The review recorded no quoted copy problem: it read the sampled copy and found nothing it could quote.");
  } else {
    for (const finding of review.quality_findings) {
      lines.push(`- \`${finding.page}\` — **${finding.kind}.** “${finding.quote}” — ${finding.note}`);
    }
  }
  lines.push("");
  lines.push("## Last month");
  lines.push("");
  lines.push(review.last_month_verdict);
  lines.push("");
  lines.push("## Open cards");
  lines.push("");
  const titles = new Map(input.openCards.map((card) => [card.id, card.title]));
  const placed = new Map(review.card_placements.map((placement) => [placement.card_id, placement]));
  for (const card of input.openCards) {
    const placement = placed.get(card.id);
    const label = placement ? placement.placement : "NOT PLACED";
    const extra = placement?.initiative_key ? ` → \`${placement.initiative_key}\`` : "";
    const story = card.story?.label ? ` [story: ${card.story.label}]` : "";
    lines.push(`- \`${card.id}\`${story} **${placement ? label : label}**${extra} — ${placement?.reason ?? "the review did not place this card"}`);
  }
  const unknown = review.card_placements.filter((placement) => !titles.has(placement.card_id));
  if (unknown.length > 0) {
    lines.push("");
    lines.push("Placements for cards that are not open: " + unknown.map((placement) => `\`${placement.card_id}\` (${placement.placement})`).join(", "));
  }
  lines.push("");
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL ?? "";
  const name = databaseName(url);
  if (args.write && name === "crawlseo" && !args.allowProductionDb) {
    throw new Error(
      `refusing to write a review into the production database (${name}); point DATABASE_URL at a clone, or pass --no-write`
    );
  }
  if (!name) throw new Error("DATABASE_URL is not set");

  const cutoff = cutoffDate(args.cutoff);
  const site = (await db.site.findFirst({
    where: args.site.includes(".") ? { domain: args.site } : { id: args.site },
    select: { id: true, domain: true, projectId: true },
  })) as { id: string; domain: string; projectId: string | null } | null;
  if (!site) throw new Error(`site not found: ${args.site}`);
  if (!site.projectId) throw new Error(`site ${site.domain} has no project`);

  console.log(`replay: ${site.domain} as of ${args.cutoff} on database ${name} (write=${args.write})`);

  const logInputs = (inputs: Awaited<ReturnType<typeof loadMonthlyReviewInputs>>) => {
    const { brief, pack, openCards } = inputs;
    console.log(`brief: language=${brief.language} country=${brief.country} facts=${brief.facts.length} withheld=${brief.withheldFields.length}`);
    const brandscript = (pack as unknown as { brandscript?: { status?: string; label?: string } }).brandscript;
    console.log(
      `brandscript: ${brandscript?.status ?? "none"} (${brandscript?.label ?? "none"}); labeled cards=${openCards.filter((card) => card.story?.label).length}/${openCards.length}`
    );
    const packBytes = JSON.stringify(pack).length;
    console.log(
      `pack: ${packBytes} bytes, months=${pack.period.months.length}, months_with_data=${pack.coverage.months_with_data}, ` +
        `gsc=${pack.coverage.gsc_source} (${pack.coverage.gsc_first_day}…${pack.coverage.gsc_last_day}, days=${pack.coverage.gsc_days}` +
        `${pack.coverage.gsc_error ? `, error=${pack.coverage.gsc_error.slice(0, 120)}` : ""}), ` +
        `segments=${pack.trends.segments.map((segment) => `${segment.segment}:${segment.assigned_pages}`).join(",") || "none"}, ` +
        `unassigned=${pack.trends.unassigned.pages} (${Math.round(pack.trends.unassigned.share_of_pages * 100)}%), ` +
        `losers=${pack.movers.losers.length}/${pack.movers.losers_total}, winners=${pack.movers.winners.length}/${pack.movers.winners_total}, ` +
        `ga4=${pack.ga4.status}, lead_pages=${Array.isArray((pack.ga4 as { lead_pages?: unknown[] }).lead_pages) ? (pack.ga4 as { lead_pages: unknown[] }).lead_pages.length : 0}, ` +
        `aeo=${pack.aeo.observations}, page_text=${pack.page_text.pages.length}, truncations=${pack.truncations.length}`
    );
    console.log(`open cards as of ${args.cutoff}: ${openCards.length}`);
    const packChars = JSON.stringify(Object.fromEntries(Object.entries(pack).filter(([key]) => key !== "citations"))).length;
    console.log(
      `prompt: pack=${packChars} brief=${JSON.stringify(brief).length} cards=${JSON.stringify(openCards).length} ` +
        `total=${packChars + JSON.stringify(brief).length + JSON.stringify(openCards).length} chars`
    );
  };

  if (args.dryPack) {
    const inputs = await loadMonthlyReviewInputs({ db: db as never, siteId: site.id, cutoff });
    logInputs(inputs);
    const path = resolve(args.out ?? `/tmp/monthly-review-pack-${args.cutoff}.json`);
    writeFileSync(path, JSON.stringify(inputs.pack, null, 1));
    console.log(`pack written to ${path}`);
    return;
  }

  /** Every transport attempt, so a refused or malformed answer is visible after the run. */
  const attempts: string[] = [];
  // Same chain and transport as production: AI Gateway when configured, then
  // the shared analyst model for each provider. No opencode credential store.
  const outcome = await runMonthlySiteReview({
    db: db as never,
    siteId: site.id,
    cutoff,
    model: args.model,
    deadlineMinutes: args.minutes,
    save: args.write,
    onInputs: (inputs) => {
      logInputs(inputs);
    },
    onChain: (chain) => {
      console.log(
        `chain: ${chain.map((config) => `${config.provider ?? "configured"}=${config.model}`).join(" -> ")}`
      );
    },
    onAttempt: (record) => {
      const line = `${new Date().toISOString()} attempt ${record.attempt} ${record.status}${record.provider ? ` [${record.provider}]` : ""}${record.error ? ` ${record.error}` : ""}`;
      attempts.push(line);
      if (record.status === "error" && record.responseText) attempts.push(`  body: ${record.responseText.slice(0, 3_000)}`);
      console.log(`  ${line}`);
      if (record.status === "error" && record.responseText) console.log(`  body: ${record.responseText.slice(0, 600)}`);
    },
    onTurn: (turn) => {
      console.log(`  turn ${turn.index}: ${turn.toolCalls.length ? turn.toolCalls.join(",") : "no tools"} (${turn.bytes} bytes of results)`);
    },
    onRepair: (issues) => {
      console.log(`  repair: ${issues.length} issue(s)`);
      for (const issue of issues.slice(0, 12)) console.log(`    ${issue.path}: ${issue.message}`);
    },
  });
  const { pack, openCards, run, stored } = outcome;

  const elapsed = Math.round(outcome.elapsedMs / 1000);
  console.log(
    `run: status=${run.status} turns=${run.turns} prompt=${run.promptChars} chars tools=${run.spend.toolCalls} paid=${run.spend.paidCalls} ` +
      `dataforseo=${money(run.spend.costMicros)} model=${money(run.usage.costMicros)} ` +
      `tokens=${run.usage.promptTokens}/${run.usage.completionTokens} ` +
      `answered=${run.provider ? `${run.provider}/` : ""}${run.model} in ${elapsed}s`
  );
  if (run.issues.length > 0) {
    console.log("issues:");
    for (const issue of run.issues.slice(0, 40)) console.log(`  ${issue.path}: ${issue.message}`);
  }

  if (args.write && stored) {
    console.log(`stored review ${stored.id} (${stored.status}) with ${stored.status === "valid" ? "its initiatives" : "no initiatives"}`);
  }

  if (run.status !== "valid" || !run.review) {
    const failedPath = resolve(
      (args.out ?? defaultReplayOut(site.domain, args.cutoff)).replace(/\.md$/i, ".failed.json"),
    );
    mkdirSync(dirname(failedPath), { recursive: true });
    writeFileSync(failedPath, JSON.stringify({ issues: run.issues, raw: run.raw }, null, 2));
    console.log(`no markdown written: the review did not validate; failed answer saved to ${failedPath}`);
    process.exitCode = 1;
    return;
  }

  const markdown = reviewMarkdown({
    site: site.domain,
    cutoff: args.cutoff,
    model: run.model,
    review: run.review,
    pack,
    spend: run.spend,
    usage: run.usage,
    turns: run.turns,
    openCards,
  });
  const outPath = resolve(args.out ?? defaultReplayOut(site.domain, args.cutoff));
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, markdown);
  console.log(`review written to ${outPath}`);
}

/** Replays stay out of the repository unless `--out` says otherwise. */
function defaultReplayOut(domain: string, cutoff: string): string {
  return join(tmpdir(), "crawlseo-replays", `${domain}-monthly-review-${cutoff}.md`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
