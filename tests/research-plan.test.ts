import { describe, expect, it } from "vitest";

import {
  buildResearchPlanPrompt,
  parseResearchPlan,
  readStoredResearchPlan,
  planSignalTruncations,
  RESEARCH_LENS_CATALOG,
  ResearchPlanError,
  type ResearchQuestion,
  type ResearchPlanSignals,
} from "@/lib/research/plan";
import type { SiteBrief } from "@/lib/site/brief";

const brief: SiteBrief = {
  siteId: "site_1",
  projectId: "project_1",
  domain: "example.com",
  language: "en",
  country: "US",
  market: "United States",
  audienceMarket: "United States",
  audienceCountry: "US",
  audience: "Owners of small service businesses",
  topics: ["web design", "local seo"],
  goals: ["more qualified leads"],
  facts: [
    {
      field: "differentiators",
      value: "fixed-price builds, no hourly billing",
      status: "owner_confirmed",
      kind: "owner_input",
      sourceUrl: null,
    },
  ],
  unconfirmedFacts: [],
  withheldFields: ["pricing_notes"],
};

function question(overrides: Partial<ResearchQuestion> = {}): ResearchQuestion {
  const id = overrides.id ?? "q1";
  return {
    id,
    lens: "demand",
    question: `Which demand question ${id} matters before the winter season?`,
    whyNow: "The winter booking window starts next month.",
    segment: "home service owners",
    horizon: "90d",
    sources: ["first_party", "news", "calendar"],
    queries: ["winter home service"],
    competitors: [],
    decision: "Whether to publish a winter preparation guide before the season.",
    successMeasure: "Impressions and leads for winter service queries.",
    ...overrides,
  };
}

function rawPlan(questions: unknown[], notes: unknown = "Leaves out national competitors.") {
  return { questions, notes };
}

function meta() {
  return {
    siteId: "site_1",
    domain: "example.com",
    language: "en",
    market: "United States",
    audience: "Owners of small service businesses",
    exclusions: ["free templates"],
    generatedAt: new Date("2026-12-11T12:00:00.000Z"),
  };
}

