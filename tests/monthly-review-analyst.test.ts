import { describe, expect, it } from "vitest";

import {
  ANALYST_MAX_PAID_CALLS,
  ANALYST_MAX_TOOL_CALLS,
  runTool,
  validateMonthlyReview,
  type AnalystToolDeps,
  type ToolSpend,
} from "@/lib/reports/monthly-review-analyst";
import { citationIndex } from "@/lib/reports/monthly-site-review-pack";

/**
 * The citation index the pack builds: dotted path to the exact number or string
 * the pack holds. The validator only ever reads from this map, so a test can
 * exercise it without building a whole pack.
 */
const CITATIONS: Record<string, number | string | boolean> = {
  "trends.site.14.clicks": 21,
  "trends.site.14.impressions": 270,
  "trends.site.14.top10_queries": 2,
  "page_text.pages.0.path": "/blog/a",
  "site_changes.covers_period_start": false,
  "movers.losers[url=https://example.com/a?utm_source=google&amp;utm_medium=wix].current_clicks": 5,
};

const OPEN_CARDS = ["card-1", "card-2"];

/**
 * The draft the model writes, before validation. Its fields are deliberately
 * loose strings so a test can put an invalid word in them and watch the
 * validator refuse it.
 */
type DraftClaim = { statement: string; cite: string; value: number | string | boolean };
type DraftInitiative = {
  key: string;
  title: string;
  outcome: string;
  pages: string[];
  evidence: DraftClaim[];
  priority: string;
  done_when: string;
  success_measure: string;
  review_date: string;
  size: string;
};
type DraftPlacement = { card_id: string; placement: string; initiative_key?: string; reason: string };
type DraftFinding = { page: string; quote: string; kind: string; note: string };
type DraftReview = {
  diagnosis: { happened: string; year: string; cause: string; attribution: string; claims: DraftClaim[] };
  initiatives: DraftInitiative[];
  not_now: Array<{ idea: string; reason: string; cite?: DraftClaim; card_ids?: string[] }>;
  last_month_verdict: string;
  quality_findings: DraftFinding[];
  card_placements: DraftPlacement[];
};

/**
 * The stored copy the pack carried for one page. Quote checks read this map, so
 * a test can prove a paraphrase fails without building a crawl.
 */
const STORED: Record<string, string> = {
  "/blog/a":
    "Arriving in Puerto Aventuras the water is calm and the beach is wide. This guide was last updated in 2023, before the new pier opened.",
};

function initiative(key: string, overrides: Record<string, unknown> = {}): DraftInitiative {
  return {
    key,
    title: `Initiative ${key}`,
    outcome: "Recover the safety post to position 1-3.",
    pages: ["/blog/a"],
    evidence: [{ statement: "The month had 21 clicks.", cite: "trends.site.14.clicks", value: 21 }],
    priority: "It earns the most of any page and lost the most.",
    done_when: "The post answers the safety question in the first screen.",
    success_measure: "Position 1-3 for the safety query for 28 days.",
    review_date: "2027-01-15",
    size: "medium",
    ...overrides,
  };
}

function validReview(): DraftReview {
  return {
    diagnosis: {
      happened: "Clicks fell from 21 to 3 between the two months.",
      year: "The window holds 22 clicks across twelve months.",
      cause: "The November core update rolled out while the fall happened.",
      attribution: "Google's November core update, not a change of ours.",
      claims: [{ statement: "November earned 21 clicks.", cite: "trends.site.14.clicks", value: 21 }],
    },
    initiatives: [initiative("safety-recovery"), initiative("rewrite-earners"), initiative("prune-archive")],
    not_now: [{ idea: "Rebuild the whole site", reason: "The fall is concentrated in earned posts, not the shell." }],
    last_month_verdict: "There is no earlier review, so there is nothing to measure.",
    quality_findings: [
      {
        page: "/blog/a",
        quote: "This guide was last updated in 2023",
        kind: "stale year",
        note: "The page is sold on a year three years old, which dates it in the SERP snippet.",
      },
    ],
    card_placements: [
      { card_id: "card-1", placement: "attached", initiative_key: "safety-recovery", reason: "Same construction; widen the guide." },
      { card_id: "card-2", placement: "closed", reason: "The hospitals idea tested badly and no query earns." },
    ],
  };
}

