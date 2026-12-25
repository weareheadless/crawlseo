import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatJson: vi.fn(),
  writeBusinessKnowledge: vi.fn(),
}));

vi.mock("@/lib/ai/chat", () => ({ chatJson: mocks.chatJson }));
vi.mock("@/lib/projects/business-knowledge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects/business-knowledge")>();
  return { ...actual, writeBusinessKnowledge: mocks.writeBusinessKnowledge };
});

import {
  draftBrandscriptForSite,
  loadBrandscriptDraftInputs,
  type BrandscriptDraftDb,
} from "@/lib/brandscript/draft";
import { businessKnowledgeFieldsSchema } from "@/lib/projects/business-knowledge";

const provenance = (kind: "owner_input" | "ai_observation", status: "owner_confirmed" | "assumed") => ({
  kind,
  sourceId: kind === "owner_input" ? "owner-profile" : "crawler-extractor",
  originSystem: kind === "owner_input" ? "weareheadless" : "crawlseo",
  originRecordId: "record-1",
  originRevision: null,
  actor: kind === "owner_input" ? { type: "owner", id: "owner-1" } : { type: "model", id: "extractor" },
  status,
  recordedAt: "2026-12-22T10:00:00.000Z",
  observedAt: "2026-12-22T10:00:00.000Z",
  evidenceUri: null,
});

const ownerFact = (value: unknown, publicationUse = "approved") => ({
  value,
  provenance: provenance("owner_input", "owner_confirmed"),
  publicationUse,
});
const aiFact = (value: unknown, publicationUse = "internal_only") => ({
  value,
  provenance: provenance("ai_observation", "assumed"),
  publicationUse,
});

const segment = (overrides: Record<string, unknown> = {}) => ({
  key: "design-led-homeowners",
  name: "Design-led homeowners",
  desire: "A lamp that feels made for the room",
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
});

const modelBrandscript = (overrides: Record<string, unknown> = {}) => ({
  oneLiner: "Handmade stoneware lamps for calm rooms.",
  segments: [segment(overrides)],
});
const draftBrandscript = modelBrandscript;

const taxonomy = {
  version: 1,
  proposedBy: "ai",
  model: "fixture",
  generatedAt: "2026-12-22T10:00:00.000Z",
  topics: [
    {
      slug: "handmade-lamps",
      name: "Handmade lamps",
      kind: "market",
      intent: "commercial",
      relevance: "high",
      coverageKind: "product",
      offerKey: "lamps",
      market: { scope: "national", places: ["France"], localIntent: [] },
      need: { terms: ["handmade ceramic lamps"] },
      rationale: "People buy the lamps.",
      requireAny: ["handmade ceramic lamps"],
      terms: ["handmade ceramic lamps"],
      pageTerms: ["handmade ceramic lamps"],
      actionHint: "Show the lamps.",
      preferredPages: ["/lampes"],
    },
    {
      slug: "care-guide",
      name: "Care guide",
      kind: "market",
      intent: "informational",
      relevance: "low",
      coverageKind: "content",
      offerKey: "care",
      market: { scope: "national", places: ["France"], localIntent: [] },
      need: { terms: ["lamp care"] },
      rationale: "How-to content.",
      requireAny: ["lamp care"],
      terms: ["lamp care"],
      pageTerms: ["lamp care"],
      actionHint: "Answer the question.",
      preferredPages: ["/post/care"],
    },
  ],
  pageTypeRules: [],
  excludePaths: [],
  newsQueries: [],
  summary: null,
};

const jobMap = {
  version: 1,
  proposedBy: "ai",
  model: "fixture",
  generatedAt: "2026-12-22T10:00:00.000Z",
  jobs: [],
  verdicts: [],
  summary: null,
  pageTypeRules: [
    { type: "category", pattern: "/lampes" },
    { type: "blog", pattern: "/post" },
  ],
  excludePaths: [],
  pageJobs: [],
  newsQueries: [],
  counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
};

