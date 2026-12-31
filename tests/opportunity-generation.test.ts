import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai-seo/writer", () => ({
  contentWriterConfig: () => ({ model: "test-model", apiKey: "test", baseUrl: "https://example.invalid" }),
}));
vi.mock("@/lib/ai/chat", () => ({
  chatJson: async () => {
    throw new Error("offline");
  },
}));

import {
  critiqueProposals,
  dedupeProposals,
  proposalScoreInputs,
  renderProposalBoard,
  storeProposals,
  validateProposal,
  type Proposal,
} from "@/lib/research/opportunity-generation";
import { proposalIdentity } from "@/lib/research/opportunity-drafting";
import type { TopicMap } from "@/lib/research/topic-map";

const domain = "atelier-harmonie.example";

function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    dedupKey: "",
    lane: "content_business",
    kind: "update",
    title: "Enrichir la page luminaires",
    summary: "The hub ranks but the subcategory pages are thin.",
    whyNow: null,
    evidenceRefs: ["ev-1", "ev-2"],
    target: { url: "/lampes", newAsset: false, section: "hub" },
    action: "Expand the hub with buying guidance.",
    expectedOutcome: "More impressions on the format queries.",
    effort: "medium",
    confidence: null,
    confidenceReason: null,
    expiresAt: null,
    topicSlug: "luminaires",
    sources: [],
    critique: null,
    ...overrides,
  };
}

const map = {
  domain,
  month: "2026-11",
  locale: { language: "en", country: null },
  business: { name: null, services: [], location: null, serviceArea: [], audience: null, differentiators: [] },
  clusters: [],
  ai: { available: false },
} as unknown as TopicMap;

function topicCluster(overrides: Record<string, unknown> = {}) {
  return {
    slug: "luminaires",
    name: "Luminaires",
    kind: "market",
    topicSummary: "",
    intent: "commercial",
    relevance: "high",
    rationale: "",
    actionHint: "",
    marketScope: { scope: "international", markets: [], source: "offer" },
    confidence: 0.7,
    metrics: {
      queries: 1,
      impressions: 1_000,
      clicks: 20,
      volume: 500,
      volumeSum: 500,
      difficulty: null,
      position: 8,
      aeoQuestions: 0,
      aeoCited: 0,
    },
    queries: [],
    excludedQueries: [],
    pages: [],
    coverage: "strong",
    visibility: "proven",
    coverageFacts: { page: true, ranks: true, converts: true },
    language: "en",
    contextOnly: { queries: 0, impressions: 0, volume: 0, examples: [] },
    reviewFlags: [],
    gaps: [],
    ...overrides,
  };
}

describe("proposal identity", () => {
  it("is the asset, so a re-worded proposal updates the same row", () => {
    const first = makeProposal({ title: "Enrichir le hub", action: "Add guidance." });
    const second = makeProposal({ title: "Réécrire le hub luminaires", action: "Rewrite with a buying guide." });
    expect(proposalIdentity(first)).toBe(proposalIdentity(second));
  });

  it("keeps one row for a new page even when the invented slug moves", () => {
    const first = makeProposal({ kind: "article", target: { url: "/blog/art-et-tapisserie", newAsset: true, section: null } });
    const second = makeProposal({ kind: "article", target: { url: "/post/art-tapisserie", newAsset: true, section: null } });
    expect(proposalIdentity(first)).toBe(proposalIdentity(second));
  });

  it("separates different assets, lanes and no-page topics", () => {
    expect(proposalIdentity(makeProposal())).not.toBe(
      proposalIdentity(makeProposal({ target: { url: "/lampes/abat-jours", newAsset: false, section: null } }))
    );
    expect(proposalIdentity(makeProposal())).not.toBe(
      proposalIdentity(makeProposal({ lane: "aeo_geo", kind: "aeo" }))
    );
    expect(proposalIdentity(makeProposal({ target: { url: null, newAsset: true, section: null } }))).toBe(
      proposalIdentity(makeProposal({ target: { url: null, newAsset: true, section: null } }))
    );
  });

  it("deduplicates on the identity", () => {
    const proposals = [makeProposal({ dedupKey: "a" }), makeProposal({ dedupKey: "a" }), makeProposal({ dedupKey: "b" })];
    expect(dedupeProposals(proposals)).toHaveLength(2);
  });
});