function validate(
  review: unknown,
  overrides: {
    storedText?: (path: string) => string | null;
    qualityFindingsRequired?: boolean;
    citationLabels?: Record<string, string>;
    citations?: Record<string, number | string | boolean>;
  } = {}
) {
  return validateMonthlyReview({
    review,
    citations: overrides.citations ?? CITATIONS,
    openCardIds: OPEN_CARDS,
    storedText: overrides.storedText ?? ((path) => STORED[path] ?? null),
    qualityFindingsRequired: overrides.qualityFindingsRequired ?? true,
    ...(overrides.citationLabels ? { citationLabels: overrides.citationLabels } : {}),
  });
}

describe("validateMonthlyReview", () => {
  it("accepts a review whose every shape rule and citation holds", () => {
    const result = validate(validReview());
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.review?.initiatives.map((entry) => entry.key)).toEqual([
      "safety-recovery",
      "rewrite-earners",
      "prune-archive",
    ]);
    expect(result.review?.card_placements).toHaveLength(2);
  });

  it("rejects a number the pack does not hold at the cited path", () => {
    const review = validReview();
    review.diagnosis.claims[0].value = 22;
    const result = validate(review);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.message).toContain("the pack has 21 at trends.site.14.clicks, not 22");
  });

  it("rejects a citation path that does not exist in the pack", () => {
    const review = validReview();
    review.initiatives[0].evidence[0].cite = "trends.site.14.clickss";
    const result = validate(review);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.message.includes("is not a path in the pack"))).toBe(true);
  });

  it("accepts a boolean claim matching the pack and rejects the opposite boolean", () => {
    const review = validReview();
    review.diagnosis.claims.push({
      statement: "The stored crawl record does not reach the period start.",
      cite: "site_changes.covers_period_start",
      value: false,
    });
    const result = validate(review);
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);

    const inverted = validReview();
    inverted.diagnosis.claims.push({
      statement: "The stored crawl record reaches the period start.",
      cite: "site_changes.covers_period_start",
      value: true,
    });
    const rejected = validate(inverted);
    expect(rejected.ok).toBe(false);
    expect(rejected.issues[0]?.message).toContain("the pack has false at site_changes.covers_period_start, not true");
  });

  it("resolves a canonical mover URL citation when the pack label carries escaped UTM parameters", () => {
    const review = validReview();
    review.initiatives[0].evidence[0] = {
      statement: "The page earned 5 clicks in the current window.",
      cite: "movers.losers[url=https://example.com/a].current_clicks",
      value: 5,
    };
    expect(validate(review).ok).toBe(true);

    const invented = validReview();
    invented.initiatives[0].evidence[0] = {
      statement: "The page earned 6 clicks in the current window.",
      cite: "movers.losers[url=https://example.com/a].current_clicks",
      value: 6,
    };
    const rejected = validate(invented);
    expect(rejected.ok).toBe(false);
    expect(rejected.issues[0]?.message).toContain("the pack has 5 at movers.losers[url=https://example.com/a].current_clicks, not 6");
  });

  it("says which field names the array when a citation guesses another one", () => {
    // Some lists cannot be named by `path`: two rows here share a path, so the
    // pack names them by `url` and publishes that in `citation_labels`. An analyst
    // that wrote `[path=…]` gets told the field rather than only that it is wrong.
    const review = validReview();
    review.initiatives[0].evidence[0].cite = "movers.losers[path=/lampes].baseline_clicks";
    const result = validate(review, { citationLabels: { "movers.losers": "url" } });
    expect(result.ok).toBe(false);
    const issue = result.issues.find((entry) => entry.path === "initiatives.0.evidence.0.cite");
    expect(issue?.message).toContain("names movers.losers rows by `url`, not `path`");
    expect(issue?.message).toContain("movers.losers[url=…]");
  });

  it("adds no naming hint when the array is addressed by position", () => {
    const review = validReview();
    review.initiatives[0].evidence[0].cite = "movers.losers.0.baseline_clicks";
    const result = validate(review, { citationLabels: { "movers.losers": "url" } });
    expect(result.ok).toBe(false);
    const issue = result.issues.find((entry) => entry.path === "initiatives.0.evidence.0.cite");
    expect(issue?.message).toBe('"movers.losers.0.baseline_clicks" is not a path in the pack');
  });

  it("accepts a citation to an unnamed array through the field its row shares", () => {
    // demand_trends rows repeat `query` across providers, so the list has no
    // published name; the volume both providers report is still exact.
    const index = citationIndex({
      market_evidence: {
        demand_trends: {
          rising: [
            { query: "freediving record", product: "keyword_suggestions", recentVolume: 3600 },
            { query: "freediving record", product: "keyword_related", recentVolume: 3600 },
          ],
        },
      },
    });
    const review = validReview();
    review.initiatives[0].evidence[0] = {
      statement: "Two providers report a rising volume of 3,600 for that query.",
      cite: "market_evidence.demand_trends.rising[query=freediving record].recentVolume",
      value: 3600,
    };
    expect(validate(review, { citations: { ...CITATIONS, ...index } }).ok).toBe(true);
  });

  it("names the positions of an unnamed array's row in the repair message", () => {
    const review = validReview();
    review.initiatives[0].evidence[0] = {
      statement: "The providers report the row, but disagree on its product.",
      cite: "market_evidence.demand_trends.rising[query=freediving record].product",
      value: "keyword_related",
    };
    const result = validate(review, {
      citations: {
        ...CITATIONS,
        "market_evidence.demand_trends.rising.0.query": "freediving record",
        "market_evidence.demand_trends.rising.0.product": "keyword_suggestions",
        "market_evidence.demand_trends.rising.1.query": "freediving record",
        "market_evidence.demand_trends.rising.1.product": "keyword_related",
      },
    });
    expect(result.ok).toBe(false);
    const issue = result.issues.find((entry) => entry.path === "initiatives.0.evidence.0.cite");
    expect(issue?.message).toContain("names no rows of market_evidence.demand_trends.rising");
    expect(issue?.message).toContain(
      "`market_evidence.demand_trends.rising.0.product`, `market_evidence.demand_trends.rising.1.product`",
    );
  });

  it("rejects a claim with nothing cited", () => {
    const review = validReview();
    review.diagnosis.claims = [];
    const result = validate(review);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.message === "at least one cited claim is required")).toBe(true);
  });

  it("allows a supported hold or one priority without padding; caps at five", () => {
    const draft = validReview();
    draft.initiatives = [initiative("safety-recovery")];
    expect(validate(draft).ok).toBe(true);
    draft.initiatives = [];
    draft.card_placements[0] = { card_id: "card-1", placement: "kept", reason: "Wait for evidence" };
    expect(validate(draft).ok).toBe(true);

    const six = validReview();
    six.initiatives = ["a", "b", "c", "d", "e", "f"].map((key) => initiative(key));
    expect(validate(six).issues.some((issue) => issue.message.includes("got 6"))).toBe(true);
  });

  it("rejects duplicate initiative keys", () => {
    const review = validReview();
    review.initiatives[1].key = "safety-recovery";
    const result = validate(review);
    expect(result.issues.some((issue) => issue.message.includes('duplicate key "safety-recovery"'))).toBe(true);
  });

  it("requires an initiative to name at least one page", () => {
    const review = validReview();
    review.initiatives[0].pages = [];
    const result = validate(review);
    expect(result.issues.some((issue) => issue.path === "initiatives.0.pages")).toBe(true);
  });

  it("requires a considered and rejected idea", () => {
    const review = validReview();
    review.not_now = [];
    expect(validate(review).issues.some((issue) => issue.path === "not_now")).toBe(true);
  });

  it("rejects a card attached to an initiative being listed under not now", () => {
    const review = validReview();
    review.not_now[0]!.card_ids = ["card-1"];
    const result = validate(review);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((entry) => entry.path === "not_now.0.card_ids");
    expect(issue?.message).toContain('card "card-1" is attached to an initiative and cannot also be listed in not_now');
  });

  it("accepts not_now naming a closed card and rejects unknown card ids", () => {
    const closed = validReview();
    closed.not_now[0]!.card_ids = ["card-2"];
    const accepted = validate(closed);
    expect(accepted.ok).toBe(true);
    expect(accepted.review?.not_now[0]).toMatchObject({ idea: "Rebuild the whole site", card_ids: ["card-2"] });

    const unknown = validReview();
    unknown.not_now[0]!.card_ids = ["card-9"];
    const rejected = validate(unknown);
    expect(rejected.ok).toBe(false);
    expect(rejected.issues.some((issue) => issue.message.includes('"card-9" is not an open card'))).toBe(true);
  });

  it("places every open card exactly once", () => {
    const missing = validReview();
    missing.card_placements = missing.card_placements.slice(0, 1);
    const missingResult = validate(missing);
    expect(missingResult.issues.some((issue) => issue.message.includes('open card "card-2" is not placed'))).toBe(true);

    const duplicate = validReview();
    duplicate.card_placements = [
      duplicate.card_placements[0],
      { card_id: "card-1", placement: "kept", reason: "Also kept." },
    ];
    expect(validate(duplicate).issues.some((issue) => issue.message.includes("placed more than once"))).toBe(true);

    const stranger = validReview();
    stranger.card_placements.push({ card_id: "card-9", placement: "kept", reason: "Not open." });
    expect(validate(stranger).issues.some((issue) => issue.message.includes('"card-9" is not an open card'))).toBe(true);
  });

  it("requires an attached card to name an initiative that exists", () => {
    const noKey = validReview();
    delete noKey.card_placements[0].initiative_key;
    expect(validate(noKey).issues.some((issue) => issue.message.includes("must name its initiative_key"))).toBe(true);

    const wrongKey = validReview();
    wrongKey.card_placements[0].initiative_key = "no-such-initiative";
    expect(validate(wrongKey).issues.some((issue) => issue.message.includes("is not an initiative key"))).toBe(true);
  });

  it("rejects an invalid placement word and an invalid size", () => {
    const review = validReview();
    review.card_placements[1].placement = "archived";
    review.initiatives[0].size = "huge";
    const result = validate(review);
    expect(result.issues.some((issue) => issue.message.includes("attached, kept or closed"))).toBe(true);
    expect(result.issues.some((issue) => issue.message.includes("small, medium or large"))).toBe(true);
  });

  it("rejects a review that is not an object", () => {
    expect(validate("not a review")).toEqual({
      ok: false,
      issues: [{ path: "review", message: "the review must be an object" }],
      review: null,
    });
  });

  it("returns every issue, not just the first", () => {
    const review = validReview();
    review.diagnosis.cause = "";
    review.initiatives = Array(6).fill(review.initiatives[0]);
    review.last_month_verdict = "";
    const result = validate(review);
    expect(result.issues.length).toBeGreaterThanOrEqual(4);
  });

  it("accepts a copy finding whose quote is in the stored page", () => {
    const result = validate(validReview());
    expect(result.ok).toBe(true);
    expect(result.review?.quality_findings).toEqual([
      {
        page: "/blog/a",
        quote: "This guide was last updated in 2023",
        kind: "stale year",
        note: "The page is sold on a year three years old, which dates it in the SERP snippet.",
      },
    ]);
  });

  it("rejects a quote the stored copy does not hold, and names the page and read_page in the repair message", () => {
    const review = validReview();
    review.quality_findings[0].quote = "This guide was updated last year";
    const result = validate(review);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((entry) => entry.path === "quality_findings.0.quote");
    expect(issue?.message).toContain("is not in the stored text of /blog/a");
    expect(issue?.message).toContain('call read_page with {"url":"/blog/a"}');
    expect(issue?.message).toContain("you read on another page is not on this one");
  });

  it("rejects a quote for a page the run never carried, and tells it to call read_page", () => {
    const review = validReview();
    review.quality_findings[0].page = "/blog/never-read";
    const result = validate(review);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((entry) => entry.path === "quality_findings.0.page");
    expect(issue?.message).toContain("no stored text of /blog/never-read");
    expect(issue?.message).toContain('Call read_page with {"url":"/blog/never-read"}');
  });

  it("requires a quotable phrase and a path on our own site", () => {
    const review = validReview();
    review.quality_findings[0].quote = "stale";
    review.quality_findings[0].page = "blog/a";
    const result = validate(review);
    expect(result.issues.some((issue) => issue.path === "quality_findings.0.quote")).toBe(true);
    expect(result.issues.some((issue) => issue.message.includes("starting with /"))).toBe(true);
  });

  it("requires the findings array when the pack carried page text, and accepts an empty one", () => {
    const missing = validReview();
    delete (missing as Partial<DraftReview>).quality_findings;
    expect(validate(missing).issues.some((issue) => issue.path === "quality_findings")).toBe(true);

    const clean = validReview();
    clean.quality_findings = [];
    const result = validate(clean);
    expect(result.ok).toBe(true);
    expect(result.review?.quality_findings).toEqual([]);
  });

  it("folds case, whitespace and curly quotes, but still not a paraphrase", () => {
    const review = validReview();
    review.quality_findings[0].quote = 'THE WATER IS CALM AND THE \u201cBEACH\u201d IS WIDE';
    const stored = 'Arriving in Puerto Aventuras the water is calm and the "beach" is wide.';
    expect(validate(review, { storedText: () => stored }).ok).toBe(true);

    const paraphrase = validReview();
    paraphrase.quality_findings[0].quote = "THE SEA IS CALM AND THE BEACH IS BROAD";
    expect(validate(paraphrase, { storedText: () => stored }).ok).toBe(false);
  });

  it("folds stored HTML character references but still rejects a paraphrase", () => {
    const review = validReview();
    review.quality_findings[0].quote = "C'est l'atelier des luminaires faits main pour votre maison.";
    const stored =
      "C&#x27;est l&#x27;atelier des luminaires faits main pour votre maison. D&#x27;autres modèles existent.";
    expect(validate(review, { storedText: () => stored }).ok).toBe(true);

    const named = validReview();
    named.quality_findings[0].quote = 'The catalog says "lampes" & "sièges" for buyers.';
    const storedNamed = "The catalog says &quot;lampes&quot; &amp; &quot;si\u00e8ges&quot; for buyers.";
    expect(validate(named, { storedText: () => storedNamed }).ok).toBe(true);

    const paraphrase = validReview();
    paraphrase.quality_findings[0].quote =
      "C'est l'atelier des meubles recyclés faits main pour votre logement.";
    expect(validate(paraphrase, { storedText: () => stored }).ok).toBe(false);
  });
});