type FakeOptions = {
  fields?: Record<string, unknown>;
  acceptedRevision?: number | null;
  revisions?: Array<{ revision: number; fields: Record<string, unknown> }>;
  audience?: string | null;
  withTaxonomy?: boolean;
  crawlPages?: Array<{ url: string; title: string | null; h1s: string[] | null; description: string | null }>;
  keywordRows?: Array<{ page: string; query: string; clicks: number }>;
  documentExists?: boolean;
};

function fakeDb(options: FakeOptions = {}) {
  const fields = options.fields ?? {
    businessName: ownerFact("Atelier Harmonie"),
    services: ownerFact(["Handmade stoneware lamps", "Small-batch glazes"]),
    differentiators: aiFact(["Small-batch glazes", "Studio visits"]),
    conversionGoals: ownerFact(["Book a studio call", "Request a quote"]),
    ownerStatements: ownerFact(["Every shade is hand-sewn in the studio."]),
    verifiedTrustEvidence: ownerFact(["Studio visits by appointment"]),
  };
  const revisions = options.revisions ?? [{ revision: 1, fields }];
  const revision = revisions[revisions.length - 1]!.revision;
  const document = options.documentExists === false
    ? null
    : {
        id: "doc-1",
        logicalId: "business-project-1",
        revision,
        acceptedRevision: options.acceptedRevision ?? null,
        revisions,
      };
  const constraints = options.withTaxonomy === false ? {} : { topicTaxonomy: taxonomy, jobMap };
  const db = {
    site: {
      findUnique: vi.fn(async () => ({ id: "site-1", domain: "studio.example", projectId: "project-1" })),
    },
    project: {
      findUnique: vi.fn(async () => ({ workspaceId: "workspace-1" })),
    },
    siteProfile: {
      findUnique: vi.fn(async (args: { select?: Record<string, boolean> }) => {
        if (args?.select && "constraints" in args.select && !("audience" in args.select)) {
          return { constraints };
        }
        return {
          language: "en",
          audience: options.audience === undefined ? "Design-led homeowners" : options.audience,
          constraints,
        };
      }),
    },
    businessKnowledgeDocument: {
      findUnique: vi.fn(async () => document),
    },
    crawl: {
      findFirst: vi.fn(async () => ({ id: "crawl-1", finishedAt: new Date("2026-12-21T00:00:00.000Z") })),
    },
    auditPage: {
      findMany: vi.fn(async () =>
        options.crawlPages ?? [
          {
            url: "https://studio.example/lampes",
            title: "Handmade lamps",
            h1s: ["Lamps made by hand"],
            description: "Stoneware lamps made in the studio.",
          },
          {
            url: "https://studio.example/post/care",
            title: "Care guide",
            h1s: ["How to care for a lamp"],
            description: "Care advice.",
          },
        ]
      ),
    },
    keyword: {
      groupBy: vi.fn(async () =>
        (options.keywordRows ?? [
          { page: "https://studio.example/lampes", query: "handmade ceramic lamps", clicks: 7 },
          { page: "https://studio.example/post/care", query: "lamp care", clicks: 3 },
        ]).map((row) => ({ page: row.page, query: row.query, _sum: { clicks: row.clicks } }))
      ),
    },
  };
  return db as unknown as BrandscriptDraftDb;
}

const chain = [{ apiKey: "test", baseUrl: "http://model.test", model: "deepseek-v4.1-flash", provider: "OPENCODE" }];

beforeEach(() => {
  mocks.chatJson.mockReset();
  mocks.writeBusinessKnowledge.mockReset();
  mocks.writeBusinessKnowledge.mockImplementation(async (input: { expectedRevision: number }) => ({
    revision: input.expectedRevision + 1,
    documentId: "business-project-1",
  }));
});

