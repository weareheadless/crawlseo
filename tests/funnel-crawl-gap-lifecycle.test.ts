import { describe, expect, it, vi } from "vitest";

import { runDetectors } from "@/lib/funnel/detectors";
import { projectBusinessSchemaMatch, projectBusinessSchemaMismatch } from "@/lib/funnel/backfill";
import { auditSchemaSemantics } from "@/lib/research/crawl-live-check";
import { acceptOpportunityIntoTask, confirmHumanStep, recordDeliveryOutcome } from "@/lib/funnel/join";

/**
 * Wave 6 ports the requirement the retired crawl-action lifecycle test encoded:
 * a crawl gap must still become trackable work with a real lifecycle. In the
 * funnel that path is crawl evidence → opportunity → task → outcome, and this
 * test asserts it end to end so deleting the legacy factory lost no guarantee.
 */

const AT = new Date("2026-11-03T00:00:00.000Z");

describe("business-schema semantic evidence projection", () => {
  it("projects only persisted mismatch verdicts and keeps their crawler provenance", () => {
    expect(projectBusinessSchemaMismatch({
      id: "crawl-issue-1",
      details: {
        kind: "business_schema_semantics",
        status: "mismatch",
        field: "businessName",
        stableKey: "page:businessName:visible",
        expected: "Canonical Name",
        observed: "Other Name",
      },
    })).toEqual({
      field: "businessName",
      stableKey: "page:businessName:visible",
      expected: "Canonical Name",
      observed: "Other Name",
      sourceIssueId: "crawl-issue-1",
    });
  });

  it("does not turn unknown or absent semantic verdicts into mismatch or closure evidence", () => {
    expect(projectBusinessSchemaMismatch({
      id: "unknown",
      details: { kind: "business_schema_semantics", status: "unknown", field: "businessName" },
    })).toBeNull();
    expect(projectBusinessSchemaMismatch({
      id: "other",
      details: { kind: "sitemap_coverage", status: "mismatch", field: "businessName" },
    })).toBeNull();
    // A successful comparison currently persists no positive per-field verdict.
    // Backfill only projects explicit mismatch rows, so silence cannot become a
    // false sentinel that would make this mismatch look closed.
    expect(projectBusinessSchemaMismatch({
      id: "no-semantic-row",
      details: undefined,
    })).toBeNull();
  });

  it("projects a positive verdict only when the crawler recorded a matched field and comparison identity", () => {
    expect(projectBusinessSchemaMatch({
      id: "crawl-match",
      details: { kind: "business_schema_semantics", status: "match", field: "businessName", stableKey: "page:key", expected: "Canonical", observed: "Canonical on page" },
    })).toEqual({ field: "businessName", stableKey: "page:key", sourceIssueId: "crawl-match" });
    expect(projectBusinessSchemaMatch({
      id: "unknown",
      details: { kind: "business_schema_semantics", status: "unknown", field: "businessName", stableKey: "page:key" },
    })).toBeNull();
    expect(projectBusinessSchemaMatch({
      id: "incomplete",
      details: { kind: "business_schema_semantics", status: "match", field: "businessName" },
    })).toBeNull();
  });

  it("emits match only for a field and representation that was actually compared", () => {
    const findings = auditSchemaSemantics({
      visibleText: "Canonical Name and 5 Main Street",
      jsonLdBlocks: [JSON.stringify({ "@type": "LocalBusiness", name: "Canonical Name", address: "5 Main Street" })],
    }, {
      fields: {
        businessName: { value: "Canonical Name", publicationUse: "approved", provenance: { status: "verified" } },
        location: { value: "5 Main Street", publicationUse: "approved", provenance: { status: "verified" } },
      },
    } as never);
    expect(findings).toHaveLength(4);
    expect(findings.every((finding) => finding.status === "match")).toBe(true);
    expect(new Set(findings.map((finding) => finding.key)).size).toBe(4);
  });

  it("parks an already-open O6 proposal after a newer exact-key positive assessment", async () => {
    const mismatch = {
      id: "mismatch", kind: "onpage_crawl", observedAt: AT,
      dimensions: { url: "https://example.com/", field: "businessName", question: "businessName", stableKey: "page:name:visible", factMismatch: "true", semanticStatus: "mismatch" },
      metrics: {},
    };
    const knowledge = {
      id: "fact", kind: "knowledge_fact", observedAt: AT,
      dimensions: { field: "businessName", question: "businessName", value: "Canonical Name" },
      metrics: {},
    };
    const { db, opportunities } = mockDb([mismatch, knowledge]);
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect([...opportunities.values()]).toHaveLength(1);
    expect([...opportunities.values()][0]).toMatchObject({ type: "O6_business_fact_mismatch", status: "detected" });

    const matching = {
      id: "match", kind: "onpage_crawl", observedAt: new Date(AT.getTime() + 1000),
      dimensions: { url: "https://example.com/", field: "businessName", stableKey: "page:name:visible", factMatch: "true", semanticStatus: "match" },
      metrics: {},
    };
    (db as { evidenceRecord: { findMany: (args?: unknown) => Promise<unknown[]> } }).evidenceRecord.findMany = vi.fn(async () => [mismatch, matching, knowledge]);
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect([...opportunities.values()][0]).toMatchObject({ type: "O6_business_fact_mismatch", status: "parked", parkReason: "superseded" });
  });

  it("does not close O6 for an unknown or different-key assessment", async () => {
    const mismatch = {
      id: "mismatch", kind: "onpage_crawl", observedAt: AT,
      dimensions: { url: "https://example.com/", field: "businessName", question: "businessName", stableKey: "page:name:visible", factMismatch: "true", semanticStatus: "mismatch" },
      metrics: {},
    };
    const unknown = {
      id: "unknown", kind: "onpage_crawl", observedAt: new Date(AT.getTime() + 1000),
      dimensions: { url: "https://example.com/", field: "businessName", stableKey: "page:name:visible", semanticStatus: "unknown" },
      metrics: {},
    };
    const otherKeyMatch = {
      id: "other-match", kind: "onpage_crawl", observedAt: new Date(AT.getTime() + 2000),
      dimensions: { url: "https://example.com/", field: "businessName", stableKey: "page:name:structuredData", factMatch: "true", semanticStatus: "match" },
      metrics: {},
    };
    const knowledge = {
      id: "fact", kind: "knowledge_fact", observedAt: AT,
      dimensions: { field: "businessName", question: "businessName", value: "Canonical Name" },
      metrics: {},
    };
    const { db, opportunities } = mockDb([mismatch, unknown, otherKeyMatch, knowledge]);
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect([...opportunities.values()].map((row) => row.type)).toContain("O6_business_fact_mismatch");
  });

  it("does not retire an orphaned proposal when its mismatch evidence is missing", async () => {
    const mismatch = {
      id: "mismatch", kind: "onpage_crawl", observedAt: AT,
      dimensions: { url: "https://example.com/", field: "businessName", question: "businessName", stableKey: "page:name:visible", factMismatch: "true", semanticStatus: "mismatch" },
      metrics: {},
    };
    const knowledge = {
      id: "fact", kind: "knowledge_fact", observedAt: AT,
      dimensions: { field: "businessName", question: "businessName", value: "Canonical Name" },
      metrics: {},
    };
    const { db, opportunities } = mockDb([mismatch, knowledge]);
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    const proposal = [...opportunities.values()][0];
    const matching = {
      id: "match", kind: "onpage_crawl", observedAt: new Date(AT.getTime() + 1000),
      dimensions: { url: "https://example.com/", field: "businessName", stableKey: "page:name:visible", factMatch: "true", semanticStatus: "match" },
      metrics: {},
    };
    const unrelated = { ...mismatch, id: "other", dimensions: { ...mismatch.dimensions, url: "https://example.com/other" } };
    (db as { evidenceRecord: { findMany: (args?: unknown) => Promise<unknown[]> } }).evidenceRecord.findMany = vi.fn(async () => [matching, knowledge, unrelated]);
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect(proposal).toMatchObject({ type: "O6_business_fact_mismatch", status: "detected" });
  });

  it("does not close accepted O6 work after a positive assessment", async () => {
    const mismatch = {
      id: "mismatch", kind: "onpage_crawl", observedAt: AT,
      dimensions: { url: "https://example.com/", field: "businessName", question: "businessName", stableKey: "page:name:visible", factMismatch: "true", semanticStatus: "mismatch" },
      metrics: {},
    };
    const matching = {
      id: "match", kind: "onpage_crawl", observedAt: new Date(AT.getTime() + 1000),
      dimensions: { url: "https://example.com/", field: "businessName", stableKey: "page:name:visible", factMatch: "true", semanticStatus: "match" },
      metrics: {},
    };
    const knowledge = {
      id: "fact", kind: "knowledge_fact", observedAt: AT,
      dimensions: { field: "businessName", question: "businessName", value: "Canonical Name" },
      metrics: {},
    };
    const { db, opportunities } = mockDb([mismatch, knowledge]);
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    const proposal = [...opportunities.values()][0];
    expect(proposal?.type).toBe("O6_business_fact_mismatch");
    proposal.status = "accepted";
    (db as { evidenceRecord: { findMany: (args?: unknown) => Promise<unknown[]> } }).evidenceRecord.findMany = vi.fn(async () => [mismatch, matching, knowledge]);
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect(proposal.status).toBe("accepted");
  });
});

