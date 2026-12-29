import { beforeEach, describe, expect, it, vi } from "vitest";

import type { OpenCard } from "@/lib/reports/monthly-review-analyst";
import {
  MONTHLY_CARD_EXECUTION_LIMIT,
  MONTHLY_CARD_LIMITATION_CHARS,
  MONTHLY_CARD_LIMITATION_LIMIT,
  MONTHLY_CARD_TEXT_LIMIT,
  buildMonthlyCardEvidence,
  compactLimitation,
  type MonthlyCardEvidenceRow,
} from "@/lib/reports/monthly-card-evidence";
import {
  legacyIdentity,
  normalizeAuditPage,
  normalizeAuditQuery,
} from "@/lib/reports/monthly-action-audit";
import {
  citationIndex,
  citationLabels,
  finalizePack,
  type MonthlyReviewPack,
} from "@/lib/reports/monthly-site-review-pack";
import {
  fitMonthlyReviewPrompt,
  monthlyPromptChars,
} from "@/lib/reports/monthly-review-run";

const reviewRun = vi.hoisted(() => ({
  buildBrief: vi.fn(),
  buildPack: vi.fn(),
  runAnalyst: vi.fn(),
  captured: null as null | Record<string, unknown>,
}));

vi.mock("@/lib/site/brief", () => ({ buildSiteBrief: reviewRun.buildBrief }));
vi.mock("@/lib/reports/monthly-site-review-pack", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/reports/monthly-site-review-pack")>();
  return { ...actual, buildMonthlyReviewPack: reviewRun.buildPack };
});
vi.mock("@/lib/ai/provider-chain", () => ({
  analystLlmChainConfigs: () => [{ provider: "fixture", model: "fixture-model" }],
}));
vi.mock("@/lib/reports/monthly-review-analyst", () => ({
  ANALYST_PROMPT_CHAR_LIMIT: 700_000,
  runMonthlyReview: (input: Record<string, unknown>) => {
    reviewRun.captured = input;
    return reviewRun.runAnalyst(input);
  },
}));

const { loadMonthlyReviewInputs, runMonthlySiteReview } = await import("@/lib/reports/monthly-review-run");

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function card(overrides: Partial<MonthlyCardEvidenceRow> = {}): MonthlyCardEvidenceRow {
  return {
    id: "card-1",
    title: "Refresh the services page",
    summary: "The page still names last year's prices.",
    type: "O3_content_gap",
    dimension: "content",
    status: "accepted",
    scoreValue: 42,
    detectedBy: "fixture-detector",
    firstDetectedAt: new Date("2026-11-04T09:30:00.000Z"),
    dedupKey: "phase3:services-refresh",
    evidenceClass: "measured",
    evidenceCompleteness: "both",
    assessmentVersion: 4,
    scoreInputs: {
      worth: {
        volume: 1200,
        volumeSource: "provider",
        demandResolution: "observed",
        measurement: "observed_baseline",
        unmeasured: false,
        technical: false,
        windowDays: 28,
        observedImpressions: 400,
        observedCtr: 0.02,
        currentPosition: 8.5,
        targetPosition: 3,
        hasSerp: true,
        businessValue: 0.8,
        businessValueSource: "knowledge",
        ctrAtPosition: 0.04,
        assessmentModel: "assessment-model",
        assessmentPromptVersion: "assessment-prompt",
        assessedAt: "2026-12-02T10:15:00.000Z",
        clickValue: {
          basis: "declared",
          basisNote: "Owner declared a 800 EUR average job.",
          currency: "EUR",
          offer: "Kitchen rebuild",
          perConversion: 800,
          conversionRate: 0.05,
          relative: 1,
          relativeTo: null,
          confidence: "medium",
          limitations: ["No margin data."],
          evidenceRefs: ["fact:price"],
        },
      },
      assessment: {
        kind: "measured",
        basis: "first_party_impressions",
        incrementalClicksPerMonth: 12.5,
        assumptions: {
          reachableImpressions: 1200,
          currentCtr: 0.02,
          targetCtr: 0.15,
          currentPosition: 8.5,
          targetPosition: 3,
          windowDays: 28,
          monthlyFactor: 1.07,
        },
        limitations: ["a ranking change does not guarantee the CTR curve: snippets, AI answers and ads change it"],
      },
      assessmentVersion: 4,
      winProbabilitySource: { rankDistance: "measured", authorityGap: "assumed" },
      winProbabilityObservedAt: { rankDistance: "2026-11-30T00:00:00.000Z" },
    },
    recommendationDecision: {
      schemaVersion: "phase3-v1",
      source: "phase3-topic-map",
      model: "recommendation-model",
      promptVersion: "recommendation-prompt",
      policyVersion: "policy-2",
      assessedAt: "2026-12-01T00:00:00.000Z",
      lane: "content_business",
      kind: "update",
      readiness: "actionable",
      title: "Refresh the services page",
      summary: "The page still names last year's prices.",
      whyNow: "Buyers compare prices before enquiring.",
      evidenceRefs: [],
      target: { url: "https://example.test/es/services/?ref=nav", newAsset: false, section: null },
      action: "Replace the old price table with the current range.",
      expectedOutcome: "The price table matches the current quote range.",
      effort: "small",
      confidence: "high",
      confidenceReason: null,
      expiresAt: null,
      topicSlug: null,
      sources: [],
      critique: { verdict: "keep", reason: "Grounded in the stored page." },
      queries: ["reforma cocina precio", "precio reforma"],
    },
    lastScoredAt: new Date("2026-12-02T10:20:00.000Z"),
    decidedBy: "owner@example.test",
    decidedAt: new Date("2026-11-10T12:00:00.000Z"),
    parkReason: null,
    updatedAt: new Date("2026-12-02T10:20:00.000Z"),
    opportunityExecutions: [
      {
        id: "exec-old",
        executorKind: "external_agent",
        executorId: "agent-a",
        workKind: "content",
        commitSha: null,
        pullRequestUrl: null,
        deployedUrl: null,
        note: "Started the price audit.",
        resultingStatus: "in_progress",
        createdAt: new Date("2026-11-20T08:00:00.000Z"),
      },
      {
        id: "exec-new",
        executorKind: "external_agent",
        executorId: "agent-b",
        workKind: "content",
        commitSha: null,
        pullRequestUrl: "https://example.test/pr/12",
        deployedUrl: null,
        note: "Drafted the updated price section.",
        resultingStatus: "in_progress",
        createdAt: new Date("2026-12-01T09:00:00.000Z"),
      },
    ],
    tasks: [
      { id: "task-old", status: "in_progress", updatedAt: new Date("2026-11-21T00:00:00.000Z"), humanConfirmedAt: null },
      { id: "task-new", status: "delivered", updatedAt: new Date("2026-12-03T00:00:00.000Z"), humanConfirmedAt: null },
    ],
    _count: { opportunityExecutions: 2, tasks: 2 },
    ...overrides,
  };
}

