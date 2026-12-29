import { describe, expect, it, vi } from "vitest";

import { acceptOpportunityForSite } from "@/lib/funnel/accept";
import {
  acceptOpportunityIntoTaskInTransaction,
  declaresMonthlyInterventionDecision,
  parseMonthlyInterventionDecision,
  taskPlanFromOpportunity,
} from "@/lib/funnel/join";
import {
  buildMonthlyInterventionDecision,
  MONTHLY_INTERVENTION_SCHEMA_VERSION,
} from "@/lib/reports/monthly-intervention-store";
import type { MonthlyIntervention } from "@/lib/reports/monthly-interventions";

const targetUrl = "https://example.test/blog/a";

const intervention = {
  initiative_key: "recover",
  target_page: "/blog/a",
  card_ids: ["source-1"],
  disposition: "implement",
  change: "Rewrite the opening to answer the safety question with a dated source.",
  title: "Rewrite the safety guide opening",
  type: "O1_winnable_rank",
  dimension: "seo",
  evidence_class: "measured",
  rationale: {
    statement: "The page earned 5 clicks in the current window.",
    cite: "movers.losers[url=https://example.test/blog/a].current_clicks",
    value: 5,
  },
  done_when: "The first screen answers the question and cites a dated source.",
  measure: "Non-brand clicks to /blog/a over 90 days.",
  baseline: {
    cite: "movers.losers[url=https://example.test/blog/a].current_clicks",
    value: 5,
    window: "2026-09-18..2026-12-17",
  },
  missing_facts: [],
} satisfies MonthlyIntervention;

function storedDecision() {
  return buildMonthlyInterventionDecision({
    intervention,
    targetUrl,
    reviewId: "review-1",
    reviewCutoff: "2026-12-17T23:59:59.999Z",
    initiativeKey: "recover",
  });
}

function storedOpportunity(overrides: Record<string, unknown> = {}) {
  return {
    id: "op1",
    projectId: "proj-1",
    siteId: "site-1",
    status: "detected",
    type: "O1_winnable_rank",
    title: intervention.title,
    summary: intervention.rationale.statement,
    scoreInputs: {
      worth: {
        targetPages: [targetUrl],
        change: intervention.change,
        successMeasure: intervention.measure,
        readiness: "actionable",
        disposition: "implement",
      },
    },
    recommendationDecision: storedDecision(),
    recommendationFingerprint: "fp-1",
    dedupKey: "monthly:proj-1:site-1:/blog/a:O1_winnable_rank",
    ...overrides,
  };
}

type EvidenceSample = {
  kind: string;
  dimensions: unknown;
  metrics: unknown;
  observedAt: Date;
};

function acceptanceDb(
  opportunity: ReturnType<typeof storedOpportunity>,
  samples: EvidenceSample[] = []
) {
  const store = new Map<string, Record<string, unknown>>([[opportunity.id, opportunity]]);
  const tasks: Array<Record<string, unknown>> = [];
  const baselines: Array<Record<string, unknown>> = [];
  const db = {
    site: {
      findUnique: vi.fn(async (args: { where: { id: string } }) =>
        args.where.id === "site-1" ? { id: "site-1", projectId: "proj-1" } : null
      ),
      findFirst: vi.fn(async () => ({ domain: "example.test" })),
    },
    opportunity: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => store.get(args.where.id) ?? null),
      updateMany: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = store.get(args.where.id);
        if (!row) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      }),
    },
    task: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        tasks.push(args.data);
        return { id: `task-${tasks.length}` };
      }),
    },
    evidenceRecord: {
      findMany: vi.fn(async (args: { where?: { kind?: string } }) =>
        samples.filter((sample) => sample.kind === args.where?.kind)
      ),
    },
    baseline: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        baselines.push(args.data);
        return { id: `baseline-${baselines.length}` };
      }),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { db, store, tasks, baselines };
}

