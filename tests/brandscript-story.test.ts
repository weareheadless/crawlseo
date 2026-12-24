import { describe, expect, it, vi } from "vitest";

import {
  brandscriptStoryFromSplit,
  buildStorySlice,
  formatStorySlice,
  matchCardStory,
  readBrandscriptStory,
  scoreSb7Checklist,
  trustedStorySegments,
  type BrandscriptValueShape,
} from "@/lib/brandscript/story";

const ownerProvenance = {
  kind: "owner_input",
  sourceId: "owner-profile",
  originSystem: "weareheadless",
  originRecordId: "record-1",
  originRevision: null,
  actor: { type: "owner", id: "owner-1" },
  status: "owner_confirmed",
  recordedAt: "2026-12-22T10:00:00.000Z",
  observedAt: "2026-12-22T10:00:00.000Z",
  evidenceUri: null,
};

const aiProvenance = {
  ...ownerProvenance,
  kind: "ai_observation",
  originSystem: "crawlseo",
  actor: { type: "model", id: "brandscript-drafter" },
  status: "assumed",
};

const brandscriptValue = (overrides: Record<string, unknown> = {}): BrandscriptValueShape => ({
  oneLiner: "Handmade lamps for rooms that should feel like yours.",
  segments: [
    {
      key: "design-led-homeowners",
      name: "Design-led homeowners",
      desire: "A lamp made for the room",
      problem: {
        external: "Rooms look flat",
        internal: "I worry it will look generic",
        philosophical: "A home should feel personal",
      },
      villain: "Mass-produced lighting",
      empathy: "We understand a room should feel like yours.",
      proof: ["Every shade is hand-sewn in the studio [ownerStatements:0]"],
      plan: ["Tell us the room", "Choose the clay and shade", "Receive the lamp made for you"],
      directCta: "Book a studio call",
      transitionalCta: "Read the care guide",
      stakes: "A forgettable room",
      success: "A room that feels finished and personal",
      ...overrides,
    },
  ],
});

function ownerFact(value: unknown, publicationUse = "approved") {
  return { value, provenance: ownerProvenance, publicationUse };
}

function aiFact(value: unknown) {
  return { value, provenance: aiProvenance, publicationUse: "internal_only" };
}

function documentWith(fields: Record<string, unknown>, acceptedRevision: number | null = null) {
  return {
    id: "doc-1",
    logicalId: "business-project-1",
    revision: 1,
    acceptedRevision,
    revisions: [{ revision: 1, fields }],
  };
}

describe("reading a brandscript with its trust state", () => {
  it("treats an owner-accepted brandscript as trusted and an AI draft as draft story, unconfirmed", async () => {
    const trusted = await readBrandscriptStory(
      {
        businessKnowledgeDocument: {
          findUnique: vi.fn(async () => documentWith({ brandscript: ownerFact(brandscriptValue()) }, 1)),
        },
      } as never,
      "project-1",
    );
    expect(trusted.status).toBe("trusted");
    expect(trusted.source).toBe("owner_accepted");
    expect(trusted.label).toBe("owner-accepted brandscript (trusted)");
    expect(trusted.value?.segments[0]?.key).toBe("design-led-homeowners");

    const draft = await readBrandscriptStory(
      {
        businessKnowledgeDocument: {
          findUnique: vi.fn(async () => documentWith({ brandscript: aiFact(brandscriptValue()) }, null)),
        },
      } as never,
      "project-1",
    );
    expect(draft.status).toBe("unconfirmed");
    expect(draft.source).toBe("ai_draft");
    expect(draft.label).toBe("draft story, unconfirmed");
  });

  it("passes the trusted segments' desire and external problem to the job-map call", () => {
    const story = brandscriptStoryFromSplit({
      trustedFields: { brandscript: ownerFact(brandscriptValue()) },
      unconfirmedFields: {},
    });
    expect(trustedStorySegments(story)).toEqual([
      {
        key: "design-led-homeowners",
        name: "Design-led homeowners",
        desire: "A lamp made for the room",
        externalProblem: "Rooms look flat",
      },
    ]);
    expect(trustedStorySegments({ ...story, status: "unconfirmed" })).toBeNull();
  });

  it("prefers the trusted brandscript over a later unconfirmed working value", () => {
    const story = brandscriptStoryFromSplit({
      trustedFields: { brandscript: ownerFact(brandscriptValue({ key: "trusted-segment" })) },
      unconfirmedFields: { brandscript: aiFact(brandscriptValue({ key: "draft-segment" })) },
    });
    expect(story.status).toBe("trusted");
    expect(story.value?.segments[0]?.key).toBe("trusted-segment");
  });

  it("returns none when no brandscript exists or it is prohibited", async () => {
    const story = await readBrandscriptStory(
      {
        businessKnowledgeDocument: {
          findUnique: vi.fn(async () =>
            documentWith({ brandscript: ownerFact(brandscriptValue(), "prohibited") }, 1)),
        },
      } as never,
      "project-1",
    );
    expect(story.status).toBe("none");
    expect(story.label).toBe("no brandscript");
  });
});