function packWithPageText(
  pages: Array<{ path: string; text: string | null }>,
  truncations: Array<{ what: string; kept: number; dropped: number | null }> = [],
  textLimit = 1000,
): MonthlyReviewPack {
  return finalizePack({
    schema_version: 1,
    cutoff: "2026-12-17",
    period: { start: "2026-01-01", end: "2026-12-17", months: [] },
    trends: { totals: { clicks: 10 }, site: [{ month: "2026-11", clicks: 10 }] },
    page_text: {
      crawl_id: "crawl-1",
      text_limit_chars: textLimit,
      pages: pages.map((page) => ({
        url: `https://example.test${page.path}`,
        path: page.path,
        title: `Title ${page.path}`,
        text: page.text,
      })),
      note: "fixture stored copy",
    },
    truncations,
  }) as unknown as MonthlyReviewPack;
}

function bigStoredPack(): MonthlyReviewPack {
  const text = (index: number) => String(index).padStart(4, "0") + "x".repeat(3296);
  return finalizePack({
    schema_version: 1,
    cutoff: "2026-12-17",
    period: { start: "2026-01-01", end: "2026-12-17", months: [] },
    trends: { totals: { clicks: 10 }, site: [{ month: "2026-11", clicks: 10 }] },
    page_text: {
      crawl_id: "crawl-1",
      text_limit_chars: 3300,
      pages: Array.from({ length: 240 }, (_, index) => ({
        url: `https://example.test/page-${index}`,
        path: `/page-${index}`,
        title: `Title ${index}`,
        text: text(index),
      })),
      note: "fixture stored copy",
    },
    truncations: [],
  }) as unknown as MonthlyReviewPack;
}

function failedAnalystResult() {
  return {
    status: "failed" as const,
    review: null,
    raw: null,
    issues: [{ path: "run", message: "fixture" }],
    spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
    usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
    promptChars: 0,
    turns: 0,
    model: "fixture-model",
    provider: "fixture",
  };
}

beforeEach(() => {
  reviewRun.buildBrief.mockReset();
  reviewRun.buildPack.mockReset();
  reviewRun.runAnalyst.mockReset();
  reviewRun.captured = null;
});

