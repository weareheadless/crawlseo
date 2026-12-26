import { describe, expect, it } from "vitest";

import {
  MARKET_COMPETITOR_LIMIT,
  MARKET_FINDING_LIMIT,
  MARKET_KEYWORD_LIMIT,
  MARKET_SERP_LIMIT,
  MARKET_TOP_DOMAINS_PER_SERP,
  MARKET_TOP_ORGANIC_PER_SERP,
  buildMonthlyMarketEvidence,
  type MarketEvidenceInput,
  type MarketEvidenceTruncation,
} from "@/lib/reports/monthly-market-evidence";
import {
  buildMonthlyReviewPack,
  citationLabels,
  readCitation,
  type PackDb,
} from "@/lib/reports/monthly-site-review-pack";
import { ATELIER_TAXONOMY } from "./fixtures/atelier-taxonomy";
import { staleEvidenceFromPack } from "@/lib/reports/monthly-interventions";

const PROJECT_ID = "project-1";
const SITE_ID = "site-1";
const CUTOFF = new Date("2026-12-21T23:59:59.999Z");
const WINDOW_START = new Date("2025-09-01T00:00:00.000Z");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const MOVERS = {
  losers: [
    {
      path: "/blog/loser",
      top_queries_then: [{ query: "beachfront homes for sale under $100k" }],
      top_queries_now: [{ query: "  Beachfront   Homes for sale under $100k " }],
    },
  ],
  winners: [
    {
      path: "/blog/winner",
      top_queries_then: [],
      top_queries_now: [{ query: "tulum rental yield" }],
    },
  ],
};

function metric(value: number, unit: string) {
  return { value, unit, source: "provider" as const };
}

function baseRow(overrides: Row): Row {
  return {
    kind: "keyword_metrics",
    projectId: PROJECT_ID,
    siteId: SITE_ID,
    observedAt: new Date("2026-12-01T10:00:00.000Z"),
    producer: "dataforseo",
    dimensions: {},
    metrics: {},
    rawResponse: null,
    ...overrides,
  };
}

function keywordRow(id: string, query: string, observedAt = new Date("2026-12-01T10:00:00.000Z"), overrides: Row = {}): Row {
  return baseRow({
    id,
    observedAt,
    dimensions: { query, product: "keyword_overview", ...(overrides.dimensions ?? {}) },
    metrics: {
      "provider:volume": metric(1000, "searches/month"),
      "provider:difficulty": metric(12, "score"),
      "provider:cpc": metric(2.5, "currency"),
      "provider:competition": metric(0.4, "score"),
      ...(overrides.metrics ?? {}),
    },
    rawResponse: { locale: "en:2840" },
    ...overrides,
  });
}

function serpRow(id: string, query: string, organic: Row[], overrides: Row = {}): Row {
  return baseRow({
    id,
    kind: "serp_snapshot",
    dimensions: { query, device: "desktop", locale: "en:2840", ...(overrides.dimensions ?? {}) },
    metrics: { "provider:organicResults": metric(organic.length, "count") },
    rawResponse: { locale: "en:2840", payload: { organic }, ...(overrides.rawResponse ?? {}) },
    ...overrides,
  });
}

function competitorRow(id: string, query: string, domain: string, url: string | null, position: number, overrides: Row = {}): Row {
  return baseRow({
    id,
    kind: "competitor_rank",
    observedAt: new Date("2026-11-04T02:45:26.037Z"),
    dimensions: { query, domain, url, rankAbsolute: position, device: "desktop", locale: "" },
    metrics: { "provider:position": metric(position, "rank") },
    rawResponse: { locale: "en:2840" },
    ...overrides,
  });
}

function findingRow(id: string, query: string | null, overrides: Row = {}): Row {
  return baseRow({
    id,
    kind: "research_finding",
    observedAt: new Date("2026-12-15T21:00:00.000Z"),
    dimensions: {
      query,
      findingType: "CONTENT_GAP",
      theme: `theme ${id}`,
      urgency: "high",
      sentiment: "negative",
      verification: "contradicted",
      coverageState: "answers",
      coveragePage: "https://example.com/blog/winner",
      demandQueries: ["tulum rental yield"],
      ...(overrides.dimensions ?? {}),
    },
    metrics: { "first_party:confidence": metric(70, "score") },
    ...overrides,
  });
}