function mockDb(seed: Array<Record<string, unknown>>) {
  const opportunities = new Map<string, Record<string, unknown>>();
  const edges: Array<Record<string, unknown>> = [];
  const tasks: Array<Record<string, unknown>> = [];
  const outcomes: Array<Record<string, unknown>> = [];
  let counter = 0;
  const db = {
    evidenceRecord: {
      findMany: vi.fn(async (args?: { where?: { kind?: unknown } }) => {
        const kind = args?.where?.kind;
        if (!kind) return seed;
        const kinds = typeof kind === "string" ? [kind] : (kind as { in?: string[] }).in ?? [];
        return seed.filter((row) => kinds.includes(row.kind as string));
      }),
    },
    demandMapCluster: { findMany: vi.fn().mockResolvedValue([]) },
    opportunity: {
      findMany: vi.fn(async (args?: { where?: { status?: string | { in?: string[] }; scoreValue?: { lt?: number } } }) => {
        return [...opportunities.values()]
          .filter((row) => {
            const status = args?.where?.status;
            if (!status) return true;
            if (typeof status === "string") return row.status === status;
            return status.in ? status.in.includes(row.status as string) : true;
          })
          .filter((row) => args?.where?.scoreValue?.lt == null || ((row.scoreValue as number) ?? 0) < args.where.scoreValue.lt);
      }),
      findUnique: vi.fn(async (args: { where: { id?: string; projectId_siteId_dedupKey?: { projectId: string; siteId: string | null; dedupKey: string } } }) => {
        if (args.where.id) return opportunities.get(args.where.id) ?? null;
        const key = args.where.projectId_siteId_dedupKey!;
        for (const row of opportunities.values()) {
          if (row.projectId === key.projectId && row.siteId === key.siteId && row.dedupKey === key.dedupKey) return row;
        }
        return null;
      }),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        counter += 1;
        const row = { id: `op-${counter}`, status: "detected", ...args.data };
        opportunities.set(row.id as string, row);
        return row;
      }),
      updateMany: vi.fn(async (args: { where: { id: string | { in: string[] }; status?: string | { in: string[] } }; data: Record<string, unknown> }) => {
        let count = 0;
        const ids = typeof args.where.id === "string" ? [args.where.id] : args.where.id.in;
        for (const id of ids) {
          const row = opportunities.get(id);
          const status = args.where.status;
          if (row && status && (typeof status === "string" ? row.status !== status : !status.in.includes(row.status as string))) continue;
          if (row) { Object.assign(row, args.data); count += 1; }
        }
        return { count };
      }),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = opportunities.get(args.where.id)!;
        Object.assign(row, args.data);
        return row;
      }),
      groupBy: vi.fn().mockResolvedValue([]),
    },
    evidenceEdge: {
      upsert: vi.fn(async (args: { create: Record<string, unknown> }) => {
        edges.push(args.create);
        return { id: `edge-${edges.length}` };
      }),
      findMany: vi.fn(async (args?: { where?: { toId?: { in?: string[] } } }) => {
        const ids = args?.where?.toId?.in;
        return edges.filter((edge) => !ids || ids.includes(edge.toId as string));
      }),
      count: vi.fn().mockResolvedValue(1),
    },
    task: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        const row = { id: `task-${tasks.length + 1}`, status: "todo", updatedAt: AT, ...args.data };
        tasks.push(row);
        return { id: row.id };
      }),
      updateMany: vi.fn(async (args: { where: { id: string | { in: string[] }; status?: string; updatedAt?: Date }; data: Record<string, unknown> }) => {
        let count = 0;
        const ids = typeof args.where.id === "string" ? [args.where.id] : args.where.id.in;
        for (const id of ids) {
          const row = tasks.find((entry) => entry.id === id);
          if (row && (!args.where.status || row.status === args.where.status) && (!args.where.updatedAt || row.updatedAt === args.where.updatedAt)) { Object.assign(row, args.data); count += 1; }
        }
        return { count };
      }),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = tasks.find((entry) => entry.id === args.where.id)!;
        Object.assign(row, args.data);
        return row;
      }),
      findUnique: vi.fn(async (args: { where: { id: string }; include?: { opportunity?: boolean } }) => {
        const task = tasks.find((entry) => entry.id === args.where.id);
        if (!task) return null;
        return args.include?.opportunity ? { ...task, opportunity: opportunities.get(task.opportunityId as string) } : task;
      }),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => tasks),
    },
    baseline: { findMany: vi.fn().mockResolvedValue([]) },
    outcomeObservation: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        outcomes.push(args.data);
        return { id: `out-${outcomes.length}` };
      }),
      findMany: vi.fn(async () => outcomes),
    },
  };
  (db as unknown as { $transaction: (fn: (tx: typeof db) => unknown) => Promise<unknown> }).$transaction =
    async (fn) => fn(db);
  return { db: db as never, opportunities, tasks, outcomes };
}