describe("proposal validation", () => {
  it("accepts an unrated proposal and rejects a claim without a reason", () => {
    const evidenceIds = new Set(["ev-1", "ev-2"]);
    expect(validateProposal(makeProposal(), { domain, evidenceIds })).toBeNull();
    expect(
      validateProposal(makeProposal({ confidence: "high", confidenceReason: null }), { domain, evidenceIds })
    ).toMatch(/confidence needs a reason/);
  });

  it("requires first-party evidence for a high claim", () => {
    const evidenceIds = new Set(["ev-1", "ev-2", "provider-1"]);
    const firstParty = new Set(["ev-1"]);
    expect(
      validateProposal(
        makeProposal({ confidence: "high", confidenceReason: "GSC rows" }),
        { domain, evidenceIds, firstPartyEvidenceIds: firstParty }
      )
    ).toBeNull();
    expect(
      validateProposal(
        makeProposal({
          confidence: "high",
          confidenceReason: "provider volume",
          evidenceRefs: ["provider-1"],
        }),
        { domain, evidenceIds, firstPartyEvidenceIds: firstParty }
      )
    ).toMatch(/first-party evidence/);
  });

  it("rejects missing evidence, off-site targets and invalid timely items", () => {
    const evidenceIds = new Set(["ev-1", "ev-2"]);
    expect(
      validateProposal(makeProposal({ evidenceRefs: ["missing"] }), { domain, evidenceIds })
    ).toMatch(/unknown evidence/);
    expect(
      validateProposal(
        makeProposal({ target: { url: "https://other.example/page", newAsset: false, section: null } }),
        { domain, evidenceIds }
      )
    ).toMatch(/not on the site/);
    expect(
      validateProposal(
        makeProposal({ lane: "timely", whyNow: null, expiresAt: null }),
        { domain, evidenceIds }
      )
    ).toMatch(/whyNow/);
    expect(
      validateProposal(
        makeProposal({ target: { url: null, newAsset: false, section: null } }),
        { domain, evidenceIds }
      )
    ).toMatch(/needs a target/);
  });
});

describe("proposal critique", () => {
  it("flags a shared target as advice when the model is unavailable", async () => {
    const hub = makeProposal({ dedupKey: "hub" });
    const range = makeProposal({
      dedupKey: "range",
      kind: "business",
      title: "Opportunité gamme plafonniers",
      action: "Owner decision on the range.",
    });
    const result = await critiqueProposals([hub, range], map);
    expect(result.available).toBe(true);
    expect(result.model).toBe("deterministic");
    // Advice on the row, not a merge: both proposals stay on the board.
    expect(result.decisions.get("range")?.verdict).toBe("revise");
    expect(result.decisions.get("range")?.reason).toMatch(/Same target/);
  });

  it("keeps proposals on different assets independent", async () => {
    const result = await critiqueProposals(
      [
        makeProposal({ dedupKey: "hub" }),
        makeProposal({
          dedupKey: "aeo",
          lane: "aeo_geo",
          kind: "aeo",
          target: { url: "/lampes/abat-jours", newAsset: false, section: null },
        }),
      ],
      map
    );
    expect(result.decisions.get("aeo")?.reason ?? "").not.toMatch(/Same target/);
  });
});