function filteringDb(rows: Row[]) {
  return {
    evidenceRecord: {
      findMany: async (args: unknown) => {
        const parsed = args as { where?: Row; take?: number; orderBy?: { observedAt?: string } };
        const where = parsed.where ?? {};
        let matched = rows.filter((row) => {
          if (where.kind && row.kind !== where.kind) return false;
          if (where.siteId && row.siteId !== where.siteId) return false;
          if (where.projectId && row.projectId !== where.projectId) return false;
          const range = where.observedAt as { gte?: Date; lte?: Date } | undefined;
          if (range?.gte && row.observedAt < range.gte) return false;
          if (range?.lte && row.observedAt > range.lte) return false;
          return true;
        });
        if (parsed.orderBy?.observedAt === "desc") {
          matched = [...matched].sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime());
        }
        if (typeof parsed.take === "number") matched = matched.slice(0, parsed.take);
        return matched;
      },
    },
  };
}

async function build(rows: Row[], overrides: Partial<MarketEvidenceInput> = {}) {
  const truncations: MarketEvidenceTruncation[] = [];
  const market = await buildMonthlyMarketEvidence({
    db: filteringDb(rows),
    projectId: PROJECT_ID,
    siteId: SITE_ID,
    windowStart: WINDOW_START,
    cutoff: CUTOFF,
    movers: MOVERS,
    truncations,
    ...overrides,
  });
  return { market, truncations };
}