describe("monthly card evidence", () => {
  it("projects a compact card with target, action, measure, queries, critique, demand provenance and execution status", () => {
    const result = buildMonthlyCardEvidence([card()]);
    const projected = result.cards[0]!;

    // The legacy fields the analyst and placement validator already read stay intact.
    const legacy: OpenCard = projected;
    expect(legacy).toMatchObject({
      id: "card-1",
      title: "Refresh the services page",
      status: "accepted",
      scoreValue: 42,
      firstDetectedAt: "2026-11-04",
    });

    // Target identity keeps locale and query parameters, matching the audit's targetPath.
    expect(projected.target).toBe("/es/services?ref=nav");
    expect(projected.newPage).toBe(false);
    expect(projected.action).toBe("Replace the old price table with the current range.");
    expect(projected.successMeasure).toBe("The price table matches the current quote range.");
    expect(projected.rationale).toBe("Buyers compare prices before enquiring.");
    expect(projected.queries).toEqual(["precio reforma", "reforma cocina precio"]);
    expect(projected.critique).toEqual({ verdict: "keep", reason: "Grounded in the stored page." });
    expect(projected.evidenceClass).toBe("measured");

    // Compact demand/market facts preserve values and stored provenance/dates.
    expect(projected.evidence?.demand).toEqual({
      vol: 1200,
      volSrc: "provider",
      win: 28,
      imp: 400,
      ctr: 0.02,
      pos: 8.5,
      tgt: 3,
      serp: true,
      res: "observed",
      meas: "observed_baseline",
      unmeas: false,
      tech: false,
      bv: 0.8,
      bvSrc: "knowledge",
    });
    expect(projected.evidence?.impact).toEqual({
      basis: "first_party_impressions",
      clicks: 12.5,
      limits: ["ctrCurve"],
    });
    expect(projected.evidence?.clickValue).toMatchObject({
      basis: "declared",
      currency: "EUR",
      offer: "Kitchen rebuild",
      perConversion: 800,
    });
    expect(projected.evidence?.provenance).toEqual({
      model: "assessment-model",
      prompt: "assessment-prompt",
      recModel: "recommendation-model",
      recPrompt: "recommendation-prompt",
      recPolicy: "policy-2",
    });
    expect(projected.evidence?.dates).toEqual({
      scored: "2026-12-02T10:20:00.000Z",
      assessed: "2026-12-02T10:15:00.000Z",
      recAssessed: "2026-12-01T00:00:00.000Z",
    });

    // Prior execution is compact, ordered newest first, and omits empty metadata.
    expect(projected.priorExecution?.executionsTotal).toBe(2);
    expect(projected.priorExecution?.executions?.map((entry) => entry.id)).toEqual(["exec-new", "exec-old"]);
    expect(projected.priorExecution?.executions?.[0]).toMatchObject({
      resultingStatus: "in_progress",
      pullRequestUrl: "https://example.test/pr/12",
    });
    expect(projected.priorExecution?.latestTask).toMatchObject({ id: "task-new", status: "delivered" });
    expect(projected.priorExecution?.decidedBy).toBe("owner@example.test");
    expect(projected.truncations).toBeUndefined();
    expect(result.truncations).toEqual([]);
    // Repeated/null metadata is absent rather than serialized.
    expect(JSON.stringify(projected)).not.toContain("null");
    expect(JSON.stringify(projected)).not.toContain("winProbability");
    expect(JSON.stringify(projected)).not.toContain("businessValue");
    expect(JSON.stringify(projected)).toContain('"bv":0.8');

    const roundTrip = JSON.parse(JSON.stringify(projected)) as Record<string, unknown>;
    expect(roundTrip.target).toBe(projected.target);
    expect(roundTrip.critique).toEqual(projected.critique);
    expect(roundTrip.priorExecution).toEqual(projected.priorExecution);
  });

  it("keeps critique when the decisionView guard withholds action and success measure", () => {
    const base = card();
    const decision = record(base.recommendationDecision);
    const [revise] = buildMonthlyCardEvidence([
      card({
        id: "card-revise",
        recommendationDecision: { ...decision, critique: { verdict: "revise", reason: "Confirm the price range first." } },
      }),
    ]).cards;
    const [drop] = buildMonthlyCardEvidence([
      card({
        id: "card-drop",
        recommendationDecision: { ...decision, critique: { verdict: "drop", reason: "The premise is contradicted." } },
      }),
    ]).cards;

    // The critique is read independently of decisionView, so an unresolved
    // verdict survives whether the view returns the raw action or withholds it.
    expect(revise?.critique).toEqual({ verdict: "revise", reason: "Confirm the price range first." });
    expect(drop?.critique).toEqual({ verdict: "drop", reason: "The premise is contradicted." });
    // Target and evidence still reach the analyst for the investigation.
    expect(drop?.target).toBe("/es/services?ref=nav");
    expect(drop?.evidenceClass).toBe("measured");
  });

  it("reads a canonical assessment target and omits absent facts rather than guessing", () => {
    const assessed = card({
      id: "card-canonical",
      dedupKey: "O2:https://example.test/old",
      recommendationDecision: {
        model: "assessor-model",
        promptVersion: "prompt-4",
        policyVersion: "policy-2",
        assessedAt: "2026-12-01T00:00:00.000Z",
        change: "Add a hosting scope block.",
        success: { measure: "The block is on the page." },
        targets: [
          { role: "new_asset", pageUrl: "https://example.test/hosting" },
          { role: "update", pageUrl: "https://example.test/services/?lang=es#top" },
        ],
      },
      scoreInputs: {},
      evidenceClass: "estimated",
      decidedBy: null,
      decidedAt: null,
      opportunityExecutions: [],
      tasks: [],
      _count: { opportunityExecutions: 0, tasks: 0 },
    });
    const bare = card({
      id: "card-bare",
      dedupKey: "O7:https://example.test/no-contract",
      recommendationDecision: null,
      scoreInputs: {},
      evidenceClass: "hypothesis",
      decidedBy: null,
      decidedAt: null,
      lastScoredAt: null,
      opportunityExecutions: [],
      tasks: [],
      _count: { opportunityExecutions: 0, tasks: 0 },
    });

    const result = buildMonthlyCardEvidence([assessed, bare]);

    expect(result.cards[0]).toMatchObject({
      target: "/services?lang=es",
      newPage: true,
      action: "Add a hosting scope block.",
      successMeasure: "The block is on the page.",
      evidenceClass: "estimated",
    });
    expect(result.cards[0]?.queries).toBeUndefined();
    expect(result.cards[0]?.critique).toBeUndefined();
    expect(result.cards[0]?.evidence?.demand).toBeUndefined();
    expect(result.cards[0]?.evidence?.provenance).toEqual({ recModel: "assessor-model", recPrompt: "prompt-4", recPolicy: "policy-2" });
    expect(result.cards[0]?.evidence?.dates?.recAssessed).toBe("2026-12-01T00:00:00.000Z");
    expect(result.cards[0]?.priorExecution).toBeUndefined();

    expect(result.cards[1]).toMatchObject({ evidenceClass: "hypothesis" });
    expect(result.cards[1]?.target).toBeUndefined();
    expect(result.cards[1]?.action).toBeUndefined();
    expect(result.cards[1]?.successMeasure).toBeUndefined();
    expect(result.cards[1]?.queries).toBeUndefined();
    expect(result.cards[1]?.critique).toBeUndefined();
    expect(result.cards[1]?.evidence).toBeUndefined();
    expect(result.cards[1]?.priorExecution).toBeUndefined();
  });

  it("resolves the legacy composed dedup identity exactly as the audit does, including fragments", () => {
    const fragmentKey = "O1:bank playa del carmen:https://WWW.Example.test/Post/guide/#s3";
    const legacy = legacyIdentity({ type: "O1_winnable_rank", dedupKey: fragmentKey });
    expect(legacy).toEqual({
      query: "bank playa del carmen",
      url: "https://WWW.Example.test/Post/guide/#s3",
    });
    const [projected] = buildMonthlyCardEvidence([
      card({
        id: "card-fragment",
        type: "O1_winnable_rank",
        dedupKey: fragmentKey,
        recommendationDecision: null,
        scoreInputs: {},
        opportunityExecutions: [],
        tasks: [],
        _count: { opportunityExecutions: 0, tasks: 0 },
      }),
    ]).cards;

    expect(projected?.target).toBe(normalizeAuditPage(legacy.url));
    expect(projected?.target).toBe("/Post/guide");
    expect(projected?.queries).toEqual([normalizeAuditQuery(legacy.query!)]);
    expect(projected?.queries).toEqual(["bank playa del carmen"]);

    const [queryParam] = buildMonthlyCardEvidence([
      card({
        id: "card-query-param",
        type: "O2_striking_distance",
        dedupKey: "O2:condos in tulum:https://example.test/Es/condos/?lang=es#top",
        recommendationDecision: null,
        scoreInputs: {},
        opportunityExecutions: [],
        tasks: [],
        _count: { opportunityExecutions: 0, tasks: 0 },
      }),
    ]).cards;
    expect(queryParam?.target).toBe("/Es/condos?lang=es");

    const [cannibal] = buildMonthlyCardEvidence([
      card({
        id: "card-o10",
        type: "O10_cannibalization",
        dedupKey: "O10:puerto morelos real estate",
        recommendationDecision: null,
        scoreInputs: {},
        opportunityExecutions: [],
        tasks: [],
        _count: { opportunityExecutions: 0, tasks: 0 },
      }),
    ]).cards;
    expect(cannibal?.target).toBeUndefined();
    expect(cannibal?.queries).toEqual(["puerto morelos real estate"]);
  });

  it("encodes known assessment limitations compactly and keeps unknown caveat text with disclosure", () => {
    expect(compactLimitation("only 2 impressions in the window: too little visibility to estimate a win")).toBe("thin:2");
    expect(compactLimitation("the market is the provider's 390 searches/month, minus the clicks this page already earns")).toBe("marketNet:390");
    expect(compactLimitation("a ranking change does not guarantee the CTR curve: snippets, AI answers and ads change it")).toBe("ctrCurve");
    expect(compactLimitation("Some new producer caveat")).toBe("Some new producer caveat");

    const unknown = "u".repeat(MONTHLY_CARD_LIMITATION_CHARS + 12);
    const [projected] = buildMonthlyCardEvidence([
      card({
        id: "card-caveat",
        scoreInputs: { assessment: { limitations: [unknown] } },
        opportunityExecutions: [],
        tasks: [],
        _count: { opportunityExecutions: 0, tasks: 0 },
      }),
    ]).cards;
    expect(projected?.evidence?.impact?.limits?.[0]).toHaveLength(MONTHLY_CARD_LIMITATION_CHARS);
    expect(projected?.truncations).toEqual([
      {
        what: "evidence.impact.limits.0",
        unit: "characters",
        kept: MONTHLY_CARD_LIMITATION_CHARS,
        dropped: 12,
      },
    ]);
  });

  it("bounds queries, executions, limitations and prose while disclosing every dropped item", () => {
    const longText = "x".repeat(MONTHLY_CARD_TEXT_LIMIT + 25);
    const manyQueries = Array.from({ length: 15 }, (_, index) => `query ${index}`);
    const manyExecutions = Array.from({ length: 8 }, (_, index) => ({
      id: `exec-${index}`,
      executorKind: "external_agent",
      executorId: "agent",
      workKind: "content",
      note: "n",
      resultingStatus: "in_progress",
      createdAt: new Date(Date.UTC(2026, 11, index + 1)),
    }));
    const row = card({
      id: "card-many",
      recommendationDecision: {
        schemaVersion: "phase3-v1",
        source: "phase3-topic-map",
        lane: "content_business",
        kind: "update",
        readiness: "actionable",
        title: "Many facts",
        summary: "Many facts",
        whyNow: longText,
        evidenceRefs: [],
        target: { url: "https://example.test/many", newAsset: false, section: null },
        action: longText,
        expectedOutcome: "outcome",
        effort: "small",
        confidence: null,
        confidenceReason: null,
        expiresAt: null,
        topicSlug: null,
        sources: [],
        critique: { verdict: "keep", reason: longText },
        queries: manyQueries,
      },
      scoreInputs: {
        assessment: {
          kind: "measured",
          limitations: Array.from({ length: MONTHLY_CARD_LIMITATION_LIMIT + 2 }, (_, index) => `limitation ${index}`),
        },
      },
      opportunityExecutions: manyExecutions,
      _count: { opportunityExecutions: 8, tasks: 0 },
      tasks: [],
    });

    const result = buildMonthlyCardEvidence([row]);
    const projected = result.cards[0]!;

    expect(projected.queries).toHaveLength(12);
    expect(projected.priorExecution?.executions).toHaveLength(MONTHLY_CARD_EXECUTION_LIMIT);
    expect(projected.priorExecution?.executionsTotal).toBe(8);
    expect(projected.priorExecution?.executions?.map((entry) => entry.id)).toEqual([
      "exec-7",
      "exec-6",
      "exec-5",
      "exec-4",
      "exec-3",
    ]);
    expect(projected.action).toHaveLength(MONTHLY_CARD_TEXT_LIMIT);
    expect(projected.rationale).toHaveLength(MONTHLY_CARD_TEXT_LIMIT);
    expect(projected.critique?.reason).toHaveLength(MONTHLY_CARD_TEXT_LIMIT);
    expect(projected.evidence?.impact?.limits).toHaveLength(MONTHLY_CARD_LIMITATION_LIMIT);

    expect(projected.truncations).toEqual(
      expect.arrayContaining([
        { what: "queries", unit: "items", kept: 12, dropped: 3 },
        {
          what: "priorExecution.executions",
          unit: "items",
          kept: MONTHLY_CARD_EXECUTION_LIMIT,
          dropped: 3,
        },
        {
          what: "evidence.impact.limits",
          unit: "items",
          kept: MONTHLY_CARD_LIMITATION_LIMIT,
          dropped: 2,
        },
        { what: "action", unit: "characters", kept: MONTHLY_CARD_TEXT_LIMIT, dropped: 25 },
        { what: "rationale", unit: "characters", kept: MONTHLY_CARD_TEXT_LIMIT, dropped: 25 },
        { what: "critique.reason", unit: "characters", kept: MONTHLY_CARD_TEXT_LIMIT, dropped: 25 },
      ])
    );
    expect(result.truncations).toEqual(
      expect.arrayContaining([
        { what: "openCards[card-many].queries", unit: "items", kept: 12, dropped: 3 },
        {
          what: "openCards[card-many].priorExecution.executions",
          unit: "items",
          kept: MONTHLY_CARD_EXECUTION_LIMIT,
          dropped: 3,
        },
      ])
    );
    const serialized = JSON.parse(JSON.stringify(projected)) as Record<string, unknown>;
    expect(Array.isArray(serialized.truncations)).toBe(true);
  });
});

