import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ chatJson: vi.fn() }));

vi.mock("@/lib/ai-seo/writer", () => ({
  contentWriterConfig: () => ({ model: "test-model", apiKey: "test", baseUrl: "https://example.invalid" }),
}));
vi.mock("@/lib/ai/chat", () => ({ chatJson: mocks.chatJson }));

import {
  draftClusterProposals,
  draftTechnicalProposals,
  draftTimelyProposals,
  proposalIdentity,
  type DraftInput,
} from "@/lib/research/opportunity-drafting";
import type { TopicCluster, TopicMap } from "@/lib/research/topic-map";

const now = new Date("2026-11-05T12:00:00Z");

function cluster(overrides: Partial<TopicCluster> = {}): TopicCluster {
  return {
    slug: "luminaires",
    name: "Luminaires",
    offerKey: "luminaires",
    kind: "market",
    topicSummary: "",
    intent: "commercial",
    relevance: "high",
    rationale: "",
    actionHint: "",
    marketScope: { scope: "international", markets: ["France"], source: "offer" },
    confidence: 0.7,
    metrics: {
      queries: 1,
      impressions: 100,
      clicks: 1,
      volume: 200,
      volumeSum: 200,
      difficulty: null,
      position: 12,
      aeoQuestions: 0,
      aeoCited: 0,
    },
    queries: [
      {
        query: "luminaire artisanal",
        impressions: 100,
        clicks: 1,
        position: 12,
        volume: 200,
        difficulty: null,
        observedAt: now,
      },
    ],
    excludedQueries: [],
    pages: [],
    coverage: "partial",
    visibility: "proven",
    coverageFacts: { page: false, ranks: true, converts: true },
    language: "fr",
    contextOnly: { queries: 0, impressions: 0, volume: 0, examples: [] },
    reviewFlags: [],
    gaps: [],
    ...overrides,
  };
}

function input(overrides: Partial<DraftInput> = {}): DraftInput {
  const map = {
    siteId: "site-1",
    projectId: "proj-1",
    domain: "atelier-harmonie.example",
    month: "2026-11",
    generatedAt: now.toISOString(),
    locale: { language: "fr", country: "FR" },
    marketScope: { default: "local", offers: [] },
    business: {
      name: "Atelier",
      services: ["Restauration de siège"],
      location: "Saint-Pierre-en-Port, France",
      serviceArea: ["Normandie"],
      audience: null,
      differentiators: [],
    },
    clusters: [cluster()],
    unmapped: [],
    news: [],
    ai: { available: false, model: null, summary: null, review: null, priorityTopics: [], weakTopics: [], marketExclusions: 0, error: null },
    counts: { queries: 1, clusteredQueries: 1, unmappedQueries: 0, pages: 0, news: 0 },
  } as unknown as TopicMap;
  return {
    map,
    marketScope: { default: "local", offers: [] },
    evidenceByCluster: new Map([
      [
        "luminaires",
        [
          { id: "ev-1", kind: "keyword_rank", query: "luminaire artisanal", position: 12, impressions: 100, volume: null, url: "/lampes" },
          { id: "ev-2", kind: "serp_snapshot", query: "luminaire artisanal", position: null, impressions: null, volume: null, url: null },
        ],
      ],
    ]),
    aeoQuestions: [],
    news: [],
    knowledgeEvidenceIds: ["k1"],
    now,
    ...overrides,
  };
}

function draft(overrides: Record<string, unknown> = {}) {
  return {
    summary: "One proposal.",
    proposals: [
      {
        lane: "content_business",
        kind: "update",
        title: "Enrichir le hub luminaires",
        summary: "The hub ranks but the subcategories are thin.",
        whyNow: "Demand is already measured.",
        topicSlug: "luminaires",
        target: { url: "/lampes", newAsset: false, section: "hub" },
        action: "Expand the hub.",
        expectedOutcome: "More impressions.",
        effort: "medium",
        confidence: "medium",
        confidenceReason: "GSC rows show demand on /lampes.",
        evidenceIds: ["ev-1"],
        expiresAt: null,
        ...overrides,
      },
    ],
  };
}