describe("buildMonthlyMarketEvidence", () => {
  it("maps dated provider measurements, locale fallback and exact mover links", async () => {
    const rows = [
      keywordRow("kw-1", "beachfront homes for sale under $100k"),
      keywordRow("kw-2", "tulum rental yield", new Date("2026-12-02T10:00:00.000Z")),
      // Semantically close but not the exact mover query: must not be linked.
      keywordRow("kw-3", "beachfront homes under $100k"),
      keywordRow("kw-empty", "no data phrase", new Date("2026-12-03T10:00:00.000Z"), {
        dimensions: { query: "no data phrase", noData: "true" },
        metrics: {},
        rawResponse: null,
      }),
    ];
    const { market, truncations } = await build(rows);

    expect(truncations).toEqual([]);
    expect(market.keyword_metrics).toHaveLength(3);
    const first = market.keyword_metrics.find((row) => row.id === "kw-1")!;
    expect(first).toMatchObject({
      id: "kw-1",
      observed_at: "2026-12-01",
      query: "beachfront homes for sale under $100k",
      locale: "en:2840",
      volume: 1000,
      difficulty: 12,
      cpc: 2.5,
      competition: 0.4,
    });
    // then and now both match the same mover by normalized exact query, merged into one link.
    expect(first.mover_links).toEqual([{ side: "losers", index: 0, windows: ["now", "then"] }]);
    const second = market.keyword_metrics.find((row) => row.id === "kw-2")!;
    expect(second.mover_links).toEqual([{ side: "winners", index: 0, windows: ["now"] }]);
    const near = market.keyword_metrics.find((row) => row.id === "kw-3")!;
    expect(near.mover_links).toBeUndefined();
    expect(market.counts.keyword_metrics).toMatchObject({
      read: 4,
      with_values: 3,
      kept: 3,
      without_values: 1,
      no_data: 1,
      without_locale: 0,
    });
    expect(market.missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ what: "keyword_metrics.values", count: 1 }),
        expect.objectContaining({ what: "keyword_metrics.no_data", count: 1 }),
      ])
    );
  });

  it("reads real top organic URLs only, counts wrappers as missing, and bounds per-SERP lists", async () => {
    const organic = [
      { rank: 1, url: "https://google.com/goto?url=opaque", domain: "google.com" },
      { rank: 2, url: "https://one.example/guide", domain: "one.example" },
      { rank: 3, url: "https://two.example/page", domain: "two.example" },
      { rank: 4, url: "https://three.example/page", domain: "three.example" },
      { rank: 5, url: "https://four.example/page", domain: "four.example" },
      { rank: 6, url: "https://five.example/page", domain: "five.example" },
      { rank: 7, url: "https://six.example/page", domain: "six.example" },
    ];
    const rows = [
      serpRow("serp-1", "beachfront homes for sale under $100k", organic, {
        observedAt: new Date("2026-11-06T10:00:00.000Z"),
        dimensions: {
          query: "beachfront homes for sale under $100k",
          device: "desktop",
          locale: "",
          topDomains: ["a.example", "b.example", "c.example", "d.example", "e.example", "f.example"],
        },
      }),
    ];
    const { market, truncations } = await build(rows);

    expect(truncations).toEqual([
      { what: "market_evidence.serp_snapshots.top_organic:serp-1", kept: MARKET_TOP_ORGANIC_PER_SERP, dropped: 1 },
      { what: "market_evidence.serp_snapshots.top_domains:serp-1", kept: MARKET_TOP_DOMAINS_PER_SERP, dropped: 1 },
    ]);
    const serp = market.serp_snapshots[0]!;
    expect(serp).toMatchObject({
      id: "serp-1",
      observed_at: "2026-11-06",
      query: "beachfront homes for sale under $100k",
      locale: "en:2840",
      organic_results: 7,
      organic_results_attributed: 6,
      organic_results_unattributable: 1,
      top_domains: ["a.example", "b.example", "c.example", "d.example", "e.example"],
    });
    const topOrganic = serp.top_organic as Array<{ position: number; url: string | null; domain: string }>;
    expect(topOrganic.map((item) => item.url)).toEqual([
      "https://one.example/guide",
      "https://two.example/page",
      "https://three.example/page",
      "https://four.example/page",
      "https://five.example/page",
    ]);
    // The wrapper is never reported as a real page or domain.
    expect(topOrganic.some((item) => item.url?.includes("google.com/goto"))).toBe(false);
    expect(market.missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ what: "serp_snapshots.organic_urls", count: 1 }),
      ])
    );
    expect(market.counts.serp_snapshots).toMatchObject({
      organic_results_in_payload: 7,
      organic_results_attributed: 6,
      organic_results_unattributable: 1,
    });
  });

  it("includes competitor_rank URL/domain/position facts, locale and missing fields", async () => {
    const rows = [
      competitorRow("cr-1", "featured query", "rival.example", "https://rival.example/guide", 3),
      competitorRow("cr-2", "featured query", "nourl.example", null, 4),
      competitorRow("cr-nq", "", "noquery.example", "https://noquery.example/", 5),
    ];
    const { market } = await build(rows);
    expect(market.competitor_rank).toHaveLength(2);
    expect(market.competitor_rank.find((row) => row.id === "cr-1")).toMatchObject({
      observed_at: "2026-11-04",
      query: "featured query",
      locale: "en:2840",
      domain: "rival.example",
      url: "https://rival.example/guide",
      position: 3,
    });
    expect(market.competitor_rank.find((row) => row.id === "cr-2")).toMatchObject({ url: null, position: 4 });
    expect(market.counts.competitor_rank).toMatchObject({ read: 3, kept: 2, without_query: 1, without_url: 1, without_locale: 0 });
    expect(market.missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ what: "competitor_rank.query", count: 1 }),
        expect.objectContaining({ what: "competitor_rank.url", count: 1 }),
      ])
    );
  });

  it("includes research findings with demand-query mover links and explicit missing locale", async () => {
    const rows = [
      findingRow("find-1", "unrelated primary phrase"),
      findingRow("find-2", null),
    ];
    const { market } = await build(rows);
    expect(market.research_findings).toHaveLength(2);
    const first = market.research_findings.find((row) => row.id === "find-1")!;
    expect(first).toMatchObject({
      observed_at: "2026-12-15",
      query: "unrelated primary phrase",
      locale: null,
      finding_type: "CONTENT_GAP",
      theme: "theme find-1",
      urgency: "high",
      sentiment: "negative",
      confidence: 70,
      verification: "contradicted",
      coverage_state: "answers",
      coverage_page: "https://example.com/blog/winner",
    });
    // Linked through an exact demand query match, not the primary query.
    expect(first.mover_links).toEqual([{ side: "winners", index: 0, windows: ["now"] }]);
    expect(market.counts.research_findings).toMatchObject({ read: 2, kept: 2, without_query: 1, without_locale: 2 });
    expect(market.missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ what: "research_findings.query", count: 1 }),
        expect.objectContaining({ what: "research_findings.locale", count: 2 }),
      ])
    );
  });

  it("is cutoff safe and never reads another site or project even if the reader returns them", async () => {
    const rows = [
      keywordRow("in-window", "beachfront homes for sale under $100k"),
      keywordRow("future", "beachfront homes for sale under $100k", new Date("2026-12-22T00:00:00.000Z")),
      keywordRow("other-site", "beachfront homes for sale under $100k", undefined, { siteId: "site-2" }),
      keywordRow("other-project", "beachfront homes for sale under $100k", undefined, { projectId: "project-2" }),
      keywordRow("before-window", "beachfront homes for sale under $100k", new Date("2025-08-31T23:59:59.000Z")),
    ];
    // Deliberately ignores where: the module's own scope/window guard must hold.
    const unfilteredDb = { evidenceRecord: { findMany: async () => rows } };
    const truncations: MarketEvidenceTruncation[] = [];
    const market = await buildMonthlyMarketEvidence({
      db: unfilteredDb,
      projectId: PROJECT_ID,
      siteId: SITE_ID,
      windowStart: WINDOW_START,
      cutoff: CUTOFF,
      movers: MOVERS,
      truncations,
    });
    expect(market.keyword_metrics.map((row) => row.id)).toEqual(["in-window"]);
    expect(market.counts.keyword_metrics.read).toBe(1);
  });

  it("reports truncation for every selected list instead of hiding dropped rows", async () => {
    const rows: Row[] = [];
    for (let index = 0; index < MARKET_KEYWORD_LIMIT + 2; index += 1) {
      rows.push(keywordRow(`kw-${index}`, `query ${index}`, new Date(2026, 11, 1, 10, index)));
    }
    for (let index = 0; index < MARKET_SERP_LIMIT + 1; index += 1) {
      rows.push(serpRow(`serp-${index}`, `serp query ${index}`, []));
    }
    for (let index = 0; index < MARKET_COMPETITOR_LIMIT + 1; index += 1) {
      rows.push(competitorRow(`cr-${index}`, `cr query ${index}`, `d${index}.example`, `https://d${index}.example/`, index + 1));
    }
    for (let index = 0; index < MARKET_FINDING_LIMIT + 1; index += 1) {
      rows.push(findingRow(`find-${index}`, `finding query ${index}`));
    }
    const { market, truncations } = await build(rows);
    expect(market.keyword_metrics).toHaveLength(MARKET_KEYWORD_LIMIT);
    expect(market.serp_snapshots).toHaveLength(MARKET_SERP_LIMIT);
    expect(market.competitor_rank).toHaveLength(MARKET_COMPETITOR_LIMIT);
    expect(market.research_findings).toHaveLength(MARKET_FINDING_LIMIT);
    expect(truncations).toEqual(
      expect.arrayContaining([
        { what: "market_evidence.keyword_metrics", kept: MARKET_KEYWORD_LIMIT, dropped: 2 },
        { what: "market_evidence.serp_snapshots", kept: MARKET_SERP_LIMIT, dropped: 1 },
        { what: "market_evidence.competitor_rank", kept: MARKET_COMPETITOR_LIMIT, dropped: 1 },
        { what: "market_evidence.research_findings", kept: MARKET_FINDING_LIMIT, dropped: 1 },
      ])
    );
  });

  it("names every missing source when the period holds no market evidence", async () => {
    const { market, truncations } = await build([]);
    expect(truncations).toEqual([]);
    expect(market.keyword_metrics).toEqual([]);
    expect(market.serp_snapshots).toEqual([]);
    expect(market.competitor_rank).toEqual([]);
    expect(market.research_findings).toEqual([]);
    expect(market.missing.map((entry) => entry.what)).toEqual([
      "keyword_metrics",
      "serp_snapshot",
      "competitor_rank",
      "research_finding",
      "demand_trends",
      "weekly",
    ]);
    expect(market.missing.every((entry) => entry.count === 0)).toBe(true);
  });
});

