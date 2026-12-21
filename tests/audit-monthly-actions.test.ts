import { describe, expect, it } from "vitest";

import {
  auditMonthlyActions,
  legacyIdentity,
  normalizeAuditPage,
  normalizeAuditQuery,
  type AuditCardInput,
  type AuditInitiativeInput,
  type MonthlyActionAuditInput,
} from "@/lib/reports/monthly-action-audit";

const SITE = { id: "site-1", domain: "example.test" };

function proposal(target: { url: string; newAsset?: boolean }, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: "phase3-v1",
    source: "phase3-topic-map",
    lane: "content_business",
    kind: "update",
    readiness: "actionable",
    title: "Improve the guide",
    summary: "The guide misses the answer.",
    whyNow: null,
    evidenceRefs: [],
    target: { url: target.url, newAsset: target.newAsset ?? false, section: null },
    action: "Rewrite the guide's opening answer.",
    expectedOutcome: "The guide answers the query in the first paragraph.",
    effort: "small",
    confidence: null,
    confidenceReason: null,
    expiresAt: null,
    topicSlug: null,
    sources: [],
    critique: null,
    ...extra,
  };
}

function assessment(targets: Array<{ role: string; pageUrl: string }>, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: "recommendation-decision/2",
    readiness: "actionable",
    intervention: "update_page",
    change: "Add the missing comparison table.",
    targets,
    success: {
      measure: "The comparison table is present and the query earns clicks.",
      instrumentation: "available",
      rationale: "Search Console records clicks.",
    },
    ...extra,
  };
}

function card(overrides: Partial<AuditCardInput> & { id: string }): AuditCardInput {
  return {
    title: "A card",
    type: "O1_winnable_rank",
    status: "detected",
    dedupKey: "phase3:content_business:abc",
    initiativeId: null,
    recommendationDecision: null,
    scoreInputs: null,
    ...overrides,
  };
}

function initiative(overrides: Partial<AuditInitiativeInput> & { id: string; key: string }): AuditInitiativeInput {
  return {
    title: overrides.key,
    decision: "pending",
    pages: ["/a"],
    ...overrides,
  };
}

function input(overrides: Partial<MonthlyActionAuditInput> = {}): MonthlyActionAuditInput {
  return {
    site: SITE,
    review: {
      id: "review-1",
      cutoff: new Date("2026-12-21T23:59:59.999Z"),
      status: "valid",
      review: { card_placements: [] },
    },
    initiatives: [initiative({ id: "init-1", key: "init-one", pages: ["/guides/route"] })],
    cards: [],
    ...overrides,
  };
}