describe("cluster drafting", () => {
  it("rejects a proposal that mixes supplied and unknown evidence ids", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(
      draft({ evidenceIds: ["ev-1", "invented-id"] })
    );
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(0);
    expect(result.rejected[0].reason).toMatch(/invalid|not supplied/i);
  });

  it("drops a proposal that cites no supplied evidence", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({ evidenceIds: ["invented-id"] }));
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(0);
  });

  it.each([
    ["URL", ["ev-1", "https://source.example/page"]],
    ["non-string id", ["ev-1", 42]],
    ["unknown id", ["ev-1", "not-supplied"]],
  ])("rejects a mixed valid and invalid citation (%s)", async (_label, evidenceIds) => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({ evidenceIds }));
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(0);
    expect(result.rejected[0].reason).toMatch(/invalid|not supplied/i);
  });

  it("treats only an explicit empty proposals array as a valid empty decision", async () => {
    for (const response of [{}, { proposals: null }, { proposals: "none" }]) {
      mocks.chatJson.mockReset();
      mocks.chatJson.mockResolvedValue(response);
      const result = await draftClusterProposals(input());
      expect(result.proposals).toHaveLength(0);
      expect(result.errors.join(" ")).toMatch(/missing a valid proposals payload/);
    }
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ proposals: [] });
    const empty = await draftClusterProposals(input());
    expect(empty.errors).toHaveLength(0);
    expect(empty.proposals).toHaveLength(0);
  });

  it("does not allow a later batch to cite evidence sent only to an earlier batch", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockImplementation(async ({ user }: { user: string }) => {
      const payload = JSON.parse(user) as { clusters: Array<{ slug: string }> };
      return draft({ topicSlug: payload.clusters[0].slug });
    });
    const base = input();
    const clusters = Array.from({ length: 5 }, (_, index) => ({
      ...base.map.clusters[0],
      slug: `topic-${index}`,
      name: `Topic ${index}`,
    }));
    const evidenceByCluster = new Map(clusters.map((row, index) => [
      row.slug,
      index === 0 ? [{ id: "ev-1", kind: "keyword_rank", query: "q", position: 1, impressions: 1, volume: null, url: null }] : [],
    ]));
    const result = await draftClusterProposals({
      ...base,
      map: { ...base.map, clusters } as never,
      evidenceByCluster,
    });
    expect(result.proposals).toHaveLength(1);
    expect(result.rejected.some((row) => /not supplied in this batch/.test(row.reason))).toBe(true);
  });

  it("leaves confidence unrated when the model does not give one", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({ confidence: undefined, confidenceReason: undefined }));
    const result = await draftClusterProposals(input());
    expect(result.proposals[0].confidence).toBeNull();
    expect(result.proposals[0].confidenceReason).toBeNull();
  });

  it("keeps a cluster proposal out of the timely lane without a news source", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({ lane: "timely", expiresAt: "2027-02-05" }));
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(0);
    expect(result.rejected.some((row) => /supplied current news source/.test(row.reason))).toBe(true);
  });

  it("accepts a monthly timely claim only when its source is current and supplied", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({
      lane: "timely", sourceUrl: "https://news.example/current",
      expiresAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
    }));
    const current = input({
      news: [{ id: "news", title: "Current", url: "https://news.example/current", publishedAt: now.toISOString(), excerpt: null }],
    });
    expect((await draftClusterProposals(current)).proposals[0].lane).toBe("timely");
    mocks.chatJson.mockResolvedValue(draft({ lane: "timely", sourceUrl: "https://news.example/old" }));
    const rejected = await draftClusterProposals(current);
    expect(rejected.proposals).toHaveLength(0);
    expect(rejected.rejected.some((row) => /supplied current news source/.test(row.reason))).toBe(true);
  });

  it("allows null topic only with supplied unfiled competitor evidence", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({ topicSlug: null, evidenceIds: ["competitor-1"] }));
    const result = await draftClusterProposals(input({
      unfiledCompetitors: [{
        query: "unmapped query", ourPosition: null,
        competitors: [{ domain: "competitor.example", position: 2, evidenceId: "competitor-1" }],
      }],
    }));
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0].topicSlug).toBeNull();
  });

  it("makes AEO question evidence sent in the payload citable in its batch", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({ evidenceIds: ["aeo-1"] }));
    const result = await draftClusterProposals(input({
      aeoQuestions: [{ id: "aeo-1", question: "What is an artisan lamp?", cited: 0, competitors: 2 }],
    }));
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0].evidenceRefs).toContain("aeo-1");
  });

  it("sends every eligible cluster once in input order across transport batches", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ proposals: [] });
    const base = input();
    const clusters = Array.from({ length: 11 }, (_, index) => ({
      ...base.map.clusters[0],
      slug: `topic-${index}`,
      name: `Topic ${index}`,
      metrics: { ...base.map.clusters[0].metrics, measuredQueries: index === 10 ? 99 : 0 },
    }));
    const result = await draftClusterProposals({
      ...base,
      map: { ...base.map, clusters } as never,
      evidenceByCluster: new Map(clusters.map((cluster) => [cluster.slug, []])),
    });
    const sent = mocks.chatJson.mock.calls.flatMap(([args]) =>
      (JSON.parse((args as { user: string }).user) as { clusters: Array<{ slug: string }> })
        .clusters.map((cluster) => cluster.slug)
    );
    expect(sent).toEqual(clusters.map((cluster) => cluster.slug));
    expect(new Set(sent).size).toBe(clusters.length);
    expect(result.truncations).toEqual([]);
  });

  it("reports proposals a batch bound dropped instead of hiding them", async () => {
    mocks.chatJson.mockReset();
    const base = draft();
    mocks.chatJson.mockResolvedValue({
      summary: "Many.",
      proposals: Array.from({ length: 8 }, (_, index) => ({
        ...base.proposals[0],
        title: `Proposal ${index}`,
        evidenceIds: ["ev-1"],
      })),
    });
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(6);
    expect(result.truncations.join(" ")).toMatch(/2 proposals/);
  });

  it("rejects a new page whose path already exists on the site", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({
      summary: "Rentals hub.",
      proposals: [
        {
          lane: "content_business",
          kind: "cluster_hub",
          title: "Rentals hub",
          summary: "One page for rentals.",
          whyNow: "Rental queries are close to page one.",
          topicSlug: "luminaires",
          target: { url: "/apartments-for-rent-in-playa-del-carmen", newAsset: true, section: "hub" },
          action: "Create the page.",
          expectedOutcome: "Rank for rentals.",
          effort: "small",
          confidence: "low",
          confidenceReason: "Thin demand.",
          evidenceIds: ["ev-1"],
          expiresAt: null,
        },
      ],
    });
    const result = await draftClusterProposals(
      input({ existingPaths: ["/apartments-for-rent-in-playa-del-carmen"] })
    );
    expect(result.proposals).toHaveLength(0);
    expect(result.rejected[0].reason).toMatch(/already exists/);
  });

  it("rejects a proposal for a cluster that was not in the batch", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({ topicSlug: "unknown-cluster" }));
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(0);
  });

  it("reports a batch failure instead of inventing proposals", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockImplementation(async () => {
      throw new Error("provider down");
    });
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(0);
    expect(result.errors[0]).toContain("provider down");
  });

  it("gives a re-worded proposal the same identity", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValueOnce(draft({ title: "Enrichir le hub" }));
    const first = await draftClusterProposals(input());
    mocks.chatJson.mockResolvedValueOnce(draft({ title: "Réécrire le hub luminaires" }));
    const second = await draftClusterProposals(input());
    expect(proposalIdentity(first.proposals[0])).toBe(proposalIdentity(second.proposals[0]));
  });
});

