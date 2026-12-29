import { describe, expect, it, vi } from "vitest";

import { opportunityOrder } from "@/lib/funnel/opportunity-order";

import {
  getFunnelCounts,
  getFunnelOverview,
  getOpportunityDetail,
  headlineFor,
  legForKind,
  listEvidence,
  listOpportunities,
  listTasks,
} from "@/lib/funnel/views";
import { OPPORTUNITY_LABELS } from "@/lib/funnel/labels";

const evidence = (overrides: Record<string, unknown> = {}) => ({
  id: "ev-1",
  kind: "keyword_rank",
  producer: "search_console",
  observedAt: new Date("2026-11-01T00:00:00.000Z"),
  dimensions: { query: "coral print", url: "https://example.com/" },
  metrics: {
    "first_party:position": { value: 7, unit: "rank", source: "first_party" },
    "first_party:impressions": { value: 900, unit: "count", source: "first_party" },
  },
  ...overrides,
});

function db(overrides: Record<string, unknown> = {}) {
  const base = {
      opportunity: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue(null),
        groupBy: vi.fn().mockResolvedValue([]),
      },
    evidenceRecord: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
    },
    evidenceEdge: { findMany: vi.fn().mockResolvedValue([]) },
    task: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    baseline: { findMany: vi.fn().mockResolvedValue([]) },
    outcomeObservation: { findMany: vi.fn().mockResolvedValue([]) },
    demandMapCluster: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
    },
    researchAction: { findFirst: vi.fn().mockResolvedValue(null) },
    site: { findUnique: vi.fn().mockResolvedValue(null) },
    project: { findUnique: vi.fn().mockResolvedValue(null) },
  };
  return { ...base, ...overrides } as never;
}