const crawlIssue = {
  id: "ev-crawl",
  kind: "onpage_crawl",
  observedAt: AT,
  producer: "crawler",
  dimensions: { url: "https://example.com/", issueType: "MISSING_SCHEMA", impact: "structured_data", schemaMissing: "true", schemaType: "LocalBusiness" },
  metrics: { "first_party:issueCount": { value: 1, unit: "count", source: "first_party" } },
};

// A page-level defect is worth acting on because the page has demand (plan §2.3);
// without it the opportunity correctly parks below the hysteresis threshold.
const pageDemand = {
  id: "ev-demand",
  kind: "keyword_rank",
  observedAt: AT,
  producer: "search_console",
  dimensions: { url: "https://example.com/", query: "example" },
  metrics: { "first_party:impressions": { value: 200, unit: "count", source: "first_party" } },
};

describe("crawl gap → work lifecycle (ported from the retired action factory)", () => {
  it("turns a crawl gap into an opportunity, a task, a delivery and an outcome", async () => {
    const { db, opportunities, tasks } = mockDb([crawlIssue, pageDemand]);

    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect(opportunities.size).toBe(1);
    const opportunity = [...opportunities.values()][0];
    expect(opportunity.type).toBe("O8_structured_data_gap");
    expect(opportunity.status).toBe("detected");

    // A task can only come from accepting the opportunity.
    const taskId = await acceptOpportunityIntoTask(db, opportunity.id as string, {
      title: String(opportunity.title),
      assignedTo: "dana",
      expectedProjectId: "p1",
      expectedSiteId: "site-one",
    });
    expect(opportunities.get(opportunity.id as string)?.status).toBe("accepted");
    expect(tasks[0]).toMatchObject({ opportunityId: opportunity.id, status: "todo", assignedTo: "dana" });

      await confirmHumanStep(db, taskId, { status: "in_progress", confirmedBy: "dana", expectedProjectId: "p1", expectedSiteId: "site-one", opportunityId: String(opportunity.id) });
      await confirmHumanStep(db, taskId, { status: "delivered", confirmedBy: "dana", expectedProjectId: "p1", expectedSiteId: "site-one", opportunityId: String(opportunity.id) });
    expect(tasks[0].status).toBe("delivered");

    await recordDeliveryOutcome(db, {
      taskId,
      projectId: "p1",
      siteId: "site-one",
      baseline: { metrics: { "first_party:issueCount": { value: 1, unit: "count" } }, observedAt: new Date("2026-11-03T00:00:00.000Z") },
      after: { metrics: { "first_party:issueCount": { value: 0, unit: "count" } }, observedAt: new Date("2026-11-10T00:00:00.000Z") },
      verdict: "verified_win",
      measuredBy: "recrawl",
    });
    expect(tasks[0].status).toBe("verified_outcome");
  });

  it("keeps the opportunity deduplicated across repeated crawls", async () => {
    // Demand is part of the fixture: a schema gap whose page earns nothing is a health
    // line now, so omitting it would leave this test asserting an empty board.
    const { db, opportunities } = mockDb([crawlIssue, pageDemand]);
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect(opportunities.size).toBe(1);
  });

  it("keeps a schema gap off the board when its page earns nothing", async () => {
    // The gate: a presentational gap is not an opportunity until the page it affects
    // carries demand. Its row stays on the crawl page, and the run counts it.
    const { db, opportunities } = mockDb([crawlIssue]);
    const result = await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect(opportunities.size).toBe(0);
    expect(result.hygieneOnly).toBe(1);
  });

  it("admits a crawlability defect even with no demand, because the fix is what lets it earn", async () => {
    // A page Google cannot crawl cannot earn the impressions a demand gate would ask
    // for. Gating this class would be circular.
    // Three pages share the defect, which is the pre-existing §3 rule for a
    // no-demand page: one broken link on a dead page is noise, the same link on three
    // is one delivery. This gate is about what happens next, not about that floor.
    const broken = ["a", "b", "c"].map((slug) => ({
      ...crawlIssue,
      id: `ev-broken-${slug}`,
      dimensions: { url: `https://example.com/${slug}`, issueType: "BROKEN_LINK", impact: "crawlability" },
      metrics: { "first_party:issueCount": { value: 2, unit: "count", source: "first_party" } },
    }));
    const { db, opportunities } = mockDb(broken);
    const result = await runDetectors(db, "p1", { siteId: "site-one", now: AT });
    expect([...opportunities.values()].some((row) => row.type === "O7_technical_defect")).toBe(true);
    expect(result.hygieneOnly ?? 0).toBe(0);
  });
});