describe("timely drafting", () => {
  it("does not call the model when no story is inside the 21-day window", async () => {
    mocks.chatJson.mockReset();
    const result = await draftTimelyProposals(
      input({
        news: [
          {
            id: "n1",
            title: "Old story",
            url: "https://news.example/old",
            publishedAt: new Date(now.getTime() - 25 * 86_400_000).toISOString(),
            excerpt: null,
          },
        ],
      })
    );
    expect(mocks.chatJson).not.toHaveBeenCalled();
    expect(result.proposals).toHaveLength(0);
    expect(result.errors[0]).toMatch(/21 days/);
  });

  it("rejects future, expired, and invalid news dates as timely context", async () => {
    mocks.chatJson.mockReset();
    const result = await draftTimelyProposals(input({
      news: [
        { id: "future", title: "Future", url: "https://news.example/future", publishedAt: new Date(now.getTime() + 1).toISOString(), excerpt: null },
        { id: "old", title: "Old", url: "https://news.example/old", publishedAt: new Date(now.getTime() - 22 * 86_400_000).toISOString(), excerpt: null },
        { id: "bad", title: "Invalid", url: "https://news.example/bad", publishedAt: "not-a-date", excerpt: null },
      ],
    }));
    expect(mocks.chatJson).not.toHaveBeenCalled();
    expect(result.errors[0]).toMatch(/21 days/);
  });

  it("attaches the news source and an expiry to a timely proposal", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({
      summary: "A local story is current.",
      proposals: [
        {
          lane: "timely",
          kind: "article",
          title: "Réagir à la presse locale",
          summary: "Local press.",
          whyNow: "Published 2026-11-01.",
          topicSlug: "luminaires",
          target: { url: "/blog", newAsset: true, section: "news" },
          action: "Write a dated note.",
          expectedOutcome: "A dated story.",
          effort: "small",
          confidence: "low",
          confidenceReason: "Single local story.",
          evidenceIds: ["ev-1"],
          expiresAt: new Date(now.getTime() + 10 * 86_400_000).toISOString(),
          sourceUrl: "https://news.example/fresh",
        },
      ],
    });
    const result = await draftTimelyProposals(
      input({
        news: [
          {
            id: "n1",
            title: "Fresh story",
            url: "https://news.example/fresh",
            publishedAt: new Date(now.getTime() - 3 * 86_400_000).toISOString(),
            excerpt: null,
          },
        ],
      })
    );
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0].sources[0].url).toBe("https://news.example/fresh");
    expect(result.proposals[0].expiresAt).toBe(new Date(now.getTime() + 10 * 86_400_000).toISOString());
  });

  it("rejects non-timely rows and binds duplicate-title proposals by their own source URL", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({
      summary: "Current stories.",
      proposals: [
        {
          ...draft().proposals[0], lane: "timely", title: "Same title", evidenceIds: ["ev-1"],
          sourceUrl: "https://news.example/b", expiresAt: new Date(now.getTime() + 10 * 86_400_000).toISOString(),
        },
        { ...draft().proposals[0], title: "Wrong lane", evidenceIds: ["ev-1"], sourceUrl: "https://news.example/a" },
        {
          ...draft().proposals[0], lane: "timely", title: "Unknown topic", evidenceIds: ["ev-1"],
          topicSlug: "missing-cluster", sourceUrl: "https://news.example/a",
          expiresAt: new Date(now.getTime() + 10 * 86_400_000).toISOString(),
        },
      ],
    });
    const result = await draftTimelyProposals(input({
      news: [
        { id: "a", title: "Same source title", url: "https://news.example/a", publishedAt: now.toISOString(), excerpt: null },
        { id: "b", title: "Same source title", url: "https://news.example/b", publishedAt: now.toISOString(), excerpt: null },
      ],
    }));
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0].sources[0].url).toBe("https://news.example/b");
    expect(result.rejected.some((row) => /unknown topic/.test(row.reason))).toBe(true);
    expect(result.rejected.some((row) => /invalid lane/.test(row.reason))).toBe(true);
  });

  it("sends all eligible timely context clusters", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ summary: "No opportunity.", proposals: [] });
    const base = input();
    const clusters = Array.from({ length: 5 }, (_, index) => ({
      ...base.map.clusters[0], slug: `timely-${index}`,
      marketScope: { scope: index % 2 ? "national" : "local", markets: ["France"], source: "offer" },
    }));
    await draftTimelyProposals({
      ...base,
      map: { ...base.map, clusters } as never,
      evidenceByCluster: new Map(clusters.map((row) => [row.slug, []])),
      news: [{ id: "n", title: "Fresh", url: "https://news.example/fresh", publishedAt: now.toISOString(), excerpt: null }],
    });
    const payload = JSON.parse((mocks.chatJson.mock.calls[0][0] as { user: string }).user);
    expect(payload.localClusters).toHaveLength(5);
    expect(payload.localClusters.map((cluster: { slug: string }) => cluster.slug)).toEqual(clusters.map((cluster) => cluster.slug));
  });

  it("keeps market findings separate from literal quotes and excludes findings on undated sources", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ summary: "No proposal.", proposals: [] });
    const freshDate = new Date(now.getTime() - 2 * 86_400_000).toISOString();
    await draftTimelyProposals(
      input({
        news: [
          {
            id: "n1",
            title: "Fresh story",
            url: "https://news.example/fresh",
            publishedAt: freshDate,
            excerpt: "Literal fresh quote.",
          },
          {
            id: "n2",
            title: "Undated story",
            url: "https://news.example/undated",
            publishedAt: null,
            excerpt: "Undated source text.",
          },
        ],
        marketFindings: [
          {
            findingId: "f1",
            statement: "Model statement about the fresh story.",
            sourceIds: ["n1"],
            sources: [{ sourceId: "n1", url: "https://news.example/fresh", title: "Fresh story", publishedAt: freshDate }],
          },
          {
            findingId: "f2",
            statement: "Model statement about the undated story.",
            sourceIds: ["n2"],
            sources: [{ sourceId: "n2", url: "https://news.example/undated", title: "Undated story", publishedAt: null }],
          },
        ],
      })
    );
    const call = mocks.chatJson.mock.calls[0][0] as { user: string };
    const payload = JSON.parse(call.user) as {
      news: Array<{ url: string; excerpt: string | null }>;
      marketFindings: Array<{ findingId: string; statement: string; sourceIds: string[] }>;
    };
    expect(payload.news.find((item) => item.url === "https://news.example/fresh")?.excerpt).toBe("Literal fresh quote.");
    expect(payload.news.some((item) => item.excerpt === "Model statement about the fresh story.")).toBe(false);
    expect(payload.marketFindings).toEqual([{
      findingId: "f1",
      statement: "Model statement about the fresh story.",
      sourceIds: ["n1"],
      sources: [{ sourceId: "n1", url: "https://news.example/fresh", title: "Fresh story", publishedAt: freshDate }],
    }]);
  });
});