describe("monthly pack market evidence wiring", () => {
  function weekly(id: string, findings: Row[], overrides: Row = {}) {
    return { id, siteId: SITE_ID, projectId: PROJECT_ID, completedAt: new Date("2026-12-19"),
      report: { site: { id: SITE_ID }, market: { status: "completed_with_gaps", runId: "feed",
        finishedAt: "2026-12-18", findings, notes: ["Seasonal baseline unavailable"] } }, ...overrides };
  }
  function finding(id: string, publishedAt: string | null = "2026-12-03") {
    return { findingId: id, statement: "Local change", sourceIds: ["ref"],
      sources: [{ sourceId: "ref", url: "https://market.example/report", publishedAt }] };
  }
  it("excludes foreign, late, duplicate and unbound claims; reports limits and uncertainty", async () => {
    const runs = [
      weekly("a", [finding("1"), finding("2"), finding("3"), finding("4")]),
      weekly("b", [finding("1"), finding("future", "2026-12-20"), { ...finding("bad"), sourceIds: ["other"] }]),
      weekly("c", [], { projectId: "foreign" }), weekly("d", [], { siteId: "foreign" }),
      weekly("e", [], { completedAt: new Date("2026-12-22") }), weekly("f", [])];
    const { market, truncations } = await build([], { db: { ...filteringDb([]), researchRun: {
      findMany: async args => {
        expect(args).toMatchObject({ where: { siteId: SITE_ID, projectId: PROJECT_ID, status: "COMPLETED",
          completedAt: { gte: new Date("2026-12-01"), lte: CUTOFF } }, take: 6 });
        return runs;
      },
    } } });
    expect(market.weekly.map(r => r.run_id)).toEqual(["a", "b"]);
    expect(market.weekly[0]?.findings).toHaveLength(3);
    expect(market.weekly[1]?.findings).toEqual([]);
    expect(market.weekly[1]?.gaps).toEqual(["Seasonal baseline unavailable", expect.stringContaining("3 repeated")]);
    expect(truncations).toContainEqual({ what: "market_evidence.weekly.findings:a", kept: 3, dropped: 1 });
    expect(truncations).toContainEqual({ what: "market_evidence.weekly.read", kept: 5, dropped: null });
  });

  it("cites frozen history and never dates an old signal by its retrieval time", async () => {
    const db = packDb();
    const { findMany } = db.evidenceRecord;
    db.evidenceRecord.findMany = async args => {
      const where = (args as Row).where;
      if (where.kind !== "keyword_metrics") return findMany(args);
      expect(where).toMatchObject({ siteId: SITE_ID, projectId: PROJECT_ID, createdAt: { lte: CUTOFF },
        OR: [{ supersededById: null }, { supersededBy: { createdAt: { gt: CUTOFF } } }],
        AND: [{ OR: [{ rawResponseId: null }, { rawResponse: { createdAt: { lte: CUTOFF }, deliveredAt: { lte: CUTOFF } } }] }] });
      return [keywordRow("k", "chairs", new Date("2026-12-17"), { rawResponseId: "raw" })];
    };
    db.rawProviderResponse = { findMany: async args => {
      expect(args).toMatchObject({ where: { id: { in: ["raw"] }, createdAt: { lte: CUTOFF }, deliveredAt: { lte: CUTOFF } } });
      return [{ id: "raw", payload: [{ keyword: "chairs", trendMonths: Array.from({ length: 6 },
        (_, i) => ({ year: 2026, month: 6 + i, volume: i < 3 ? 0 : 15 })) }] }];
    } };
    db.researchRun = { findMany: async () => [weekly("a", [finding("first"), finding("undated", null)])] };
    const pack = await buildMonthlyReviewPack({ projectId: PROJECT_ID, siteId: SITE_ID, cutoff: CUTOFF, db,
      gsc: { source: "stored" }, ga4: { keyEventPages: async () => [], channelSources: async () => [] } });
    const trend = "market_evidence.demand_trends.rising[query=chairs]";
    const claim = "market_evidence.weekly.0.findings";
    expect(readCitation(pack.citations, `${trend}.evidenceIds.0`)).toBe("k");
    expect(readCitation(pack.citations, `${trend}.recentVolume`)).toBe(15);
    expect(readCitation(pack.citations, `${claim}.0.sources.0.source_id`)).toBe("ref");
    const stale = staleEvidenceFromPack(pack, { cards: [{ id: "card", decidedAt: "2026-12-10" }] });
    const ctx = { target_page: "/chairs", card_ids: ["card"], initiative_key: "test" };
    expect(stale(`${trend}.recentVolume`, 15, ctx)).toBe(true);
    expect(stale(`${claim}.0.statement`, "Local change", ctx)).toBe(true);
    expect(stale(`${claim}.1.statement`, "Local change")).toBe(true);
    expect(stale("market_evidence.keyword_metrics.0.volume", 1000, ctx)).toBe(false);
  });
  const evidenceRows: Row[] = [
    keywordRow("kw-1", "beachfront homes for sale under $100k"),
    serpRow("serp-1", "beachfront homes for sale under $100k", [
      { rank: 1, url: "https://google.com/goto?url=opaque", domain: "google.com" },
      { rank: 2, url: "https://rival.example/guide", domain: "rival.example" },
    ]),
    competitorRow("cr-1", "beachfront homes for sale under $100k", "rival.example", "https://rival.example/guide", 2),
    findingRow("find-1", "beachfront homes for sale under $100k"),
  ];

  function packDb(): PackDb {
    return {
      site: {
        findUnique: async () => ({
          id: SITE_ID,
          domain: "example.com",
          projectId: PROJECT_ID,
          gscProperty: "https://example.com/",
        }),
      },
      siteProfile: {
        findUnique: async () => ({
          constraints: {
            topicTaxonomy: {
              version: 1,
              proposedBy: "ai",
              model: "test-model",
              generatedAt: "2026-12-01T00:00:00.000Z",
              topics: ATELIER_TAXONOMY.slice(0, 1),
              pageTypeRules: [],
              excludePaths: [],
              newsQueries: [],
              summary: null,
            },
          },
        }),
      },
      keyword: { findMany: async () => [] },
      page: { findMany: async () => [] },
      crawl: {
        findFirst: async () => null,
        findMany: async () => [],
      },
      auditPage: { findMany: async () => [] },
      evidenceRecord: {
        findMany: async (args: unknown) => {
          const where = (args as { where?: Row }).where ?? {};
          if (where.kind === "ai_visibility_observation") {
            return [
              {
                id: "aeo-1",
                observedAt: new Date("2026-12-10T00:00:00.000Z"),
                dimensions: { question: "is the market safe" },
                metrics: {},
                rawResponse: { payload: { answerText: "No brand named.", citations: [] } },
              },
            ];
          }
          return filteringDb(evidenceRows).evidenceRecord.findMany(args);
        },
      },
    };
  }

  it("adds market_evidence with citable ids/measurements and keeps AEO separate", async () => {
    const pack = await buildMonthlyReviewPack({
      projectId: PROJECT_ID,
      siteId: SITE_ID,
      cutoff: CUTOFF,
      db: packDb(),
      gsc: { source: "stored" },
      ga4: { keyEventPages: async () => [], channelSources: async () => [] },
    });
    const market = pack.market_evidence;
    expect(market.counts.keyword_metrics.kept).toBe(1);
    expect(market.keyword_metrics[0]).toMatchObject({ id: "kw-1", volume: 1000 });
    expect(market.keyword_metrics[0]!.mover_links).toBeUndefined();
    expect(market.serp_snapshots[0]).toMatchObject({
      id: "serp-1",
      organic_results_attributed: 1,
      organic_results_unattributable: 1,
    });
    expect(market.serp_snapshots[0]!.top_organic).toEqual([
      { position: 2, url: "https://rival.example/guide", domain: "rival.example" },
    ]);
    expect(pack.aeo.observations).toBe(1);

    expect(readCitation(pack.citations, "market_evidence.counts.keyword_metrics.kept")).toBe(1);
    expect(readCitation(pack.citations, "market_evidence.keyword_metrics.0.id")).toBe("kw-1");
    expect(citationLabels(pack).market_evidence).toBeUndefined();
    expect(pack.citation_labels["market_evidence.keyword_metrics"]).toBeDefined();
    expect(readCitation(pack.citations, "market_evidence.keyword_metrics[query=beachfront homes for sale under $100k].volume")).toBe(1000);
    expect(readCitation(pack.citations, "market_evidence.serp_snapshots[query=beachfront homes for sale under $100k].top_organic.0.url")).toBe(
      "https://rival.example/guide"
    );
  });
});
