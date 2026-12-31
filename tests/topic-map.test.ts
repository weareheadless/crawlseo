import { describe, expect, it } from "vitest";

import {
  applyMarketVerdicts,
  assignQuery,
  buildTopicMap,
  canonicalKeyword,
  clusterMetrics,
  distinctVolume,
  normalizeTopicText,
  pageType,
  renderTopicMapMarkdown,
  scoreTopicForQuery,
  storeTopicMap,
  type DemandQuery,
  type TopicMapData,
} from "@/lib/research/topic-map";
import type { TopicDefinition } from "@/lib/research/topic-taxonomy";
import type { JobMap } from "@/lib/research/job-map";
import { ATELIER_TAXONOMY } from "./fixtures/atelier-taxonomy";

const taxonomy = ATELIER_TAXONOMY;

function page(path: string, title: string, type: TopicMapData["pages"][number]["type"], wordCount = 400) {
  const text = normalizeTopicText(`${path} ${title}`);
  return {
    url: `https://atelier.example${path}`,
    path,
    title,
    description: "",
    h1: "",
    wordCount,
    type,
    text,
    contentMeasured: true,
  };
}

function data(overrides: Partial<TopicMapData> = {}): TopicMapData {
  return {
    site: { id: "site-1", domain: "atelier.example", projectId: "proj-1" },
    taxonomy,
    pageTypeRules: [
      { type: "product", pattern: "/product-page/" },
      { type: "blog", pattern: "/post/" },
      { type: "category", pattern: "/lampes" },
      { type: "service", pattern: "/tapisserie-restauration" },
    ],
    excludePaths: ["/conditions-generales", "/livraison"],
    indexablePages: [],
    marketScope: { default: "local", offers: [] },
    context: { language: "fr", country: "FR" } as never,
    fields: {
      businessName: { value: "Atelier Test" },
      services: { value: ["Restauration de siège", "Restauration d'abat-jour"] },
      location: { value: "Saint-Pierre-en-Port, France" },
      serviceArea: { value: ["Normandie"] },
    },
    queries: [],
    pages: [],
    aeo: [],
    news: [],
    month: "2026-11",
    ...overrides,
  };
}

function query(value: string, impressions: number, volume: number | null = null) {
  return {
    query: value,
    impressions,
    clicks: 0,
    position: 10,
    volume,
    difficulty: null,
    observedAt: new Date("2026-11-04T00:00:00Z"),
  };
}

describe("topic assignment", () => {
  it("separates abat-jour restoration from creation", () => {
    expect(scoreTopicForQuery("réparation abat jour", taxonomy.find((topic) => topic.slug === "restauration-abat-jour")!)).toBeGreaterThan(0);
    expect(assignQuery("réparation abat jour", taxonomy)[0].topic.slug).toBe("restauration-abat-jour");
    expect(assignQuery("abat jour pagode", taxonomy)[0].topic.slug).toBe("creation-abat-jour");
  });

  it("keeps a bare head term in one topic instead of inflating two", () => {
    const assigned = assignQuery("abat-jour", taxonomy);
    expect(assigned.map((entry) => entry.topic.slug)).toEqual(["creation-abat-jour"]);
  });

  it("assigns brand queries only to the brand topic", () => {
    const assigned = assignQuery("atelier harmonie", taxonomy);
    expect(assigned.map((entry) => entry.topic.slug)).toEqual(["marque"]);
    expect(assignQuery("harmonie atelier", taxonomy).map((entry) => entry.topic.slug)).toEqual(["marque"]);
  });

  it("allows a local query to belong to the local and service topics", () => {
    const assigned = assignQuery("tapissier autour de moi", taxonomy);
    expect(assigned[0].topic.slug).toBe("local-normandie");
    expect(assigned.map((entry) => entry.topic.slug)).toContain("restauration-siege");
  });

  it("does not treat a generic atelier query as a workshop", () => {
    expect(assignQuery("atelier sainte adresse", taxonomy).some((entry) => entry.topic.slug === "kits-ateliers")).toBe(false);
    expect(assignQuery("kit lampe", taxonomy)[0].topic.slug).toBe("kits-ateliers");
  });
});

