import { describe, expect, it, vi } from "vitest";

import { researchCandidateQueries, demandCandidateSince, DEMAND_CANDIDATE_WINDOW_DAYS } from "@/lib/research/demand-candidates";
import { planKeywordCandidates, RESEARCH_CANDIDATE_RESERVE_SHARE } from "@/lib/research/monthly-bundle";
import type { TopicTaxonomy } from "@/lib/research/topic-taxonomy";

/**
 * Research demand becomes paid measurement through two pure-ish steps: the
 * candidate reader and the pool merge. Both are asserted here, because a phrase
 * that research observed but the planner never buys is the loop staying broken.
 */

const taxonomy = {
  version: 1,
  proposedBy: "human",
  model: null,
  generatedAt: "2026-11-01T00:00:00.000Z",
  topics: [{
    id: "topic-lampes",
    kind: "service",
    label: "Lampes artisanales",
    intent: "commercial",
    relevance: "high",
    coverageKind: "service",
    offerKey: "lampes",
    rationale: "The offer the business sells.",
    requireAny: ["lampe", "lampes", "abat-jour"],
    terms: ["lampe", "lampes", "abat-jour"],
    pageTerms: ["lampes"],
    actionHint: "Add a page for the offer.",
  }],
  pageTypeRules: [],
  excludePaths: [],
  newsQueries: [],
  summary: null,
} as unknown as TopicTaxonomy;

const evidence = (dimensions: Record<string, unknown>, observedAt: string) => ({
  id: `evidence-${observedAt}`,
  dimensions,
  observedAt: new Date(observedAt),
});

function candidateDb(rows: ReturnType<typeof evidence>[], findings: Array<{
  id: string;
  runId: string;
  primaryQuery: string | null;
  demandQueries: string[];
  evidenceSourceIds: string[];
  projectId?: string;
  siteId?: string;
}> = [], sources: Array<{ id: string; runId: string }> = []) {
  return {
    evidenceRecord: { findMany: vi.fn(async () => rows) },
    researchFinding: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] } } }) =>
        findings.filter((finding) => args.where.id.in.includes(finding.id) &&
          (finding.projectId ?? "p1") === "p1" && (finding.siteId ?? "s1") === "s1")),
    },
    researchSource: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] } } }) =>
        sources.filter((source) => args.where.id.in.includes(source.id))),
    },
  };
}