describe("taxonomy review guard", () => {
  it("does not draft a topic flagged with no need word", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ proposals: [] });
    const base = input();
    const flagged = {
      ...base.map,
      clusters: [{ ...base.map.clusters[0], reviewFlags: ["no-need-word"] }],
    };
    const result = await draftClusterProposals({ ...base, map: flagged });
    expect(result.proposals).toHaveLength(0);
    expect(mocks.chatJson).not.toHaveBeenCalled();
  });
});

describe("technical drafting", () => {
  it("sends all technical findings and preserves the model lane and kind", async () => {
    mocks.chatJson.mockReset();
    const findings = Array.from({ length: 10 }, (_, index) => ({
      id: `tech-${index}`, kind: "crawl_issue", issue: "broken metadata", pages: 1,
      query: null, position: null, impressions: null, volume: null, url: `/page-${index}`,
    }));
    mocks.chatJson.mockResolvedValue({
      summary: "One item.",
      proposals: [{
        ...draft().proposals[0], lane: "content_business", kind: "update",
        target: { url: "/provided-target", newAsset: false }, evidenceIds: ["tech-0"],
      }],
    });
    const result = await draftTechnicalProposals(input({ technicalEvidence: findings }));
    const payload = JSON.parse((mocks.chatJson.mock.calls[0][0] as { user: string }).user);
    expect(payload.findings).toHaveLength(10);
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]).toMatchObject({ lane: "content_business", kind: "update", target: { url: "/provided-target" } });
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({
      summary: "No target.",
      proposals: [{
        ...draft().proposals[0], lane: "technical", kind: "technical",
        target: { url: null, newAsset: false }, evidenceIds: ["tech-0"],
      }],
    });
    const noTarget = await draftTechnicalProposals(input({ technicalEvidence: findings }));
    expect(noTarget.proposals).toHaveLength(0);
    expect(noTarget.rejected.some((row) => /no target URL/.test(row.reason))).toBe(true);
  });

  it("reports a malformed technical proposals payload as an error", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ summary: "No valid payload." });
    const result = await draftTechnicalProposals(input({
      technicalEvidence: [{
        id: "tech-1", kind: "crawl_issue", query: null, position: null,
        impressions: null, volume: null, url: "/page",
      }],
    }));
    expect(result.errors.join(" ")).toMatch(/missing a valid proposals payload/);
  });
});