describe("topic map build", () => {
  it("maps demand to pages and reports the real gaps", () => {
    const map = buildTopicMap(
      data({
        queries: [
          query("fauteuil restauration", 40, 480),
          query("réparation abat jour", 60, 30),
          query("abat jour pagode", 50, 390),
          query("luminaire artisanal", 100),
          query("plafonnier artisanal", 90),
          query("kit lampe", 80, 110),
          query("tapissier autour de moi", 20),
          query("carte cadeau décoration le mans", 12),
        ],
        pages: [
          page("/tapisserie-restauration", "Restauration de Sièges & Création sur mesure", "service", 712),
          page("/lampes", "Créations Lumineuses Artisanales & Uniques", "category", 342),
          page("/lampes/abat-jours", "Abat-jour artisanaux uniques et faits main", "category", 150),
          page("/les-ateliers", "Ateliers DIY en Normandie", "service", 721),
          page("/gift-card", "Carte Cadeau Artisanat & Déco", "product", 334),
          page("/post/restauration-abat-jour", "L'art de la restauration : abat-jour en contrecollé", "blog", 854),
          page("/", "Atelier de l'harmonie | restauration de siege | Saint-Pierre-en-Port", "home", 698),
        ],
      }),
      taxonomy
    );

    const seat = map.clusters.find((cluster) => cluster.slug === "restauration-siege")!;
    expect(seat.coverage).toBe("strong");
    expect(seat.pages[0].url).toContain("/tapisserie-restauration");

    const restoration = map.clusters.find((cluster) => cluster.slug === "restauration-abat-jour")!;
    // The blog post is the owner, so the topic is covered; the page type is a
    // separate gap: the site still has no service landing page for it.
    expect(restoration.coverage).toBe("strong");
    expect(restoration.gaps.join(" ")).toMatch(/no service or category page/i);

    const lighting = map.clusters.find((cluster) => cluster.slug === "luminaires")!;
    expect(lighting.gaps.join(" ")).toMatch(/plafonnier/);
    expect(lighting.pages[0].url).toContain("/lampes");

    // Geography is a review judgement, not a rule in the builder: the cluster
    // reports its measured demand and leaves off-area exclusion to the AI.
    const local = map.clusters.find((cluster) => cluster.slug === "local-normandie")!;
    expect(local.metrics.queries).toBeGreaterThan(0);
    expect(local.gaps.join(" ")).not.toMatch(/le mans|sarthe|off-area/i);
  });

  it("removes out-of-market queries from demand and keeps them for audit", () => {
    const map = buildTopicMap(
      data({
        queries: [query("tapissier autour de moi", 20), query("restauration fauteuil saint-germain-en-laye", 5)],
      }),
      taxonomy
    );
    const local = map.clusters.find((cluster) => cluster.slug === "local-normandie")!;
    const before = local.metrics.impressions;
    const excluded = applyMarketVerdicts(map, [
      {
        cluster: "local-normandie",
        query: "restauration fauteuil saint-germain-en-laye",
        inMarket: false,
        reason: "Outside the configured local market.",
      },
    ]);
    expect(excluded).toBe(1);
    expect(local.queries.some((entry) => entry.query.includes("saint-germain"))).toBe(false);
    expect(local.excludedQueries[0]).toMatchObject({
      query: "restauration fauteuil saint-germain-en-laye",
      reason: "Outside the configured local market.",
    });
    expect(local.metrics.impressions).toBe(before - 5);
    expect(local.topicSummary).toContain("out-of-market");
  });

  it("scopes a verdict to its cluster so another topic keeps the query", () => {
    const map = buildTopicMap(
      data({ queries: [query("restauration fauteuil saint-germain-en-laye", 5)] }),
      taxonomy
    );
    const seat = map.clusters.find((cluster) => cluster.slug === "restauration-siege")!;
    const local = map.clusters.find((cluster) => cluster.slug === "local-normandie")!;
    const seatBefore = seat.metrics.impressions;
    applyMarketVerdicts(map, [
      {
        cluster: "local-normandie",
        query: "restauration fauteuil saint-germain-en-laye",
        inMarket: false,
        reason: "Outside the local market.",
      },
    ]);
    expect(local.queries).toHaveLength(0);
    expect(seat.metrics.impressions).toBe(seatBefore);
  });

  it("uses the tenant offer scope for local and international topics", () => {
    const map = buildTopicMap(
      data({
        marketScope: {
          default: "local",
          offers: [
            { offer: "Restauration de siège", scope: "local", markets: ["Normandie"] },
            { offer: "Lampes & luminaires", scope: "international", markets: ["France", "Europe"] },
          ],
        },
        queries: [query("fauteuil restauration", 40, 480), query("luminaire artisanal", 100)],
        pages: [
          page("/tapisserie-restauration", "Restauration de Sièges", "service", 712),
          page("/lampes", "Créations Lumineuses Artisanales", "category", 342),
        ],
      }),
      taxonomy
    );
    expect(map.clusters.find((cluster) => cluster.slug === "restauration-siege")?.marketScope).toMatchObject({
      scope: "local",
      source: "offer",
    });
    expect(map.clusters.find((cluster) => cluster.slug === "luminaires")?.marketScope).toMatchObject({
      scope: "international",
      source: "offer",
    });
  });

  it("renders a readable report with the topic table and unmapped demand", () => {
    const map = buildTopicMap(
      data({
        queries: [query("tenue sexie", 0, 18_100), query("fauteuil restauration", 40, 480)],
        pages: [page("/tapisserie-restauration", "Restauration de Sièges", "service", 712)],
      }),
      taxonomy
    );
    const markdown = renderTopicMapMarkdown(map);
    expect(markdown).toContain("# Topic map");
    expect(markdown).toContain("## Topic table");
    expect(markdown).toContain("Restauration de sièges");
    expect(markdown).toContain("tenue sexie");
    expect(markdown).toContain("off-business query");
  });
});