describe("adaptive prompt packing", () => {
  it("leaves the original pack untouched when the prompt already fits", () => {
    const pack = packWithPageText([
      { path: "/a", text: "a".repeat(100) },
      { path: "/b", text: null },
    ]);
    const brief = { siteId: "site-1" };
    const cards = [card()];
    const result = fitMonthlyReviewPrompt({ pack, brief, openCards: cards });

    expect(result.pack).toBe(pack);
    expect(result.packing.adapted).toBe(false);
    expect(result.packing.pageText.cap).toBeNull();
    expect(result.packing.totalChars).toBe(monthlyPromptChars(pack, brief, cards));
    expect(result.packing.totalChars).toBe(result.packing.originalTotalChars);
  });

  it("caps the largest page_text excerpts evenly and reports every truncation with regenerated citations", () => {
    const before = packWithPageText(
      [
        { path: "/a", text: "a".repeat(1000) },
        { path: "/b", text: "b".repeat(1000) },
        { path: "/c", text: "c".repeat(200) },
        { path: "/d", text: null },
      ],
      [
        { what: "ga4.channels", kept: 12, dropped: 1 },
        { what: "page_text:/a", kept: 1000, dropped: 250 },
      ],
    );
    const originalSnapshot = JSON.parse(JSON.stringify(before)) as MonthlyReviewPack;
    const brief = { siteId: "site-1" };
    const cards = [card()];
    const originalTotal = monthlyPromptChars(before, brief, cards);
    const limitChars = originalTotal - 600;

    const result = fitMonthlyReviewPrompt({ pack: before, brief, openCards: cards, limitChars });

    expect(result.packing.adapted).toBe(true);
    expect(result.packing.totalChars).toBeLessThanOrEqual(limitChars);
    expect(result.packing.totalChars).toBe(monthlyPromptChars(result.pack, brief, cards));
    expect(result.pack).not.toBe(before);
    expect(before).toEqual(originalSnapshot);

    const cap = result.packing.pageText.cap!;
    expect(cap).toBeGreaterThan(200);
    expect(cap).toBeLessThan(1000);
    expect(result.packing.pageText).toMatchObject({
      cap,
      pages: 4,
      pagesWithText: 3,
      pagesTrimmed: 2,
      charsBefore: 2200,
      charsAfter: 200 + 2 * cap,
      charsDropped: 2000 - 2 * cap,
    });

    // Every page row remains (coverage), the two largest excerpts end at the
    // same cap, the shorter one and the missing one are untouched.
    const pages = result.pack.page_text.pages as Array<{ path: string; text: string | null; title: string }>;
    expect(pages.map((page) => page.path)).toEqual(["/a", "/b", "/c", "/d"]);
    expect(pages.every((page) => page.title.startsWith("Title "))).toBe(true);
    expect(pages.find((page) => page.path === "/a")?.text).toHaveLength(cap);
    expect(pages.find((page) => page.path === "/b")?.text).toHaveLength(cap);
    expect(pages.find((page) => page.path === "/c")?.text).toHaveLength(200);
    expect(pages.find((page) => page.path === "/d")?.text).toBeNull();
    expect(result.pack.page_text.text_limit_chars).toBe(cap);

    expect(result.pack.truncations).toEqual(
      expect.arrayContaining([
        { what: "ga4.channels", kept: 12, dropped: 1 },
        { what: "page_text:/a", kept: cap, dropped: 250 + (1000 - cap) },
        { what: "page_text:/b", kept: cap, dropped: 1000 - cap },
      ])
    );
    expect(result.pack.truncations.some((entry) => entry.what === "page_text:/c" || entry.what === "page_text:/d")).toBe(false);

    // Citations describe the adapted copy, never stale numbers from the stored pack.
    expect(before.citations["page_text.text_limit_chars"]).toBe(1000);
    expect(before.citations["truncations.1.kept"]).toBe(1000);
    const { citations, citation_labels, ...body } = result.pack as unknown as Record<string, unknown>;
    expect(citations).toEqual(citationIndex(body));
    expect(citation_labels).toEqual(citationLabels(body));
    expect((citations as Record<string, unknown>)["page_text.text_limit_chars"]).toBe(cap);
    expect((citations as Record<string, unknown>)["truncations.1.kept"]).toBe(cap);
    expect((citations as Record<string, unknown>)["truncations.2.dropped"]).toBe(1000 - cap);
  });

  it("fails explicitly instead of cutting silently when no cap can fit the guard", () => {
    const pack = packWithPageText([{ path: "/a", text: "a".repeat(100) }]);
    expect(() =>
      fitMonthlyReviewPrompt({
        pack,
        brief: { siteId: "site-1" },
        openCards: [card()],
        limitChars: 100,
      })
    ).toThrow(/cannot be packed under 100 characters.*even with all page_text excerpts removed/);

    const noText = packWithPageText([{ path: "/a", text: null }]);
    expect(() =>
      fitMonthlyReviewPrompt({
        pack: noText,
        brief: { siteId: "site-1" },
        openCards: [],
        limitChars: 10,
      })
    ).toThrow(/no page_text excerpts to shorten/);
  });
});