describe("story slice and trusted proof", () => {
  const trustedFields = {
    ownerStatements: ownerFact(["Every shade is hand-sewn in the studio."]),
    verifiedTrustEvidence: ownerFact(["Studio visits by appointment"]),
    prohibitedClaims: { value: ["Never promise a guaranteed return"], provenance: ownerProvenance, publicationUse: "prohibited" },
  };

  it("gives a page no segment when the map does not place it, and keeps trusted proof and prohibited claims", () => {
    const story = brandscriptStoryFromSplit({
      trustedFields: { brandscript: ownerFact(brandscriptValue()), ...trustedFields },
      unconfirmedFields: {},
    });
    const slice = buildStorySlice({
      story,
      trustedFields,
    });
    expect(slice.status).toBe("trusted");
    expect(slice.matchedBy).toBe("none");
    expect(slice.segmentKey).toBeNull();
    expect(slice.segment).toBeNull();
    expect(slice.cta).toBeNull();
    expect(slice.proofPool).toEqual([
      "Studio visits by appointment",
      "Every shade is hand-sewn in the studio.",
    ]);
    expect(slice.prohibitedClaims).toEqual(["Never promise a guaranteed return"]);
    expect(slice.checklist.map((row) => row.element)).toEqual([
      "hero_clear",
      "internal_problem_named",
      "empathy_and_proof",
      "three_step_plan",
      "one_direct_cta",
      "stakes",
      "success",
    ]);
  });

  it("carries a provided segment slice with its direct CTA", () => {
    const story = brandscriptStoryFromSplit({
      trustedFields: { brandscript: ownerFact(brandscriptValue()), ...trustedFields },
      unconfirmedFields: {},
    });
    const slice = buildStorySlice({
      story,
      trustedFields,
      segmentKey: "design-led-homeowners",
    });
    expect(slice.matchedBy).toBe("provided");
    expect(slice.segmentKey).toBe("design-led-homeowners");
    expect(slice.segment?.directCta).toBe("Book a studio call");
    expect(slice.cta).toEqual({ kind: "direct", text: "Book a studio call" });
  });

  it("keeps an answer-first page light: guide proof + transitional CTA, no direct CTA or stakes", () => {
    const story = brandscriptStoryFromSplit({
      trustedFields: { brandscript: ownerFact(brandscriptValue()), ...trustedFields },
      unconfirmedFields: {},
    });
    const slice = buildStorySlice({
      story,
      trustedFields,
      segmentKey: "design-led-homeowners",
      answerFirst: true,
    });
    expect(slice.answerFirst).toBe(true);
    expect(slice.cta).toEqual({ kind: "transitional", text: "Read the care guide" });
    expect(slice.segment).toEqual({
      key: "design-led-homeowners",
      name: "Design-led homeowners",
      proof: ["Every shade is hand-sewn in the studio [ownerStatements:0]"],
      transitionalCta: "Read the care guide",
    });
    const lines = formatStorySlice(slice).join("\n");
    expect(lines).toContain("answer-first");
    expect(lines).toContain("Transitional CTA: Read the care guide");
    expect(lines).not.toContain("Direct CTA:");
    expect(lines).not.toContain("Stakes:");
  });

  it("never puts an unconfirmed draft's proof lines in the trusted proof pool", () => {
    const story = brandscriptStoryFromSplit({
      trustedFields,
      unconfirmedFields: { brandscript: aiFact(brandscriptValue()) },
    });
    const slice = buildStorySlice({ story, trustedFields, segmentKey: "design-led-homeowners" });
    expect(slice.status).toBe("unconfirmed");
    expect(slice.label).toBe("draft story, unconfirmed");
    expect(slice.segment?.proof).toEqual([]);
    expect(slice.proofPool).toEqual([
      "Studio visits by appointment",
      "Every shade is hand-sewn in the studio.",
    ]);
    expect(formatStorySlice(slice).join("\n")).toContain("Draft story, unconfirmed");
  });
});