describe("topic map storage", () => {
  it("rejects unscoped maps before querying or retiring any existing clusters", async () => {
    const map = buildTopicMap(data({ queries: [] }), taxonomy);
    await expect(storeTopicMap({} as never, { ...map, siteId: "" })).rejects.toThrow("require a project and site");
    await expect(storeTopicMap({} as never, { ...map, projectId: "" })).rejects.toThrow("require a project and site");
  });

  it("upserts clusters and writes memberships without a new table", async () => {
    const state: {
      clusters: Array<Record<string, unknown>>;
      evidence: Array<Record<string, unknown>>;
    } = { clusters: [], evidence: [] };

    const db = {
      demandMapCluster: {
        findMany: async () => state.clusters.filter((row) => !row.supersededAt),
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `cluster-${state.clusters.length + 1}`, tracked: false, supersededAt: null, ...data };
          state.clusters.push(row);
          return { id: row.id };
        },
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = state.clusters.find((entry) => entry.id === where.id)!;
          Object.assign(row, data);
          return row;
        },
      },
      evidenceRecord: {
        findUnique: async () => null,
        findMany: async ({
          where,
        }: {
          where: {
            kind?: string;
            supersededById?: string | null;
            dimensions?: { path?: string[]; equals?: unknown };
          };
        }) => {
          const path = where.dimensions?.path?.[0];
          const equals = where.dimensions?.equals;
          return state.evidence.filter((row) => {
            if (where.kind && row.kind !== where.kind) return false;
            if (where.supersededById === null && row.supersededById) return false;
            if (path && (row.dimensions as Record<string, unknown>)?.[path] !== equals) return false;
            return true;
          });
        },
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = state.evidence.find((entry) => entry.id === where.id)!;
          Object.assign(row, data);
          return row;
        },
        upsert: async ({ create }: { create: Record<string, unknown> }) => {
          const row = { id: `evidence-${state.evidence.length + 1}`, supersededById: null, ...create };
          state.evidence.push(row);
          return row;
        },
      },
      rawProviderResponse: { findUnique: async () => null },
    };

    const map = buildTopicMap(
      data({
        queries: [query("fauteuil restauration", 40, 480), query("réparation abat jour", 60, 30)],
        pages: [page("/tapisserie-restauration", "Restauration de Sièges", "service", 712)],
      }),
      taxonomy
    );

    const result = await storeTopicMap(db as never, map);
    expect(result.created).toBe(taxonomy.length);
    expect(result.memberships).toBeGreaterThan(0);
    expect(state.clusters).toHaveLength(taxonomy.length);
    expect(state.evidence.some((row) => row.kind === "keyword_universe_membership")).toBe(true);
    expect(state.evidence.some((row) => (row.dimensions as Record<string, unknown>).cluster === "restauration-siege")).toBe(true);
  });

  it("retires a model topic that left the map and never had members", async () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "old", slug: "old-topic", identityKey: "topic:old-topic", tracked: false, proposedBy: "topic-map-v1", supersededAt: null },
      { id: "human", slug: "human-topic", identityKey: "topic:human-topic", tracked: true, proposedBy: "human", supersededAt: null },
    ];
    const db = {
      demandMapCluster: {
        findMany: async () => rows,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `cluster-${rows.length + 1}`, tracked: false, supersededAt: null, ...data };
          rows.push(row);
          return { id: row.id };
        },
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = rows.find((entry) => entry.id === where.id)!;
          Object.assign(row, data);
          return row;
        },
      },
      evidenceRecord: {
        findUnique: async () => null,
        findMany: async () => [],
        update: async () => ({}),
        upsert: async ({ create }: { create: Record<string, unknown> }) => {
          const row = { id: `evidence-${Math.random()}`, supersededById: null, ...create };
          return row;
        },
      },
      rawProviderResponse: { findUnique: async () => null },
    };
    const map = buildTopicMap(data({ queries: [query("fauteuil restauration", 40, 480)] }), taxonomy);
    const result = await storeTopicMap(db as never, map);
    expect(rows.find((row) => row.id === "old")?.supersededAt).toBeTruthy();
    // A row a person owns is not retired by a model map.
    expect(rows.find((row) => row.id === "human")?.supersededAt).toBeNull();
    expect(result.superseded).toBe(1);
  });
});