describe("funnel read model (wave 4 surfaces)", () => {
  it("every taxonomy type has a label, a play and a success metric", () => {
    for (const [type, meta] of Object.entries(OPPORTUNITY_LABELS)) {
      expect(meta.code).toMatch(/^O\d+$/);
      expect(meta.label.length).toBeGreaterThan(2);
      expect(meta.play.length).toBeGreaterThan(10);
      expect(meta.successMetric.length).toBeGreaterThan(5);
      expect(["search", "business", "both"]).toContain(meta.firesFrom);
      expect(type).toMatch(/^O\d+_/);
    }
  });

  it("classifies evidence into the two legs", () => {
    expect(legForKind("knowledge_fact")).toBe("why");
    expect(legForKind("research_finding")).toBe("why");
    expect(legForKind("question_coverage")).toBe("why");
    expect(legForKind("keyword_rank")).toBe("how");
    expect(legForKind("onpage_crawl")).toBe("how");
    expect(legForKind("ai_visibility_observation")).toBe("how");
  });

  it("builds a decisive headline per evidence kind", () => {
    expect(headlineFor(evidence() as never)).toContain("coral print");
    expect(headlineFor(evidence() as never)).toContain("position 7");
    expect(
      headlineFor(evidence({ kind: "onpage_crawl", dimensions: { url: "https://x/a", issueType: "MISSING_SCHEMA" }, metrics: {} }) as never)
    ).toContain("missing schema");
    expect(headlineFor(evidence({ kind: "knowledge_fact", dimensions: { question: "opening hours" }, metrics: {} }) as never)).toContain(
      "opening hours"
    );
  });

  it("returns the board sorted by score with the reason attached", async () => {
    const client = db({
      opportunity: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "op-1",
            type: "O1_winnable_rank",
            status: "detected",
            dimension: "seo",
            title: "Winnable rank",
            summary: "s",
            scoreValue: 42,
            evidenceCompleteness: "how",
            detectedBy: "funnel-refresh",
            firstDetectedAt: new Date("2026-11-01T00:00:00.000Z"),
            clusterId: null,
            dedupKey: "O1:q:u",
          },
        ]),
        findUnique: vi.fn(),
        groupBy: vi.fn(),
      },
      evidenceEdge: { findMany: vi.fn().mockResolvedValue([{ toId: "op-1", fromId: "ev-1" }]) },
      evidenceRecord: { findMany: vi.fn().mockResolvedValue([evidence()]), count: vi.fn().mockResolvedValue(1) },
    });
    const rows = await listOpportunities(client, { projectId: "p1", siteId: "site-1", statuses: ["detected"] });
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toContain("coral print");
    expect(rows[0].score).toBe(42);
    expect(rows[0].evidenceCount).toBe(1);
    expect(
      (client as unknown as { opportunity: { findMany: ReturnType<typeof vi.fn> } }).opportunity.findMany.mock.calls[0][0]
        .where,
    ).toMatchObject({ projectId: "p1", siteId: "site-1" });
    // The one shared order, not a literal that can drift: see
    // `lib/funnel/opportunity-order.ts`. Asserting the shared value means a change to
    // the board's ranking fails here instead of quietly applying to one surface.
    expect((client as unknown as { opportunity: { findMany: ReturnType<typeof vi.fn> } }).opportunity.findMany.mock.calls[0][0].orderBy).toEqual(
      opportunityOrder()
    );
  });

  it("renders a missing leg as missing rather than inventing evidence", async () => {
    const client = db({
      opportunity: {
        findUnique: vi.fn().mockResolvedValue({
          id: "op-1",
          type: "O13_user_pain_point",
          status: "detected",
          dimension: "content",
          title: "Pain point",
          summary: "s",
          scoreValue: 12,
          scoreInputs: {
            worth: {
              readiness: "actionable",
              measurement: "unquantified",
              benefitTrack: "customer_value",
              intervention: "update_page",
              change: "Add a worked cost example and the current fee ranges.",
              targetPages: ["https://site.test/services"],
              successMeasure: "A buyer can state the expected cost after reading.",
              uncertainty: ["the frequency of the question is not measured"],
              coverageSummary: "partially answers at https://site.test/services",
              needRationale: "Three buyers asked before booking.",
              needEvidenceUrls: ["https://forum.test/cost"],
              offerFitRationale: "The business makes fitted wardrobes.",
              offerFitEvidenceUrls: ["https://site.test/about"],
              assessmentModel: "fixture-model",
            },
          },
          evidenceCompleteness: "why",
          detectedBy: "funnel-refresh",
          firstDetectedAt: new Date(),
          clusterId: null,
          decidedBy: null,
          decidedAt: null,
          parkReason: null,
          dedupKey: "d",
        }),
        findFirst: vi.fn().mockResolvedValue({
          id: "op-1",
          projectId: "p1",
          type: "O13_user_pain_point",
          status: "detected",
          dimension: "content",
          title: "Pain point",
          summary: "s",
          scoreValue: 12,
          scoreInputs: {
            worth: {
              readiness: "actionable",
              measurement: "unquantified",
              benefitTrack: "customer_value",
              intervention: "update_page",
              change: "Add a worked cost example and the current fee ranges.",
              targetPages: ["https://site.test/services"],
              successMeasure: "A buyer can state the expected cost after reading.",
              uncertainty: ["the frequency of the question is not measured"],
              coverageSummary: "partially answers at https://site.test/services",
              needRationale: "Three buyers asked before booking.",
              needEvidenceUrls: ["https://forum.test/cost"],
              offerFitRationale: "The business makes fitted wardrobes.",
              offerFitEvidenceUrls: ["https://site.test/about"],
              assessmentModel: "fixture-model",
            },
          },
          evidenceClass: "measured",
          evidenceCompleteness: "why",
          detectedBy: "funnel-refresh",
          firstDetectedAt: new Date(),
          clusterId: null,
          decidedBy: null,
          decidedAt: null,
          parkReason: null,
          dedupKey: "d",
          recommendationDecision: null,
          recommendationEvidenceId: null,
          initiativeId: null,
        }),
        findMany: vi.fn(),
        groupBy: vi.fn(),
      },
      evidenceEdge: { findMany: vi.fn().mockResolvedValue([{ fromId: "ev-why" }]) },
      evidenceRecord: {
        findMany: vi.fn().mockResolvedValue([
          evidence({ id: "ev-why", kind: "research_finding", producer: "research", dimensions: { painPointSummary: "owners fear contracts" }, metrics: {} }),
        ]),
        count: vi.fn(),
      },
    });
    const detail = await getOpportunityDetail(client, "op-1", "site-1");
    expect(detail?.whyEvidence).toHaveLength(1);
    expect(detail?.howEvidence).toHaveLength(0);
    expect(detail?.completeness).toBe("why");
    expect(detail?.task).toBeNull();
    expect(detail?.decision.change).toContain("worked cost example");
    expect(detail?.decision.targetPages).toEqual(["https://site.test/services"]);
    expect(detail?.decision.successMeasure).toContain("state the expected cost");
    expect(detail?.decision.uncertainty).toEqual(["the frequency of the question is not measured"]);
    expect(detail?.decision.needRationale).toContain("Three buyers");
    expect(detail?.decision.assessmentModel).toBe("fixture-model");
  });

  it("returns null for an unknown opportunity instead of an empty shell", async () => {
    const client = db();
    expect(await getOpportunityDetail(client, "missing", "site-1")).toBeNull();
  });

  it("counts stages, dimensions, legs and unknown scores honestly", async () => {
    const client = db({
      opportunity: {
        findMany: vi.fn().mockResolvedValue([
          { status: "detected", dimension: "seo", type: "O1_winnable_rank", evidenceCompleteness: "both", scoreValue: 30 },
          { status: "detected", dimension: "technical", type: "O8_structured_data_gap", evidenceCompleteness: "how", scoreValue: null },
          { status: "parked", dimension: "seo", type: "O2_striking_distance", evidenceCompleteness: "how", scoreValue: 2 },
        ]),
        findUnique: vi.fn(),
        groupBy: vi.fn(),
      },
      evidenceRecord: { findMany: vi.fn(), count: vi.fn().mockResolvedValue(5) },
    });
    const counts = await getFunnelCounts(client, "p1", "site-1");
    expect(counts.total).toBe(3);
    expect(counts.detected).toBe(2);
    expect(counts.parked).toBe(1);
    expect(counts.bothLegs).toBe(1);
    expect(counts.missingWhy).toBe(2);
    expect(counts.byDimension).toEqual({ seo: 2, technical: 1 });
    expect(counts.scored).toBe(2); // the null score is not counted as zero
    expect(counts.evidenceTotal).toBe(5);
    expect(counts.byType[0]).toEqual({ type: "O1_winnable_rank", count: 1 });
  });

  it("marks evidence usage and supersede state in the store view", async () => {
    const client = db({
      evidenceRecord: {
        findMany: vi.fn().mockResolvedValue([evidence(), evidence({ id: "ev-2", supersededById: "ev-3" })]),
        count: vi.fn(),
      },
      evidenceEdge: { findMany: vi.fn().mockResolvedValue([{ fromId: "ev-1" }]) },
    });
    const rows = await listEvidence(client, { projectId: "p1", siteId: "site-1" });
    expect(rows[0].usedBy).toBe(1);
    expect(rows[0].superseded).toBe(false);
    expect(rows[1].usedBy).toBe(0);
    expect(rows[1].superseded).toBe(true);
  });

  it("lists tasks with their opportunity reason and verdict", async () => {
    const client = db({
      task: {
        findFirst: vi.fn(),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "t1",
            title: "Fix schema",
            status: "awaiting_human",
            assignedTo: "dana",
            agentPreparedById: "agent",
            humanConfirmedBy: null,
            humanConfirmedAt: null,
            createdAt: new Date("2026-11-02T00:00:00.000Z"),
            opportunity: { id: "op-1", title: "Structured data gap", type: "O8_structured_data_gap", scoreValue: 55 },
            outcomeObservations: [{ verdict: "pending" }],
          },
        ]),
      },
    });
    const rows = await listTasks(client, "p1", "site-1");
    expect(rows[0]).toMatchObject({
      opportunityId: "op-1",
      opportunityType: "O8_structured_data_gap",
      verdict: "pending",
      agentPreparedById: "agent",
      humanConfirmedBy: null,
    });
  });
});