describe("monthly-intervention/1 decision contract", () => {
  it("validates the stored shape and produces an exact task plan", () => {
    const decision = storedDecision();
    expect(declaresMonthlyInterventionDecision(decision)).toBe(true);
    expect(parseMonthlyInterventionDecision(decision)).not.toBeNull();

    const plan = taskPlanFromOpportunity({
      title: intervention.title,
      summary: intervention.rationale.statement,
      scoreInputs: {},
      recommendationDecision: decision,
    });
    expect(plan).toMatchObject({
      kind: "implementation",
      schemaVersion: MONTHLY_INTERVENTION_SCHEMA_VERSION,
      monthlyInterventionVersion: MONTHLY_INTERVENTION_SCHEMA_VERSION,
      disposition: "implement",
      readiness: "actionable",
      target: decision.target,
      targetPages: [targetUrl],
      change: intervention.change,
      action: intervention.change,
      done_when: intervention.done_when,
      doneWhen: intervention.done_when,
      measure: intervention.measure,
      successMeasure: intervention.measure,
      success: { measure: intervention.measure },
      reviewId: "review-1",
      initiativeKey: "recover",
      supportingCardIds: ["source-1"],
    });
    expect(plan.target).toEqual(decision.target);
    expect(plan.change).toBe(intervention.change);
    expect(plan.done_when).toBe(intervention.done_when);
    expect(plan.measure).toBe(intervention.measure);
  });

  it("rejects malformed persisted shapes instead of falling back to legacy worth fields", () => {
    const valid = storedDecision() as Record<string, unknown>;
    const malformed: Array<[string, unknown]> = [
      ["missing change", { ...valid, change: "" }],
      ["missing done_when", { ...valid, done_when: undefined, doneWhen: undefined }],
      ["missing measure", { ...valid, measure: undefined, success: undefined }],
      ["missing target", { ...valid, target: null }],
      ["relative target", { ...valid, target: { url: "/blog/a", newAsset: false, section: null } }],
      ["non-implement disposition", { ...valid, disposition: "monitor" }],
      ["non-actionable readiness", { ...valid, readiness: "needs_investigation" }],
      ["contradictory action", { ...valid, action: "Different change." }],
      ["contradictory doneWhen", { ...valid, doneWhen: "Different completion check." }],
      ["contradictory success measure", { ...valid, success: { measure: "Different measure." } }],
      ["contradictory targets", { ...valid, targets: [{ pageUrl: "https://example.test/blog/b", role: "update" }] }],
      ["non-empty missing facts", { ...valid, missingFacts: ["current copy"] }],
      ["unknown schema", { ...valid, schemaVersion: "monthly-intervention/2" }],
      ["unknown monthly marker", { ...valid, monthlyInterventionVersion: "monthly-intervention/2" }],
      ["missing monthly source", { ...valid, source: undefined }],
      ["wrong monthly source", { ...valid, source: "other-review" }],
      ["missing disposition", { ...valid, disposition: undefined }],
      ["missing readiness", { ...valid, readiness: undefined }],
      ["non-empty missing_facts", { ...valid, missing_facts: ["current copy"] }],
    ];
    for (const [label, decision] of malformed) {
      expect(parseMonthlyInterventionDecision(decision), label).toBeNull();
      expect(
        () => taskPlanFromOpportunity({ title: "t", summary: "s", scoreInputs: {}, recommendationDecision: decision }),
        label
      ).toThrow(/monthly intervention decision is malformed/);
    }
  });
});