function twoCandidatePages() {
  return [
    {
      url: "https://atelier.example/tulum-house-sale",
      path: "/tulum-house-sale",
      title: "Houses and Villas for Sale in Tulum",
      h1: "Houses and villas for sale in Tulum",
      type: "other" as const,
      wordCount: 1777,
      isOwner: true,
      contentMeasured: true,
      reason: "owner" as const,
      queries: 50,
      impressions: 50,
      clicks: 0,
      position: 51.9,
      topQueries: [{ query: "homes for sale in tulum", impressions: 8, position: 51 }],
    },
    {
      url: "https://atelier.example/homes-for-sale-in-tulum",
      path: "/homes-for-sale-in-tulum",
      title: "Tulum Real Estate | Homes For Sale in Tulum",
      h1: "Homes for sale in Tulum",
      type: "other" as const,
      wordCount: 2075,
      isOwner: false,
      contentMeasured: true,
      reason: "wording" as const,
      queries: 8,
      impressions: 8,
      clicks: 0,
      position: 10.6,
      topQueries: [{ query: "homes for sale in tulum", impressions: 8, position: 10.6 }],
    },
  ];
}

const decision = {
  topicSlug: "luminaires",
  owner: "https://atelier.example/tulum-house-sale",
  pages: [
    {
      url: "https://atelier.example/tulum-house-sale",
      job: "Listing page for houses and villas",
      intent: "same",
      intervention: "rewrite",
    },
    {
      url: "https://atelier.example/homes-for-sale-in-tulum",
      job: "Tulum real estate market guide",
      intent: "adjacent",
      intervention: "retitle",
    },
  ],
};

