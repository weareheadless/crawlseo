/**
 * Print the research plan for the three synthetic smoke charters.
 *
 *   npx tsx scripts/research-smoke.ts
 *   npx tsx scripts/research-smoke.ts --fixture local-plumber
 *   npx tsx scripts/research-smoke.ts --prompt-only --fixture b2b-consultancy
 *   npx tsx scripts/research-smoke.ts --out /tmp/research-smoke
 *
 * These are three synthetic charters, not customers: invented businesses on
 * `.example` domains with a frozen evidence packet. The lead reads the output
 * against three pass questions — is each question specific to that business,
 * does it name a source and a decision, and would at least two of six findings
 * produce a page or post the owner would publish?
 *
 * It is DB-free and writes no rows. `--prompt-only` prints the exact prompt and
 * spends nothing at all; a normal run spends one model call per fixture, so
 * three in total.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

function flag(name: string): boolean {
  return process.argv.includes(name);
}

function value(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function bullet(label: string, values: string[] | null | undefined): string {
  return `${label}: ${values && values.length ? values.join(", ") : "none"}`;
}

function printPrompt(key: string, prompt: { system: string; user: string }): void {
  process.stdout.write(`\n===== ${key}: system =====\n${prompt.system}\n`);
  process.stdout.write(`\n===== ${key}: user =====\n${prompt.user}\n`);
}

async function main() {
  const { buildResearchPlan, buildResearchPlanPrompt } = await import("@/lib/research/plan");
  const { RESEARCH_SMOKE_CHARTERS } = await import("@/lib/research/smoke-charters");

  const only = value("--fixture");
  const promptOnly = flag("--prompt-only");
  const outDir = value("--out");
  if (only && !RESEARCH_SMOKE_CHARTERS.some((charter) => charter.key === only)) {
    throw new Error(
      `No smoke charter "${only}". Fixtures: ${RESEARCH_SMOKE_CHARTERS.map((charter) => charter.key).join(", ")}`,
    );
  }
  const charters = only
    ? RESEARCH_SMOKE_CHARTERS.filter((charter) => charter.key === only)
    : RESEARCH_SMOKE_CHARTERS;

  if (outDir) await mkdir(outDir, { recursive: true });

  if (promptOnly) {
    process.stdout.write(
      `Prompt only: ${charters.length} fixture(s), no model call, no rows written.\n`,
    );
    for (const charter of charters) {
      const prompt = buildResearchPlanPrompt(charter.input);
      printPrompt(charter.key, prompt);
      if (outDir) {
        const file = path.join(outDir, `${charter.key}.prompt.json`);
        await writeFile(
          file,
          `${JSON.stringify({ fixture: charter.key, label: charter.label, ...prompt }, null, 2)}\n`,
          "utf8",
        );
        process.stdout.write(`\nwrote ${file}\n`);
      }
    }
    return;
  }

  const failures: string[] = [];
  for (const charter of charters) {
    process.stdout.write(`\n===== ${charter.key} =====\n${charter.label}\n`);
    try {
      const result = await buildResearchPlan(charter.input);
      process.stdout.write(`fixture: ${charter.key}\n`);
      process.stdout.write(`model: ${result.model ?? "unknown"}\n`);
      process.stdout.write(`attempts: ${result.attempts}\n`);
      process.stdout.write(
        result.dropped.length ? `dropped: ${result.dropped.join("; ")}\n` : "drops: none\n",
      );
      for (const question of result.plan.questions) {
        process.stdout.write(
          `\n${question.id} [${question.lens}, ${question.horizon}]\n` +
            `  question: ${question.question}\n` +
            `  segment: ${question.segment ?? "none"}\n` +
            `  whyNow: ${question.whyNow}\n` +
            `  ${bullet("sources", question.sources)}\n` +
            `  ${bullet("queries", question.queries)}\n` +
            `  ${bullet("competitors", question.competitors)}\n` +
            `  decision: ${question.decision}\n` +
            `  successMeasure: ${question.successMeasure}\n`,
        );
      }
      if (result.plan.notes) process.stdout.write(`\nnotes: ${result.plan.notes}\n`);
      if (result.plan.questions.length === 0) {
        failures.push(`${charter.key}: the plan had zero questions`);
      }
      if (outDir) {
        const file = path.join(outDir, `${charter.key}.json`);
        const output = {
          fixture: charter.key,
          label: charter.label,
          model: result.model,
          attempts: result.attempts,
          dropped: result.dropped,
          plan: result.plan,
        };
        await writeFile(file, `${JSON.stringify(output, null, 2)}\n`, "utf8");
        process.stdout.write(`\nwrote ${file}\n`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${charter.key}: ${message}`);
      process.stderr.write(`FAILED ${charter.key}: ${message}\n`);
    }
  }

  if (failures.length) {
    process.stderr.write(`\n${failures.length} fixture(s) failed:\n`);
    for (const failure of failures) process.stderr.write(`- ${failure}\n`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