describe("research demand candidates", () => {
  it("collects the finding's phrase and its other forms, gated by the taxonomy", async () => {
    const db = candidateDb([
          evidence({ findingId: "finding-1", sourceIds: ["source-1"], market: "France, Normandie", language: "fr", query: "abat jour sur mesure", demandQueries: ["lampe artisanale", "hospital near me"] }, "2026-11-20T10:00:00Z"),
          evidence({ findingId: "finding-2", sourceIds: ["source-2"], market: "France, Normandie", language: "fr", query: "délai de livraison" }, "2026-11-19T10:00:00Z"),
        ], [
          { id: "finding-1", runId: "run-1", primaryQuery: "abat jour sur mesure", demandQueries: ["lampe artisanale"], evidenceSourceIds: ["source-1"] },
          { id: "finding-2", runId: "run-2", primaryQuery: "délai de livraison", demandQueries: [], evidenceSourceIds: ["source-2"] },
        ], [{ id: "source-1", runId: "run-1" }, { id: "source-2", runId: "run-2" }]);

    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1",
      siteId: "s1",
      since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")),
      taxonomy,
      market: "France, Normandie",
      language: "fr",
      locale: "fr:2250",
    });

    expect(selection.candidates).toEqual(["abat jour sur mesure", "lampe artisanale"]);
    expect(selection.unclaimed).toEqual(["hospital near me", "délai de livraison"]);
    expect(selection.available).toBe(4);
    expect(selection.omitted).toBe(0);
    expect(selection.purchases[0]).toEqual({ query: "abat jour sur mesure", evidenceId: "evidence-2026-11-20T10:00:00Z", locale: "fr:2250" });
    // The window is part of the query, not a filter applied afterwards.
    const args = (db.evidenceRecord.findMany as ReturnType<typeof vi.fn>).mock.calls[0][0] as { where: { observedAt: { gte: Date } } };
    expect(args.where.observedAt.gte).toBeInstanceOf(Date);
  });

  it("treats every form as unclaimed while no taxonomy is approved", async () => {
    const db = { evidenceRecord: { findMany: vi.fn(async () => [evidence({ query: "lampe artisanale" }, "2026-11-20T10:00:00Z")]) } };
    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1", siteId: "s1", since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")), taxonomy: null, market: "France, Normandie", locale: "fr:2250",
    });
    expect(selection.candidates).toEqual([]);
    expect(selection.unclaimed).toEqual(["lampe artisanale"]);
  });

  it("deduplicates wording that differs only in case or spacing and bounds the list", async () => {
    const db = candidateDb([evidence({
           findingId: "finding-1", sourceIds: ["source-1"], market: "France, Normandie", language: "fr",
           query: "Abat  Jour  Sur Mesure",
           demandQueries: ["abat jour sur mesure", "lampe artisanale", "abat jour artisanal"],
        }, "2026-11-20T10:00:00Z")], [{
          id: "finding-1", runId: "run-1", primaryQuery: "Abat  Jour  Sur Mesure",
          demandQueries: ["abat jour sur mesure", "lampe artisanale", "abat jour artisanal"],
          evidenceSourceIds: ["source-1"],
        }], [{ id: "source-1", runId: "run-1" }]);
    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1", siteId: "s1", since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")), taxonomy, market: "France, Normandie", language: "fr", locale: "fr:2250", limit: 2,
    });
    expect(selection.candidates).toEqual(["Abat Jour Sur Mesure", "lampe artisanale", "abat jour artisanal"]);
    expect(selection.omitted).toBe(1);
  });

  it("keeps long and Unicode forms and deduplicates only canonical keyword identity", async () => {
    const longForm = `${"лампа ".repeat(16)}artisanale`;
    const db = {
      evidenceRecord: {
        findMany: vi.fn(async () => [evidence({
          query: "東京・カフェ",
          demandQueries: ["東京・カフェ", "東京 カフェ", longForm, "कल", "काल", "   "],
        }, "2026-11-20T10:00:00Z")]),
      },
    };
    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1", siteId: "s1", since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")),
      taxonomy: null, limit: 10,
    });

    expect(selection.unclaimed).toEqual(["東京・カフェ", "東京 カフェ", longForm, "कल", "काल"]);
    expect(selection.available).toBe(5);
    expect(selection.omitted).toBe(0);
  });

  it("does not purchase a claimed form when its source attribution is blank", async () => {
    const db = candidateDb([evidence({
          findingId: "finding-blank-source",
          sourceIds: ["  ", "\t"],
          market: "France, Normandie",
          language: "fr",
          query: "lampe artisanale",
        }, "2026-11-20T10:00:00Z")], [{
          id: "finding-blank-source", runId: "run-blank", primaryQuery: "lampe artisanale",
          demandQueries: [], evidenceSourceIds: [],
        }]);
    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1", siteId: "s1", since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")),
      taxonomy, market: "France, Normandie", language: "fr", locale: "fr:2250",
    });

    expect(selection.candidates).toEqual(["lampe artisanale"]);
    expect(selection.purchases).toEqual([]);
    expect(selection.scopeExcludedQueries).toEqual(["lampe artisanale"]);
    expect(selection.scopeExcluded).toBe(1);
  });

  it("rejects stale findings and forms not present on their claimed finding", async () => {
    const db = candidateDb([
      evidence({ findingId: "stale", sourceIds: ["source-1"], market: "France, Normandie", language: "fr", query: "lampe artisanale" }, "2026-11-20T10:00:00Z"),
      evidence({ findingId: "real", sourceIds: ["source-1"], market: "France, Normandie", language: "fr", query: "lampe artisanale" }, "2026-11-19T10:00:00Z"),
    ], [{
      id: "real", runId: "run-1", primaryQuery: "lampe en bois", demandQueries: [], evidenceSourceIds: ["source-1"],
    }], [{ id: "source-1", runId: "run-1" }]);
    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1", siteId: "s1", since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")),
      taxonomy, market: "France, Normandie", language: "fr", locale: "fr:2250",
    });

    expect(selection.purchases).toEqual([]);
    expect(selection.scopeExcluded).toBe(1);
  });

  it("rejects a source claimed by a finding when the real source belongs to another run", async () => {
    const db = candidateDb([
      evidence({ findingId: "finding-1", sourceIds: ["source-1"], market: "France, Normandie", language: "fr", query: "lampe artisanale" }, "2026-11-20T10:00:00Z"),
    ], [{
      id: "finding-1", runId: "run-1", primaryQuery: "lampe artisanale", demandQueries: [], evidenceSourceIds: ["source-1"],
    }], [{ id: "source-1", runId: "run-2" }]);
    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1", siteId: "s1", since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")),
      taxonomy, market: "France, Normandie", language: "fr", locale: "fr:2250",
    });

    expect(selection.purchases).toEqual([]);
    expect(selection.scopeExcluded).toBe(1);
  });

  it("uses an older scoped duplicate when a newer duplicate is unscoped or foreign", async () => {
    const db = candidateDb([
          evidence({ findingId: "new-foreign", sourceIds: ["source-x"], market: "United Kingdom", language: "en", query: "lampe artisanale" }, "2026-11-20T10:00:00Z"),
          evidence({ findingId: "new-unscoped", query: "lampe artisanale" }, "2026-11-19T10:00:00Z"),
          evidence({ findingId: "older-scoped", sourceIds: ["source-1"], market: "France, Normandie", language: "fr", query: "Lampe Artisanale" }, "2026-11-18T10:00:00Z"),
        ], [
          { id: "new-foreign", runId: "run-foreign", primaryQuery: "lampe artisanale", demandQueries: [], evidenceSourceIds: ["source-x"] },
          { id: "older-scoped", runId: "run-older", primaryQuery: "Lampe Artisanale", demandQueries: [], evidenceSourceIds: ["source-1"] },
        ], [{ id: "source-x", runId: "run-foreign" }, { id: "source-1", runId: "run-older" }]);
    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1", siteId: "s1", since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")),
      taxonomy, market: "France, Normandie", language: "fr", locale: "fr:2250", locationCode: 2250,
    });
    expect(selection.candidates).toEqual(["lampe artisanale"]);
    expect(selection.purchases).toEqual([{
      query: "Lampe Artisanale", evidenceId: "evidence-2026-11-18T10:00:00Z", locale: "fr:2250",
    }]);
    expect(selection.scopeExcluded).toBe(0);
    expect(selection.scopeExcludedQueries).toEqual([]);
  });

  it("rejects an otherwise matching finding when its recorded provider locale disagrees", async () => {
    const db = candidateDb([
          evidence({
            findingId: "finding-locale-mismatch", sourceIds: ["source-1"],
            market: "France, Normandie", language: "fr",
            providerLanguageCode: "en", providerLocationCode: 2826, locale: "en:2826",
            query: "lampe artisanale",
          }, "2026-11-20T10:00:00Z"),
        ], [{
          id: "finding-locale-mismatch", runId: "run-locale", primaryQuery: "lampe artisanale",
          demandQueries: [], evidenceSourceIds: ["source-1"],
        }], [{ id: "source-1", runId: "run-locale" }]);
    const selection = await researchCandidateQueries(db as never, {
      projectId: "p1", siteId: "s1", since: demandCandidateSince(new Date("2026-11-21T00:00:00Z")),
      taxonomy, market: "France, Normandie", language: "fr", locale: "fr:2250", locationCode: 2250,
    });
    expect(selection.candidates).toEqual(["lampe artisanale"]);
    expect(selection.purchases).toEqual([]);
    expect(selection.scopeExcluded).toBe(1);
  });

  it("uses a named 120-day window", () => {
    const since = demandCandidateSince(new Date("2026-11-21T00:00:00Z"));
    expect(DEMAND_CANDIDATE_WINDOW_DAYS).toBe(120);
    expect(since.toISOString()).toBe("2026-07-24T00:00:00.000Z");
  });
});