const proposal = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: "phase3-v1",
  source: "phase3-topic-map",
  lane: "content_business",
  kind: "update",
  readiness: "actionable",
  title: "Explain the deposit",
  summary: "The page omits the deposit.",
  whyNow: null,
  evidenceRefs: [],
  target: { url: "https://site.test/guides/playa", newAsset: false, section: null },
  action: "Explain the deposit",
  expectedOutcome: "Readers see the deposit before booking.",
  effort: "small",
  confidence: null,
  confidenceReason: null,
  expiresAt: null,
  topicSlug: null,
  sources: [],
  critique: null,
  ...overrides,
});

function opportunity(overrides: Record<string, unknown> = {}) {
  return {
    id: "op-1",
    projectId: "p1",
    type: "O3_content_gap",
    status: "detected",
    dimension: "content",
    title: "Explain the deposit",
    summary: "The page omits the deposit.",
    scoreValue: 50,
    scoreInputs: {},
    evidenceClass: "measured",
    evidenceCompleteness: "both",
    detectedBy: "funnel-refresh",
    firstDetectedAt: new Date("2026-12-01T00:00:00.000Z"),
    clusterId: null,
    dedupKey: "O3:https://site.test/guides/playa:DEPOSIT",
    recommendationDecision: proposal(),
    initiativeId: null,
    ...overrides,
  };
}