describe("distinct demand", () => {
  const q = (query: string, volume: number): DemandQuery => ({
    query,
    impressions: 0,
    clicks: 0,
    position: null,
    volume,
    difficulty: null,
    observedAt: new Date("2026-11-01T00:00:00Z"),
  });

  it("carries the window the impressions were measured over", () => {
    // The window is a fact about the measurement. Dropping it made `assessImpact` return
    // "hypothesis" for every generated proposal, so the score never reached the
    // winnability inputs and competitor data could not move a priority.
    const withWindow = (query: string, windowDays: number | null): DemandQuery => ({
      ...q(query, 100),
      impressions: 200,
      windowDays,
    });
    const metrics = clusterMetrics([withWindow("a", 28), withWindow("b", 90), withWindow("c", null)]);
    // The longest stated window, because that is the one the impressions span.
    expect(metrics.windowDays).toBe(90);
  });

  it("leaves the window null when no query stated one", () => {
    expect(clusterMetrics([q("a", 100)]).windowDays).toBeNull();
  });

  it("normalizes only case, accents, and whitespace while preserving other distinctions", () => {
    expect(canonicalKeyword("  ÉCOLE   CAFÉ  ")).toBe("ecole cafe");
    expect(canonicalKeyword("École café")).toBe(canonicalKeyword("ecole   cafe"));
    expect(canonicalKeyword("東京・カフェ")).toBe("東京・カフェ");
    expect(canonicalKeyword("東京・カフェ")).not.toBe(canonicalKeyword("東京 カフェ"));
    expect(canonicalKeyword("कल")).not.toBe(canonicalKeyword("काल"));
    expect(canonicalKeyword("が")).toBe(canonicalKeyword("か\u3099"));
    expect(canonicalKeyword("が")).not.toBe(canonicalKeyword("か"));
    expect(canonicalKeyword("freediving course")).not.toBe(canonicalKeyword("freediving courses"));
    expect(canonicalKeyword("ocean vibes")).not.toBe(canonicalKeyword("oceanvibes"));
    expect(canonicalKeyword("Ocean Vibes")).not.toBe(canonicalKeyword("ocean-vibes"));
  });

  it("counts only exact normalized keys once at their maximum valid volume", () => {
    const queries = [
      q(" École  café ", 1300),
      q("ecole café", 1100),
      q("東京・カフェ", 0),
      q("東京 カフェ", 50),
      q("padi freediving course", 1300),
      q("freediving course near me", 390),
      q("invalid negative", -5),
      q("invalid NaN", Number.NaN),
      q("invalid infinity", Number.POSITIVE_INFINITY),
    ];
    expect(distinctVolume(queries)).toBe(1300 + 0 + 50 + 1300 + 390);
  });

  it("reports distinct volume beside the raw sum without merging word boundaries", () => {
    const metrics = clusterMetrics([q("ocean vibes", 1300), q("oceanvibes", 1300)]);
    expect(metrics.volume).toBe(2600);
    expect(metrics.volumeSum).toBe(2600);
  });
});