function multiCandidateInput(overrides: Partial<DraftInput> = {}) {
  return input({
    map: {
      ...(input().map as TopicMap),
      clusters: [cluster({ candidatePages: twoCandidatePages(), candidatePagesDropped: 0 })],
    } as TopicMap,
    ...overrides,
  });
}

describe("page decision before drafting", () => {
  it("does not accept a malformed corrected page-decision response as a successful batch", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson
      .mockResolvedValueOnce(draft())
      .mockResolvedValueOnce({ summary: "Correction omitted the decision.", proposals: [], pageDecisions: "invalid" });
    const result = await draftClusterProposals(multiCandidateInput());
    expect(result.proposals).toHaveLength(0);
    expect(result.errors.join(" ")).toMatch(/corrected page decision remains invalid/);
  });

  it("rejects proposals for a multi-page cluster that has no decision", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft());

    const result = await draftClusterProposals(multiCandidateInput());

    expect(result.proposals).toHaveLength(0);
    expect(result.undecided).toEqual(["luminaires"]);
    expect(result.rejected.some((row) => /page decision/i.test(row.reason))).toBe(true);
  });

  it("rejects a decision where two pages own the same intent and neither changes", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({
      ...draft(),
      pageDecisions: [
        {
          ...decision,
          pages: [
            decision.pages[0],
            { ...decision.pages[1], intent: "same", intervention: "none" },
          ],
        },
      ],
    });

    const result = await draftClusterProposals(multiCandidateInput());

    expect(result.proposals).toHaveLength(0);
    expect(result.rejected.some((row) => /same intent/i.test(`${row.title} ${row.reason}`))).toBe(true);
  });

  it("attaches the decision to a proposal that follows it", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ ...draft(), pageDecisions: [decision] });

    const result = await draftClusterProposals(multiCandidateInput());

    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0].pageDecision?.owner).toBe(decision.owner);
    expect(result.proposals[0].pageDecision?.pages).toHaveLength(2);
    expect(result.undecided).toEqual([]);
  });

  it("rejects a proposal whose target the decision marked as no change", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({
      ...draft({
        target: { url: "https://atelier.example/homes-for-sale-in-tulum", newAsset: false, section: "title" },
      }),
      pageDecisions: [{
        ...decision,
        pages: [
          decision.pages[0],
          { ...decision.pages[1], intent: "adjacent", intervention: "none" },
        ],
      }],
    });

    const result = await draftClusterProposals(multiCandidateInput());

    expect(result.proposals).toHaveLength(0);
    expect(result.rejected.some((row) => /no change/i.test(row.reason))).toBe(true);
  });

  it("allows the owner to need no change", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({
      ...draft(),
      pageDecisions: [{
        ...decision,
        pages: [
          { ...decision.pages[0], intervention: "none" },
          decision.pages[1],
        ],
      }],
    });

    const result = await draftClusterProposals(multiCandidateInput());

    expect(result.proposals).toHaveLength(1);
    expect(result.pageDecisions[0].pages[0].intervention).toBe("none");
  });

  it("resolves a truncated URL to the single candidate it prefixes", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({
      ...draft(),
      pageDecisions: [{
        ...decision,
        pages: [
          decision.pages[0],
          { ...decision.pages[1], url: "https://atelier.example/homes-for-sale-in-tulu" },
        ],
      }],
    });

    const result = await draftClusterProposals(multiCandidateInput());

    expect(result.proposals).toHaveLength(1);
    expect(result.pageDecisions[0].pages[1].url).toBe("https://atelier.example/homes-for-sale-in-tulum");
  });

  it("re-proposes once when the decision is missing", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson
      .mockResolvedValueOnce(draft())
      .mockResolvedValueOnce({ ...draft(), pageDecisions: [decision] });

    const result = await draftClusterProposals(multiCandidateInput());

    expect(mocks.chatJson).toHaveBeenCalledTimes(2);
    expect(result.proposals).toHaveLength(1);
  });
});
