/**
 * Blind replay of the monthly review (§2) for one site as of one date.
 *
 * This is the acceptance harness for docs/opportunities-improvement-plan.md: it
 * builds the data pack exactly as the scheduled job would, hands it to a strong
 * model with the read-only tools, validates the answer, stores it, and writes the
 * review to markdown so a human can judge it against the plan's criteria.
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
 *     [--model openai/gpt-5.6-sol] [--out docs/reviews/x.md] \
 *     [--dry-pack] [--no-write] [--minutes 45]
 */
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { DATAFORSEO_LOCATION_CODES } from "@/lib/dataforseo/locale";
import { db } from "@/lib/db";
import { buildSiteBrief } from "@/lib/site/brief";
import { runMonthlyReview } from "@/lib/reports/monthly-review-analyst";
import type { MonthlyReview, OpenCard } from "@/lib/reports/monthly-review-analyst";
import { buildMonthlyReviewPack } from "@/lib/reports/monthly-site-review-pack";
import { saveMonthlyReview } from "@/lib/reports/monthly-review-store";

type Args = {
  site: string;
  cutoff: string;
  model: string;
  provider: string;
  baseUrl: string;
  out: string | null;
  dryPack: boolean;
  write: boolean;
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
    model: values.model ?? process.env.REPLAY_MODEL ?? "gpt-5.6-sol",
    provider: values.provider ?? process.env.REPLAY_PROVIDER ?? "open-design",
    baseUrl: values["base-url"] ?? process.env.REPLAY_BASE_URL ?? "https://amr-link.open-design.ai/v1",
    out: values.out ?? null,
    dryPack: flags.has("dry-pack"),
    write: !flags.has("no-write"),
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

/** The provider key the host already holds, read from opencode's own stores; never printed. */
function resolveChatKey(provider: string): string {
  const fromEnv = process.env.REPLAY_API_KEY?.trim() ?? process.env.OPENROUTER_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const path = "/home/admin/.local/share/opencode/auth.json";
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, { key?: string; type?: string } | undefined>;
  if (parsed[provider]?.key) return parsed[provider]!.key!;
  // Some providers are connected through OpenChamber's credential store rather
  // than the CLI's auth file. The row holds the same `{type:"key",key:"…"}` JSON.
  const dbPath = "/home/admin/.local/share/opencode/opencode.db";
  if (existsSync(dbPath) && /^[a-z0-9-]+$/.test(provider)) {
    const value = execFileSync(
      "sqlite3",
      ["-readonly", dbPath, `select value from credential where integration_id = '${provider}' and active = 1 order by time_updated desc limit 1;`],
      { encoding: "utf8" }
    ).trim();
    if (value) {
      const parsedValue = JSON.parse(value) as { key?: string };
      if (parsedValue.key) return parsedValue.key;
    }
  }
  throw new Error(`no key for provider ${provider}: set REPLAY_API_KEY or connect it in opencode`);
}

function cutoffDate(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`--cutoff must be YYYY-MM-DD, got ${value}`);
  return new Date(`${value}T23:59:59.999Z`);
}

