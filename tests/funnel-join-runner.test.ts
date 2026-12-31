import { describe, expect, it, vi } from "vitest";

import { matchKnowledgeFact, runJoinFollowUps, tokens } from "@/lib/funnel/join-runner";

const AT = new Date("2026-11-03T12:00:00.000Z");

const scoreInputs = {
  worth: { volume: 100, ctrAtPosition: 0.03, businessValue: 0.5 },
  winProbability: { rankDistance: 0.5, authorityGap: null, pageStrength: 0.5, serpCompetition: 0.5, playTypeFactor: 0.9 },
  effort: { playTypeBase: 2, sizeFactor: 1 },
  freshness: 1,
  stability: 0.8,
  evidenceCompleteness: "how",
};

function fakeDb(seed: {
  opportunities: Array<Record<string, unknown>>;
  facts?: Array<Record<string, unknown>>;
  supportingEdges?: Array<{ fromId: string }>;
  supportingEvidence?: Array<Record<string, unknown>>;
  persistedEvidence?: Array<Record<string, unknown>>;
}) {
  const opportunities = seed.opportunities.map((row) => ({ ...row }));
  const edges: Array<Record<string, unknown>> = [];
  const db = {
    opportunity: {
      findMany: vi.fn(async (args?: { where?: { status?: { in?: string[] }; id?: { in?: string[] }; projectId?: string; siteId?: string } }) =>
        opportunities.filter((row) => {
          const status = args?.where?.status?.in;
          if (status && !status.includes(String(row.status))) return false;
          const ids = args?.where?.id?.in;
          if (ids && !ids.includes(String(row.id))) return false;
          if (args?.where?.projectId && row.projectId !== args.where.projectId) return false;
          if (args?.where?.siteId && row.siteId !== args.where.siteId) return false;
          return true;
        })
      ),
      findFirst: vi.fn(async (args: { where: { id: string; projectId: string; siteId: string } }) =>
        opportunities.find((row) => row.id === args.where.id && row.projectId === args.where.projectId && row.siteId === args.where.siteId) ?? null),
      updateMany: vi.fn(async (args: { where: { id: string; projectId?: string; siteId?: string; status?: string; updatedAt?: Date }; data: Record<string, unknown> }) => {
        const row = opportunities.find((entry) =>
          entry.id === args.where.id &&
          (args.where.projectId === undefined || entry.projectId === args.where.projectId) &&
          (args.where.siteId === undefined || entry.siteId === args.where.siteId) &&
          (args.where.status === undefined || entry.status === args.where.status) &&
          (args.where.updatedAt === undefined || entry.updatedAt === args.where.updatedAt));
        if (row) Object.assign(row, args.data);
        return { count: row ? 1 : 0 };
      }),
    },
    evidenceRecord: {
      findMany: vi.fn(async (args?: { where?: { kind?: string; projectId?: string; siteId?: string } }) =>
        (args?.where?.kind === "knowledge_fact" ? seed.facts ?? [] : seed.supportingEvidence ?? [])
          .filter((row) => !args?.where?.projectId || row.projectId === args.where.projectId)
          .filter((row) => !args?.where?.siteId || row.siteId === args.where.siteId || (args.where.kind === "knowledge_fact" && row.siteId === null))),
      findFirst: vi.fn(async (args: { where: { id: string; projectId: string; siteId?: string; OR?: unknown } }) =>
        [...(seed.persistedEvidence ?? []), ...(seed.facts ?? []), ...(seed.supportingEvidence ?? [])].find((row) =>
          row.id === args.where.id && row.projectId === args.where.projectId &&
          (row.siteId === args.where.siteId || (row.siteId === null && args.where.OR !== undefined))) ?? null),
    },
    evidenceEdge: {
      findMany: vi.fn(async () => seed.supportingEdges ?? []),
      upsert: vi.fn(async (args: { create: Record<string, unknown> }) => {
        edges.push(args.create);
        return { id: `edge-${edges.length}` };
      }),
    },
    demandMapCluster: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { db: db as never, opportunities, edges };
}

const opportunity = (over: Record<string, unknown> = {}) => ({
  id: "opp-1",
  projectId: "p1",
  siteId: "s1",
  type: "O1_winnable_rank",
  title: 'Winnable rank: "abat-jour sur mesure" at position 6',
  summary: "A few ranks to win.",
  status: "detected",
  clusterId: null,
  evidenceCompleteness: "how",
  scoreInputs,
  scoreValue: 20,
  ...over,
});

const fact = (over: Record<string, unknown> = {}) => ({
  id: "fact-1",
  projectId: "p1",
  siteId: null,
  kind: "knowledge_fact",
  observedAt: AT,
  dimensions: { field: "services", value: "abat-jours sur mesure" },
  metrics: {},
  ...over,
});

describe("knowledge match for the why leg", () => {
  it("normalises accents and drops short/stop tokens", () => {
    expect([...tokens("Restauration d'abat-jour à Saint-Pierre")]).toEqual(["restauration", "abat", "jour", "saint", "pierre"]);
  });

  it("picks the fact with the most shared tokens", () => {
    const match = matchKnowledgeFact(
      { title: 'Winnable rank: "abat-jour sur mesure"', summary: null },
      [fact(), fact({ id: "fact-2", dimensions: { field: "voice", value: "chaleureux" } })]
    );
    expect(match?.fact.id).toBe("fact-1");
    // "abat-jour" and "abat-jours" share "abat" but not the singular/plural stem.
    expect(match?.shared).toEqual(["abat", "mesure"]);
  });

  it("does not guess when nothing is shared", () => {
    expect(matchKnowledgeFact({ title: "Missing sitemap", summary: null }, [fact()])).toBeNull();
  });
});

describe("join follow-up execution", () => {
  it("scopes follow-up opportunities to the requested site and excludes sibling and null ownership", async () => {
    const { db } = fakeDb({
      opportunities: [
        opportunity({ id: "local", evidenceCompleteness: "how" }),
        opportunity({ id: "sibling", siteId: "s2", evidenceCompleteness: "how" }),
        opportunity({ id: "unowned", siteId: null, evidenceCompleteness: "how" }),
      ],
    });
    const result = await runJoinFollowUps(db, { projectId: "p1", siteId: "s1", now: AT });
    expect(result.requests).toBe(1);
    expect(result.skipped[0]?.opportunityId).toBe("local");
    const mockedDb = db as { opportunity: { findMany: ReturnType<typeof vi.fn> } };
    expect(mockedDb.opportunity.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: "p1", siteId: "s1", status: { in: ["detected", "accepted"] } },
    }));
  });

  it("joins a missing why leg from business knowledge", async () => {
    const { db, opportunities, edges } = fakeDb({ opportunities: [opportunity()], facts: [fact()] });
    const result = await runJoinFollowUps(db, { projectId: "p1", siteId: "s1", now: AT });
    expect(result.joined).toHaveLength(1);
    expect(result.joined[0].leg).toBe("why");
    expect(edges).toHaveLength(1);
    expect(opportunities[0].evidenceCompleteness).toBe("both");
  });

  it("reports an unmatched why leg instead of attaching the wrong fact", async () => {
    const { db, opportunities } = fakeDb({
      opportunities: [opportunity({ title: "Missing h1 on https://x.com/" })],
      facts: [fact()],
    });
    const result = await runJoinFollowUps(db, { projectId: "p1", siteId: "s1", now: AT });
    expect(result.joined).toHaveLength(0);
    expect(result.skipped[0].reason).toContain("no business fact");
    expect(opportunities[0].evidenceCompleteness).toBe("how");
  });

  it("runs the declared collection for a missing how leg and records its cost", async () => {
    const { db } = fakeDb({
      opportunities: [
        opportunity({
          id: "opp-13",
          type: "O13_user_pain_point",
          title: "User pain point without content: réparer un abat-jour",
          evidenceCompleteness: "why",
          status: "detected",
        }),
      ],
      supportingEdges: [{ fromId: "ev-query" }],
      supportingEvidence: [{
        id: "ev-query", projectId: "p1", siteId: "s1", kind: "research_finding",
        observedAt: AT, dimensions: { query: "réparer un abat-jour" }, metrics: {},
      }],
      persistedEvidence: [{ id: "ev-vol", projectId: "p1", siteId: "s1", kind: "keyword_metrics", observedAt: AT, dimensions: { query: "réparer un abat-jour" }, metrics: {} }],
    });
    const collector = vi.fn(async () => ({
      evidence: [{ id: "ev-vol", kind: "keyword_metrics", observedAt: AT, dimensions: { query: "réparer un abat-jour" }, metrics: {} }],
      spentMicros: 120,
    }));
    const result = await runJoinFollowUps(db, {
      projectId: "p1",
      siteId: "s1",
      now: AT,
      maxSpendMicros: 1_000,
      collectors: { keywordMetrics: collector },
    });
    expect(collector).toHaveBeenCalledOnce();
    expect(result.joined[0].leg).toBe("how");
    expect(result.spentMicros).toBe(120);
  });

  it("does not attach a collector result unless that exact-site evidence was persisted", async () => {
    const { db, edges } = fakeDb({
      opportunities: [opportunity({ id: "opp-13", type: "O13_user_pain_point", evidenceCompleteness: "why" })],
      supportingEdges: [{ fromId: "ev-query" }],
      supportingEvidence: [{
        id: "ev-query", projectId: "p1", siteId: "s1", kind: "research_finding",
        observedAt: AT, dimensions: { query: "abat jour" }, metrics: {},
      }],
    });
    const result = await runJoinFollowUps(db, {
      projectId: "p1",
      siteId: "s1",
      now: AT,
      maxSpendMicros: 1_000,
      collectors: {
        keywordMetrics: async () => ({
          evidence: [{ id: "ephemeral", kind: "keyword_metrics", observedAt: AT, dimensions: {}, metrics: {} }],
          spentMicros: 5,
        }),
      },
    });
    expect(result.joined).toHaveLength(0);
    expect(result.skipped[0].reason).toContain("not persisted");
    expect(edges).toHaveLength(0);
  });

  it("does not spend when the ceiling is zero", async () => {
    const { db } = fakeDb({
      opportunities: [
        opportunity({ id: "opp-13", type: "O13_user_pain_point", title: "User pain point without content: abat-jour", evidenceCompleteness: "why" }),
      ],
      supportingEdges: [{ fromId: "ev-query" }],
      supportingEvidence: [{
        id: "ev-query", projectId: "p1", siteId: "s1", kind: "research_finding",
        observedAt: AT, dimensions: { query: "abat-jour" }, metrics: {},
      }],
    });
    const collector = vi.fn(async () => ({ evidence: [], spentMicros: 0 }));
    const result = await runJoinFollowUps(db, { projectId: "p1", siteId: "s1", now: AT, maxSpendMicros: 0, collectors: { keywordMetrics: collector } });
    expect(collector).not.toHaveBeenCalled();
    expect(result.skipped[0].reason).toBe("spend ceiling reached");
  });
});

