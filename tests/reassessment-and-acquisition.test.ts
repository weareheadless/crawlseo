import { describe, expect, it, vi } from "vitest";

import { deriveClaimFromFinding, reassessLegacyFindings } from "@/lib/research/reassess-findings";
import { planAcquisition } from "@/lib/funnel/acquisition";

/**
 * Legacy reassessment (§6) and acquisition fairness (§4).
 *
 * A finding bridged before the claim contract has no verification, so a
 * contradicted premise would stay on the board until the next research run. The
 * reassessment derives only two things mechanically, and both remove work.
 */

const inventory = [
  { type: "cities", pages: 13, sample: "https://site.test/cities/tulum" },
  { type: "property", pages: 439 },
  { type: "post", pages: 16 },
];

describe("legacy claim derivation", () => {
  it("reads an absence sentence that names an existing page type", () => {
    const derived = deriveClaimFromFinding(
      "The site does not articulate a city-level entry point that would match the aggregator.",
      inventory
    );
    expect(derived.claim?.kind).toBe("missing_page_type");
    expect(derived.claim?.pageType).toBe("cities");
  });

  it("does not derive a claim from a positive sentence", () => {
    const derived = deriveClaimFromFinding("The city pages explain prices by neighbourhood.", inventory);
    expect(derived.claim).toBeNull();
  });

  it("flags research whose own sources were off-topic", () => {
    const derived = deriveClaimFromFinding(
      "Corpus de sources hors sujet. Aucune source ne documente la tapisserie de siège.",
      inventory
    );
    expect(derived.sourcesUnusable).toBe(true);
  });

  it("does not name a page type that is too rare to be a pattern", () => {
    const derived = deriveClaimFromFinding("There is no comparison page.", [
      { type: "comparison", pages: 1 },
    ]);
    // The sentence still asserts absence, so it is verified against content — but
    // it must not be turned into a claim about a specific page type.
    expect(derived.claim?.kind).toBe("absent_offering");
    expect(derived.claim?.pageType).toBeNull();
  });
});

describe("reassessment", () => {
  // Every stored research_finding carries the finding it belongs to; a row without
  // one cannot be re-verified against a claim and is not a valid record.
  const findingRow = (id: string, dimensions: Record<string, string | null>) => ({
    id,
    observedAt: new Date("2026-10-01T00:00:00.000Z"),
    dimensions: { findingId: id, runId: "run-s", ...dimensions },
    metrics: {},
  });

  function mockDb(findings: Array<ReturnType<typeof findingRow>>) {
    const superseded: Array<{ id: string; dimensions: Record<string, unknown> }> = [];
    const db = {
      site: { findFirst: vi.fn(async (): Promise<{ id: string } | null> => ({ id: "s" })) },
      crawl: { findFirst: vi.fn(async () => ({ id: "c1", pagesFound: 40, maxPages: 500 })) },
      auditPage: {
        findMany: vi.fn(async () => [
          { url: "https://site.test/cities/tulum", title: "Tulum Market Analysis", contentText: "Tulum city market analysis and comparison of districts.", statusCode: 200 },
          { url: "https://site.test/cities/cancun", title: "Cancun Market Analysis", contentText: "Cancun city market analysis.", statusCode: 200 },
          { url: "https://site.test/cities/cozumel", title: "Cozumel Market Analysis", contentText: "Cozumel city market analysis.", statusCode: 200 },
          { url: "https://site.test/property/a", title: "A development", contentText: "A named development in Tulum.", statusCode: 200 },
        ]),
      },
      researchFinding: { findMany: vi.fn(), findFirst: vi.fn(async (args: { where: { id: string } }): Promise<{
        id: string; theme: string; summary: string; implication: null; verification: null;
      } | null> => ({
        id: args.where.id, theme: "City pages missing", summary: "City pages are absent.", implication: null, verification: null,
      })) },
      evidenceRecord: { findUnique: vi.fn(async (args: { where?: { id?: string } }) =>
        args.where?.id ? { projectId: "p", siteId: "s" } : null
      ),
        findMany: vi.fn(async () => findings),
        upsert: vi.fn(async () => ({ id: "new", kind: "research_finding", projectId: "p", siteId: "s", observedAt: new Date(), observationHash: "h", supersededById: null })),
        update: vi.fn(async (args: { where: { id: string } }) => {
          superseded.push({ id: args.where.id, dimensions: {} });
          return {};
        }),
      },
      rawProviderResponse: { findUnique: vi.fn() },
    };
    return { db, superseded };
  }

  it("re-verifies a finding that has none and records the outcome", async () => {
    const { db, superseded } = mockDb([
      findingRow("f1", { theme: "City pages missing", gapSummary: "The site does not articulate a city-level entry point.", findingType: "POSITIONING_GAP" }),
    ]);
    const result = await reassessLegacyFindings(db as never, { projectId: "p", siteId: "s" });
    expect(result.updated).toBe(1);
    expect(result.contradicted).toBe(1);
    expect(superseded).toHaveLength(1);
  });

  it("leaves an already-verified finding alone", async () => {
    const { db } = mockDb([
      findingRow("f1", { theme: "Done", verification: "supported" }),
    ]);
    const result = await reassessLegacyFindings(db as never, { projectId: "p", siteId: "s" });
    expect(result.updated).toBe(0);
  });

  it("scopes active evidence and its underlying finding to the requested project and site", async () => {
    const { db } = mockDb([
      findingRow("f1", { theme: "City pages missing", gapSummary: "The site does not articulate a city-level entry point." }),
    ]);
    await reassessLegacyFindings(db as never, { projectId: "p", siteId: "s" });
    expect(db.site.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "s", projectId: "p", retiredAt: null, project: { retiredAt: null } },
    }));
    expect(db.crawl.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { siteId: "s", status: "COMPLETED" },
    }));
    expect(db.evidenceRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: "p", siteId: "s", kind: "research_finding", supersededById: null },
    }));
    expect(db.researchFinding.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "f1", runId: "run-s", run: { projectId: "p", siteId: "s" } },
    }));
  });

  it.each<Record<string, string | null>>([
    { recommendationDecisionJson: "not valid json" },
    { recommendationPacketJson: "broken packet" },
    { recommendationFinalPacketJson: null },
  ])("preserves canonical archive fields even when the archive is broken: %o", async (archive) => {
    const { db, superseded } = mockDb([
      findingRow("f1", { theme: "City pages missing", ...archive }),
    ]);
    const result = await reassessLegacyFindings(db as never, { projectId: "p", siteId: "s" });
    expect(result.findings).toBe(0);
    expect(result.updated).toBe(0);
    expect(superseded).toHaveLength(0);
    expect(db.researchFinding.findFirst).not.toHaveBeenCalled();
  });

  it("does not assess or supersede a finding whose run is outside the requested site", async () => {
    const { db, superseded } = mockDb([
      findingRow("f1", { theme: "City pages missing" }),
    ]);
    db.researchFinding.findFirst.mockResolvedValueOnce(null);
    const result = await reassessLegacyFindings(db as never, { projectId: "p", siteId: "s" });
    expect(result.findings).toBe(0);
    expect(superseded).toHaveLength(0);
  });

  it("does not query research evidence for an inactive site", async () => {
    const { db, superseded } = mockDb([
      findingRow("f1", { theme: "City pages missing" }),
    ]);
    db.site.findFirst.mockResolvedValueOnce(null);
    const result = await reassessLegacyFindings(db as never, { projectId: "p", siteId: "s" });
    expect(result.findings).toBe(0);
    expect(db.crawl.findFirst).not.toHaveBeenCalled();
    expect(db.evidenceRecord.findMany).not.toHaveBeenCalled();
    expect(superseded).toHaveLength(0);
  });
});