function money(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

function claimLines(title: string, claims: Array<{ statement: string; cite: string; value: number | string }>, depth = 0): string[] {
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
  pack: { period?: { start?: string; months?: string[] }; coverage?: { months_with_data?: number; gsc_first_day?: string | null } };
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
    lines.push(`- \`${card.id}\` **${placement ? label : label}**${extra} — ${placement?.reason ?? "the review did not place this card"}`);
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
  if (args.write && name === "crawlseo") {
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

  const brief = await buildSiteBrief(db as never, site.id);
  console.log(`brief: language=${brief.language} country=${brief.country} facts=${brief.facts.length} withheld=${brief.withheldFields.length}`);

  const pack = await buildMonthlyReviewPack({
    projectId: site.projectId,
    siteId: site.id,
    cutoff,
  });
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

  if (args.dryPack) {
    const path = resolve(args.out ?? `/tmp/monthly-review-pack-${args.cutoff}.json`);
    writeFileSync(path, JSON.stringify(pack, null, 1));
    console.log(`pack written to ${path}`);
    return;
  }

  const cardRows = (await db.opportunity.findMany({
    where: {
      projectId: site.projectId,
      status: { in: ["detected", "accepted", "in_progress"] },
      firstDetectedAt: { lte: cutoff },
    },
    orderBy: [{ firstDetectedAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      title: true,
      summary: true,
      type: true,
      dimension: true,
      status: true,
      scoreValue: true,
      detectedBy: true,
      firstDetectedAt: true,
    },
  })) as Array<{
    id: string;
    title: string;
    summary: string;
    type: string;
    dimension: string;
    status: string;
    scoreValue: number | null;
    detectedBy: string;
    firstDetectedAt: Date;
  }>;

  const openCards: OpenCard[] = cardRows.map((card) => ({
    id: card.id,
    title: card.title,
    summary: card.summary,
    type: card.type,
    dimension: card.dimension,
    status: card.status,
    scoreValue: card.scoreValue,
    detectedBy: card.detectedBy,
    firstDetectedAt: card.firstDetectedAt.toISOString().slice(0, 10),
  }));
  console.log(`open cards as of ${args.cutoff}: ${openCards.length}`);

  const country = brief.country?.toUpperCase() ?? "";
  const locationCode = DATAFORSEO_LOCATION_CODES[country] ?? DATAFORSEO_LOCATION_CODES.MX!;

  const started = Date.now();
  const packChars = JSON.stringify(Object.fromEntries(Object.entries(pack).filter(([key]) => key !== "citations"))).length;
  console.log(
    `prompt: pack=${packChars} brief=${JSON.stringify(brief).length} cards=${JSON.stringify(openCards).length} ` +
      `total=${packChars + JSON.stringify(brief).length + JSON.stringify(openCards).length} chars`
  );
  /** Every transport attempt, so a refused or malformed answer is visible after the run. */
  const attempts: string[] = [];
  const run = await runMonthlyReview({
    projectId: site.projectId,
    siteId: site.id,
    cutoff,
    pack,
    openCards,
    brief,
    config: {
      apiKey: resolveChatKey(args.provider),
      baseUrl: args.baseUrl,
      model: args.model,
    },
    onAttempt: (record) => {
      const line = `${new Date().toISOString()} attempt ${record.attempt} ${record.status}${record.error ? ` ${record.error}` : ""}`;
      attempts.push(line);
      if (record.status === "error" && record.responseText) attempts.push(`  body: ${record.responseText.slice(0, 3_000)}`);
      console.log(`  ${line}`);
      if (record.status === "error" && record.responseText) console.log(`  body: ${record.responseText.slice(0, 600)}`);
    },
    deps: {
      db: db as never,
      projectId: site.projectId,
      siteId: site.id,
      cutoff,
      languageCode: brief.language,
      locationCode,
    },
    deadlineAt: started + args.minutes * 60 * 1000,
    onTurn: (turn) => {
      console.log(`  turn ${turn.index}: ${turn.toolCalls.length ? turn.toolCalls.join(",") : "no tools"} (${turn.bytes} bytes of results)`);
    },
    onRepair: (issues) => {
      console.log(`  repair: ${issues.length} issue(s)`);
      for (const issue of issues.slice(0, 12)) console.log(`    ${issue.path}: ${issue.message}`);
    },
  });

  const elapsed = Math.round((Date.now() - started) / 1000);
  console.log(
    `run: status=${run.status} turns=${run.turns} prompt=${run.promptChars} chars tools=${run.spend.toolCalls} paid=${run.spend.paidCalls} ` +
      `dataforseo=${money(run.spend.costMicros)} model=${money(run.usage.costMicros)} ` +
      `tokens=${run.usage.promptTokens}/${run.usage.completionTokens} in ${elapsed}s`
  );
  if (run.issues.length > 0) {
    console.log("issues:");
    for (const issue of run.issues.slice(0, 40)) console.log(`  ${issue.path}: ${issue.message}`);
  }

  if (args.write) {
    const stored = await saveMonthlyReview({
      db: db as never,
      projectId: site.projectId,
      siteId: site.id,
      cutoff,
      periodStart: new Date(`${pack.period.start}T00:00:00.000Z`),
      pack,
      run,
    });
    console.log(`stored review ${stored.id} (${stored.status}) with ${stored.status === "valid" ? "its initiatives" : "no initiatives"}`);
  }

  if (run.status !== "valid" || !run.review) {
    console.log("no markdown written: the review did not validate");
    process.exitCode = 1;
    return;
  }

  const markdown = reviewMarkdown({
    site: site.domain,
    cutoff: args.cutoff,
    model: args.model,
    review: run.review,
    pack,
    spend: run.spend,
    usage: run.usage,
    turns: run.turns,
    openCards,
  });
  const outPath = resolve(args.out ?? `docs/reviews/${site.domain}-monthly-review-${args.cutoff}.md`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, markdown);
  console.log(`review written to ${outPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