describe("keyword candidate pool", () => {
  it("reserves a share of the cap for research forms and keeps proven demand after them", () => {
    const researchClaimed = ["abat jour sur mesure", "lampe artisanale", "abat jour artisanal", "lampe en gres"];
    const inMarket = ["lampe", "lampes lyon"];
    const plan = planKeywordCandidates({ researchClaimed, inMarket, cap: 10 });

    // floor(10 * 0.2) = 2 forms reserved.
    expect(RESEARCH_CANDIDATE_RESERVE_SHARE).toBe(0.2);
    expect(plan.researchReserved).toBe(2);
    expect(plan.researchOmitted).toBe(2);
    expect(plan.ordered.slice(0, 2)).toEqual(["abat jour sur mesure", "lampe artisanale"]);
    expect(plan.ordered.slice(2, 4)).toEqual(inMarket);
    expect(plan.ordered).toEqual([
      "abat jour sur mesure", "lampe artisanale", "lampe", "lampes lyon",
      "abat jour artisanal", "lampe en gres",
    ]);
  });

  it("collapses a duplicate to one paid query", () => {
    const plan = planKeywordCandidates({
      researchClaimed: ["lampe artisanale"],
      inMarket: ["Lampe  Artisanale", "lampes lyon"],
      cap: 5,
    });
    expect(plan.ordered).toEqual(["lampe artisanale", "lampes lyon"]);
  });

  it("buys nothing extra when research observed nothing", () => {
    const plan = planKeywordCandidates({ researchClaimed: [], inMarket: ["lampe"], cap: 30 });
    expect(plan.ordered).toEqual(["lampe"]);
    expect(plan.researchReserved).toBe(0);
    expect(plan.researchOmitted).toBe(0);
  });
});
