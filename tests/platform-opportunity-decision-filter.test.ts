import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockDb = vi.hoisted(() => ({
  project: { findUnique: vi.fn() },
  site: { findFirst: vi.fn(), findMany: vi.fn() },
  monthlySiteReview: { findFirst: vi.fn() },
  monthlyInitiative: { findMany: vi.fn(), findFirst: vi.fn() },
  opportunity: { findMany: vi.fn(), findFirst: vi.fn() },
  opportunityExecution: { findMany: vi.fn() },
  keyword: { groupBy: vi.fn(), findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

import { GET as opportunities } from "@/app/api/internal/platform/projects/[projectId]/opportunities/route";
import { GET as brief } from "@/app/api/internal/platform/projects/[projectId]/opportunities/[opportunityId]/brief/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
const TOKEN = "platform-secret";
const PROJECT = "project-1";
const SITE = "site-1";

type Row = Record<string, unknown> & {
  id: string;
  status: string;
  scoreValue: number;
  recommendationDecision: unknown;
  scoreInputs: unknown;
};

function card(id: string, overrides: Partial<Row> = {}): Row {
  return {
    id,
    title: `Card ${id}`,
    summary: "A finding.",
    status: "detected",
    type: "O3_content_gap",
    dedupKey: `O3:https://example.test/${id}:KEY`,
    evidenceClass: "measured",
    scoreValue: 50,
    scoreInputs: { worth: { targetPages: [`https://example.test/${id}`] } },
    recommendationDecision: { action: "Rewrite the page", successMeasure: "Clicks rise" },
    firstDetectedAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-02T00:00:00Z"),
    ...overrides,
  };
}

const ALL_ROWS: Row[] = [
  card("blocked-critique", {
    scoreValue: 99,
    recommendationDecision: {
      action: "Rewrite the page",
      successMeasure: "Clicks rise",
      critique: { verdict: "drop", reason: "Wrong target." },
    },
  }),
  card("blocked-investigation", {
    scoreValue: 98,
    scoreInputs: {
      worth: {
        targetPages: ["https://example.test/blocked-investigation"],
        successMeasure: "The question is answered",
      },
    },
    recommendationDecision: {
      readiness: "needs_investigation",
      intervention: "investigate",
      change: "Check the claim before editing.",
      success: { measure: "The question is answered." },
      targets: [{ pageUrl: "https://example.test/blocked-investigation", role: "update" }],
    },
  }),
  card("ready-detected", { scoreValue: 50 }),
  card("accepted-ready", { scoreValue: 40, status: "accepted" }),
  card("in-progress-ready", { scoreValue: 30, status: "in_progress" }),
  card("accepted-blocked", {
    scoreValue: 20,
    status: "accepted",
    scoreInputs: {
      worth: {
        targetPages: ["https://example.test/accepted-blocked"],
        successMeasure: "Watch the metric",
      },
    },
    recommendationDecision: {
      action: "Monitor the page",
      successMeasure: "Watch the metric",
      disposition: "monitor",
    },
  }),
  card("parked-history", {
    scoreValue: 10,
    status: "parked",
    recommendationDecision: {},
  }),
  card("delivered-history", { scoreValue: 9, status: "delivered" }),
];

const VALID_REVIEW_INITIATIVE = {
  id: "init-1",
  key: "recover-pages",
  decision: "accepted",
  title: "Recover pages",
  priority: "First.",
  createdAt: new Date("2026-12-18T00:00:00Z"),
  review: {
    id: "review-1",
    cutoff: new Date("2026-12-17T00:00:00Z"),
    review: {
      initiatives: [{ key: "recover-pages" }],
      card_placements: [],
    },
  },
  opportunities: [],
};

function request(path: string): Request {
  return new Request(`https://crawlseo.test/api/internal/platform/projects/${PROJECT}/opportunities${path}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
}

function ids(body: { items: Array<{ id: string }> }): string[] {
  return body.items.map((item) => item.id);
}

describe("platform opportunity decision-ready filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
    mockDb.project.findUnique.mockResolvedValue({ id: PROJECT });
    mockDb.site.findFirst.mockResolvedValue({ id: SITE, domain: "example.test" });
    mockDb.site.findMany.mockResolvedValue([{ id: SITE, domain: "example.test" }]);
    mockDb.monthlySiteReview.findFirst.mockResolvedValue(null);
    mockDb.monthlyInitiative.findMany.mockResolvedValue([VALID_REVIEW_INITIATIVE]);
    mockDb.monthlyInitiative.findFirst.mockResolvedValue(null);
    mockDb.opportunity.findMany.mockResolvedValue(ALL_ROWS);
    mockDb.opportunityExecution.findMany.mockResolvedValue([]);
    mockDb.keyword.groupBy.mockResolvedValue([]);
    mockDb.keyword.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
    else process.env.PLATFORM_INTERNAL_TOKEN = original;
  });

  it("filters open=1 to decision-ready rows before pagination when a valid review exists", async () => {
    const first = await opportunities(request("?open=1&limit=1"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      items: Array<{ id: string; decisionReady: boolean }>;
      nextCursor: string | null;
    };
    // blocked-critique has the highest score but is not decision-ready, so it
    // must not consume the first page slot.
    expect(ids(firstBody)).toEqual(["ready-detected"]);
    expect(firstBody.items[0].decisionReady).toBe(true);
    expect(firstBody.nextCursor).toBe("ready-detected");

    const second = await opportunities(
      request("?open=1&limit=1&cursor=ready-detected"),
      { params: Promise.resolve({ projectId: PROJECT }) },
    );
    const secondBody = (await second.json()) as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(ids(secondBody)).toEqual(["accepted-ready"]);
    expect(secondBody.nextCursor).toBe("accepted-ready");

    const allOpen = await opportunities(request("?open=1&limit=25"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const openBody = (await allOpen.json()) as { items: Array<{ id: string }> };
    // Accepted and in-progress work stays visible; blocked detected/accepted
    // rows are withheld from the default open list.
    expect(ids(openBody)).toEqual(["ready-detected", "accepted-ready", "in-progress-ready"]);
  });

  it("filters the status=detected default to decision-ready rows when a valid review exists", async () => {
    const response = await opportunities(request("?status=detected"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const body = (await response.json()) as {
      items: Array<{ id: string; rank: number; action: string | null; decisionReady: boolean }>;
      total: number;
    };
    expect(ids(body)).toEqual(["ready-detected"]);
    expect(body.items[0]).toMatchObject({ rank: 1, decisionReady: true });
    expect(body.total).toBe(1);
  });

  it("preserves explicit history and explicit accepted/in-progress views", async () => {
    const parked = await opportunities(request("?status=parked"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const parkedBody = (await parked.json()) as { items: Array<{ id: string }> };
    expect(ids(parkedBody)).toEqual(["parked-history"]);

    const delivered = await opportunities(request("?status=delivered"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const deliveredBody = (await delivered.json()) as { items: Array<{ id: string }> };
    expect(ids(deliveredBody)).toEqual(["delivered-history"]);

    const accepted = await opportunities(request("?status=accepted"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const acceptedBody = (await accepted.json()) as {
      items: Array<{ id: string; action: string | null; successMeasure: string | null; decisionReady: boolean }>;
    };
    expect(ids(acceptedBody)).toEqual(["accepted-ready", "accepted-blocked"]);
    const blocked = acceptedBody.items.find((item) => item.id === "accepted-blocked");
    expect(blocked).toMatchObject({
      action: null,
      successMeasure: null,
      decisionReady: false,
    });

    const inProgress = await opportunities(request("?status=in_progress"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const inProgressBody = (await inProgress.json()) as { items: Array<{ id: string; decisionReady: boolean }> };
    expect(ids(inProgressBody)).toEqual(["in-progress-ready"]);
    expect(inProgressBody.items[0].decisionReady).toBe(true);
  });

  it("keeps the existing unfiltered board for standalone projects without a valid review", async () => {
    mockDb.monthlyInitiative.findMany.mockResolvedValue([]);

    const response = await opportunities(request("?open=1&limit=25"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const body = (await response.json()) as {
      items: Array<{ id: string; action: string | null; decisionReady: boolean }>;
    };
    expect(ids(body)).toEqual([
      "blocked-critique",
      "blocked-investigation",
      "ready-detected",
      "accepted-ready",
      "in-progress-ready",
      "accepted-blocked",
    ]);
    const blocked = body.items.find((item) => item.id === "blocked-critique");
    const investigation = body.items.find((item) => item.id === "blocked-investigation");
    expect(blocked).toMatchObject({ action: null, decisionReady: false });
    expect(investigation).toMatchObject({ action: null, decisionReady: false });
  });

  it("filters when a valid review exists even if it stored no initiatives", async () => {
    mockDb.monthlyInitiative.findMany.mockResolvedValue([]);
    mockDb.monthlySiteReview.findFirst.mockResolvedValue({ id: "review-1" });

    const response = await opportunities(request("?status=detected"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const body = (await response.json()) as { items: Array<{ id: string }> };
    expect(ids(body)).toEqual(["ready-detected"]);
  });

  it("withholds cards the latest valid review assigned to investigate or monitor", async () => {
    const monitored = card("monitored-card", { scoreValue: 97 });
    const investigated = card("investigated-card", { scoreValue: 96, status: "in_progress" });
    mockDb.opportunity.findMany.mockResolvedValue([...ALL_ROWS, monitored, investigated]);
    mockDb.monthlySiteReview.findFirst.mockResolvedValue({
      review: {
        interventions: [
          { disposition: "monitor", card_ids: ["monitored-card"] },
          { disposition: "investigate", card_ids: ["investigated-card"] },
        ],
      },
    });

    const openResponse = await opportunities(request("?open=1&limit=25"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const openBody = (await openResponse.json()) as { items: Array<{ id: string }> };
    expect(ids(openBody)).toEqual(["ready-detected", "accepted-ready", "in-progress-ready"]);

    const historyResponse = await opportunities(request("?status=in_progress"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    const historyBody = (await historyResponse.json()) as {
      items: Array<{ id: string; action: string | null; successMeasure: string | null; decisionReady: boolean }>;
    };
    expect(ids(historyBody)).toEqual(["investigated-card", "in-progress-ready"]);
    expect(historyBody.items.find((item) => item.id === "investigated-card")).toMatchObject({
      action: null,
      successMeasure: null,
      decisionReady: false,
    });

    mockDb.opportunity.findFirst.mockResolvedValue({
      id: "monitored-card",
      title: "Monitored card",
      summary: "s",
      status: "detected",
      dedupKey: "O3:https://example.test/monitored-card:KEY",
      type: "O3_content_gap",
      scoreInputs: {
        worth: {
          targetPages: ["https://example.test/monitored-card"],
          successMeasure: "Measure from worth",
        },
      },
      recommendationDecision: {
        action: "Rewrite the page",
        successMeasure: "Clicks rise",
      },
    });
    const briefResponse = await brief(request("/monitored-card/brief"), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: "monitored-card" }),
    });
    expect(briefResponse.status).toBe(200);
    expect(await briefResponse.json()).toMatchObject({
      opportunityId: "monitored-card",
      action: null,
      successMeasure: null,
      decisionReady: false,
    });
  });

  it("withholds executable brief fields for an unresolved critique or investigation", async () => {
    mockDb.opportunity.findFirst.mockResolvedValue({
      id: "op-blocked",
      title: "Blocked card",
      summary: "s",
      status: "accepted",
      dedupKey: "O3:https://example.test/x:KEY",
      type: "O3_content_gap",
      scoreInputs: {
        worth: {
          targetPages: ["https://example.test/x"],
          successMeasure: "Measure from worth",
        },
      },
      recommendationDecision: {
        action: "Rewrite the page",
        successMeasure: "Clicks rise",
        critique: { verdict: "revise", reason: "Thin evidence." },
      },
    });
    const critiqueResponse = await brief(request("/op-blocked/brief"), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: "op-blocked" }),
    });
    expect(critiqueResponse.status).toBe(200);
    expect(await critiqueResponse.json()).toMatchObject({
      opportunityId: "op-blocked",
      action: null,
      successMeasure: null,
      decisionReady: false,
    });

    mockDb.opportunity.findFirst.mockResolvedValue({
      id: "op-monitor",
      title: "Monitor card",
      summary: "s",
      status: "accepted",
      dedupKey: "O3:https://example.test/monitor:KEY",
      type: "O3_content_gap",
      scoreInputs: {
        worth: {
          targetPages: ["https://example.test/monitor"],
          successMeasure: "Measure from worth",
        },
      },
      recommendationDecision: {
        action: "Watch the query",
        successMeasure: "Watch the metric",
        disposition: "monitor",
      },
    });
    const monitorResponse = await brief(request("/op-monitor/brief"), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: "op-monitor" }),
    });
    expect(monitorResponse.status).toBe(200);
    expect(await monitorResponse.json()).toMatchObject({
      opportunityId: "op-monitor",
      action: null,
      successMeasure: null,
      decisionReady: false,
    });

    mockDb.opportunity.findFirst.mockResolvedValue({
      id: "op-legacy-investigation",
      title: "Legacy investigation",
      summary: "s",
      status: "accepted",
      dedupKey: "O3:https://example.test/legacy:KEY",
      type: "O3_content_gap",
      scoreInputs: {
        worth: {
          targetPages: ["https://example.test/legacy"],
          readiness: "needs_investigation",
          intervention: "investigate",
          successMeasure: "Measure from worth",
        },
      },
      recommendationDecision: null,
    });
    const legacyResponse = await brief(request("/op-legacy-investigation/brief"), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: "op-legacy-investigation" }),
    });
    expect(legacyResponse.status).toBe(200);
    expect(await legacyResponse.json()).toMatchObject({
      opportunityId: "op-legacy-investigation",
      action: null,
      successMeasure: null,
      decisionReady: false,
    });
  });

  it("uses the shared structured-review selector for the card list and direct brief", async () => {
    const review = {
      interventions: [
        {
          initiative_key: "recover",
          target_page: "/blog/a",
          type: "O1_winnable_rank",
          disposition: "implement",
          card_ids: ["raw-support"],
        },
        {
          initiative_key: "recover",
          target_page: "/blog/b",
          disposition: "investigate",
          card_ids: ["raw-investigate"],
        },
      ],
    };
    const monthlyDecision = {
      schemaVersion: "monthly-intervention/1",
      source: "monthly-review",
      reviewId: "review-1",
      initiativeKey: "recover",
      type: "O1_winnable_rank",
      disposition: "implement",
      readiness: "actionable",
      change: "Rewrite the opening",
      success: { measure: "Clicks rise" },
      target: { url: "https://example.test/blog/a", newAsset: false, section: null },
      targets: [{ pageUrl: "https://example.test/blog/a", role: "update" }],
    };
    const structuredRows = [
      card("raw-support", { scoreValue: 99, initiativeId: "init-1", detectedBy: "crawler-detector" }),
      card("raw-investigate", {
        scoreValue: 98,
        initiativeId: "init-1",
        detectedBy: "crawler-detector",
      }),
      card("superseded-monthly", {
        scoreValue: 97,
        initiativeId: "init-1",
        detectedBy: "monthly-review",
        recommendationDecision: { ...monthlyDecision, reviewId: "review-old" },
      }),
      card("current-monthly", {
        scoreValue: 10,
        initiativeId: "init-1",
        detectedBy: "monthly-review",
        recommendationDecision: monthlyDecision,
      }),
      card("raw-attached", {
        scoreValue: 96,
        initiativeId: "init-1",
        detectedBy: "crawler-detector",
      }),
      card("independent-weekly", {
        scoreValue: 5,
        initiativeId: null,
        detectedBy: "weekly-refresh",
      }),
      card("accepted-history", {
        scoreValue: 95,
        status: "accepted",
        initiativeId: "init-1",
        detectedBy: "crawler-detector",
      }),
    ];
    mockDb.monthlySiteReview.findFirst.mockResolvedValue({ id: "review-1", review });
    mockDb.monthlyInitiative.findMany.mockResolvedValue([]);
    mockDb.opportunity.findMany.mockResolvedValue(structuredRows);

    const response = await opportunities(request("?open=1&limit=25"), {
      params: Promise.resolve({ projectId: PROJECT }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      items: Array<{ id: string; action: string | null; decisionReady: boolean }>;
    };
    expect(body.items.map((item) => item.id)).toEqual([
      "current-monthly",
      "accepted-history",
      "independent-weekly",
    ]);
    expect(body.items.find((item) => item.id === "current-monthly")).toMatchObject({
      action: "Rewrite the opening",
      decisionReady: true,
    });

    for (const row of [
      structuredRows[0],
      structuredRows[2],
      structuredRows[4],
    ]) {
      mockDb.opportunity.findFirst.mockResolvedValue(row);
      const briefResponse = await brief(request(`/${row.id}/brief`), {
        params: Promise.resolve({ projectId: PROJECT, opportunityId: row.id }),
      });
      expect(briefResponse.status).toBe(200);
      expect(await briefResponse.json()).toMatchObject({
        opportunityId: row.id,
        action: null,
        successMeasure: null,
        decisionReady: false,
      });
    }

    mockDb.opportunity.findFirst.mockResolvedValue(structuredRows[3]);
    const monthlyBrief = await brief(request("/current-monthly/brief"), {
      params: Promise.resolve({ projectId: PROJECT, opportunityId: "current-monthly" }),
    });
    expect(monthlyBrief.status).toBe(200);
    expect(await monthlyBrief.json()).toMatchObject({
      opportunityId: "current-monthly",
      action: "Rewrite the opening",
      successMeasure: "Clicks rise",
      decisionReady: true,
    });
  });
});