describe("acquisition fairness", () => {
  const observed = Array.from({ length: 40 }, (_, index) => ({
    query: `incidental query ${index}`,
    url: "https://site.test/x",
    impressions: 1000 - index,
    clicks: 0,
    position: 9,
  }));

  it("reserves budget for customer-need queries when incidental traffic is abundant", () => {
    const plan = planAcquisition({
      observed,
      hypotheses: [{ query: "what closing costs will I pay", opportunityId: "o1" }],
      limit: 20,
    });
    expect(plan.requests.some((row) => row.reason === "research_hypothesis")).toBe(true);
  });

  it("does not pay again for a query the provider already answered with no data", () => {
    const plan = planAcquisition({
      observed: [{ query: "no volume phrase", url: "u", impressions: 50, clicks: 0, position: 9 }],
      noDataQueries: ["No Volume Phrase"],
    });
    expect(plan.requests).toHaveLength(0);
    expect(plan.skipped[0].reason).toContain("no data");
  });
});

describe("measurement cache identity", () => {
  const db = (rows: Array<{ dimensions: Record<string, unknown>; observedAt: Date }>) => ({
    evidenceRecord: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => rows) },
  });

  it.each(["s1", null])("never widens cache scope for site %s", async (siteId) => {
    const { measuredQueries } = await import("@/lib/funnel/acquisition");
    const client = db([]);
    await measuredQueries(client as never, "p1", siteId);
    expect(client.evidenceRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: "p1", siteId, kind: "keyword_metrics", supersededById: null }),
    }));
  });

  it("does not reuse a measurement bought for another market", async () => {
    const { measuredQueries } = await import("@/lib/funnel/acquisition");
    const cache = await measuredQueries(
      db([{ dimensions: { query: "abat-jour sur mesure", locale: "fr:2250" }, observedAt: new Date() }]) as never,
      "p1",
      "s1",
      new Date(),
      "en:2840"
    );
    expect(cache.fresh.size).toBe(0);
  });

  it("reuses a measurement bought for the same market", async () => {
    const { measuredQueries } = await import("@/lib/funnel/acquisition");
    const cache = await measuredQueries(
      db([{ dimensions: { query: "abat-jour sur mesure", locale: "fr:2250" }, observedAt: new Date() }]) as never,
      "p1",
      "s1",
      new Date(),
      "fr:2250"
    );
    expect(cache.fresh.has("abat-jour sur mesure")).toBe(true);
  });

  it("expires a measurement older than the TTL", async () => {
    const { measuredQueries, MEASUREMENT_TTL_DAYS } = await import("@/lib/funnel/acquisition");
    const old = new Date(Date.now() - (MEASUREMENT_TTL_DAYS + 1) * 86_400_000);
    const cache = await measuredQueries(
      db([{ dimensions: { query: "q", locale: "en:2840" }, observedAt: old }]) as never,
      "p1",
      "s1",
      new Date(),
      "en:2840"
    );
    expect(cache.fresh.size).toBe(0);
  });
});