function overviewDb(rows: Array<Record<string, unknown>>, review: unknown) {
  return db({
    site: { findFirst: vi.fn().mockResolvedValue({ id: "site-1" }) },
    monthlySiteReview: { findFirst: vi.fn().mockResolvedValue(review ? { id: "review-1", review } : null) },
    monthlyInitiative: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    opportunity: {
      findMany: vi.fn().mockResolvedValue(rows),
      findUnique: vi.fn().mockResolvedValue(null),
      groupBy: vi.fn().mockResolvedValue([]),
    },
  });
}

describe("funnel views follow the review's executable decision", () => {
  it("withholds proposal and decision instructions from a detail whose critique dropped it", async () => {
    const row = opportunity({
      recommendationDecision: proposal({
        critique: { verdict: "drop", reason: "The page already answers this." },
      }),
    });
    const client = db({
      monthlySiteReview: { findFirst: vi.fn().mockResolvedValue(null) },
      monthlyInitiative: { findMany: vi.fn().mockResolvedValue([]) },
      opportunity: {
        findUnique: vi.fn(),
        findFirst: vi.fn().mockResolvedValue(row),
        findMany: vi.fn().mockResolvedValue([]),
        groupBy: vi.fn().mockResolvedValue([]),
      },
      site: { findFirst: vi.fn().mockResolvedValue({ id: "site-1" }) },
    });
    const detail = await getOpportunityDetail(client, "op-1", "site-1");
    expect(detail).not.toBeNull();
    expect(detail?.decisionReady).toBe(false);
    expect(detail?.proposal?.action).toBeNull();
    expect(detail?.proposal?.expectedOutcome).toBeNull();
    expect(detail?.proposal?.target.url).toBe("https://site.test/guides/playa");
    expect(detail?.decision.change).toBeNull();
    expect(detail?.decision.successMeasure).toBeNull();
    expect(detail?.recommendation).toBeNull();
  });

  it("keeps historical detail fields when no review or decision blocks them", async () => {
    const row = opportunity({
      status: "delivered",
      recommendationDecision: null,
      scoreInputs: {
        worth: {
          readiness: "actionable",
          change: "Explain the deposit",
          successMeasure: "Readers see the deposit before booking.",
          targetPages: ["https://site.test/guides/playa"],
        },
      },
    });
    const client = db({
      monthlySiteReview: { findFirst: vi.fn().mockResolvedValue(null) },
      monthlyInitiative: { findMany: vi.fn().mockResolvedValue([]) },
      opportunity: {
        findUnique: vi.fn(),
        findFirst: vi.fn().mockResolvedValue(row),
        findMany: vi.fn().mockResolvedValue([]),
        groupBy: vi.fn().mockResolvedValue([]),
      },
      site: { findFirst: vi.fn().mockResolvedValue({ id: "site-1" }) },
    });
    const detail = await getOpportunityDetail(client, "op-1", "site-1");
    expect(detail?.decision.change).toBe("Explain the deposit");
    expect(detail?.decision.successMeasure).toBe("Readers see the deposit before booking.");
    expect(detail?.proposal).toBeNull();
  });

  it("withholds executable proposal fields and decisionReady for a review-blocked card", async () => {
    const review = {
      interventions: [{ disposition: "monitor", card_ids: ["op-monitored"] }],
    };
    const rows = [
      opportunity({ id: "op-monitored", title: "Monitored signal", recommendationDecision: proposal({ critique: { verdict: "keep", reason: "ok" } }) }),
      opportunity({ id: "parked-history", title: "Parked history", status: "parked" }),
    ];
    const client = overviewDb(rows, review);
    const listed = await listOpportunities(client, {
      projectId: "p1",
      siteId: "site-1",
      statuses: ["detected", "parked"],
    });
    const monitored = listed.find((row) => row.id === "op-monitored");
    const history = listed.find((row) => row.id === "parked-history");
    expect(monitored).toMatchObject({ decisionReady: false, groupedAction: false });
    expect(monitored?.proposal?.action).toBeNull();
    expect(monitored?.proposal?.expectedOutcome).toBeNull();
    expect(history).toMatchObject({ decisionReady: false, status: "parked" });
    expect(history?.proposal?.action).toBe("Explain the deposit");
  });

  it("filters the overview to decision-ready rows before the top-five limit", async () => {
    const blocked = Array.from({ length: 6 }, (_, index) =>
      opportunity({
        id: `blocked-${index}`,
        scoreValue: 99 - index,
        recommendationDecision: proposal({ critique: { verdict: "drop", reason: "Stale." } }),
      })
    );
    const ready = Array.from({ length: 6 }, (_, index) =>
      opportunity({ id: `ready-${index}`, scoreValue: 50 - index })
    );
    const review = { initiatives: [], card_placements: [] };
    const client = overviewDb([...blocked, ...ready], review);
    const overview = await getFunnelOverview(client, "p1", "site-1");
    expect(overview.topOpportunities.map((row) => row.id)).toEqual([
      "ready-0",
      "ready-1",
      "ready-2",
      "ready-3",
      "ready-4",
    ]);
  });

  it("keeps only current grouped actions and independent unattached work in a structured overview", async () => {
    const review = {
      id: "review-1",
      interventions: [
        { initiative_key: "recover", target_page: "/blog/a", disposition: "implement", card_ids: ["raw-support"] },
        { initiative_key: "recover", target_page: "/blog/b", disposition: "investigate", card_ids: ["raw-investigate"] },
      ],
      initiatives: [],
      card_placements: [],
    };
    const rows = [
      opportunity({ id: "raw-unreferenced", scoreValue: 100, title: "Raw unreferenced" }),
      opportunity({ id: "raw-support", scoreValue: 99, title: "Raw support", initiativeId: "init-1" }),
      opportunity({ id: "raw-investigate", scoreValue: 98, title: "Raw investigate", initiativeId: "init-1" }),
      opportunity({
        id: "page-action",
        scoreValue: 10,
        detectedBy: "monthly-review",
        initiativeId: "init-1",
        title: "Page action",
        recommendationDecision: {
          schemaVersion: "monthly-intervention/1",
          source: "monthly-review",
          reviewId: "review-1",
          initiativeKey: "recover",
          disposition: "implement",
          readiness: "actionable",
          change: "Rewrite the opening",
          success: { measure: "Clicks rise" },
          targets: [{ pageUrl: "https://site.test/blog/a", role: "update" }],
        },
      }),
      opportunity({
        id: "superseded-monthly",
        scoreValue: 101,
        detectedBy: "monthly-review",
        initiativeId: "init-1",
        title: "Old monthly action",
        recommendationDecision: {
          schemaVersion: "monthly-intervention/1",
          source: "monthly-review",
          reviewId: "review-old",
          initiativeKey: "recover",
          disposition: "implement",
          readiness: "actionable",
          change: "Old change",
          success: { measure: "Old measure" },
          targets: [{ pageUrl: "https://site.test/blog/a", role: "update" }],
        },
      }),
      opportunity({
        id: "accepted-history",
        scoreValue: 97,
        status: "accepted",
        initiativeId: "init-1",
        title: "Accepted history",
      }),
    ];
    const client = overviewDb(rows, review);
    const overview = await getFunnelOverview(client, "p1", "site-1");
    const ids = overview.topOpportunities.map((row) => row.id);
    expect(ids[0]).toBe("page-action");
    expect(ids).toContain("raw-unreferenced");
    expect(ids).toContain("accepted-history");
    expect(ids.indexOf("raw-unreferenced")).toBeGreaterThan(ids.indexOf("page-action"));
    expect(ids).not.toContain("raw-support");
    expect(ids).not.toContain("raw-investigate");
    expect(ids).not.toContain("superseded-monthly");
  });

  it("keeps the unfiltered overview for a project without a valid review", async () => {
    const rows = [
      opportunity({ id: "blocked-without-review", scoreValue: 90, recommendationDecision: proposal({ critique: { verdict: "drop", reason: "Stale." } }) }),
      opportunity({ id: "ready-without-review", scoreValue: 10 }),
    ];
    const client = overviewDb(rows, null);
    const overview = await getFunnelOverview(client, "p1", "site-1");
    expect(overview.topOpportunities.map((row) => row.id)).toEqual([
      "blocked-without-review",
      "ready-without-review",
    ]);
  });
});