describe("monthly review input serialization", () => {
  it("loads the compact card evidence into openCards and passes it verbatim to the analyst", async () => {
    const cutoff = new Date("2026-12-17T23:59:59.999Z");
    const row = card({ id: "card-live" });
    let findManyArgs: Record<string, unknown> | undefined;
    const db = {
      site: {
        findUnique: vi.fn(async () => ({ id: "site-1", domain: "example.test", projectId: "project-1" })),
      },
      opportunity: {
        findMany: vi.fn(async (args: Record<string, unknown>) => {
          findManyArgs = args;
          return [row];
        }),
      },
    };
    reviewRun.buildBrief.mockResolvedValue({
      siteId: "site-1",
      projectId: "project-1",
      domain: "example.test",
      language: "en",
      country: null,
      market: null,
      audienceMarket: null,
      audienceCountry: null,
      audience: null,
      topics: [],
      goals: [],
      facts: [],
      unconfirmedFacts: [],
      withheldFields: [],
    });
    reviewRun.buildPack.mockResolvedValue({
      schema_version: 1,
      cutoff: "2026-12-17",
      period: { start: "2025-09-01", end: "2026-12-17", months: [] },
      citations: {},
    });
    reviewRun.runAnalyst.mockResolvedValue({
      status: "failed",
      review: null,
      raw: null,
      issues: [{ path: "run", message: "fixture" }],
      spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
      usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
      promptChars: 0,
      turns: 0,
      model: "fixture-model",
      provider: "fixture",
    });

    const loaded = await loadMonthlyReviewInputs({ db: db as never, siteId: "site-1", cutoff });
    expect(loaded.openCards[0]).toMatchObject({
      id: "card-live",
      target: "/es/services?ref=nav",
      action: "Replace the old price table with the current range.",
      critique: { verdict: "keep" },
      evidenceClass: "measured",
      evidence: { demand: { vol: 1200 }, impact: { basis: "first_party_impressions" } },
    });
    expect(loaded.openCards[0]?.priorExecution?.executions?.[0]?.id).toBe("exec-new");
    expect(JSON.stringify(loaded.openCards[0])).not.toContain("null");

    expect(record(findManyArgs?.where)).toMatchObject({
      projectId: "project-1",
      siteId: "site-1",
    });
    const select = record(findManyArgs?.select);
    expect(record(select.opportunityExecutions)).toMatchObject({
      take: MONTHLY_CARD_EXECUTION_LIMIT,
      where: { createdAt: { lte: cutoff } },
    });
    expect(record(record(select._count).select)).toMatchObject({
      opportunityExecutions: { where: { createdAt: { lte: cutoff } } },
      tasks: { where: { updatedAt: { lte: cutoff } } },
    });

    const outcome = await runMonthlySiteReview({ db: db as never, siteId: "site-1", cutoff, save: false });
    expect(reviewRun.captured?.openCards).toEqual(outcome.openCards);
    const capturedCards = reviewRun.captured?.openCards as Array<Record<string, unknown>>;
    expect(capturedCards[0]?.target).toBe("/es/services?ref=nav");
    expect(capturedCards[0]?.critique).toEqual({ verdict: "keep", reason: "Grounded in the stored page." });
    expect(record(capturedCards[0]?.evidence).provenance).toMatchObject({
      model: "assessment-model",
      recModel: "recommendation-model",
    });
    expect(Array.isArray(record(capturedCards[0]?.priorExecution).executions)).toBe(true);
    expect((record(capturedCards[0]?.priorExecution).executions as unknown[]).length).toBe(2);
  });

  it("uses an injected stored pack without rebuilding it and keeps the projected cards under the prompt guard", async () => {
    const cutoff = new Date("2026-12-17T23:59:59.999Z");
    const storedPack = {
      schema_version: 1,
      cutoff: "2026-12-17",
      period: { start: "2026-01-01", end: "2026-12-17", months: [] },
      citations: { "period.start": "2026-01-01" },
    };
    const db = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "example.test", projectId: "project-1" })) },
      opportunity: { findMany: vi.fn(async () => [card({ id: "card-injected" })]) },
    };
    reviewRun.buildBrief.mockResolvedValue({
      siteId: "site-1",
      projectId: "project-1",
      domain: "example.test",
      language: "en",
      country: null,
      market: null,
      audienceMarket: null,
      audienceCountry: null,
      audience: null,
      topics: [],
      goals: [],
      facts: [],
      unconfirmedFacts: [],
      withheldFields: [],
    });
    const loaded = await loadMonthlyReviewInputs({
      db: db as never,
      siteId: "site-1",
      cutoff,
      pack: storedPack as never,
    });
    expect(reviewRun.buildPack).not.toHaveBeenCalled();
    expect(loaded.pack).toBe(storedPack);
    expect(loaded.promptPack).toBe(storedPack);
    expect(loaded.packing.adapted).toBe(false);
    expect(loaded.openCards[0]?.target).toBe("/es/services?ref=nav");
    expect(loaded.openCards[0]?.critique?.verdict).toBe("keep");
    expect(loaded.openCards[0]?.rationale).toBe("Buyers compare prices before enquiring.");
    expect(loaded.openCards[0]?.evidence?.demand).toMatchObject({ bv: 0.8, bvSrc: "knowledge" });
  });

  it("adapts a stored pack over 700k by capping page_text evenly while preserving cards and the original pack", async () => {
    const cutoff = new Date("2026-12-17T23:59:59.999Z");
    const storedPack = bigStoredPack();
    const originalTexts = (storedPack.page_text.pages as Array<{ text: string | null }>).map((page) => page.text);
    const db = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "example.test", projectId: "project-1" })) },
      opportunity: { findMany: vi.fn(async () => [card({ id: "card-big" })]) },
    };
    const brief = {
      siteId: "site-1",
      projectId: "project-1",
      domain: "example.test",
      language: "en",
      country: null,
      market: null,
      audienceMarket: null,
      audienceCountry: null,
      audience: null,
      topics: [],
      goals: [],
      facts: [],
      unconfirmedFacts: [],
      withheldFields: [],
    };
    reviewRun.buildBrief.mockResolvedValue(brief);
    reviewRun.buildPack.mockResolvedValue(storedPack);
    reviewRun.runAnalyst.mockResolvedValue(failedAnalystResult());

    const originalTotal = monthlyPromptChars(storedPack, brief, [card({ id: "card-big" })]);
    expect(originalTotal).toBeGreaterThan(700_000);

    const outcome = await runMonthlySiteReview({
      db: db as never,
      siteId: "site-1",
      cutoff,
      save: false,
    });

    // The stored pack object stays intact; only the analyst copy is adapted.
    expect(outcome.pack).toBe(storedPack);
    expect(outcome.promptPack).not.toBe(storedPack);
    expect((storedPack.page_text.pages as Array<{ text: string | null }>).map((page) => page.text)).toEqual(originalTexts);
    expect(originalTexts.every((text) => text?.length === 3300)).toBe(true);
    expect(storedPack.citations["page_text.text_limit_chars"]).toBe(3300);

    expect(outcome.packing).toMatchObject({ limitChars: 700_000, adapted: true });
    expect(outcome.packing.totalChars).toBeLessThanOrEqual(700_000);
    expect(outcome.packing.totalChars).toBe(monthlyPromptChars(outcome.promptPack, outcome.brief, outcome.openCards));

    // Every card fact requested survives: id, critique, target, demand, business value and rationale.
    expect(outcome.openCards[0]).toMatchObject({
      id: "card-big",
      critique: { verdict: "keep", reason: "Grounded in the stored page." },
      target: "/es/services?ref=nav",
      rationale: "Buyers compare prices before enquiring.",
      evidence: {
        demand: { vol: 1200, imp: 400, bv: 0.8, bvSrc: "knowledge" },
        impact: { basis: "first_party_impressions", clicks: 12.5 },
      },
    });

    // Page coverage is kept: all rows remain and every long excerpt is capped to one common length.
    const adaptedPages = outcome.promptPack.page_text.pages as Array<{ path: string; text: string | null; title: string }>;
    const storedPages = storedPack.page_text.pages as Array<{ path: string }>;
    expect(adaptedPages).toHaveLength(240);
    expect(adaptedPages.map((page) => page.path)).toEqual(storedPages.map((page) => page.path));
    const cap = outcome.packing.pageText.cap!;
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(3300);
    expect(adaptedPages.every((page) => page.text?.length === cap)).toBe(true);
    expect(adaptedPages.every((page) => page.title.startsWith("Title "))).toBe(true);
    expect(outcome.promptPack.page_text.text_limit_chars).toBe(cap);
    expect(outcome.packing.pageText).toEqual({
      cap,
      pages: 240,
      pagesWithText: 240,
      pagesTrimmed: 240,
      charsBefore: 240 * 3300,
      charsAfter: 240 * cap,
      charsDropped: 240 * (3300 - cap),
    });

    // Every cap reduction is disclosed in the pack the analyst reads, with citations regenerated for it.
    const pageTruncations = outcome.promptPack.truncations.filter((entry) => String(entry.what).startsWith("page_text:/"));
    expect(pageTruncations).toHaveLength(240);
    expect(pageTruncations.every((entry) => entry.kept === cap && entry.dropped === 3300 - cap)).toBe(true);
    expect(outcome.promptPack.citations["page_text.text_limit_chars"]).toBe(cap);
    expect(outcome.promptPack.citations["truncations.0.kept"]).toBe(cap);
    const { citations, citation_labels, ...body } = outcome.promptPack as unknown as Record<string, unknown>;
    expect(citations).toEqual(citationIndex(body));
    expect(citation_labels).toEqual(citationLabels(body));

    // The analyst receives the adapted copy, not the stored pack.
    expect(reviewRun.captured?.pack).toBe(outcome.promptPack);
    expect(reviewRun.captured?.pack).not.toBe(outcome.pack);
    expect(reviewRun.captured?.openCards).toEqual(outcome.openCards);
    expect(reviewRun.runAnalyst).toHaveBeenCalledTimes(1);
  });
});
