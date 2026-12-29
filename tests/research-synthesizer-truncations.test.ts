import { afterEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  chatJson: vi.fn(),
}));

vi.mock("@/lib/ai/chat", () => ({ chatJson: mock.chatJson }));
vi.mock("@/lib/ai-seo/writer", () => ({
  contentWriterConfig: () => ({ model: "fixture-model", baseUrl: "https://fixture.invalid/v1" }),
}));

import { synthesizeResearch } from "@/lib/research/synthesizer";
import type { SiteBrief } from "@/lib/site/brief";

function brief(): SiteBrief {
  return {
    siteId: "site-1", projectId: "project-1", domain: "fixture.example",
    language: "en", country: "US", market: "United States", audienceMarket: "United States",
    audienceCountry: "US", audience: "buyers", topics: ["fixture"], goals: [],
    facts: [], unconfirmedFacts: [], withheldFields: [],
  };
}

function finding(index: number, sourceIndexes = [0]) {
  return {
    type: "THEME",
    theme: `Theme ${index}`,
    summary: `Evidence-grounded summary for finding ${index}.`,
    confidence: 70,
    source_indexes: sourceIndexes,
  };
}

function action(index: number, targetUrl: string | null = null) {
  return {
    finding_index: index,
    source: "market_research",
    kind: "update_page",
    title: `Action ${index}`,
    target_url: targetUrl,
    recommendation: "Make an evidence-grounded page update.",
    priority: 50,
    automation_mode: "MANUAL",
  };
}

afterEach(() => vi.clearAllMocks());

describe("research synthesis truncation accounting", () => {
  it("keeps query-specific ranking provenance separate without leaking transport data", async () => {
    mock.chatJson.mockResolvedValue({ findings: [finding(0, [0, 1])], actions: [] });
    const observations = ["first", "second"].map((query, i) => ({
      query, raw_response_id: `raw-${i}`, organic_rank: i + 1, rank_absolute: i + 4,
      observed_at: "2026-12-01T00:00:00.000Z", locale: "en:2840", device: "mobile",
    }));
    await synthesizeResearch({
      brief: brief(), title: "Ranking history", questions: [], candidatePages: [],
      sources: observations.map(metadata => ({
        provider: "dataforseo_serp", url: "https://sources.fixture/article", title: "Article",
        community: null, excerpt: null, publishedAt: new Date(metadata.observed_at),
        metadata: { ...metadata, payload: "private transport" },
      })),
    });
    const prompt = mock.chatJson.mock.calls[0][0].user;
    expect(prompt).not.toContain("private transport");
    expect(JSON.parse(prompt.split("\nSOURCES:\n")[1].split("\n\nOUTPUT CONTRACT:")[0]))
      .toMatchObject(observations.map(observation => ({ observation, published_at: null })));
  });

  it("reports every bounded omission and rejects citations/targets outside visible payloads", async () => {
    const modelFindings = Array.from({ length: 13 }, (_, index) =>
      finding(index, index === 0 ? [0, 19, 20] : [0]));
    const modelActions = Array.from({ length: 13 }, (_, index) =>
      action(index, "https://pages.fixture/30"));
    mock.chatJson.mockResolvedValue({ findings: modelFindings, actions: modelActions });

    const sources = Array.from({ length: 21 }, (_, index) => ({
      provider: "fixture",
      url: `https://sources.fixture/${index}`,
      title: `Source ${index}`,
      community: null,
      publishedAt: null,
      excerpt: index === 0 ? "x".repeat(801) : `Excerpt ${index}`,
    }));
    const candidatePages = Array.from({ length: 31 }, (_, index) => `https://pages.fixture/${index}`);
    const pageSummaries = Array.from({ length: 21 }, (_, index) => ({
      url: `https://summaries.fixture/${index}`,
      type: "article",
      title: `Page ${index}`,
      h1s: [`Heading ${index}`],
      description: null,
    }));

    const result = await synthesizeResearch({
      brief: brief(),
      title: "Fixture research",
      questions: [],
      sources,
      candidatePages,
      pageSummaries,
    });

    expect(result.truncations).toEqual({
      sourcesOmitted: 1,
      excerptsShortened: 1,
      candidatePagesOmitted: 1,
      pageSummariesOmitted: 1,
      findingsOmitted: 1,
      actionsOmitted: 1,
    });
    expect(result.findings).toHaveLength(12);
    expect(result.findings[0]?.sourceIndexes).toEqual([0, 19]);
    expect(result.actions).toHaveLength(12);
    expect(result.actions[0]?.targetUrl).toBeUndefined();

    const prompt = mock.chatJson.mock.calls[0]?.[0]?.user as string;
    expect(prompt).toContain(`CANDIDATE PAGES: ${JSON.stringify(candidatePages.slice(0, 30))}`);
    expect(prompt).toContain(`PAGE SUMMARIES: ${JSON.stringify(pageSummaries.slice(0, 20))}`);
    const serializedSources = prompt.split("\nSOURCES:\n")[1]?.split("\n\nOUTPUT CONTRACT:")[0];
    const visibleSources = JSON.parse(serializedSources ?? "[]") as Array<{ index: number; url: string; excerpt: string }>;
    expect(visibleSources).toHaveLength(20);
    expect(visibleSources[0]?.excerpt).toHaveLength(800);
    expect(visibleSources.at(-1)).toMatchObject({ index: 19, url: sources[19]?.url });
    expect(visibleSources.some((source) => source.url === sources[20]?.url)).toBe(false);
  });

  it("returns zero counts when no payload bounds truncate inputs or output", async () => {
    mock.chatJson.mockResolvedValue({ findings: [finding(0)], actions: [action(0)] });
    const result = await synthesizeResearch({
      brief: brief(),
      title: "Fixture research",
      questions: [],
      sources: [{
        provider: "fixture", url: "https://sources.fixture/one", title: "Source", community: null,
        publishedAt: null, excerpt: "Short excerpt.",
      }],
      candidatePages: ["https://pages.fixture/one"],
    });

    expect(result.truncations).toEqual({
      sourcesOmitted: 0,
      excerptsShortened: 0,
      candidatePagesOmitted: 0,
      pageSummariesOmitted: 0,
      findingsOmitted: 0,
      actionsOmitted: 0,
    });
  });
});
