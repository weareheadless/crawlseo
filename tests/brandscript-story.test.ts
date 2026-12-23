import { describe, expect, it, vi } from "vitest";

import {
  brandscriptStoryFromSplit,
  buildStorySlice,
  formatStorySlice,
  matchCardStory,
  readBrandscriptStory,
  scoreSb7Checklist,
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
      searchStages: ["handmade ceramic lamps", "lampes artisanales"],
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

  it("matches a segment by normalized query and carries direct CTA, trusted proof pool and prohibited claims", () => {
    const story = brandscriptStoryFromSplit({
      trustedFields: { brandscript: ownerFact(brandscriptValue()), ...trustedFields },
      unconfirmedFields: {},
    });
    const slice = buildStorySlice({
      story,
      trustedFields,
      queries: ["Lampes Artisanales"],
    });
    expect(slice.status).toBe("trusted");
    expect(slice.matchedBy).toBe("query");
    expect(slice.segmentKey).toBe("design-led-homeowners");
    expect(slice.segment?.directCta).toBe("Book a studio call");
    expect(slice.cta).toEqual({ kind: "direct", text: "Book a studio call" });
    expect(slice.proofPool).toEqual([
      "Studio visits by appointment",
      "Every shade is hand-sewn in the studio.",
      "Every shade is hand-sewn in the studio [ownerStatements:0]",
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

  it("keeps an answer-first page light: guide proof + transitional CTA, no direct CTA or stakes", () => {
    const story = brandscriptStoryFromSplit({
      trustedFields: { brandscript: ownerFact(brandscriptValue()), ...trustedFields },
      unconfirmedFields: {},
    });
    const slice = buildStorySlice({
      story,
      trustedFields,
      queries: ["lamps artisanales"],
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
    const slice = buildStorySlice({ story, trustedFields, queries: ["handmade ceramic lamps"] });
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

describe("opportunity cards get an informational story label", () => {
  const story = brandscriptStoryFromSplit({
    trustedFields: { brandscript: ownerFact(brandscriptValue()) },
    unconfirmedFields: {},
  });

  it("matches a card query to a segment search stage and a money page to direct-CTA", () => {
    const byQuery = matchCardStory({
      story,
      queries: ["Lampes artisanales"],
      pageUrl: "https://example.test/post/guide",
      contentPages: new Set(["/post/guide"]),
    });
    expect(byQuery).toMatchObject({
      segmentKey: "design-led-homeowners",
      stage: "guide-plan",
      source: "search-stage-query",
      label: "design-led-homeowners · guide-plan",
      informationalOnly: true,
    });

    const money = matchCardStory({
      story,
      queries: [],
      pageUrl: "https://example.test/contact",
      moneyPages: new Set(["/contact"]),
    });
    expect(money).toMatchObject({
      segmentKey: "design-led-homeowners",
      stage: "direct-CTA",
      source: "single-segment",
      label: "design-led-homeowners · direct-CTA",
      informationalOnly: true,
    });

    const content = matchCardStory({
      story,
      queries: ["unmatched query"],
      pageUrl: "https://example.test/post/guide",
      contentPages: new Set(["/post/guide"]),
    });
    expect(content).toMatchObject({
      segmentKey: null,
      stage: "problem-aware",
      source: "content-page",
      label: "problem-aware",
    });
  });

  it("matches a whole phrase inside a longer query stage without adding morphology rules", () => {
    const question = brandscriptStoryFromSplit({
      trustedFields: {
        brandscript: ownerFact({
          ...brandscriptValue(),
          segments: [
            {
              ...brandscriptValue().segments[0]!,
              key: "kit-buyers",
              searchStages: ["kit lampe à poser"],
            },
          ],
        }),
      },
      unconfirmedFields: {},
    });
    expect(
      matchCardStory({
        story: question,
        queries: ["kit lampe"],
        pageUrl: "https://example.test/kit",
      }),
    ).toMatchObject({ segmentKey: "kit-buyers", stage: "guide-plan" });
  });

  it("leaves a card with no match valid with a null label", () => {
    expect(
      matchCardStory({
        story,
        queries: ["something else"],
        pageUrl: "https://example.test/unknown",
        moneyPages: new Set(),
        contentPages: new Set(),
      }),
    ).toBeNull();
    expect(
      matchCardStory({
        story: { status: "none", source: "none", label: "no brandscript", value: null, provenanceNote: null },
        queries: ["handmade ceramic lamps"],
        pageUrl: "https://example.test/",
      }),
    ).toBeNull();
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
