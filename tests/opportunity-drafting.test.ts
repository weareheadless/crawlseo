import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ chatJson: vi.fn() }));

vi.mock("@/lib/ai-seo/writer", () => ({
  contentWriterConfig: () => ({ model: "test-model", apiKey: "test", baseUrl: "https://example.invalid" }),
}));
vi.mock("@/lib/ai/chat", () => ({ chatJson: mocks.chatJson }));

import {
  draftClusterProposals,
  draftTimelyProposals,
  proposalIdentity,
  type DraftInput,
} from "@/lib/research/opportunity-drafting";
import { MONTHLY_TRANCHE_CLUSTERS } from "@/lib/research/monthly-tranche";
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
  it("keeps only evidence ids the catalogue supplied", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(
      draft({ evidenceIds: ["ev-1", "invented-id"] })
    );
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0].evidenceRefs).toContain("ev-1");
    expect(result.proposals[0].evidenceRefs).not.toContain("invented-id");
  });

  it("drops a proposal that cites no supplied evidence", async () => {
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue(draft({ evidenceIds: ["invented-id"] }));
    const result = await draftClusterProposals(input());
    expect(result.proposals).toHaveLength(0);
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
    expect(result.proposals[0].lane).toBe("content_business");
    expect(result.proposals[0].expiresAt).toBeNull();
  });

  it("drafts the month's tranche, and reports how many it deferred", async () => {
    // This test used to assert the opposite: that 30 clusters meant 8 batched calls
    // because "batching is transport, not selection". That principle was right about an
    // *undeclared* cap and it produced the defect #232 describes — susimacdonald's 24
    // clusters were six model calls of drafting every month, most of which parked at the
    // open cap. Paying to draft work that is then hidden is not generous, it is wasteful,
    // and it buries the good rows in a long board.
    //
    // The tranche replaces it with a declared product decision: a month of work is a
    // handful of pieces. What made the old cap wrong was that it was silent, so the
    // deferral is now reported in `truncations`.
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ proposals: [] });
    const base = input();
    const clusters = Array.from({ length: 30 }, (_, index) => ({
      ...base.map.clusters[0],
      slug: `topic-${index}`,
      name: `Topic ${index}`,
    }));
    const result = await draftClusterProposals({
      ...base,
      map: { ...base.map, clusters } as never,
      evidenceByCluster: new Map(clusters.map((cluster) => [cluster.slug, []])),
    });
    // MONTHLY_TRANCHE_CLUSTERS = 8, batched by 4 -> 2 calls, not 8.
    expect(mocks.chatJson).toHaveBeenCalledTimes(MONTHLY_TRANCHE_CLUSTERS / 4);
    expect(result.truncations[0]).toContain("22 of 30 clusters were deferred");
    expect(result.truncations[0]).toContain("re-ranked against fresh data next month");
  });

  it("drafts the best-supported clusters, not the first eight in the taxonomy", async () => {
    // Selection is by evidence, so a cluster this site already ranks for beats one it has
    // never been shown for, wherever it sits in the map.
    mocks.chatJson.mockReset();
    mocks.chatJson.mockResolvedValue({ proposals: [] });
    const base = input();
    const clusters = Array.from({ length: 12 }, (_, index) => ({
      ...base.map.clusters[0],
      slug: `topic-${index}`,
      name: `Topic ${index}`,
      metrics: {
        ...base.map.clusters[0].metrics,
        // Only the last one has measured reach: it should be drafted first.
        measuredQueries: index === 11 ? 5 : 0,
      },
    }));
    const payloads: string[] = [];
    mocks.chatJson.mockImplementation(async (args: { user: string }) => {
      payloads.push(args.user);
      return { proposals: [] };
    });
    await draftClusterProposals({
      ...base,
      map: { ...base.map, clusters } as never,
      evidenceByCluster: new Map(clusters.map((cluster) => [cluster.slug, []])),
    });
    expect(payloads[0]).toContain("topic-11");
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
          expiresAt: null,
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
    expect(Date.parse(result.proposals[0].expiresAt ?? "")).toBeGreaterThan(now.getTime());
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