describe("monthly-intervention/1 individual acceptance gate", () => {
  it("accepts a stored monthly opportunity with exact target, change, done_when and measure", async () => {
    const opportunity = storedOpportunity();
    const { db, store, tasks } = acceptanceDb(opportunity);
    const taskId = await acceptOpportunityForSite(db as never, {
      siteId: "site-1",
      opportunityId: "op1",
      assignedTo: "dana",
      expectedDecisionId: null,
    });
    expect(taskId).toBe("task-1");
    expect(store.get("op1")).toMatchObject({ status: "accepted", decidedBy: "dana" });
    expect(tasks[0]?.plan).toMatchObject({
      kind: "implementation",
      target: opportunity.recommendationDecision.target,
      targetPages: [targetUrl],
      change: intervention.change,
      done_when: intervention.done_when,
      measure: intervention.measure,
    });
  });

  it("accepts a supplied decision equal to the stored decision regardless of key order", async () => {
    const opportunity = storedOpportunity();
    const { db } = acceptanceDb(opportunity);
    const reordered = Object.fromEntries(
      Object.entries(opportunity.recommendationDecision as Record<string, unknown>).reverse()
    );
    const taskId = await acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
      title: opportunity.title,
      assignedTo: "dana",
      expectedProjectId: "proj-1",
        expectedSiteId: "site-1",
      recommendationDecision: reordered,
    });
    expect(taskId).toBe("task-1");
  });

  it("rejects stale or mismatched supplied decisions", async () => {
    const opportunity = storedOpportunity();
    const { db, store } = acceptanceDb(opportunity);
    const stale = { ...(opportunity.recommendationDecision as Record<string, unknown>), change: "Earlier wording." };
    await expect(
      acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
        title: opportunity.title,
        assignedTo: "dana",
        expectedProjectId: "proj-1",
        expectedSiteId: "site-1",
        recommendationDecision: stale,
      })
    ).rejects.toThrow(/changed since this page was loaded/);

    await expect(
      acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
        title: opportunity.title,
        assignedTo: "dana",
        expectedProjectId: "proj-1",
        expectedSiteId: "site-1",
        expectedDecisionId: "decision-stale",
      })
    ).rejects.toThrow(/changed since this page was loaded/);

    // acceptOpportunityForSite reads the row before the gate; a decision that
    // changed between those reads is stale and must not be accepted.
    const calls = { count: 0 };
    const firstRead = structuredClone(opportunity);
    const newerDecision = buildMonthlyInterventionDecision({
      intervention: { ...intervention, change: "Newer wording." },
      targetUrl,
      reviewId: "review-1",
      reviewCutoff: "2026-12-17T23:59:59.999Z",
      initiativeKey: "recover",
    });
    const secondRead = storedOpportunity({ recommendationDecision: newerDecision });
    db.opportunity.findUnique = vi.fn(async (args: { where: { id: string } }) => {
      if (args.where.id !== "op1") return null;
      calls.count += 1;
      return calls.count === 1 ? firstRead : secondRead;
    });
    await expect(
      acceptOpportunityForSite(db as never, {
        siteId: "site-1",
        opportunityId: "op1",
        assignedTo: "dana",
        expectedDecisionId: null,
      })
    ).rejects.toThrow(/changed since this page was loaded/);
    expect(store.get("op1")).toMatchObject({ status: "detected" });
  });

  it("rejects malformed persisted monthly decisions, including migrated types", async () => {
    const malformed = { ...(storedDecision() as Record<string, unknown>), done_when: "" };
    for (const type of ["O1_winnable_rank", "O13_user_pain_point"]) {
      const opportunity = storedOpportunity({ type, recommendationDecision: malformed });
      const { db } = acceptanceDb(opportunity);
      await expect(
        acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
          title: opportunity.title,
          assignedTo: "dana",
          expectedProjectId: "proj-1",
        expectedSiteId: "site-1",
        })
      ).rejects.toThrow(/cannot be accepted/);
    }

    const monitored = storedOpportunity({
      recommendationDecision: { ...(storedDecision() as Record<string, unknown>), disposition: "monitor" },
    });
    const { db: monitorDb } = acceptanceDb(monitored);
    await expect(
      acceptOpportunityIntoTaskInTransaction(monitorDb as never, "op1", {
        title: monitored.title,
        assignedTo: "dana",
        expectedProjectId: "proj-1",
        expectedSiteId: "site-1",
      })
    ).rejects.toThrow(/disposition "monitor" cannot be accepted/);
  });

  it("keeps project scope and existing gates enforced", async () => {
    const opportunity = storedOpportunity();
    const { db, store } = acceptanceDb(opportunity);
    await expect(
      acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
        title: opportunity.title,
        assignedTo: "dana",
        expectedSiteId: "site-1",
      } as never)
    ).rejects.toThrow(/requires its project scope/);
    await expect(
      acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
        title: opportunity.title,
        assignedTo: "dana",
        expectedProjectId: "proj-2",
        expectedSiteId: "site-1",
      })
    ).rejects.toThrow(/does not belong to the site's project/);
    await expect(
      acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
        title: opportunity.title,
        assignedTo: " ",
        expectedProjectId: "proj-1",
        expectedSiteId: "site-1",
      })
    ).rejects.toThrow(/human executor/);
    expect(store.get("op1")).toMatchObject({ status: "detected" });
  });
});