describe("research plan parsing", () => {
  it("keeps a valid plan and sets the code-owned fields", () => {
    const result = parseResearchPlan(
      rawPlan([
        question(),
        question({ id: "q2", lens: "voice", question: "What objections stop owners from hiring an agency?", queries: [] }),
        question({ id: "q3", lens: "competitor", question: "Which competitors launched a fixed-price offer this quarter?" }),
      ]),
      meta(),
    );

    expect(result.plan.siteId).toBe("site_1");
    expect(result.plan.domain).toBe("example.com");
    expect(result.plan.language).toBe("en");
    expect(result.plan.market).toBe("United States");
    expect(result.plan.generatedAt).toBe("2026-12-11T12:00:00.000Z");
    expect(result.plan.exclusions).toEqual(["free templates"]);
    expect(result.plan.questions).toHaveLength(3);
    expect(result.plan.questions[1].lens).toBe("voice");
    expect(result.dropped).toEqual([]);
  });

  it("drops an unknown lens and an unsupported source without inventing one", () => {
    const result = parseResearchPlan(
      rawPlan([
        question({ id: "q1", lens: "vibes" as never }),
        question({ id: "q2", sources: ["telepathy" as never] }),
        question({ id: "q3", lens: "voice", question: "What objections stop owners from hiring an agency?", queries: [] }),
        question({ id: "q4", lens: "market", question: "Which regulation changed for service businesses this quarter?", queries: [] }),
        question({ id: "q5", lens: "competitor", question: "Which rival launched a fixed-price offer this quarter?", queries: [] }),
      ]),
      meta(),
    );

    expect(result.plan.questions).toHaveLength(3);
    expect(result.dropped.join(" / ")).toContain("q1");
    expect(result.dropped.join(" / ")).toContain("q2");
  });

  it("drops a duplicate id and a duplicate question", () => {
    const result = parseResearchPlan(
      rawPlan([
        question({ id: "q1" }),
        question({ id: "q1", lens: "voice" }),
        question({ id: "q2", lens: "voice", question: "What objections stop owners from hiring an agency?" }),
        question({ id: "q2", lens: "voice", question: "What objections stop owners from hiring an agency?" }),
        question({ id: "q3", lens: "market", question: "Which regulation changed this quarter?" }),
      ]),
      meta(),
    );

    expect(result.plan.questions).toHaveLength(3);
    expect(result.dropped).toHaveLength(2);
  });

  it("rejects an empty investigation", () => {
    expect(() => parseResearchPlan(rawPlan([]), meta())).toThrow(ResearchPlanError);
  });

  it("round trips a single investigator-selected lens without requiring unrelated questions", () => {
    const { plan } = parseResearchPlan(rawPlan([question({ lens: "competitor", sources: ["competitor"] })]), meta());
    expect(readStoredResearchPlan(plan)?.questions).toMatchObject([{ lens: "competitor" }]);
  });

  it("refuses more than two paid demand questions", () => {
    expect(() =>
      parseResearchPlan(
        rawPlan([
          question({ id: "q1", lens: "market", sources: ["demand"] }),
          question({ id: "q2", lens: "competitor", sources: ["demand"] }),
          question({ id: "q3", lens: "local", sources: ["demand"] }),
          question({ id: "q4", lens: "voice" }),
        ]),
        meta(),
      ),
    ).toThrow(/paid demand/);
  });

  it("keeps every question and trims the queries that do not fit the budget", () => {
    const result = parseResearchPlan(
      rawPlan([
        question({ id: "q1", queries: ["aa1", "aa2", "aa3", "aa4", "aa5"] }),
        question({ id: "q2", lens: "voice", question: "What objections stop owners from hiring an agency?", queries: ["bb1", "bb2", "bb3", "bb4", "bb5"] }),
        question({ id: "q3", lens: "market", question: "Which service line grew fastest last quarter?", queries: ["cc1", "cc2", "cc3", "cc4", "cc5"] }),
        question({ id: "q4", lens: "voice", question: "Which proof do buyers repeat before they call?", queries: [] }),
        question({ id: "q5", lens: "local", question: "Where do local buyers look first?", queries: [] }),
      ]),
      meta(),
    );

    // Fifteen queries were asked for and twelve are allowed. Losing a whole
    // decision question to the budget costs more than losing its extra queries,
    // so every question survives with a named trim.
    expect(result.plan.questions).toHaveLength(5);
    const total = result.plan.questions.reduce((count, row) => count + row.queries.length, 0);
    expect(total).toBeLessThanOrEqual(12);
    expect(total).toBeGreaterThanOrEqual(3);
    expect(result.dropped.join(" ")).toMatch(/kept \d+ of 5 queries for the 12-query budget; left out "/);
  });

  it("trims a long whyNow at a sentence boundary instead of dropping the question", () => {
    const long = `${"The owner confirmed the price. ".repeat(4)}${"Every extra clause pushes the field past the limit. ".repeat(8)}`;
    const result = parseResearchPlan(
      rawPlan([
        question({ id: "q1", whyNow: long }),
        question({ id: "q2", lens: "voice", question: "What objections stop owners from hiring an agency?", queries: [] }),
        question({ id: "q3", lens: "local", question: "Where do local buyers look first?", queries: [] }),
      ]),
      meta(),
    );

    const kept = result.plan.questions.find((row) => row.id === "q1");
    expect(kept).toBeTruthy();
    expect(kept!.whyNow.length).toBeLessThanOrEqual(300);
    expect(kept!.whyNow.endsWith(".")).toBe(true);
    expect(long.startsWith(kept!.whyNow)).toBe(true);
    expect(result.dropped.join(" ")).toContain("whyNow was trimmed to 300 characters");
  });

  it("keeps competitor names as domains and caps the list", () => {
    const result = parseResearchPlan(
      rawPlan([
        question({
          id: "q1",
          competitors: ["https://Example.com/path", "example.com", "second.com", "third.com", "fourth.com", "fifth.com", "sixth.com"],
        }),
        question({ id: "q2", lens: "voice", queries: [] }),
        question({ id: "q3", lens: "market", queries: [] }),
      ]),
      meta(),
    );

    expect(result.plan.questions[0].competitors).toEqual(["example.com", "second.com", "third.com", "fourth.com", "fifth.com"]);
  });
});

describe("research plan prompt", () => {
  function promptSignals(overrides: Partial<ResearchPlanSignals> = {}): ResearchPlanSignals {
    return {
      topQueries: [{ query: "emergency plumber austin", clicks: 12, impressions: 300, position: 7.2 }],
      topQueryCount: 1,
      topPages: [{ url: "https://example.com/services", clicks: 8, impressions: 120 }],
      topPageCount: 1,
      crawl: { pagesFound: 40, issuesFound: 3, healthScore: 82, finishedAt: "2026-12-10T00:00:00.000Z" },
      competitors: ["rival.com"],
      priorFindings: [],
      now: new Date("2026-12-11T12:00:00.000Z"),
      ...overrides,
    };
  }

  function promptFor(signals: ResearchPlanSignals): string {
    return buildResearchPlanPrompt({
      brief,
      context: { location: "Austin", audienceCountries: ["US"], audienceLanguages: ["en"] },
      policy: {
        cadence: "weekly",
        goals: ["more qualified leads"],
        exclusions: ["free templates"],
        recencyDays: 90,
        monthlyBudget: 9,
      },
      signals,
    }).user;
  }

  it("puts the tenant's facts, signals and exclusions in the prompt", () => {
    const prompt = buildResearchPlanPrompt({
      brief,
      context: { location: "Austin", audienceCountries: ["US"], audienceLanguages: ["en"] },
      policy: {
        cadence: "weekly",
        goals: ["more qualified leads"],
        exclusions: ["free templates"],
        recencyDays: 90,
        monthlyBudget: 9,
      },
      signals: {
        topQueries: [{ query: "emergency plumber austin", clicks: 12, impressions: 300, position: 7.2 }],
        topQueryCount: 1,
        topPages: [{ url: "https://example.com/services", clicks: 8, impressions: 120 }],
        topPageCount: 1,
        crawl: { pagesFound: 40, issuesFound: 3, healthScore: 82, finishedAt: "2026-12-10T00:00:00.000Z" },
        competitors: ["rival.com"],
        priorFindings: [{ type: "OBJECTION", theme: "price anxiety", summary: "Owners expect hidden fees.", createdAt: "2026-12-01T00:00:00.000Z" }],
        now: new Date("2026-12-11T12:00:00.000Z"),
      },
    });

    expect(prompt.user).toContain("owner_confirmed");
    expect(prompt.user).toContain("fixed-price builds");
    expect(prompt.user).toContain("free templates");
    expect(prompt.user).toContain("emergency plumber austin");
    expect(prompt.user).toContain("rival.com");
    expect(prompt.user).toContain("price anxiety");
    expect(prompt.user).toContain("2026-12");
    expect(prompt.user).toContain("Demand radar");
    expect(prompt.user).toContain("At most 12 queries");
    expect(prompt.user).toContain("withheld 1 fact field");
  });

  it("has one catalogue entry per lens", () => {
    expect(RESEARCH_LENS_CATALOG.map((entry) => entry.key)).toEqual([
      "demand",
      "voice",
      "competitor",
      "market",
      "offer",
      "channel",
      "aeo",
      "local",
      "risk",
    ]);
  });

  it("shows the demand trend and the site's own customer words", () => {
    const prompt = promptFor(promptSignals({
      demandTrends: {
        rising: [{
          query: "lampe artisanale",
          direction: "rising",
          changePct: 50,
          recentVolume: 150,
          priorVolume: 100,
          period: "2026-10..2026-12",
          basis: "monthly_series",
        }],
        flat: [],
        falling: [{
          query: "abat jour sur mesure",
          direction: "falling",
          changePct: -20,
          recentVolume: 80,
          priorVolume: 100,
          period: "2026-09-01..2026-12-01",
          basis: "measurement_delta",
        }],
        measured: 4,
        withoutHistory: 2,
        omitted: 1,
        evidenceRowsOmitted: 0,
        notes: ["Demand trend: 1 comparable form(s) were left out; at most 12 rising, 12 falling and 8 flat are shown."],
      },
      firstPartyVoice: {
        passages: [{
          text: "They fixed the burst pipe in two hours and did not charge for the second visit.",
          url: "https://example.com/reviews",
        }],
        pagesScanned: 12,
        notes: [],
      },
    }));

    expect(prompt).toContain("## Demand trend (paid keyword measurements)");
    expect(prompt).toContain('rising · "lampe artisanale" · locale unknown · source unknown · observed unknown · monthly_series · 2026-10..2026-12 · 100 → 150 searches/month · +50.0%');
    expect(prompt).toContain('falling · "abat jour sur mesure" · locale unknown · source unknown · observed unknown · measurement_delta · 2026-09-01..2026-12-01 · 100 → 80 searches/month · -20.0%');
    expect(prompt).toContain("Demand forms compared: 4; with no comparable history: 2; omitted by overview caps: 1; evidence rows omitted by the evidence limit: 0.");
    expect(prompt).toContain("## First-party voice");
    expect(prompt).toContain("They fixed the burst pipe in two hours");
    expect(prompt).toContain("https://example.com/reviews");
    expect(prompt).toContain("never attribute a business statement to a customer");
  });

  it("shows every returned form, including flat, without ranking or truncation", () => {
    const rising = Array.from({ length: 6 }, (_, index) => ({
      query: `rising form ${index + 1}`,
      direction: "rising" as const,
      changePct: 40 + index,
      recentVolume: 140 + index,
      priorVolume: 100,
      period: "2026-10..2026-12",
      basis: "monthly_series" as const,
    }));
    const prompt = promptFor(promptSignals({
      demandTrends: {
        rising,
        flat: [{
          query: "flat form",
          direction: "flat" as const,
          changePct: 4,
          recentVolume: 104,
          priorVolume: 100,
          period: "2026-10..2026-12",
          basis: "monthly_series" as const,
        }],
        falling: [{
          query: "falling form",
          direction: "falling",
          changePct: -30,
          recentVolume: 70,
          priorVolume: 100,
          period: "2026-10..2026-12",
          basis: "monthly_series",
        }],
        measured: 8,
        withoutHistory: 0,
        omitted: 0,
        evidenceRowsOmitted: 0,
        notes: [],
      },
    }));

    expect(prompt).not.toContain("Showing the");
    expect(prompt).toContain('falling · "falling form"');
    expect(prompt).toContain('"rising form 6"');
    expect(prompt).toContain('"flat form"');
  });

  it("forbids claiming a trend or a quote when the signals carry none", () => {
    const prompt = promptFor(promptSignals());

    expect(prompt).toContain("## Demand trend (paid keyword measurements)");
    expect(prompt).toContain("No comparable demand forms were returned.");
    expect(prompt).toContain("## First-party voice");
    expect(prompt).toContain("No testimonial or review passage was found in the site's own pages. Do not invent one.");
  });

  it("does not call measured-but-flat forms 'no comparable trend'", () => {
    const prompt = promptFor(promptSignals({
      demandTrends: {
        rising: [],
        flat: [{
          query: "lampe artisanale",
          direction: "flat",
          changePct: 4,
          recentVolume: 104,
          priorVolume: 100,
          period: "2026-10..2026-12",
          basis: "monthly_series",
        }],
        falling: [],
        measured: 1,
        withoutHistory: 0,
        omitted: 0,
        evidenceRowsOmitted: 0,
        notes: [],
      },
    }));

    expect(prompt).toContain('"lampe artisanale"');
    expect(prompt).not.toContain("No comparable trend yet");
  });

  it("renders a zero baseline and comparable demand provenance as facts", () => {
    const prompt = promptFor(promptSignals({
      demandTrends: {
        rising: [{
          query: "new buyer phrase",
          locale: "fr-FR",
          producer: "provider-x",
          product: "keyword_metrics",
          observedAt: "2026-12-20T00:00:00.000Z",
          evidenceIds: ["evidence-a", "evidence-b"],
          priorPeriod: "2026-07..2026-09",
          yearAgo: { period: "2025-07..2025-09", volume: 0, changePct: null },
          direction: "rising",
          changePct: null,
          recentVolume: 60,
          priorVolume: 0,
          period: "2026-10..2026-12",
          basis: "monthly_series",
        }],
        flat: [],
        falling: [],
        measured: 1,
        withoutHistory: 0,
        omitted: 0,
        evidenceRowsOmitted: 0,
        notes: [],
      },
    }));

    expect(prompt).toContain('"new buyer phrase" · locale fr-FR · source provider-x/keyword_metrics');
    expect(prompt).toContain("0 → 60 searches/month · change unknown");
    expect(prompt).toContain("2025-07..2025-09: 0 searches/month (change unknown)");
    expect(prompt).toContain("evidence evidence-a, evidence-b");
  });

  it("renders PAA and AI Overview evidence, citations, and exact individual measurement lines", () => {
    const observation = {
      query: "emergency plumber austin",
      locale: "en:2840",
      volume: 0,
      evidenceId: "measurement-evidence",
      rawResponseId: "measurement-response",
      observedAt: "2026-12-20T00:00:00.000Z",
      producer: "dataforseo",
      product: "keyword_overview",
    };
    const paa = {
      evidenceId: "paa-evidence",
      rawResponseId: "paa-response",
      observedAt: "2026-12-19T00:00:00.000Z",
      locale: "en:2840",
      device: "desktop",
      query: "emergency plumber austin",
      surface: "people_also_ask" as const,
      question: "How quickly can an emergency plumber arrive?",
      url: "https://example.com/faq",
    };
    const overview = {
      evidenceId: "overview-evidence",
      rawResponseId: "overview-response",
      observedAt: "2026-12-18T00:00:00.000Z",
      locale: "en:2840",
      device: "desktop",
      query: "emergency plumber austin",
      surface: "google_ai_overview" as const,
      searchedKeyword: "emergency plumber",
      answer: "Availability depends on location and time.",
      citations: ["https://example.com/emergency", "https://source.example/article"],
    };
    const signals = promptSignals({
      demandTrends: {
        rising: [], flat: [], falling: [], measured: 1, withoutHistory: 0,
        omitted: 0, evidenceRowsOmitted: 0, notes: [], observations: [observation],
      },
      searchObservations: {
        items: [paa, overview],
        coverage: {
          rows: 2, excludedRows: 0, invalidItems: 0,
          omitted: { people_also_ask: 0, google_ai_overview: 0 },
          unavailable: false,
        },
      },
    });
    const prompt = promptFor(signals);

    expect(prompt.split(/\r?\n/)).toContain(JSON.stringify(observation));
    expect(prompt.split(/\r?\n/)).toContain(JSON.stringify(paa));
    expect(prompt.split(/\r?\n/)).toContain(JSON.stringify(overview));
    expect(prompt).toContain("https://example.com/faq");
    expect(prompt).toContain("https://example.com/emergency");
    expect(prompt).toContain("https://source.example/article");
  });

  it("does not clip long business facts or first-party passages", () => {
    const factValue = `Verified detail ${"owner-confirmed term ".repeat(100)}last fact marker.`;
    const passageText = `"I can recommend this service because ${"the team explained every step ".repeat(100)}we knew what to expect."`;
    const longBrief: SiteBrief = {
      ...brief,
      facts: [{ ...brief.facts[0], value: factValue }],
    };
    const prompt = buildResearchPlanPrompt({
      brief: longBrief,
      context: { location: "Austin", audienceCountries: ["US"], audienceLanguages: ["en"] },
      policy: { cadence: "weekly", goals: [], exclusions: [], recencyDays: 90, monthlyBudget: 9 },
      signals: promptSignals({
        firstPartyVoice: {
          passages: [{ text: passageText, url: "https://example.com/reviews" }],
          pagesScanned: 1, pagesOmitted: 0, passagesOmitted: 0, notes: [],
        },
      }),
    }).user;

    expect(prompt).toContain(factValue);
    expect(prompt).toContain(`- "${passageText}" — https://example.com/reviews`);
  });

  it("reports every omitted planner input under its matching truncation key", () => {
    const truncations = planSignalTruncations(promptSignals({
      topQueries: [{ query: "kept", clicks: 1, impressions: 2, position: 1 }],
      topQueryCount: 4,
      topPages: [{ url: "/kept", clicks: 1, impressions: 2 }],
      topPageCount: 3,
      priorFindings: [{ type: "NOTE", theme: "kept", summary: "one", createdAt: "2026-12-01" }],
      priorFindingCount: 5,
      demandTrends: {
        rising: [], flat: [], falling: [], measured: 3, withoutHistory: 0,
        omitted: 2, evidenceRowsOmitted: 6, notes: [],
      },
      firstPartyVoice: {
        passages: [{ text: "kept", url: "https://example.com" }],
        pagesScanned: 2, pagesOmitted: 4, passagesOmitted: 3, notes: [],
      },
      searchObservations: {
        items: [],
        coverage: {
          rows: 4, excludedRows: 0, invalidItems: 0,
          omitted: { people_also_ask: 7, google_ai_overview: 8 },
          unavailable: false,
        },
      },
    }));

    expect(truncations).toEqual({
      plan_queries: 3,
      plan_pages: 2,
      plan_findings: 4,
      plan_keyword_rows: 6,
      plan_trends: 2,
      plan_voice_pages: 4,
      plan_voice_passages: 3,
      plan_people_also_ask: 7,
      plan_ai_overviews: 8,
    });
  });
});