describe("opportunity cards carry a deterministic story label", () => {
  function brandscriptFact() {
    const segment = (key: string) => ({
      key,
      name: key,
      desire: "A result",
      problem: { external: "External", internal: "Internal", philosophical: "Philosophical" },
      empathy: "We understand.",
      proof: [],
      plan: ["One", "Two", "Three"],
      directCta: "Book a call",
      stakes: "Stakes",
      success: "Success",
    });
    return {
      value: {
        oneLiner: "One-liner.",
        segments: [segment("heritage-owners"), segment("investors")],
      },
      provenance: {
        kind: "owner_input",
        sourceId: "owner-profile",
        originSystem: "weareheadless",
        originRecordId: "record-1",
        originRevision: null,
        actor: { type: "owner", id: "owner-1" },
        status: "owner_confirmed",
        recordedAt: "2026-12-22T10:00:00.000Z",
        observedAt: "2026-12-22T10:00:00.000Z",
        evidenceUri: null,
      },
      publicationUse: "approved",
    };
  }

  function storyClient(rows: Array<Record<string, unknown>>) {
    const jobMap = {
      version: 1,
      proposedBy: "ai",
      model: "fixture",
      generatedAt: "2026-12-22T10:00:00.000Z",
      jobs: [
        {
          slug: "rendement-locatif",
          statement: "I want a rental investment",
          who: "investor",
          stage: "compare",
          language: "fr",
          market: { scope: "national", places: ["France"] },
          businessFit: "serves",
          topic: {
            name: "Rendement locatif",
            kind: "market",
            intent: "commercial",
            relevance: "high",
            coverageKind: "product",
            offerKey: "Investissement",
            needTerms: ["rendement locatif"],
            localIntent: [],
            actionHint: "",
          },
          queries: [],
          page: null,
          segments: ["investors"],
          reason: "",
        },
        {
          slug: "restaurer-tapisserie",
          statement: "I want to restore upholstery",
          who: "owner",
          stage: "buy",
          language: "fr",
          market: { scope: "national", places: ["France"] },
          businessFit: "serves",
          topic: {
            name: "Restauration",
            kind: "market",
            intent: "commercial",
            relevance: "high",
            coverageKind: "service",
            offerKey: "Restauration",
            needTerms: ["restauration"],
            localIntent: [],
            actionHint: "",
          },
          queries: [],
          page: "https://site.test/tapisserie-restauration",
          segments: ["heritage-owners"],
          reason: "",
        },
        {
          slug: "decouvrir-tissus",
          statement: "I want to compare furnishing fabrics",
          who: "owner",
          stage: "compare",
          language: "fr",
          market: { scope: "national", places: ["France"] },
          businessFit: "serves",
          topic: {
            name: "Tissus",
            kind: "market",
            intent: "commercial",
            relevance: "high",
            coverageKind: "product",
            offerKey: "Tissus",
            needTerms: ["tissus"],
            localIntent: [],
            actionHint: "",
          },
          queries: [],
          page: "https://site.test/les-tissus",
          segments: ["heritage-owners"],
          reason: "",
        },
      ],
      verdicts: [],
      summary: null,
      pageTypeRules: [],
      excludePaths: [],
      pageJobs: [],
      newsQueries: [],
      counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
    };
    return db({
      opportunity: {
        findMany: vi.fn().mockResolvedValue(rows),
        findUnique: vi.fn().mockResolvedValue(null),
        groupBy: vi.fn().mockResolvedValue([]),
      },
      site: { findFirst: vi.fn().mockResolvedValue({ id: "site-1" }), findUnique: vi.fn() },
      siteProfile: {
        findUnique: vi.fn().mockResolvedValue({
          constraints: { jobMap },
        }),
      },
      businessKnowledgeDocument: {
        findUnique: vi.fn().mockResolvedValue({
          id: "doc-1",
          logicalId: "business-project-1",
          revision: 1,
          acceptedRevision: 1,
          revisions: [{ revision: 1, fields: { brandscript: brandscriptFact() } }],
        }),
      },
      keyword: {
        groupBy: vi.fn().mockResolvedValue([
          { page: "https://site.test/tapisserie-restauration", query: "Retapisser un fauteuil", _sum: { clicks: 3, impressions: 20 } },
        ]),
        findMany: vi.fn().mockResolvedValue([]),
      },
    });
  }

  it("labels cards from their mapped page or job role and leaves unmatched valid", async () => {
    const rows = [
      opportunity({
        id: "money",
        recommendationDecision: proposal({ target: { url: "https://site.test/tapisserie-restauration", newAsset: false, section: null } }),
      }),
      opportunity({
        id: "guide",
        recommendationDecision: proposal({ target: { url: "https://site.test/les-tissus", newAsset: false, section: null } }),
      }),
      opportunity({
        id: "job",
        recommendationDecision: proposal({
          topicSlug: "rendement-locatif",
          target: { url: "https://site.test/nouveau-guide", newAsset: true, section: null },
        }),
      }),
      opportunity({
        id: "unmatched",
        recommendationDecision: proposal({ target: { url: "https://site.test/unknown", newAsset: false, section: null } }),
        queries: [],
      }),
    ];
    const result = await listOpportunities(storyClient(rows), {
      projectId: "p1",
      siteId: "site-1",
      statuses: ["detected"],
    });
    const byId = new Map(result.map((row) => [row.id, row]));
    expect(byId.get("money")?.story).toMatchObject({
      segmentKey: "heritage-owners",
      role: "offer",
      source: "page-map",
      informationalOnly: true,
    });
    expect(byId.get("guide")?.story).toMatchObject({
      segmentKey: "heritage-owners",
      role: "guide",
      source: "page-map",
      informationalOnly: true,
    });
    expect(byId.get("job")?.story).toMatchObject({
      segmentKey: "investors",
      role: "guide",
      source: "job-map",
      informationalOnly: true,
    });
    expect(byId.get("unmatched")?.story ?? null).toBeNull();
    // A card without a story label is still returned and still ready to show.
    expect(byId.get("unmatched")?.id).toBe("unmatched");
  });
});