describe("monthly action audit", () => {
  it("matches initiative pages through canonical targets with fragment normalization and deduplicates queries", () => {
    const report = auditMonthlyActions(
      input({
        review: {
          id: "review-1",
          cutoff: new Date("2026-12-21T23:59:59.999Z"),
          status: "valid",
          review: {
            card_placements: [
              { card_id: "card-proposal", placement: "attached", initiative_key: "init-one", reason: "same work" },
              { card_id: "card-assessment", placement: "attached", initiative_key: "init-one", reason: "same work" },
              { card_id: "card-legacy", placement: "attached", initiative_key: "init-one", reason: "signal" },
            ],
          },
        },
        cards: [
          card({
            id: "card-proposal",
            initiativeId: "init-1",
            recommendationDecision: proposal(
              { url: "https://example.test/guides/route/#pricing" },
              { queries: ["Playa  Route", "playa route"] },
            ),
          }),
          card({
            id: "card-assessment",
            initiativeId: "init-1",
            type: "O13_user_pain_point",
            recommendationDecision: assessment([
              { role: "update", pageUrl: "https://example.test/guides/%72oute/#faq" },
            ]),
          }),
          card({
            id: "card-legacy",
            initiativeId: "init-1",
            type: "O2_striking_distance",
            dedupKey: "O2:playa route:https://example.test/guides/route#top",
          }),
        ],
        evidenceQueriesByCard: {
          "card-assessment": ["Playa Route", "Other Query", "  other   query  "],
        },
      }),
    );

    expect(report.summary.openCards).toBe(3);
    expect(report.summary.identityFallbackCards).toBe(1);
    const page = report.initiatives[0]!.pages[0]!;
    expect(page.pageKey).toBe("/guides/route");
    expect(page.matchingSignals.cards).toBe(3);
    expect(page.matchingSignals.attachedToInitiative).toBe(3);
    expect(page.matchingSignals.placedToInitiative).toBe(3);
    expect(page.matchingSignals.targetSources).toEqual({
      "canonical-helper": 2,
      "dedup-identity": 1,
    });
    expect(page.uniqueQueries).toEqual(["other query", "playa route"]);
    expect(page.matchingSignals.uniqueQueries).toBe(2);
    expect(page.matchingSignals.duplicateTarget).toBe(true);
    expect(page.duplicateTargets.map((entry) => entry.cardId).sort()).toEqual([
      "card-assessment",
      "card-legacy",
      "card-proposal",
    ]);
    expect(page.actionGaps.map((gap) => gap.cardId)).toEqual(["card-legacy"]);
    expect(page.measureGaps.map((gap) => gap.cardId)).toEqual(["card-legacy"]);
    expect(page.missingActions).toBe(false);
    expect(page.noMatchingSignals).toBe(false);
    expect(report.summary.actionReadyCards).toBe(2);
  });

  it("reports an initiative page with no matching card as missing actions and never matches by title", () => {
    const report = auditMonthlyActions(
      input({
        cards: [
          card({
            id: "title-only",
            title: "Rewrite /guides/route to win its query",
            dedupKey: "O13:legacy:cm123",
            type: "O13_user_pain_point",
            recommendationDecision: null,
          }),
        ],
      }),
    );

    const page = report.initiatives[0]!.pages[0]!;
    expect(page.matchingSignals.cards).toBe(0);
    expect(page.noMatchingSignals).toBe(true);
    expect(page.missingActions).toBe(true);
    expect(report.summary.pagesWithoutMatchingSignals).toBe(1);
    expect(report.summary.pagesMissingActions).toBe(1);
    expect(report.unassignedCards.cards).toHaveLength(1);
    expect(report.unassignedCards.cards[0]).toMatchObject({
      cardId: "title-only",
      targetPath: null,
      targetSource: null,
      reasons: expect.arrayContaining(["noInitiative", "noPlacement", "noTarget"]),
    });
  });

  it("reports duplicate targets, critique conflicts and cards outside the listed pages", () => {
    const report = auditMonthlyActions(
      input({
        review: {
          id: "review-1",
          cutoff: null,
          status: "valid",
          review: {
            card_placements: [
              { card_id: "card-revise", placement: "attached", initiative_key: "init-one", reason: "attached" },
              { card_id: "card-plain", placement: "attached", initiative_key: "init-one", reason: "attached" },
              { card_id: "card-drop", placement: "attached", initiative_key: "init-one", reason: "attached" },
            ],
          },
        },
        cards: [
          card({
            id: "card-revise",
            title: "Rewrite the guide with a check",
            initiativeId: "init-1",
            recommendationDecision: proposal(
              { url: "https://example.test/guides/route#intro" },
              { critique: { verdict: "revise", reason: "Verify the named partner." } },
            ),
          }),
          card({
            id: "card-plain",
            title: "Update the same guide",
            initiativeId: "init-1",
            type: "O13_user_pain_point",
            recommendationDecision: assessment([
              { role: "update", pageUrl: "https://example.test/guides/route" },
            ]),
          }),
          card({
            id: "card-drop",
            title: "Duplicate sitemap proposal",
            type: "O7_technical_defect",
            initiativeId: "init-1",
            recommendationDecision: proposal(
              { url: "https://example.test/unlisted-page" },
              { critique: { verdict: "drop", reason: "Duplicate of another card." } },
            ),
          }),
        ],
      }),
    );

    expect(report.duplicateTargets).toHaveLength(1);
    expect(report.duplicateTargets[0]).toMatchObject({
      targetPath: "/guides/route",
      cards: 2,
      actionableCards: 2,
    });
    expect(report.critiqueConflicts.map((conflict) => [conflict.cardId, conflict.verdict])).toEqual([
      ["card-revise", "revise"],
      ["card-drop", "drop"],
    ]);
    const page = report.initiatives[0]!.pages[0]!;
    expect(page.critiqueConflicts.map((conflict) => conflict.cardId)).toEqual(["card-revise"]);
    expect(report.initiatives[0]!.cardsOutsideListedPages).toEqual([
      expect.objectContaining({ cardId: "card-drop", targetPath: "/unlisted-page" }),
    ]);
    expect(report.unassignedCards.cards).toEqual([
      expect.objectContaining({ cardId: "card-drop", reasons: expect.arrayContaining(["targetNotListed"]) }),
    ]);
  });

  it("separates action and measure gaps and accepts the board's scoreInputs measure fallback", () => {
    const report = auditMonthlyActions(
      input({
        cards: [
          card({
            id: "no-action",
            initiativeId: "init-1",
            type: "O2_striking_distance",
            dedupKey: "O2:route query:https://example.test/guides/route",
            scoreInputs: { worth: { successMeasure: "Position rises to page one." } },
          }),
          card({
            id: "ready-assessment",
            initiativeId: "init-1",
            type: "O13_user_pain_point",
            recommendationDecision: assessment([
              { role: "new_asset", pageUrl: "https://example.test/guides/route" },
            ]),
          }),
        ],
      }),
    );

    const page = report.initiatives[0]!.pages[0]!;
    expect(page.actionGaps.map((gap) => gap.cardId)).toEqual(["no-action"]);
    expect(page.measureGaps).toEqual([]);
    const signals = new Map(page.cards.map((entry) => [entry.cardId, entry]));
    expect(signals.get("no-action")).toMatchObject({
      hasAction: false,
      hasSuccessMeasure: true,
      actionReady: false,
      targetSource: "dedup-identity",
    });
    expect(signals.get("ready-assessment")).toMatchObject({
      hasAction: true,
      hasSuccessMeasure: true,
      actionReady: true,
      newPage: true,
    });
  });

  it("reports every unassigned-card reason and ignores non-open cards", () => {
    const report = auditMonthlyActions(
      input({
        initiatives: [
          initiative({ id: "init-1", key: "init-one", pages: ["/guides/route"] }),
          initiative({ id: "init-2", key: "init-two", pages: ["/other-page"] }),
        ],
        review: {
          id: "review-1",
          cutoff: null,
          status: "valid",
          review: {
            card_placements: [
              { card_id: "mismatch", placement: "attached", initiative_key: "init-two", reason: "wrong key" },
              { card_id: "other-initiative", placement: "attached", initiative_key: "init-two", reason: "attached" },
              { card_id: "not-listed", placement: "attached", initiative_key: "init-one", reason: "attached" },
            ],
          },
        },
        cards: [
          card({
            id: "unplaced",
            initiativeId: "init-1",
            recommendationDecision: proposal({ url: "https://example.test/guides/route" }),
          }),
          card({
            id: "mismatch",
            initiativeId: "init-1",
            recommendationDecision: proposal({ url: "https://example.test/guides/route" }),
          }),
          card({
            id: "other-initiative",
            initiativeId: "init-2",
            recommendationDecision: proposal({ url: "https://example.test/guides/route" }),
          }),
          card({
            id: "not-listed",
            initiativeId: "init-1",
            recommendationDecision: proposal({ url: "https://example.test/never-listed" }),
          }),
          card({
            id: "no-initiative",
            recommendationDecision: proposal({ url: "https://example.test/guides/route" }),
          }),
          card({
            id: "parked",
            status: "parked",
            initiativeId: null,
            recommendationDecision: null,
          }),
        ],
      }),
    );

    expect(report.summary.openCards).toBe(5);
    const reasons = new Map(report.unassignedCards.cards.map((entry) => [entry.cardId, entry.reasons]));
    expect(reasons.get("unplaced")).toContain("noPlacement");
    expect(reasons.get("mismatch")).toEqual(expect.arrayContaining(["placementMismatch"]));
    expect(reasons.get("other-initiative")).toContain("targetListedInAnotherInitiative");
    expect(reasons.get("not-listed")).toContain("targetNotListed");
    expect(reasons.get("no-initiative")).toEqual(expect.arrayContaining(["noInitiative", "noPlacement"]));
    expect(reasons.has("parked")).toBe(false);
    expect(report.unassignedCards.byReason.noInitiative).toBe(1);
  });

  it("normalizes page fragments and query whitespace as facts only", () => {
    expect(normalizeAuditPage("https://example.test/Guide/#faq")).toBe("/Guide");
    expect(normalizeAuditPage("https://example.test/Guide/?lang=es#faq")).toBe("/Guide?lang=es");
    expect(normalizeAuditPage("/guide?ref=news#faq")).toBe("/guide?ref=news");
    expect(normalizeAuditPage("/guide/")).toBe("/guide");
    expect(normalizeAuditPage("/es/guide")).toBe("/es/guide");
    expect(normalizeAuditPage(null)).toBeNull();
    expect(normalizeAuditQuery("  Playa   del\tCarmen ")).toBe("playa del carmen");
    expect(legacyIdentity({ type: "O1_winnable_rank", dedupKey: "O1:route query:https://example.test/a" })).toEqual({
      query: "route query",
      url: "https://example.test/a",
    });
    expect(legacyIdentity({ type: "O10_cannibalization", dedupKey: "O10:route query" })).toEqual({
      query: "route query",
      url: null,
    });
    expect(legacyIdentity({ type: "O13_user_pain_point", dedupKey: "O13:topic label words" })).toEqual({
      query: null,
      url: null,
    });
  });
});