describe("topic membership", () => {
  const luxury: TopicDefinition = {
    slug: "topic",
    name: "Riviera Maya luxury condos",
    kind: "market",
    intent: "commercial",
    relevance: "high",
    coverageKind: "product",
    offerKey: "offer",
    rationale: "",
    market: { scope: "local", places: ["riviera maya"], localIntent: [] },
    need: { terms: ["luxury", "condos", "penthouses"] },
    requireAny: ["riviera maya", "luxury", "condos", "penthouses"],
    terms: ["luxury", "condos", "penthouses"],
    strongTerms: ["luxury condos"],
    pageTerms: ["luxury", "condos"],
    actionHint: "",
  };

  it("requires both the market and the need", () => {
    expect(scoreTopicForQuery("riviera maya things to do", luxury)).toBe(0);
    expect(scoreTopicForQuery("is riviera maya safe", luxury)).toBe(0);
    expect(scoreTopicForQuery("riviera maya luxury real estate", luxury)).toBeGreaterThan(0);
  });

  it("matches a local-intent phrase without the place name", () => {
    const near = { ...luxury, market: { scope: "local" as const, places: ["riviera maya"], localIntent: ["near me"] } };
    expect(scoreTopicForQuery("luxury condos near me", near)).toBeGreaterThan(0);
  });

  it("does not require a market for an international topic", () => {
    const global = { ...luxury, market: { scope: "international" as const, places: [], localIntent: [] } };
    expect(scoreTopicForQuery("luxury condos", global)).toBeGreaterThan(0);
  });

  it("keeps a brand topic to its name", () => {
    const brand: TopicDefinition = {
      ...luxury,
      slug: "brand",
      name: "Casa Migo",
      kind: "brand",
      coverageKind: "brand",
      market: undefined,
      need: undefined,
      requireAny: ["casa migo"],
      terms: ["casa migo"],
      strongTerms: ["casa migo"],
      exclusive: true,
    };
    expect(scoreTopicForQuery("casa migo", brand)).toBeGreaterThan(0);
    expect(scoreTopicForQuery("casas", brand)).toBe(0);
  });
});

describe("context-only demand", () => {
  it("counts queries that name the place but not the need", () => {
    const luxury = {
      ...taxonomy[0],
      slug: "luxury",
      name: "Riviera Maya luxury condos",
      kind: "market" as const,
      market: { scope: "local" as const, places: ["riviera maya"], localIntent: [] },
      need: { terms: ["luxury", "condos"] },
      requireAny: ["riviera maya", "luxury", "condos"],
      terms: ["luxury", "condos"],
      strongTerms: ["luxury condos"],
      preferredPages: ["/"],
    };
    const map = buildTopicMap(
      data({
        queries: [
          query("riviera maya luxury condos", 10, 50),
          query("riviera maya things to do", 20),
        ],
        pages: [page("/", "Riviera Maya", "home")],
      }),
      [luxury]
    );
    const cluster = map.clusters[0];
    expect(cluster.contextOnly.queries).toBe(1);
    expect(cluster.contextOnly.impressions).toBe(20);
    expect(cluster.contextOnly.examples).toContain("riviera maya things to do");
  });

  it("does not treat a generic local-intent phrase as the place", () => {
    const luxury = {
      ...taxonomy[0],
      slug: "luxury",
      name: "Riviera Maya luxury condos",
      kind: "market" as const,
      market: { scope: "local" as const, places: ["riviera maya"], localIntent: ["near me"] },
      need: { terms: ["luxury", "condos"] },
      requireAny: ["riviera maya", "luxury", "condos", "near me"],
      terms: ["luxury", "condos"],
      strongTerms: ["luxury condos"],
      preferredPages: ["/"],
    };
    const map = buildTopicMap(
      data({
        queries: [query("hospital near me", 500)],
        pages: [page("/", "Riviera Maya", "home")],
      }),
      [luxury]
    );
    // "near me" is not the place: it is only meaningful with the need, so a
    // hospital query is not context-only demand for a condo topic.
    expect(map.clusters[0].contextOnly.queries).toBe(0);
  });

  it("flags a topic whose vocabulary is only a place", () => {
    const placeOnly = {
      ...taxonomy[0],
      slug: "place",
      name: "Normandie",
      requireAny: ["normandie"],
      terms: ["normandie"],
      strongTerms: [],
      preferredPages: ["/"],
    };
    const map = buildTopicMap(
      data({ queries: [query("normandie", 5)], pages: [page("/", "Normandie", "home")] }),
      [placeOnly]
    );
    expect(map.clusters[0].reviewFlags).toContain("no-need-word");
  });
});