describe("proposal storage", () => {
  it("drops a proposal when evidence was superseded after drafting, before any writes", async () => {
    const writes: string[] = [];
    const evidenceRecord = {
      findMany: async (args: { where?: { id?: { in?: string[] } } }) =>
        args.where?.id ? [{ id: "ev-1" }] : [{ id: "ev-1" }, { id: "ev-2" }],
    };
    const db = {
      evidenceRecord,
      opportunity: {
        findUnique: async () => {
          writes.push("find opportunity");
          return null;
        },
        create: async () => {
          writes.push("create opportunity");
          return { id: "new", status: "detected" };
        },
        update: async () => {
          writes.push("update opportunity");
          return { id: "new", status: "detected" };
        },
      },
      evidenceEdge: {
        deleteMany: async () => {
          writes.push("delete edges");
          return { count: 0 };
        },
        upsert: async () => {
          writes.push("upsert edge");
          return { id: "edge" };
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "stale-evidence" })],
      evidenceIds: new Set(["ev-1", "ev-2"]),
      firstPartyEvidenceIds: new Set(["ev-1"]),
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(result.stored).toEqual([]);
    expect(result.dropped).toEqual([
      expect.objectContaining({ title: makeProposal().title, reason: expect.stringContaining("evidence changed") }),
    ]);
    expect(writes).toEqual([]);
  });

  it("reopens a parked proposal instead of treating it as closed", async () => {
    const guards: Array<Record<string, unknown>> = [];
    const existing = {
      id: "opp-parked",
      status: "parked",
      parkReason: "superseded by refreshed proposal",
      detectedBy: "phase3:topic-map",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      evidenceCompleteness: "how",
    };
    const db = {
      evidenceRecord: { findMany: async () => [{ id: "ev-1" }, { id: "ev-2" }] },
      opportunity: {
        findUnique: async () => ({ ...existing }),
        update: async (args: { data: Record<string, unknown> }) => {
          Object.assign(existing, args.data);
          return { id: "opp-parked", status: "detected" };
        },
        create: async () => {
          throw new Error("must not create a second row for a parked proposal");
        },
        updateMany: async (args: Record<string, unknown>) => {
          guards.push(args);
          Object.assign(existing, (args as { data: Record<string, unknown> }).data, {
            updatedAt: new Date("2026-01-01T00:00:01Z"),
          });
          return { count: 1 };
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
      evidenceEdge: {
        deleteMany: async () => ({ count: 0 }),
        upsert: async () => ({ id: "edge" }),
      },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "parked-key" })],
      evidenceIds: new Set(["ev-1", "ev-2"]),
      firstPartyEvidenceIds: new Set(["ev-1"]),
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(guards[0]).toMatchObject({
      where: {
        id: "opp-parked",
        projectId: "proj-1",
        siteId: "site-1",
        status: "parked",
        detectedBy: "phase3:topic-map",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        parkReason: "superseded by refreshed proposal",
      },
      data: { status: "detected", parkReason: null },
    });
    expect(result.dropped).toEqual([]);
    expect(result).toMatchObject({ stored: [{ id: "opp-parked", dedupKey: "parked-key" }] });
  });

  it("keeps a verified closure closed and reports the re-proposal", async () => {
    const db = {
      evidenceRecord: { findMany: async () => [{ id: "ev-1" }, { id: "ev-2" }] },
      opportunity: {
        findUnique: async () => ({ id: "opp-closed", status: "closed", parkReason: null, evidenceCompleteness: "both" }),
        update: async () => ({ id: "opp-closed", status: "closed" }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
      evidenceEdge: {
        deleteMany: async () => ({ count: 0 }),
        upsert: async () => ({ id: "edge" }),
      },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "closed-key" })],
      evidenceIds: new Set(["ev-1", "ev-2"]),
      firstPartyEvidenceIds: new Set(["ev-1"]),
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(result.stored).toHaveLength(0);
    expect(result.reproposedClosed).toEqual([makeProposal().title]);
  });

  it("refreshes an ordinary detected proposal without touching another producer's edges", async () => {
    const edgeDeletes: unknown[] = [];
    const lookups: unknown[] = [];
    let updated = 0;
    const db = {
      evidenceRecord: { findMany: async () => [{ id: "ev-1" }, { id: "ev-2" }] },
      opportunity: {
        findUnique: async (args: unknown) => {
          lookups.push(args);
          return {
            id: "opp-detected",
            status: "detected",
            parkReason: null,
            detectedBy: "phase3:topic-map",
            evidenceCompleteness: "how",
            updatedAt: new Date("2026-01-01T00:00:00Z"),
          };
        },
        updateMany: async () => ({ count: 1 }),
        update: async () => {
          updated += 1;
          return { id: "opp-detected", status: "detected" };
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
      evidenceEdge: {
        deleteMany: async (args: unknown) => {
          edgeDeletes.push(args);
          return { count: 1 };
        },
        upsert: async () => ({ id: "edge" }),
      },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "detected-key" })],
      evidenceIds: new Set(["ev-1", "ev-2"]),
      firstPartyEvidenceIds: new Set(["ev-1"]),
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(updated).toBeGreaterThan(0);
    expect(result.stored).toEqual([{ id: "opp-detected", dedupKey: "detected-key" }]);
    expect(lookups[0]).toMatchObject({
      where: {
        projectId_siteId_dedupKey: {
          projectId: "proj-1",
          siteId: "site-1",
          dedupKey: "detected-key",
        },
      },
    });
    expect(edgeDeletes).toEqual([
      {
        where: {
          toType: "opportunity",
          toId: "opp-detected",
          relation: "supporting",
          createdBy: "phase3:topic-map",
        },
      },
    ]);
  });

  it("does not delete edges when the existing-row compare-and-set guard loses a race", async () => {
    let deletedEdges = 0;
    const db = {
      evidenceRecord: { findMany: async () => [{ id: "ev-1" }, { id: "ev-2" }] },
      opportunity: {
        findUnique: async () => ({
          id: "opp-raced",
          status: "detected",
          parkReason: null,
          detectedBy: "phase3:topic-map",
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        }),
        updateMany: async () => ({ count: 0 }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
      evidenceEdge: {
        deleteMany: async () => {
          deletedEdges += 1;
          return { count: 1 };
        },
      },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "raced-key" })],
      evidenceIds: new Set(["ev-1", "ev-2"]),
      firstPartyEvidenceIds: new Set(["ev-1"]),
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(result.stored).toEqual([]);
    expect(result.dropped).toEqual([]);
    expect(deletedEdges).toBe(0);
  });

  it("rolls back prior edge deletion when a replacement edge write fails", async () => {
    let edges = ["old-producer-edge", "other-producer-edge"];
    const row = {
      id: "opp-rollback",
      status: "detected",
      parkReason: null,
      detectedBy: "phase3:topic-map",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      evidenceCompleteness: "how",
    };
    const db = {
      evidenceRecord: { findMany: async () => [{ id: "ev-1" }, { id: "ev-2" }] },
      opportunity: {
        findUnique: async () => ({ ...row }),
        updateMany: async () => ({ count: 1 }),
        update: async () => ({ id: row.id, status: row.status }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
        const beforeEdges = [...edges];
        const beforeRow = { ...row };
        try {
          return await callback(db);
        } catch (error) {
          edges = beforeEdges;
          Object.assign(row, beforeRow);
          throw error;
        }
      },
      evidenceEdge: {
        deleteMany: async () => {
          edges = edges.filter((edge) => edge === "other-producer-edge");
          return { count: 1 };
        },
        upsert: async () => {
          throw new Error("replacement edge failed");
        },
      },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "rollback-key" })],
      evidenceIds: new Set(["ev-1", "ev-2"]),
      firstPartyEvidenceIds: new Set(["ev-1"]),
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(result.stored).toEqual([]);
    expect(result.dropped).toMatchObject([{ reason: "replacement edge failed" }]);
    expect(edges).toEqual(["old-producer-edge", "other-producer-edge"]);
  });

  it("leaves a human-parked proposal and its edges alone", async () => {
    let updated = 0;
    let deletedEdges = 0;
    const db = {
      evidenceRecord: { findMany: async () => [{ id: "ev-1" }, { id: "ev-2" }] },
      opportunity: {
        findUnique: async () => ({
          id: "opp-human-park",
          status: "parked",
          parkReason: "owner requested pause",
          detectedBy: "phase3:topic-map",
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        }),
        updateMany: async () => ({ count: 1 }),
        update: async () => {
          updated += 1;
          return { id: "opp-human-park", status: "detected" };
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
      evidenceEdge: {
        deleteMany: async () => {
          deletedEdges += 1;
          return { count: 1 };
        },
      },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "human-park-key" })],
      evidenceIds: new Set(["ev-1", "ev-2"]),
      firstPartyEvidenceIds: new Set(["ev-1"]),
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(updated).toBe(0);
    expect(deletedEdges).toBe(0);
    expect(result.stored).toHaveLength(0);
  });

  it("does not rewrite an accepted proposal when it is drafted again", async () => {
    let updated = 0;
    const db = {
      evidenceRecord: { findMany: async () => [{ id: "ev-1" }, { id: "ev-2" }] },
      opportunity: {
        findUnique: async () => ({ id: "opp-accepted", status: "accepted", parkReason: null }),
        update: async () => {
          updated += 1;
          return { id: "opp-accepted", status: "accepted" };
        },
        create: async () => {
          throw new Error("must not create a second row for an accepted proposal");
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
      evidenceEdge: { upsert: async () => ({ id: "edge" }) },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "accepted-key" })],
      evidenceIds: new Set(["ev-1", "ev-2"]),
      firstPartyEvidenceIds: new Set(["ev-1"]),
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(updated).toBe(0);
    expect(result.stored).toHaveLength(0);
    expect(result.dropped).toHaveLength(0);
  });

  it("stores proposals and records evidence edges", async () => {
    const proposals = [makeProposal({ dedupKey: "hub" }), makeProposal({ dedupKey: "hub-2", target: { url: "/les-ateliers", newAsset: false, section: null } })];
    const evidenceIds = new Set(["ev-1", "ev-2"]);
    let created = 0;
    let edges = 0;
    const db = {
      evidenceRecord: { findMany: async () => [{ id: "ev-1" }, { id: "ev-2" }] },
      opportunity: {
        findUnique: async () => null,
        create: async () => {
          created += 1;
          return { id: `opp-${created}`, status: "detected" };
        },
        update: async () => ({ id: "opp-1", status: "detected" }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
      evidenceEdge: {
        upsert: async () => {
          edges += 1;
          return { id: `edge-${edges}` };
        },
      },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals,
      evidenceIds,
      firstPartyEvidenceIds: evidenceIds,
      knowledgeEvidenceIds: [],
      clusters: [],
    });
    expect(result.dropped).toHaveLength(0);
    expect(result.stored).toHaveLength(2);
    expect(created).toBe(2);
    expect(edges).toBeGreaterThan(0);
  });

  it("retains every cited evidence ref without changing why-only evidence into how", async () => {
    const evidenceRefs = Array.from({ length: 10 }, (_, index) => `ev-${index + 1}`);
    const createdEdges: Array<Record<string, unknown>> = [];
    const opportunityCreates: Array<Record<string, unknown>> = [];
    const db = {
      evidenceRecord: { findMany: async () => evidenceRefs.map((id) => ({ id })) },
      opportunity: {
        findUnique: async () => null,
        create: async (args: { data: Record<string, unknown> }) => {
          opportunityCreates.push(args.data);
          return { id: "opp-all-refs", status: "detected" };
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
      evidenceEdge: {
        upsert: async (args: { create: Record<string, unknown> }) => {
          createdEdges.push(args.create);
          return { id: `edge-${createdEdges.length}` };
        },
      },
    };
    const result = await storeProposals(db as never, {
      projectId: "proj-1",
      siteId: "site-1",
      domain,
      map,
      topicMapRunId: "topic-run-1",
      proposals: [makeProposal({ dedupKey: "all-refs-key", evidenceRefs })],
      evidenceIds: new Set(evidenceRefs),
      firstPartyEvidenceIds: new Set(evidenceRefs),
      knowledgeEvidenceIds: evidenceRefs,
      clusters: [],
    });
    expect(result.dropped).toEqual([]);
    expect(createdEdges).toHaveLength(evidenceRefs.length);
    expect(createdEdges.every((edge) => edge.createdBy === "phase3:topic-map")).toBe(true);
    expect(createdEdges.map((edge) => edge.fromId)).toEqual(evidenceRefs);
    expect(opportunityCreates[0].evidenceCompleteness).toBe("why");
  });
});

describe("proposal rendering", () => {
  it("separates coverage notes from omitted evidence and unresolved topics", () => {
    const board = renderProposalBoard({
      map, proposals: [], dropped: [], technical: [], generatedAt: "2026-11-05T00:00:00Z",
      critique: { available: false, model: null, summary: null, error: "none" },
      drafting: {
        model: null, summary: null, errors: [], notes: ["One unfiled query was sent"],
        truncations: ["Two rows were omitted"], undecided: ["fixture-topic"],
      },
    });
    expect(board).toContain("## Evidence coverage\n\n- One unfiled query was sent");
    expect(board).toContain("## Data omitted from the drafting call\n\n- Two rows were omitted");
    expect(board).toContain("## Undecided topics\n\n- fixture-topic");
  });

  it("shows an unrated confidence as not assessed instead of inventing one", () => {
    const board = renderProposalBoard({
      map,
      proposals: [makeProposal({ confidence: null })],
      dropped: [],
      critique: { available: false, model: null, summary: null, error: "none" },
      technical: [],
      generatedAt: "2026-11-05T00:00:00Z",
    });
    expect(board).toContain("confidence: not assessed");
  });

  it("declares the score inputs instead of hiding them", () => {
    const proposal = makeProposal();
    const score = proposalScoreInputs(proposal, null);
    expect(score.worth.change).toBe(proposal.action);
    expect(score.worth.successMeasure).toBe(proposal.expectedOutcome);
    expect(score.effort.playTypeBase).toBe(8);
  });

  it("puts foundations first and holds content when the site is invisible", () => {
    const invisible = {
      ...map,
      clusters: [topicCluster({ metrics: { ...topicCluster().metrics, impressions: 30, clicks: 0 } })],
    } as unknown as TopicMap;
    const board = renderProposalBoard({
      map: invisible,
      proposals: [
        makeProposal({ title: "Write the luminaire page", topicSlug: "luminaires" }),
        makeProposal({
          lane: "technical",
          kind: "technical",
          title: "Fix the sitemap",
          target: { url: "/", newAsset: false, section: null },
          topicSlug: null,
        }),
      ],
      dropped: [],
      critique: { available: false, model: null, summary: null, error: "none" },
      technical: [],
      generatedAt: "2026-11-05T00:00:00Z",
    });
    expect(board).toContain("Foundations first");
    expect(board).toContain("HOLD");
    expect(board.indexOf("Fix the sitemap")).toBeLessThan(board.indexOf("Write the luminaire page"));
  });

  it("says a proposal is no longer proposed, not closed", () => {
    const board = renderProposalBoard({
      map,
      proposals: [makeProposal()],
      dropped: [],
      critique: { available: false, model: null, summary: null, error: "none" },
      changes: { updated: 1, added: [], noLongerProposed: ["Fix the old sitemap"] },
      technical: [],
      generatedAt: "2026-11-05T00:00:00Z",
    });
    expect(board).toContain("1 no longer proposed");
    expect(board).toContain("- no longer proposed: Fix the old sitemap");
    expect(board).not.toContain(" closed.");
  });

  it("scores a measured topic and flags a language mismatch", () => {
    const spanish = {
      ...map,
      clusters: [topicCluster({ language: "es" })],
    } as unknown as TopicMap;
    const board = renderProposalBoard({
      map: spanish,
      proposals: [makeProposal()],
      dropped: [],
      critique: { available: false, model: null, summary: null, error: "none" },
      technical: [],
      generatedAt: "2026-11-05T00:00:00Z",
    });
    expect(board).toContain("clicks/month at the measured position");
    expect(board).toContain("queries are in es; the site locale is en");
  });
});