describe("story map labels and old stored stories", () => {
  const story = brandscriptStoryFromSplit({
    trustedFields: { brandscript: ownerFact(brandscriptValue()) },
    unconfirmedFields: {},
  });
  const jobMap = {
    version: 1,
    proposedBy: "ai",
    model: "test-model",
    generatedAt: "2026-12-22T10:00:00.000Z",
    jobs: [
      {
        slug: "compare-lamps",
        statement: "I want to compare handmade lamps",
        who: "buyer",
        stage: "compare",
        language: "en",
        market: { scope: "international", places: [] },
        businessFit: "serves",
        topic: {
          name: "Handmade lamps",
          kind: "market",
          intent: "commercial",
          relevance: "high",
          coverageKind: "product",
          offerKey: "Lamps",
          needTerms: ["handmade lamps"],
          localIntent: [],
          actionHint: "",
        },
        queries: [],
        page: null,
        segments: ["design-led-homeowners"],
        reason: "",
      },
      {
        slug: "buy-lamps",
        statement: "I want to buy a handmade lamp",
        who: "buyer",
        stage: "buy",
        language: "en",
        market: { scope: "international", places: [] },
        businessFit: "serves",
        topic: {
          name: "Handmade lamps",
          kind: "market",
          intent: "commercial",
          relevance: "high",
          coverageKind: "product",
          offerKey: "Lamps",
          needTerms: ["handmade lamps"],
          localIntent: [],
          actionHint: "",
        },
        queries: [],
        page: "https://example.test/contact",
        segments: ["design-led-homeowners"],
        reason: "",
      },
      {
        slug: "guide-care",
        statement: "I want to learn how to care for a handmade lamp",
        who: "buyer",
        stage: "compare",
        language: "en",
        market: { scope: "international", places: [] },
        businessFit: "serves",
        topic: {
          name: "Handmade lamps",
          kind: "market",
          intent: "commercial",
          relevance: "high",
          coverageKind: "product",
          offerKey: "Lamps",
          needTerms: ["handmade lamps"],
          localIntent: [],
          actionHint: "",
        },
        queries: [],
        page: "https://example.test/post/care",
        segments: ["design-led-homeowners"],
        reason: "",
      },
    ],
    verdicts: [],
    summary: null,
    pageTypeRules: [],
    excludePaths: [],
    pageJobs: [],
    newsQueries: [],
    counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
  };

  it("labels a card from the job targeting its page, before falling back to the card's job", () => {
    expect(
      matchCardStory({
        story,
        jobMap: jobMap as never,
        pageUrl: "https://example.test/contact",
      })
    ).toMatchObject({
      segmentKey: "design-led-homeowners",
      segmentName: "Design-led homeowners",
      role: "offer",
      source: "page-map",
      label: "design-led-homeowners · offer",
      informationalOnly: true,
    });
    expect(
      matchCardStory({
        story,
        jobMap: jobMap as never,
        pageUrl: "https://example.test/post/care",
      })
    ).toMatchObject({
      segmentKey: "design-led-homeowners",
      role: "guide",
      source: "page-map",
    });
  });

  it("falls back to the card's job when there is no mapped page", () => {
    expect(
      matchCardStory({
        story,
        jobMap: jobMap as never,
        pageUrl: null,
        jobSlug: "buy-lamps",
      })
    ).toMatchObject({
      segmentKey: "design-led-homeowners",
      role: "offer",
      source: "job-map",
      label: "design-led-homeowners · offer",
    });
    expect(
      matchCardStory({
        story,
        jobMap: jobMap as never,
        pageUrl: "https://example.test/new-page",
        newPage: true,
        jobSlug: "compare-lamps",
      })
    ).toMatchObject({ segmentKey: "design-led-homeowners", role: "guide", source: "job-map" });
  });

  it("takes a job's highest-priority segment from the trusted story order, not from stored order", () => {
    const base = brandscriptValue();
    const twoSegmentStory = brandscriptStoryFromSplit({
      trustedFields: {
        brandscript: ownerFact({
          ...base,
          segments: [
            { ...base.segments[0], key: "first-segment", name: "First segment" },
            { ...base.segments[0], key: "second-segment", name: "Second segment" },
          ],
        }),
      },
      unconfirmedFields: {},
    });
    const reorderedMap = {
      ...jobMap,
      jobs: [
        {
          ...jobMap.jobs[0]!,
          segments: ["second-segment", "first-segment"],
        },
      ],
    };
    expect(
      matchCardStory({
        story: twoSegmentStory,
        jobMap: reorderedMap as never,
        jobSlug: "compare-lamps",
      })
    ).toMatchObject({
      segmentKey: "first-segment",
      segmentName: "First segment",
      role: "guide",
      source: "job-map",
    });
    const slice = buildStorySlice({
      story: twoSegmentStory,
      jobMap: reorderedMap as never,
      jobSlug: "compare-lamps",
    });
    expect(slice.segmentKey).toBe("first-segment");
    expect(slice.matchedBy).toBe("job-map");
  });

  it("leaves a card with no mapped page or job valid with a null label", () => {
    expect(
      matchCardStory({
        story,
        jobMap: jobMap as never,
        pageUrl: "https://example.test/unknown",
        jobSlug: null,
      })
    ).toBeNull();
    expect(
      matchCardStory({
        story: { status: "none", source: "none", label: "no brandscript", value: null, provenanceNote: null },
        jobMap: jobMap as never,
        pageUrl: "https://example.test/contact",
      })
    ).toBeNull();
    expect(
      matchCardStory({
        story: { ...story, status: "unconfirmed", source: "ai_draft" },
        jobMap: jobMap as never,
        pageUrl: "https://example.test/contact",
      })
    ).toBeNull();
  });

  it("reads an old stored story carrying searchStages without them", () => {
    const legacy = brandscriptValue();
    const raw = {
      ...legacy,
      segments: legacy.segments.map((segment) => ({ ...segment, searchStages: ["handmade ceramic lamps"] })),
    };
    const parsed = brandscriptStoryFromSplit({
      trustedFields: { brandscript: ownerFact(raw) },
      unconfirmedFields: {},
    });
    expect(parsed.status).toBe("trusted");
    expect(parsed.value?.segments[0]).not.toHaveProperty("searchStages");
  });

  it("scores the 7-row checklist by counting passed rows", () => {
    expect(scoreSb7Checklist({})).toEqual({
      score: 0,
      total: 7,
      missing: [
        "hero_clear",
        "internal_problem_named",
        "empathy_and_proof",
        "three_step_plan",
        "one_direct_cta",
        "stakes",
        "success",
      ],
    });
    expect(scoreSb7Checklist({ hero_clear: true, stakes: true })).toEqual({
      score: 2,
      total: 7,
      missing: ["internal_problem_named", "empathy_and_proof", "three_step_plan", "one_direct_cta", "success"],
    });
  });
});
