import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/internal/platform/sites/[siteId]/research/market/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
beforeEach(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = "platform-secret";
});

const trends = {
  rising: [{ query: "tulum real estate crash", direction: "rising" as const, changePct: 110, recentVolume: 70, priorVolume: 33, period: "2026-09..2026-11", basis: "monthly_series" as const }],
  flat: [],
  falling: [],
  measured: 1,
  withoutHistory: 0,
  omitted: 0,
  notes: [],
};

vi.mock("@/lib/research/trend-delta", () => ({
  readDemandTrends: vi.fn(async () => trends),
}));

const mockDb = vi.hoisted(() => ({
  site: { findUnique: vi.fn() },
  researchRun: { findFirst: vi.fn() },
  researchFinding: { count: vi.fn(), findMany: vi.fn() },
  researchSource: { findMany: vi.fn() },
  evidenceRecord: { findMany: vi.fn() },
  evidenceEdge: { findMany: vi.fn() },
  opportunity: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: mockDb }));

function request(token?: string, query = ""): Request {
  return new Request(`https://crawlseo.test/api/internal/platform/sites/site-1/research/market${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

const site = { id: "site-1", domain: "example.com", projectId: "p1", retiredAt: null };

const plan = {
  schemaVersion: "research-plan/1",
  generatedAt: "2026-12-11T10:00:00.000Z",
  questions: [
    { id: "q1", lens: "voice", question: "Can a yield claim be tested?", whyNow: "Buyers ask", decision: "Build the block", successMeasure: "Creative approved", sources: ["community", "web"], queries: ["rental yield"] },
    { id: "q2", lens: "risk", question: "Is there a permits checklist?", whyNow: "Press coverage", decision: "Publish a checklist", successMeasure: "Page live", sources: ["news"], queries: ["tulum permits"] },
    { id: "q3", lens: "channel", question: "Is relocation a channel?", whyNow: "Traffic on health", decision: "Build a hub", successMeasure: "Enquiries", sources: ["first_party"], queries: ["moving to playa"] },
  ],
};

const run = {
  id: "run-1",
  title: "Manual market research",
  kind: "MARKET",
  status: "COMPLETED",
  stage: "completed",
  startedAt: new Date("2026-12-11T10:00:00Z"),
  completedAt: new Date("2026-12-11T10:40:00Z"),
  model: "deepseek-v4.1-flash",
  costMicros: BigInt(0),
  sourceCount: 3,
  findingCount: 2,
  planVersion: "research-plan/1",
  plan,
  projectId: "p1",
};

const findingRows = [
  {
    id: "f1", runId: "run-1", type: "THEME", theme: "No reusable yield test", summary: "Sources converge on checkable inputs.",
    brief: "Buyers want one checkable yield test, and the sources agree on its inputs.",
    implication: "One block replaces case-by-case answers.", lens: "voice", questionId: "q1", primaryQuery: "rental yield",
    demandQueries: ["rental yield"], confidence: 72, sentiment: "neutral", urgency: "medium",
    suggestedActionKind: "UPDATE_PAGE", evidenceSourceIds: ["s1", "s2"], createdAt: new Date("2026-12-11T10:20:00Z"),
  },
  {
    // A finding written before the feed fields existed: no brief stored.
    id: "f2", runId: "run-1", type: "CONTENT_GAP", theme: "No permits checklist", summary: "The documents are publicly describable.",
    brief: null,
    implication: "Publish a linked checklist.", lens: "risk", questionId: "q2", primaryQuery: "tulum permits",
    demandQueries: [], confidence: 70, sentiment: null, urgency: null,
    suggestedActionKind: null, evidenceSourceIds: ["s3"], createdAt: new Date("2026-12-11T10:21:00Z"),
  },
];

const runSources = [
  { id: "s1", runId: "run-1", provider: "web", url: "https://example.com/yield", title: "Yield guide", excerpt: "A", takeaway: null, kind: null, publishedAt: null, retrievedAt: new Date("2026-12-11T10:10:00Z"), metadata: {} },
  { id: "s2", runId: "run-1", provider: "google_news_rss", url: "https://news.example/a", title: "Arena permit", excerpt: "B", takeaway: "A new permit queue changes how fast a project can start.", kind: "regulation", publishedAt: new Date("2026-12-01T00:00:00Z"), retrievedAt: new Date("2026-12-11T10:10:00Z"), metadata: { publisher: "El Pais", query: "tulum permits" } },
  { id: "s3", runId: "run-1", provider: "google_news_rss", url: "https://news.example/b", title: "Tulum documents", excerpt: "C", takeaway: null, kind: null, publishedAt: new Date("2026-11-20T00:00:00Z"), retrievedAt: new Date("2026-12-11T10:10:00Z"), metadata: { publisher: "Reforma" } },
];

const newsRows = [
  runSources[1],
  // A second run can store the same article again; the window keeps one.
  { ...runSources[1], id: "s2dup" },
  runSources[2],
  // Outside the 60-day window: excluded, and counted.
  { ...runSources[2], id: "s3old", url: "https://news.example/old", publishedAt: new Date("2026-01-01T00:00:00Z") },
];

const evidenceRows = [
  {
    id: "e1",
    dimensions: {
      findingId: "f1",
      recommendationOutcome: "actionable",
      recommendationDecisionJson: JSON.stringify({ readiness: "actionable", reasons: ["The demand is real"], change: "Add assumptions and documents" }),
    },
  },
  { id: "e2", dimensions: { findingId: "f2", recommendationOutcome: "assessment_failed" } },
];

describe("platform market research endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.site.findUnique.mockResolvedValue(site);
    mockDb.researchRun.findFirst.mockResolvedValue(run);
    mockDb.researchFinding.count.mockResolvedValue(2);
    mockDb.researchFinding.findMany
      .mockImplementation(async (args: { where: { runId?: string } }) => (args.where.runId ? findingRows : [{ id: "f1", theme: "No reusable yield test", questionId: "q1", lens: "voice", evidenceSourceIds: ["s2"] }]));
    mockDb.researchSource.findMany
      .mockImplementation(async (args: { where: { runId?: string } }) => (args.where.runId ? runSources : newsRows));
    mockDb.evidenceRecord.findMany.mockResolvedValue(evidenceRows);
    mockDb.evidenceEdge.findMany.mockResolvedValue([{ fromId: "e1", toId: "o1" }]);
    mockDb.opportunity.findMany.mockResolvedValue([{ id: "o1", title: "Test the yield claim", status: "detected", type: "O13_user_pain_point" }]);
  });

  it("refuses a request without the platform token", async () => {
    const response = await GET(request(), { params: Promise.resolve({ siteId: "site-1" }) });
    expect(response.status).toBe(401);
    expect(mockDb.site.findUnique).not.toHaveBeenCalled();
  });

  it("returns 404 for a site it does not know", async () => {
    mockDb.site.findUnique.mockResolvedValue(null);
    const response = await GET(request("platform-secret"), { params: Promise.resolve({ siteId: "missing" }) });
    expect(response.status).toBe(404);
  });

  it("projects plan, findings, assessment, board link, news and coverage", async () => {
    const response = await GET(request("platform-secret"), { params: Promise.resolve({ siteId: "site-1" }) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, any>;

    expect(body.latestRun).toMatchObject({ id: "run-1", planVersion: "research-plan/1", costMicros: 0 });
    expect(body.trends.rising[0]).toMatchObject({ query: "tulum real estate crash", changePct: 110, recentVolume: 70 });
    expect(body.plan.questions).toHaveLength(3);

    expect(body.findings[0].assessment).toMatchObject({
      outcome: "actionable",
      readiness: "actionable",
      rationale: "The demand is real",
      change: "Add assumptions and documents",
      opportunity: { id: "o1", status: "detected" },
    });
    expect(body.findings[1].assessment).toMatchObject({ outcome: "assessment_failed", opportunity: null });

    expect(body.plan.questions[0]).toMatchObject({ id: "q1", findingIds: ["f1"], opportunityIds: ["o1"] });
    expect(body.coverage).toEqual({
      questions: 3,
      answered: 2,
      unanswered: [{ id: "q3", question: "Is relocation a channel?", lens: "channel" }],
      findingsWithoutQuestion: 0,
    });

    // The duplicate URL and the out-of-window item are excluded and counted.
    expect(body.news).toHaveLength(2);
    expect(body.news[0]).toMatchObject({
      url: "https://news.example/a",
      publisher: "El Pais",
      takeaway: "A new permit queue changes how fast a project can start.",
      kind: "regulation",
      findingIds: ["f1"],
      opportunity: { id: "o1" },
    });
    // A row written before the feed fields existed returns null, not a substitute.
    expect(body.news[1]).toMatchObject({ takeaway: null, kind: null });
    expect(body.findings[0].brief).toBe("Buyers want one checkable yield test, and the sources agree on its inputs.");
    expect(body.findings[1].brief).toBeNull();
    expect(body.notes.join(" ")).toContain("failed assessment");
    expect(body.notes.join(" ")).toContain("older, duplicate or over-cap");
  });

  it("is an honest empty window for a site with no run", async () => {
    mockDb.researchRun.findFirst.mockResolvedValue(null);
    const response = await GET(request("platform-secret"), { params: Promise.resolve({ siteId: "site-1" }) });
    const body = (await response.json()) as Record<string, any>;
    expect(response.status).toBe(200);
    expect(body.latestRun).toBeNull();
    expect(body.plan).toBeNull();
    expect(body.findings).toEqual([]);
    expect(body.news).toEqual([]);
    expect(body.notes.join(" ")).toContain("No completed research run");
  });
});

afterAll(() => {
  process.env.PLATFORM_INTERNAL_TOKEN = original;
});