describe("page type and owner coverage", () => {
  it("does not let the home rule swallow every path", () => {
    const rules = [
      { type: "home" as const, pattern: "/" },
      { type: "category" as const, pattern: "/lampes" },
    ];
    expect(pageType("/", rules)).toBe("home");
    expect(pageType("/lampes", rules)).toBe("category");
    expect(pageType("/lampes/suspensions", rules)).toBe("category");
  });

  it("reads a listing rule as blog and an action rule as other", () => {
    expect(pageType("/blog", [{ type: "listing", pattern: "/blog" }])).toBe("blog");
    expect(pageType("/blog", [{ type: "action", pattern: "/blog" }])).toBe("other");
    expect(pageType("/blog/my-post", [{ type: "listing", pattern: "/blog" }])).toBe("other");
    expect(pageType("/blog/my-post", [
      { type: "listing", pattern: "/blog" },
      { type: "blog", pattern: "/post/*" },
    ])).toBe("other");
    expect(pageType("/post/my-post", [
      { type: "listing", pattern: "/blog" },
      { type: "blog", pattern: "/post/*" },
    ])).toBe("blog");
  });

  it("counts the owner page even when the page type is wrong", () => {
    const lampes = {
      ...taxonomy[0],
      slug: "lampes",
      name: "Lampes",
      requireAny: ["lampes"],
      terms: ["lampes"],
      strongTerms: ["lampes"],
      coverageRequireAny: ["does-not-match"],
      preferredPages: ["/lampes"],
      coverageKind: "product" as const,
    };
    const map = buildTopicMap(
      data({
        queries: [query("lampes artisanales", 10)],
        pages: [page("/lampes", "Lampes", "home", 400)],
      }),
      [lampes]
    );
    expect(map.clusters[0].coverage).not.toBe("none");
  });

  it("finds the owner when only the percent-encoding case differs", () => {
    const abatJour = {
      ...taxonomy[0],
      slug: "abat-jour",
      name: "Abat-jour",
      requireAny: ["abat jour"],
      terms: ["abat jour"],
      strongTerms: ["abat jour"],
      preferredPages: ["/post/l-art-%c3%a0-un-abat-jour"],
      coverageKind: "product" as const,
    };
    const map = buildTopicMap(
      data({
        queries: [query("abat jour", 10)],
        pages: [page("/post/l-art-%C3%A0-un-abat-jour", "L'art de l'abat-jour", "blog", 400)],
      }),
      [abatJour]
    );
    expect(map.clusters[0].coverage).not.toBe("none");
  });

  it("separates page existence, ranking and clicks", () => {
    const lampes = {
      ...taxonomy[0],
      slug: "lampes",
      name: "Lampes",
      requireAny: ["lampes"],
      terms: ["lampes"],
      strongTerms: ["lampes"],
      preferredPages: ["/lampes"],
      coverageKind: "product" as const,
    };
    const map = buildTopicMap(
      data({
        queries: [query("lampes artisanales", 10)],
        pages: [page("/lampes", "Lampes", "category", 400)],
      }),
      [lampes]
    );
    const cluster = map.clusters[0];
    expect(cluster.coverageFacts).toEqual({ page: true, ranks: true, converts: false });
  });

  it("gives a job's project-name query to the topic that rolls up the job", () => {
    const project = {
      ...taxonomy[0],
      slug: "torre-25",
      name: "Torre 25",
      jobSlug: "evaluate-torre-25",
      kind: "market" as const,
      market: { scope: "local" as const, places: ["Playa del Carmen"], localIntent: [] },
      need: { terms: ["torre 25"] },
      requireAny: ["torre 25"],
      terms: ["torre 25"],
      strongTerms: ["torre 25"],
      preferredPages: ["/torre-25"],
      coverageKind: "product" as const,
    };
    const jobMap = {
      version: 1,
      proposedBy: "ai",
      model: null,
      generatedAt: "2026-11-07T00:00:00Z",
      jobs: [],
      verdicts: [{ query: "torre 25", verdict: "demand", job: "evaluate-torre-25", reason: "" }],
      summary: null,
      counts: { queries: 1, assigned: 1, unassigned: 0 },
    } as unknown as JobMap;
    const map = buildTopicMap(
      data({
        queries: [query("torre 25", 1, 90)],
        pages: [page("/torre-25", "Torre 25", "product", 400)],
      }),
      [project],
      undefined,
      jobMap
    );
    expect(map.clusters[0].metrics.queries).toBe(1);
    expect(map.clusters[0].metrics.volume).toBe(90);
  });

  it("keeps a query the job map marked as noise out of demand", () => {
    const lampes = {
      ...taxonomy[0],
      slug: "lampes",
      name: "Lampes",
      requireAny: ["lampes"],
      terms: ["lampes"],
      strongTerms: ["lampes"],
      preferredPages: ["/lampes"],
      coverageKind: "product" as const,
    };
    const jobMap = {
      version: 1,
      proposedBy: "ai",
      model: null,
      generatedAt: "2026-11-07T00:00:00Z",
      jobs: [],
      verdicts: [
        { query: "lampes artisanales", verdict: "demand", job: "buy-lamp", reason: "" },
        { query: "lampes", verdict: "noise", job: null, reason: "category word, not a job" },
      ],
      summary: null,
      counts: { queries: 2, assigned: 2, unassigned: 0 },
    } as unknown as JobMap;
    const map = buildTopicMap(
      data({
        queries: [query("lampes artisanales", 10, 200), query("lampes", 5, 100)],
        pages: [page("/lampes", "Lampes", "category", 400)],
      }),
      [lampes],
      undefined,
      jobMap
    );
    expect(map.clusters[0].metrics.queries).toBe(1);
    expect(map.clusters[0].metrics.volume).toBe(200);
    expect(map.counts.qualifiedQueries).toBe(1);
    expect(map.counts.excludedQueries).toBe(1);
    expect(map.unmapped.find((row) => row.query === "lampes")?.reason).toMatch(/^noise/);
  });

  it("defers queries outside the tranche instead of counting them as demand", () => {
    const lampes = {
      ...taxonomy[0],
      slug: "lampes",
      name: "Lampes",
      requireAny: ["lampes"],
      terms: ["lampes"],
      strongTerms: ["lampes"],
      preferredPages: ["/lampes"],
      coverageKind: "product" as const,
    };
    const jobMap = {
      version: 1,
      proposedBy: "ai",
      model: null,
      generatedAt: "2026-11-07T00:00:00Z",
      jobs: [],
      verdicts: [{ query: "lampes artisanales", verdict: "demand", job: "buy-lamp", reason: "" }],
      summary: null,
      counts: { queries: 3, sent: 1, assigned: 1, unassigned: 0, deferred: 2 },
    } as unknown as JobMap;
    const map = buildTopicMap(
      data({
        queries: [query("lampes artisanales", 10, 200), query("suspension bois", 7, 90), query("applique laine", 3, 40)],
        pages: [page("/lampes", "Lampes", "category", 400)],
      }),
      [lampes],
      undefined,
      jobMap
    );
    expect(map.counts.qualifiedQueries).toBe(1);
    expect(map.counts.deferredQueries).toBe(2);
    expect(map.deferred).toMatchObject({ count: 2, impressions: 10, clicks: 0 });
    expect(map.deferred.examples).toEqual(["suspension bois", "applique laine"]);
    // Topic memberships only ever see judged demand.
    expect(map.clusters[0].metrics.queries).toBe(1);
    expect(map.counts.unmappedQueries).toBe(0);
  });

  it("defers everything when a job map has no verdict at all", () => {
    const jobMap = {
      version: 1,
      proposedBy: "ai",
      model: null,
      generatedAt: "2026-11-07T00:00:00Z",
      jobs: [],
      verdicts: [],
      summary: null,
      counts: { queries: 2, sent: 2, assigned: 0, unassigned: 2, deferred: 0 },
    } as unknown as JobMap;
    const map = buildTopicMap(
      data({ queries: [query("fauteuil restauration", 40, 480), query("abat jour pagode", 50, 390)] }),
      taxonomy,
      undefined,
      jobMap
    );
    expect(map.counts.qualifiedQueries).toBe(0);
    expect(map.counts.deferredQueries).toBe(2);
    // Topics still exist; none of them may claim a deferred query.
    expect(map.clusters.every((cluster) => cluster.metrics.queries === 0)).toBe(true);
  });

  it("reports the deferred tail and the site window in the markdown", () => {
    const jobMap = {
      version: 1,
      proposedBy: "ai",
      model: null,
      generatedAt: "2026-11-07T00:00:00Z",
      jobs: [],
      verdicts: [{ query: "fauteuil restauration", verdict: "demand", job: "restore-seat", reason: "" }],
      summary: null,
      counts: { queries: 2, sent: 1, assigned: 1, unassigned: 0, deferred: 1 },
    } as unknown as JobMap;
    const map = buildTopicMap(
      data({
        queries: [query("fauteuil restauration", 40, 480), query("abat jour pagode", 5, 390)],
        pages: [page("/tapisserie-restauration", "Restauration de Sièges", "service", 712)],
      }),
      taxonomy,
      undefined,
      jobMap
    );
    const markdown = renderTopicMapMarkdown(map);
    expect(markdown).toContain("## Deferred to next cycle");
    expect(markdown).toContain("1 queries (5 impressions, 0 clicks)");
    expect(markdown).toContain("Site window: 45 impressions");
  });
});