describe("monthly-intervention/1 acceptance baseline capture", () => {
  const observedAt = new Date("2026-12-15T00:00:00.000Z");

  it("captures the real page sample with clicks, impressions and page scope", async () => {
    const opportunity = storedOpportunity();
    const { db, baselines } = acceptanceDb(opportunity, [
      {
        kind: "gsc_page",
        dimensions: { url: targetUrl },
        metrics: {
          "first_party:position": { value: 8, unit: "rank" },
          "first_party:impressions": { value: 120, unit: "count" },
          "first_party:clicks": { value: 3, unit: "count" },
        },
        observedAt,
      },
    ]);
    await acceptOpportunityForSite(db as never, {
      siteId: "site-1",
      opportunityId: "op1",
      assignedTo: "dana",
      expectedDecisionId: null,
    });
    expect(baselines).toHaveLength(1);
    expect(baselines[0]).toMatchObject({
      taskId: "task-1",
      observedAt,
      metrics: {
        unobserved: false,
        reason: null,
        query: null,
        position: 8,
        url: targetUrl,
        impressions: 120,
        clicks: 3,
        scope: "page",
      },
    });
    expect(db.evidenceRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ kind: "gsc_page" }) })
    );
  });

  it("keeps query precedence over the plan target page", async () => {
    const opportunity = storedOpportunity({
      dedupKey: "O1:emergency plumber:https://example.test/blog/a",
    });
    const { db, baselines } = acceptanceDb(opportunity, [
      {
        kind: "keyword_rank",
        dimensions: { query: "emergency plumber", url: targetUrl },
        metrics: {
          "first_party:position": { value: 13.5, unit: "rank" },
          "first_party:impressions": { value: 250, unit: "count" },
          "first_party:clicks": { value: 4, unit: "count" },
        },
        observedAt,
      },
      {
        kind: "gsc_page",
        dimensions: { url: targetUrl },
        metrics: {
          "first_party:position": { value: 2, unit: "rank" },
          "first_party:impressions": { value: 999, unit: "count" },
          "first_party:clicks": { value: 99, unit: "count" },
        },
        observedAt,
      },
    ]);
    await acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
      title: opportunity.title,
      assignedTo: "dana",
      expectedProjectId: "proj-1",
        expectedSiteId: "site-1",
    });
    expect(baselines).toHaveLength(1);
    expect(baselines[0]).toMatchObject({
      metrics: {
        unobserved: false,
        query: "emergency plumber",
        position: 13.5,
        url: targetUrl,
        impressions: 250,
        clicks: 4,
        scope: "query",
      },
    });
    expect(db.evidenceRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ kind: "keyword_rank" }) })
    );
  });

  it("records an honest unobserved page baseline with nulls, never synthetic zeros", async () => {
    const opportunity = storedOpportunity();
    const { db, baselines } = acceptanceDb(opportunity);
    await acceptOpportunityIntoTaskInTransaction(db as never, "op1", {
      title: opportunity.title,
      assignedTo: "dana",
      expectedProjectId: "proj-1",
        expectedSiteId: "site-1",
    });
    expect(baselines).toHaveLength(1);
    expect(baselines[0]).toMatchObject({
      metrics: {
        unobserved: true,
        reason: expect.stringMatching(/No Search Console page sample names this page/),
        query: null,
        position: null,
        url: targetUrl,
        impressions: null,
        clicks: null,
        scope: null,
      },
    });
  });
});