describe("runTool budgets", () => {
  function deps(overrides: Partial<AnalystToolDeps> = {}): AnalystToolDeps {
    return {
      db: {
        keyword: { findMany: async () => [] },
        crawl: { findFirst: async () => null },
        auditPage: { findMany: async () => [] },
        opportunity: { findMany: async () => [] },
      },
      projectId: "project-1",
      siteId: "site-1",
      cutoff: new Date("2026-12-17T00:00:00Z"),
      languageCode: "en",
      locationCode: 2840,
      ...overrides,
    };
  }

  function spend(overrides: Partial<ToolSpend> = {}): ToolSpend {
    return { toolCalls: 0, paidCalls: 0, costMicros: 0, ...overrides };
  }

  it("refuses every call once the tool-call budget is spent", async () => {
    const budget = spend({ toolCalls: ANALYST_MAX_TOOL_CALLS });
    const note = await runTool("read_page", { url: "https://example.com/blog/a" }, deps(), budget);
    expect(note).toContain("tool-call budget exhausted");
    expect(budget.toolCalls).toBe(ANALYST_MAX_TOOL_CALLS);
  });

  it("runs a paid SERP call and records what it cost", async () => {
    const budget = spend();
    let asked = "";
    const note = await runTool(
      "serp",
      { query: "is puerto aventuras safe" },
      deps({
        serp: async (query) => {
          asked = query;
          return { results: [{ position: 1, title: "Result", url: "https://example.com/blog/a" }], costMicros: 2_000 };
        },
      }),
      budget
    );
    expect(asked).toBe("is puerto aventuras safe");
    expect(note).toContain('"position":1');
    expect(budget.paidCalls).toBe(1);
    expect(budget.costMicros).toBe(2_000);
    expect(budget.toolCalls).toBe(1);
  });

  it("refuses a paid call once the paid budget is spent, without counting it", async () => {
    const budget = spend({ paidCalls: ANALYST_MAX_PAID_CALLS });
    const note = await runTool(
      "serp",
      { query: "anything" },
      deps({
        serp: async () => {
          throw new Error("must not be called");
        },
      }),
      budget
    );
    expect(note).toContain("paid-call budget exhausted");
    expect(budget.paidCalls).toBe(ANALYST_MAX_PAID_CALLS);
    expect(budget.toolCalls).toBe(1);
  });

  it("reads page text from the stored crawl, not the live site", async () => {
    const note = await runTool(
      "read_page",
      { url: "https://example.com/blog/a" },
      deps({
        db: {
          keyword: { findMany: async () => [] },
          crawl: { findFirst: async () => ({ id: "crawl-1", finishedAt: new Date("2026-12-16T00:00:00Z") }) },
          auditPage: {
            findMany: async () => [
              { url: "https://example.com/blog/a", title: "Stored", h1s: ["H1"], wordCount: 300, contentText: "stored copy" },
            ],
          },
          opportunity: { findMany: async () => [] },
        },
      }),
      spend()
    );
    expect(note).toContain("stored copy");
    expect(note).toContain('"status":"stored"');
  });

  it("reports an unknown tool rather than inventing a result", async () => {
    const note = await runTool("sql", { query: "select 1" }, deps(), spend());
    expect(note).toContain("unknown tool");
  });

  it("does not answer a request for one path with a different page that ends the same way", async () => {
    const observed: Array<{ name: string; result: unknown }> = [];
    const note = await runTool(
      "read_page",
      { url: "https://example.com/real-estate-listings/casa" },
      deps({
        db: {
          keyword: { findMany: async () => [] },
          crawl: { findFirst: async () => ({ id: "crawl-1", finishedAt: new Date("2026-12-16T00:00:00Z") }) },
          auditPage: {
            findMany: async () => [
              {
                url: "https://example.com/es/real-estate-listings/casa",
                title: "Casa",
                h1s: ["Casa"],
                wordCount: 300,
                contentText: "copy of the Spanish page, not the one that was asked for",
              },
            ],
          },
          opportunity: { findMany: async () => [] },
        },
      }),
      spend(),
      (name, result) => observed.push({ name, result })
    );
    expect(note).toContain('"status":"not_in_crawl"');
    expect(note).toContain("/es/real-estate-listings/casa");
    expect(note).not.toContain("copy of the Spanish page");
    // Nothing was read, so nothing is quotable from this call.
    expect(observed).toHaveLength(1);
    expect((observed[0]?.result as { status?: string }).status).toBe("not_in_crawl");
  });

  it("treats a trailing slash as the same page", async () => {
    const note = await runTool(
      "read_page",
      { url: "https://example.com/blog/a/" },
      deps({
        db: {
          keyword: { findMany: async () => [] },
          crawl: { findFirst: async () => ({ id: "crawl-1", finishedAt: new Date("2026-12-16T00:00:00Z") }) },
          auditPage: {
            findMany: async () => [
              { url: "https://example.com/blog/a", title: "Stored", h1s: ["H1"], wordCount: 300, contentText: "stored copy" },
            ],
          },
          opportunity: { findMany: async () => [] },
        },
      }),
      spend()
    );
    expect(note).toContain('"status":"stored"');
    expect(note).toContain("stored copy");
  });

  it("finds the home page instead of cutting it off behind unrelated URLs", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => ({
      url: `https://example.com/blog/post-${index}`,
      title: `Post ${index}`,
      h1s: [`Post ${index}`],
      wordCount: 300,
      contentText: `copy of post ${index}`,
    }));
    rows.push({ url: "https://example.com/", title: "Home", h1s: ["Home"], wordCount: 120, contentText: "copy of the home page" });
    const note = await runTool(
      "read_page",
      { url: "/" },
      deps({
        db: {
          keyword: { findMany: async () => [] },
          crawl: { findFirst: async () => ({ id: "crawl-1", finishedAt: new Date("2026-12-16T00:00:00Z") }) },
          auditPage: {
            findMany: async (args) => {
              const query = args as {
                where?: { url?: { endsWith?: string }; OR?: Array<{ url: { endsWith: string } }> };
                take?: number;
              };
              const suffixes = query.where?.OR?.map((clause) => clause.url.endsWith) ?? [query.where?.url?.endsWith ?? ""];
              const matched = rows.filter((row) => suffixes.some((suffix) => row.url.endsWith(suffix)));
              return matched.slice(0, query.take ?? matched.length);
            },
          },
          opportunity: { findMany: async () => [] },
        },
      }),
      spend()
    );
    expect(note).toContain('"status":"stored"');
    expect(note).toContain("copy of the home page");
  });

  it("hands the stored copy to the observer so a quote can be checked", async () => {
    const observed: Array<{ name: string; result: unknown }> = [];
    await runTool(
      "read_page",
      { url: "https://example.com/blog/a" },
      deps({
        db: {
          keyword: { findMany: async () => [] },
          crawl: { findFirst: async () => ({ id: "crawl-1", finishedAt: new Date("2026-12-16T00:00:00Z") }) },
          auditPage: {
            findMany: async () => [
              { url: "https://example.com/blog/a", title: "Stored", h1s: ["H1"], wordCount: 300, contentText: "copy from the crawl" },
            ],
          },
          opportunity: { findMany: async () => [] },
        },
      }),
      spend(),
      (name, result) => observed.push({ name, result })
    );
    expect(observed).toHaveLength(1);
    expect(observed[0]?.name).toBe("read_page");
    expect((observed[0]?.result as { text?: string }).text).toBe("copy from the crawl");
  });
});
