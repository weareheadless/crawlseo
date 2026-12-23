import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Guard for the one item wave 6 leaves open: the legacy run families.
 *
 * The legacy run families still carry job bookkeeping — status, idempotency,
 * caps, parent linkage — so they cannot be dropped until DS-02 moves that onto
 * ResearchRun. This test fails if someone drops them first.
 */

const schema = readFileSync("prisma/schema.prisma", "utf8");

const LEGACY_RUN_MODELS = ["ArticleKeywordResearchRun", "SeoResearchRun", "SeoResearchTask"];

describe("DS-02 run family guard", () => {
  it("keeps the legacy run models in the schema until the unification lands", () => {
    for (const model of LEGACY_RUN_MODELS) {
      expect(schema, `${model} was removed before DS-02 moved its bookkeeping`).toContain(`model ${model} `);
    }
  });

  it("keeps the spine's run model that they are being unified into", () => {
    expect(schema).toContain("model ResearchRun ");
  });

  it("still reports the families as growing, so the status cannot silently claim completion", async () => {
    const { auditLegacyWriters, scheduledWriters, writersByTable } = await import("../scripts/legacy-writer-audit");
    const findings = await auditLegacyWriters();
    const byTable = writersByTable(await scheduledWriters(findings));
    // While the unification is not built, at least one family must still show a
    // scheduled create; when it lands, update this test with it.
    const growing = LEGACY_RUN_MODELS.filter((model) =>
      (byTable[model.charAt(0).toLowerCase() + model.slice(1)] ?? []).some((writer) => writer.operation === "create")
    );
    expect(growing.length).toBeGreaterThan(0);
  });
});