describe("brandscript drafter citations", () => {
  it("keeps proof lines with a trusted fact citation and drops uncited, out-of-range and unconfirmed citations", async () => {
    mocks.chatJson.mockResolvedValue(
      draftBrandscript({
        proof: [
          "Lamps are made by hand [services:0]",
          "Every shade is hand-sewn [ownerStatements:0]",
          "Trusted by thousands [services:9]",
          "Small-batch glazes [differentiators:0]",
          "An uncited claim",
          "Visits by appointment [verifiedTrustEvidence:0]",
        ],
      })
    );
    const db = fakeDb();
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", dryRun: true, chain });

    expect(result.status).toBe("dry_run");
    expect(result.brandscript?.segments[0]?.proof).toEqual([
      "Lamps are made by hand [services:0]",
      "Every shade is hand-sewn [ownerStatements:0]",
      "Visits by appointment [verifiedTrustEvidence:0]",
    ]);
    expect(result.droppedProofLines).toEqual([
      expect.objectContaining({ line: "Trusted by thousands [services:9]", reason: expect.stringContaining("out of range") }),
      expect.objectContaining({ line: "Small-batch glazes [differentiators:0]", reason: expect.stringContaining("not a trusted") }),
      expect.objectContaining({ line: "An uncited claim", reason: expect.stringContaining("missing trusted-fact citation") }),
    ]);
  });

  it("keeps an empty proof array empty when no proof line is supported", async () => {
    mocks.chatJson.mockResolvedValue(
      draftBrandscript({ proof: ["Invented proof [differentiators:0]", "Another invented claim"] })
    );
    const db = fakeDb();
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", dryRun: true, chain });
    expect(result.status).toBe("dry_run");
    expect(result.brandscript?.segments[0]?.proof).toEqual([]);
    expect(result.droppedProofLines).toHaveLength(2);
  });
});