describe("demand forms as the how-leg query", () => {
  it("measures a finding's demand form when it has no primary query", async () => {
    const calls: string[][] = [];
    const { db } = fakeDb({
      opportunities: [opportunity({ type: "O13_user_pain_point", evidenceCompleteness: "why" })],
      supportingEdges: [{ fromId: "ev-finding" }],
      persistedEvidence: [{ id: "ev-metrics", projectId: "p1", siteId: "s1", kind: "keyword_metrics", observedAt: AT, dimensions: { query: "abat jour sur mesure" }, metrics: {} }],
      supportingEvidence: [{
        id: "ev-finding",
        projectId: "p1",
        siteId: "s1",
        kind: "research_finding",
        observedAt: AT,
        dimensions: { query: null, demandQueries: ["abat jour sur mesure"] },
        metrics: {},
      }],
    });

    const result = await runJoinFollowUps(db, {
      projectId: "p1",
      siteId: "s1",
      now: AT,
      maxSpendMicros: 1_000,
      collectors: {
        keywordMetrics: async ({ queries }) => {
          calls.push(queries);
          return {
            evidence: [{ id: "ev-metrics", kind: "keyword_metrics", observedAt: AT, dimensions: { query: queries[0] }, metrics: {} }],
            spentMicros: 10,
          };
        },
      },
    });

    expect(calls).toEqual([["abat jour sur mesure"]]);
    expect(result.joined.some((entry) => entry.leg === "how")).toBe(true);
  });
});