describe("candidate pages for one need", () => {
  const tulumHouses = {
    slug: "tulum-houses",
    name: "Tulum houses for sale",
    kind: "market" as const,
    intent: "commercial" as const,
    relevance: "high" as const,
    coverageKind: "mixed" as const,
    offerKey: "tulum-houses",
    market: { scope: "local" as const, places: ["Tulum"], localIntent: [] },
    need: { terms: ["homes for sale", "houses for sale", "villas for sale"] },
    rationale: "",
    requireAny: ["homes for sale", "houses for sale", "villas for sale"],
    terms: ["homes for sale", "houses for sale", "villas for sale"],
    preferredPages: ["/tulum-house-sale"],
    pageTerms: ["homes for sale", "houses for sale"],
    actionHint: "",
  };

  it("lists every page that declares the same need, not only the owner", () => {
    const map = buildTopicMap(
      data({
        queries: [query("homes for sale in tulum", 8)],
        pages: [
          page("/tulum-house-sale", "Houses and Villas for Sale in Tulum", "other", 1777),
          page("/homes-for-sale-in-tulum", "Tulum Real Estate | Homes For Sale in Tulum", "other", 2075),
          page("/tulum-condos-sale", "Tulum Condos for Sale", "other", 900),
        ],
        pageQueries: [
          {
            query: "homes for sale in tulum",
            url: "https://atelier.example/homes-for-sale-in-tulum",
            impressions: 8,
            clicks: 0,
            position: 10.6,
            positionWeighted: 84.8,
            positionWeight: 8,
          },
        ],
      }),
      [tulumHouses]
    );

    const cluster = map.clusters[0];
    expect(cluster.candidatePages?.map((page) => page.path)).toEqual([
      "/tulum-house-sale",
      "/homes-for-sale-in-tulum",
    ]);
    expect(cluster.candidatePages?.[0].isOwner).toBe(true);
    const guide = cluster.candidatePages?.find((page) => page.path === "/homes-for-sale-in-tulum");
    expect(guide?.isOwner).toBe(false);
    expect(guide?.impressions).toBe(8);
    expect(guide?.position).toBeCloseTo(10.6, 1);
    // The condos page names the place but not the need.
    expect(cluster.candidatePages?.some((page) => page.path === "/tulum-condos-sale")).toBe(false);
  });
});