describe("brandscript drafter direct CTA", () => {
  it("snaps a case-insensitive directCta to the exact conversionGoal when the site has goals", async () => {
    mocks.chatJson.mockResolvedValue(draftBrandscript({ directCta: "book a studio call" }));
    const db = fakeDb();
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", chain });

    expect(result.status).toBe("drafted");
    expect(result.brandscript?.segments[0]?.directCta).toBe("Book a studio call");
    expect(result.directCtaOwnerDeclared).toBe(true);
    expect(result.provenanceNote).toBeNull();
    expect(mocks.writeBusinessKnowledge).toHaveBeenCalledTimes(1);
  });

  it("rejects a directCta that does not match any conversionGoal when the site has goals", async () => {
    mocks.chatJson.mockResolvedValue(draftBrandscript({ directCta: "Call us today" }));
    const db = fakeDb();
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", chain });

    expect(result.status).toBe("invalid");
    expect(result.issues.join(" ")).toMatch(/does not match a conversionGoal/);
    expect(result.written).toBe(false);
    expect(mocks.writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("keeps the model CTA and marks it not owner-declared when the site has no conversionGoals", async () => {
    mocks.chatJson.mockResolvedValue(draftBrandscript({ directCta: "Visit the workshop" }));
    const db = fakeDb({
      fields: {
        services: ownerFact(["Handmade stoneware lamps"]),
        ownerStatements: ownerFact(["Every shade is hand-sewn in the studio."]),
      },
    });
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", chain });

    expect(result.status).toBe("drafted");
    expect(result.brandscript?.segments[0]?.directCta).toBe("Visit the workshop");
    expect(result.directCtaOwnerDeclared).toBe(false);
    expect(result.provenanceNote).toMatch(/not owner-declared/);
    const written = mocks.writeBusinessKnowledge.mock.calls[0]![0] as {
      changes: { brandscript: { provenance: { quote?: string } } };
    };
    expect(written.changes.brandscript.provenance.quote).toMatch(/not owner-declared/);
  });

  it("matches an unconfirmed conversionGoals value but records that it is not owner-declared", async () => {
    mocks.chatJson.mockResolvedValue(draftBrandscript({ directCta: "Book a call" }));
    const db = fakeDb({
      fields: {
        services: ownerFact(["Handmade stoneware lamps"]),
        conversionGoals: aiFact(["Book a call"]),
      },
    });
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", chain });
    expect(result.status).toBe("drafted");
    expect(result.brandscript?.segments[0]?.directCta).toBe("Book a call");
    expect(result.directCtaOwnerDeclared).toBe(false);
    expect(result.provenanceNote).toMatch(/unconfirmed conversionGoals/);
  });
});

describe("brandscript drafter ownership and writes", () => {
  it("never overwrites an owner brandscript, even with force", async () => {
    const db = fakeDb({
      fields: {
        services: ownerFact(["Handmade stoneware lamps"]),
        brandscript: ownerFact(modelBrandscript()),
      },
    });
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", force: true, chain });
    expect(result.status).toBe("skipped");
    expect(result.reason).toMatch(/never overwritten/);
    expect(result.written).toBe(false);
    expect(mocks.chatJson).not.toHaveBeenCalled();
    expect(mocks.writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("never overwrites a brandscript in the accepted revision", async () => {
    const accepted = {
      brandscript: aiFact(modelBrandscript()),
    };
    const latest = {
      services: aiFact(["A later unconfirmed value"]),
    };
    const db = fakeDb({
      acceptedRevision: 1,
      revisions: [
        { revision: 2, fields: latest },
        { revision: 1, fields: accepted },
      ],
    });
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", force: true, chain });
    expect(result.status).toBe("skipped");
    expect(result.reason).toMatch(/never overwritten/);
    expect(mocks.chatJson).not.toHaveBeenCalled();
  });

  it("skips an existing AI draft unless force is explicit, then replaces it", async () => {
    const db = fakeDb({
      fields: {
        services: ownerFact(["Handmade stoneware lamps"]),
        brandscript: aiFact(modelBrandscript()),
      },
    });
    const skipped = await draftBrandscriptForSite({ db, siteId: "site-1", chain });
    expect(skipped.status).toBe("skipped");
    expect(skipped.reason).toMatch(/force/);
    expect(mocks.chatJson).not.toHaveBeenCalled();

    mocks.chatJson.mockResolvedValue(draftBrandscript());
    const replaced = await draftBrandscriptForSite({ db, siteId: "site-1", force: true, chain });
    expect(replaced.status).toBe("drafted");
    expect(replaced.written).toBe(true);
    expect(mocks.writeBusinessKnowledge).toHaveBeenCalledTimes(1);
  });

  it("writes an ai_observation / assumed / internal_only fact through writeBusinessKnowledge", async () => {
    mocks.chatJson.mockImplementation(async (input: { onUsage?: (usage: unknown) => void }) => {
      input.onUsage?.({
        model: "deepseek-v4.1-flash",
        provider: "OPENCODE",
        promptTokens: 120,
        completionTokens: 40,
        costMicros: 456,
      });
      return draftBrandscript();
    });
    const db = fakeDb();
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", chain });

    expect(result.status).toBe("drafted");
    expect(result.model).toBe("deepseek-v4.1-flash");
    expect(result.provider).toBe("OPENCODE");
    expect(result.usage).toEqual({ promptTokens: 120, completionTokens: 40, costMicros: 456 });
    const written = mocks.writeBusinessKnowledge.mock.calls[0]![0] as {
      changes: { brandscript: Record<string, unknown> };
      principal?: unknown;
    };
    expect(written.changes.brandscript).toMatchObject({
      provenance: { kind: "ai_observation", status: "assumed" },
      publicationUse: "internal_only",
    });
    expect(businessKnowledgeFieldsSchema.safeParse(written.changes).success).toBe(true);
  });

  it("drops searchStages from the drafted brandscript even when the model emits them", async () => {
    mocks.chatJson.mockResolvedValue(
      draftBrandscript({ searchStages: ["handmade ceramic lamps"] })
    );
    const db = fakeDb();
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", dryRun: true, chain });
    expect(result.status).toBe("dry_run");
    expect(result.brandscript?.segments[0]).not.toHaveProperty("searchStages");
  });

  it("does not write in a dry run", async () => {
    mocks.chatJson.mockResolvedValue(draftBrandscript());
    const db = fakeDb();
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", dryRun: true, chain });
    expect(result.status).toBe("dry_run");
    expect(result.written).toBe(false);
    expect(result.brandscript).toEqual(modelBrandscript());
    expect(mocks.writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("rejects a model answer that fails the strict schema before writing", async () => {
    mocks.chatJson.mockResolvedValue(
      draftBrandscript({ plan: ["Only one step", "Only two steps"] })
    );
    const db = fakeDb();
    const result = await draftBrandscriptForSite({ db, siteId: "site-1", chain });
    expect(result.status).toBe("invalid");
    expect(result.written).toBe(false);
    expect(mocks.writeBusinessKnowledge).not.toHaveBeenCalled();
  });

  it("accepts four segments and rejects five in the model answer", async () => {
    const db = fakeDb();
    const four = {
      oneLiner: "Handmade stoneware lamps for calm rooms.",
      segments: ["s1", "s2", "s3", "s4"].map((key) => segment({ key, name: `Segment ${key}` })),
    };
    mocks.chatJson.mockResolvedValueOnce(four);
    const accepted = await draftBrandscriptForSite({ db, siteId: "site-1", dryRun: true, chain });
    expect(accepted.status).toBe("dry_run");
    expect(accepted.brandscript?.segments.map((entry) => entry.key)).toEqual(["s1", "s2", "s3", "s4"]);
    const call = mocks.chatJson.mock.calls[0]![0] as { system: string };
    expect(call.system).toContain("Return 1 to 4 segments");

    mocks.chatJson.mockResolvedValueOnce({
      ...four,
      segments: [...four.segments, segment({ key: "s5", name: "Segment s5" })],
    });
    const rejected = await draftBrandscriptForSite({ db, siteId: "site-1", dryRun: true, chain });
    expect(rejected.status).toBe("invalid");
    expect(rejected.issues.join(" ")).toContain("segments must contain 1 to 4 entries (got 5)");
    expect(rejected.written).toBe(false);
  });
});

describe("brandscript drafter evidence inputs", () => {
  it("sends trusted facts, labelled unconfirmed facts, audience, money pages and converting GSC queries to one model call", async () => {
    mocks.chatJson.mockResolvedValue(draftBrandscript());
    const db = fakeDb();
    const { inputs, truncations } = await loadBrandscriptDraftInputs(db, "site-1");
    expect(truncations).toEqual([]);
    expect(inputs.businessName).toBe("Atelier Harmonie");
    expect(inputs.audience).toBe("Design-led homeowners");
    expect(inputs.ownerStatements).toEqual(["Every shade is hand-sewn in the studio."]);
    expect(inputs.verifiedTrustEvidence).toEqual(["Studio visits by appointment"]);
    expect(inputs.conversionGoalsSource).toBe("trusted");
    expect(inputs.moneyPages).toEqual([
      {
        url: "https://studio.example/lampes",
        path: "/lampes",
        title: "Handmade lamps",
        h1: "Lamps made by hand",
        meta: "Stoneware lamps made in the studio.",
        primaryCta: null,
        queries: [{ query: "handmade ceramic lamps", clicks: 7 }],
      },
    ]);

    await draftBrandscriptForSite({ db, siteId: "site-1", dryRun: true, chain });
    expect(mocks.chatJson).toHaveBeenCalledTimes(1);
    const call = mocks.chatJson.mock.calls[0]![0] as { user: string; chain: unknown[] };
    expect(call.chain).toBe(chain);
    const payload = JSON.parse(call.user) as {
      trustedFacts: Array<{ field: string }>;
      unconfirmedFacts: { label: string; fields: Array<{ field: string }> };
      moneyPages: Array<{ path: string; title: string; h1: string; meta: string; gscQueriesBringingClicks: Array<{ query: string; clicks: number }> }>;
      site: { audienceFreeText: string };
    };
    expect(payload.site.audienceFreeText).toBe("Design-led homeowners");
    expect(payload.trustedFacts.map((fact) => fact.field)).toContain("ownerStatements");
    expect(payload.trustedFacts.map((fact) => fact.field)).toContain("verifiedTrustEvidence");
    expect(payload.unconfirmedFacts.label).toMatch(/UNCONFIRMED/);
    expect(payload.unconfirmedFacts.fields.map((fact) => fact.field)).toContain("differentiators");
    expect(payload.moneyPages).toHaveLength(1);
    expect(payload.moneyPages[0]).toMatchObject({
      path: "/lampes",
      title: "Handmade lamps",
      h1: "Lamps made by hand",
      meta: "Stoneware lamps made in the studio.",
      gscQueriesBringingClicks: [{ query: "handmade ceramic lamps", clicks: 7 }],
    });
  });
});