describe("owner page locale", () => {
  it("does not let a preference for the English path match the Spanish twin", () => {
    const topic = {
      ...taxonomy[0],
      slug: "tulum-houses",
      name: "Tulum houses",
      requireAny: ["houses"],
      terms: ["houses"],
      strongTerms: ["houses"],
      preferredPages: ["/tulum-house-sale"],
      coverageKind: "mixed" as const,
      pageTerms: ["houses"],
    };
    const map = buildTopicMap(
      data({
        queries: [query("tulum houses for sale", 40)],
        pages: [
          page("/es/tulum-house-sale", "Casas en venta en Tulum", "other", 2200),
          page("/tulum-house-sale", "Houses and Villas for Sale in Tulum", "other", 2100),
        ],
      }),
      [topic]
    );
    expect(map.clusters[0].pages[0]?.url).toBe("https://atelier.example/tulum-house-sale");
  });

  it("matches a preference given as a full URL by its path, exactly", () => {
    const topic = {
      ...taxonomy[0],
      slug: "tulum-condos",
      name: "Tulum condos",
      requireAny: ["condos"],
      terms: ["condos"],
      strongTerms: ["condos"],
      preferredPages: ["https://atelier.example/tulum-condos-sale"],
      coverageKind: "mixed" as const,
      pageTerms: ["condos"],
    };
    const map = buildTopicMap(
      data({
        queries: [query("tulum condos for sale", 40)],
        pages: [page("/tulum-condos-sale", "Tulum Condos for Sale", "other", 900)],
      }),
      [topic]
    );
    expect(map.clusters[0].pages[0]?.url).toBe("https://atelier.example/tulum-condos-sale");
  });
});
