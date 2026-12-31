import { describe, expect, it, vi } from "vitest";

import {
  decisionReady,
  readReviewDecisionContext,
  selectReviewCard,
} from "@/lib/platform/decision-ready";
import { loadTargetExistence, targetEligibility } from "@/lib/opportunities/target-existence";
import { readOpportunityBoard } from "@/lib/opportunities/board";
import { acceptOpportunityIntoTaskInTransaction } from "@/lib/funnel/join";
import { reportOpportunityWork } from "@/lib/opportunities/external-execution";
import { acceptMonthlyInitiativeForSite } from "@/lib/funnel/monthly-initiative-accept";

type Row = Record<string, unknown>;

function createProposal(url: string, overrides: Row = {}) {
  return {
    schemaVersion: "phase3-v1",
    source: "phase3-topic-map",
    lane: "content_business",
    kind: "cluster_hub",
    readiness: "actionable",
    title: "New page",
    summary: "A new page is needed.",
    whyNow: "Demand.",
    evidenceRefs: [],
    target: { url, newAsset: true, section: null },
    action: "Create the page.",
    expectedOutcome: "The page ranks.",
    effort: "small",
    confidence: "medium",
    confidenceReason: null,
    expiresAt: null,
    topicSlug: null,
    sources: [],
    critique: null,
    ...overrides,
  };
}

function crawlDb(options: {
  crawl?: Row | null;
  pages?: Row[];
  domain?: string;
}) {
  const crawl = options.crawl === undefined
    ? { id: "crawl-1", pagesFound: 3, maxPages: 200 }
    : options.crawl;
  return {
    site: { findFirst: vi.fn(async () => ({ id: "site-1", domain: options.domain ?? "example.test" })) },
    crawl: { findFirst: vi.fn(async () => crawl) },
    auditPage: {
      findMany: vi.fn(async () => options.pages ?? [
        { url: "https://example.test/blog/a", statusCode: 200 },
        { url: "https://www.example.test/post/caf%C3%A9-au-lait", statusCode: 200 },
        { url: "https://example.test/b", statusCode: 200 },
      ]),
    },
  };
}

describe("current target existence for structured newAsset decisions", () => {
  it("blocks a detected create whose target exists, but preserves accepted history", async () => {
    const db = crawlDb({});
    const context = await loadTargetExistence(db, { siteId: "site-1", projectId: "p1", siteDomain: "example.test" });
    expect(context.coverageComplete).toBe(true);

    const blocked = targetEligibility(
      { status: "detected", recommendationDecision: createProposal("https://www.example.test/blog/a") },
      context,
    );
    expect(blocked).toEqual({ eligible: false, reason: "target_exists" });

    const accepted = targetEligibility(
      { status: "accepted", recommendationDecision: createProposal("https://www.example.test/blog/a") },
      context,
    );
    expect(accepted).toEqual({ eligible: true, reason: null });

    const delivered = targetEligibility(
      { status: "delivered", recommendationDecision: createProposal("https://www.example.test/blog/a") },
      context,
    );
    expect(delivered).toEqual({ eligible: true, reason: null });
  });

  it("allows a detected create only when a complete crawl proves the target absent", async () => {
    const db = crawlDb({});
    const context = await loadTargetExistence(db, { siteId: "site-1", projectId: "p1", siteDomain: "example.test" });

    expect(
      targetEligibility(
        { status: "detected", recommendationDecision: createProposal("/new-page") },
        context,
      ),
    ).toEqual({ eligible: true, reason: null });
  });

  it("fails closed for creates when the crawl is missing, capped or scattered with blocked pages", async () => {
    const decision = createProposal("https://example.test/new-page");
    const missing = await loadTargetExistence(
      { site: { findFirst: async () => ({ id: "site-1", domain: "example.test" }) }, crawl: { findFirst: async () => null }, auditPage: { findMany: async () => [] } },
      { siteId: "site-1", projectId: "p1", siteDomain: "example.test" },
    );
    expect(targetEligibility({ status: "detected", recommendationDecision: decision }, missing)).toMatchObject({
      eligible: false,
      reason: "coverage_unknown",
    });

    const capped = await loadTargetExistence(
      crawlDb({ crawl: { id: "crawl-1", pagesFound: 200, maxPages: 200 } }),
      { siteId: "site-1", projectId: "p1", siteDomain: "example.test" },
    );
    expect(targetEligibility({ status: "detected", recommendationDecision: decision }, capped)).toMatchObject({
      eligible: false,
      reason: "coverage_unknown",
    });

    const blocked = await loadTargetExistence(
      crawlDb({ pages: [{ url: "https://example.test/blog/a", statusCode: 200 }, { url: "https://example.test/old", statusCode: 404 }] }),
      { siteId: "site-1", projectId: "p1", siteDomain: "example.test" },
    );
    expect(targetEligibility({ status: "detected", recommendationDecision: decision }, blocked)).toMatchObject({
      eligible: false,
      reason: "coverage_unknown",
    });
  });

  it("matches URL-encoded and Unicode paths as the same target and scopes hosts separately", async () => {
    const db = crawlDb({
      pages: [
        { url: "https://www.example.test/post/l-art-de-la-restauration-%C3%A0-un-abat-jour", statusCode: 200 },
        { url: "https://example.test/new-page", statusCode: 200 },
      ],
    });
    const context = await loadTargetExistence(db, { siteId: "site-1", projectId: "p1", siteDomain: "example.test" });

    // Decoded decision target vs encoded crawl URL.
    expect(
      targetEligibility(
        { status: "detected", recommendationDecision: createProposal("https://www.example.test/post/l-art-de-la-restauration-à-un-abat-jour") },
        context,
      ),
    ).toEqual({ eligible: false, reason: "target_exists" });

    // Same path on another host does not collide with this site's crawl.
    expect(
      targetEligibility(
        { status: "detected", recommendationDecision: createProposal("https://other.test/new-page") },
        context,
      ),
    ).toEqual({ eligible: true, reason: null });
  });

  it("uses decisionView for canonical new_asset targets rather than the existing update target", async () => {
    const context = await loadTargetExistence(crawlDb({}), { siteId: "site-1", projectId: "p1", siteDomain: "example.test" });
    const canonical = {
      schemaVersion: "recommendation-decision/2",
      readiness: "actionable",
      intervention: "update_page",
      change: "Update the hub and add the detail page.",
      success: { measure: "The detail page is published." },
      targets: [
        { pageUrl: "https://example.test/blog/a", role: "update", rationale: "Hub exists." },
        { pageUrl: "https://example.test/blog/new-detail", role: "new_asset", rationale: "Missing detail page." },
      ],
    };
    expect(targetEligibility({ status: "detected", recommendationDecision: canonical }, context)).toEqual({
      eligible: true,
      reason: null,
    });
    const existingNewAsset = {
      ...canonical,
      targets: [
        { pageUrl: "https://example.test/blog/a", role: "update", rationale: "Hub exists." },
        { pageUrl: "https://example.test/blog/a", role: "new_asset", rationale: "Duplicate." },
      ],
    };
    expect(targetEligibility({ status: "detected", recommendationDecision: existingNewAsset }, context)).toEqual({
      eligible: false,
      reason: "target_exists",
    });
  });

  it("loads the latest completed crawl once per site/project, not per row", async () => {
    const db = crawlDb({});
    const context = await loadTargetExistence(db, { siteId: "site-1", projectId: "p1", siteDomain: "example.test" });
    targetEligibility({ status: "detected", recommendationDecision: createProposal("/a") }, context);
    targetEligibility({ status: "detected", recommendationDecision: createProposal("/b") }, context);
    targetEligibility({ status: "detected", recommendationDecision: createProposal("/c") }, context);
    expect(db.crawl.findFirst).toHaveBeenCalledTimes(1);
    expect(db.auditPage.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("the shared selector and board enforce target existence", () => {
  const reviewRow = {
    id: "review-1",
    review: { interventions: [], initiatives: [], card_placements: [] },
  };

  function contextDb() {
    const base = crawlDb({});
    return {
      ...base,
      monthlySiteReview: { findFirst: vi.fn(async () => reviewRow) },
      monthlyInitiative: { findMany: vi.fn(async () => []) },
    };
  }

  it("rejects a detected create on the selector and decisionReady, preserving accepted work", async () => {
    const db = contextDb();
    const context = await readReviewDecisionContext(db as never, { projectId: "p1", siteId: "site-1", siteDomain: "example.test" });
    const detected = {
      id: "detected-create",
      status: "detected",
      initiativeId: null,
      detectedBy: "phase3:topic-map",
      recommendationDecision: createProposal("https://example.test/blog/a"),
      scoreInputs: {},
    };
    const selection = selectReviewCard(context, detected);
    expect(selection).toMatchObject({ executable: false, groupedAction: false, excludedReason: "target_exists" });
    expect(
      decisionReady(
        {
          status: "detected",
          pageUrl: "https://example.test/blog/a",
          newPage: true,
          action: "Create the page.",
          successMeasure: "The page ranks.",
          scoreInputs: {},
        },
        detected.recommendationDecision,
        context.targetExistence,
      ),
    ).toBe(false);

    const accepted = { ...detected, id: "accepted-create", status: "accepted" };
    expect(selectReviewCard(context, accepted)).toMatchObject({ executable: true, excludedReason: null });
    expect(
      decisionReady(
        {
          status: "accepted",
          pageUrl: "https://example.test/blog/a",
          newPage: true,
          action: "Create the page.",
          successMeasure: "The page ranks.",
          scoreInputs: {},
        },
        accepted.recommendationDecision,
        context.targetExistence,
      ),
    ).toBe(true);
  });

  it("removes the blocked create from board ready rows but keeps accepted history and batches the crawl read", async () => {
    const db = {
      ...contextDb(),
      opportunity: {
        findMany: vi.fn(async () => [
          {
            id: "detected-create",
            title: "Detected create",
            summary: "s",
            status: "detected",
            type: "O3_content_gap",
            dedupKey: "O3:https://example.test/blog/a:X",
            evidenceClass: "measured",
            scoreValue: 50,
            scoreInputs: {},
            recommendationDecision: createProposal("https://example.test/blog/a"),
            detectedBy: "phase3:topic-map",
            initiativeId: null,
            firstDetectedAt: new Date("2026-12-01T00:00:00Z"),
            updatedAt: new Date("2026-12-02T00:00:00Z"),
          },
          {
            id: "accepted-create",
            title: "Accepted create",
            summary: "s",
            status: "accepted",
            type: "O3_content_gap",
            dedupKey: "O3:https://example.test/blog/a:Y",
            evidenceClass: "measured",
            scoreValue: 40,
            scoreInputs: {},
            recommendationDecision: createProposal("https://example.test/blog/a"),
            detectedBy: "phase3:topic-map",
            initiativeId: null,
            firstDetectedAt: new Date("2026-12-01T00:00:00Z"),
            updatedAt: new Date("2026-12-02T00:00:00Z"),
          },
        ]),
      },
      opportunityExecution: { findMany: vi.fn(async () => []) },
      keyword: { groupBy: vi.fn(async () => []), findMany: vi.fn(async () => []) },
    };
    const board = await readOpportunityBoard(db as never, "p1", { siteId: "site-1", ready: true, limit: 25 });
    expect(board.opportunities.map((row) => row.id)).toEqual(["accepted-create"]);
    expect((db as unknown as { crawl: { findFirst: ReturnType<typeof vi.fn> } }).crawl.findFirst).toHaveBeenCalledTimes(1);
    expect((db as unknown as { auditPage: { findMany: ReturnType<typeof vi.fn> } }).auditPage.findMany).toHaveBeenCalledTimes(1);
  });

  it("rejects acceptance of a detected create whose target exists", async () => {
    const opportunity = {
      id: "op-1",
      projectId: "p1",
      siteId: "site-1",
      status: "detected",
      type: "O3_content_gap",
      title: "Create it",
      summary: "s",
      scoreInputs: {},
      recommendationDecision: createProposal("https://example.test/blog/a"),
      recommendationFingerprint: null,
      dedupKey: "O3:x",
    };
    const updateMany = vi.fn();
    const create = vi.fn();
    const db = {
      ...crawlDb({}),
      opportunity: {
        findUnique: vi.fn(async () => opportunity),
        updateMany,
      },
      task: { create },
      baseline: { create: vi.fn() },
      evidenceRecord: { findMany: vi.fn(async () => []) },
    };
    await expect(
      acceptOpportunityIntoTaskInTransaction(db as never, "op-1", {
        title: "Create it",
        assignedTo: "dana",
        expectedProjectId: "p1",
        expectedSiteId: "site-1",
      }),
    ).rejects.toThrow(/already exists/);
    expect(updateMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});


describe("grouped acceptance and delivery cannot bypass target existence", () => {
  function card(id: string, status: string, url: string, newAsset: boolean) {
    return {
      id,
      projectId: "p1",
      siteId: "site-1",
      status,
      title: `Card ${id}`,
      summary: "s",
      dedupKey: `O3:${url}:${id}`,
      type: "O3_content_gap",
      detectedBy: "phase3:topic-map",
      initiativeId: "init-1",
      scoreInputs: {},
      recommendationDecision: newAsset ? createProposal(url) : null,
      recommendationFingerprint: null,
    };
  }

  function initiativeDb(cards: Row[]) {
    const map = new Map(cards.map((row) => [String(row.id), { ...row }]));
    const updates: Row[] = [];
    const executions: Row[] = [];
    const tasks: Row[] = [];
    const initiative = {
      id: "init-1",
      key: "recover",
      decision: "pending",
      title: "Recover pages",
      outcome: "Pages recover.",
      pages: ["/blog/a", "/new-page"],
      doneWhen: "Pages answer.",
      successMeasure: "Clicks rise.",
      reviewDate: new Date("2027-01-15T00:00:00Z"),
      size: "medium",
      reviewId: "review-1",
      review: { id: "review-1", review: { card_placements: [] } },
      opportunities: cards,
    };
    const db: Row = {
      ...crawlDb({}),
      monthlySiteReview: { findFirst: async () => ({ id: "review-1" }) },
      site: {
        findUnique: async () => ({ id: "site-1", projectId: "p1", domain: "example.test" }),
        findFirst: async () => ({ domain: "example.test", id: "site-1" }),
      },
      opportunity: {
        findFirst: async () => null,
        findUnique: async (args: Row) => map.get(String((args.where as Row).id)) ?? null,
        findMany: async () => [...map.values()].map((row) => ({ ...row })),
        update: async (args: Row) => {
          updates.push(args);
          const id = String((args.where as Row).id);
          const row = map.get(id);
          if (row) Object.assign(row, args.data);
          return { id };
        },
        updateMany: async (args: Row) => {
          const data = args.data as Row;
          const where = args.where as Row;
          const rawId = where.id as { in?: string[] } | string | undefined;
          const ids = rawId && typeof rawId === "object" && Array.isArray(rawId.in)
            ? rawId.in
            : [String(rawId)];
          let count = 0;
          for (const id of ids) {
            const row = map.get(id);
            if (!row || (where.status && row.status !== where.status)) continue;
            Object.assign(row, data);
            updates.push({ id, ...data });
            count += 1;
          }
          return { count };
        },
      },
      monthlyInitiative: {
        findFirst: async () => initiative,
        update: async (args: Row) => {
          Object.assign(initiative, args.data);
          return initiative;
        },
      },
      opportunityExecution: {
        create: async (args: Row) => {
          executions.push(args.data as Row);
          return { id: (args.data as Row).id ?? `exec-${executions.length}` };
        },
        findUnique: async (args: Row) => executions.find((row) => row.id === (args.where as Row).id) ?? null,
      },
      task: {
        findFirst: async () => null,
        findMany: async () => [],
        create: async (args: Row) => {
          tasks.push(args.data as Row);
          return { id: `task-${tasks.length}` };
        },
        update: async () => ({}),
      },
      baseline: { create: async () => ({}) },
      evidenceRecord: { findMany: async () => [] },
      businessKnowledgeDocument: { findUnique: async () => null },
      $transaction: async (fn: (tx: Row) => unknown) => fn(db),
    };
    return { db: db as never, map, updates, executions, tasks, initiative };
  }

  it("filters a blocked detected create out of legacy grouped acceptance", async () => {
    const store = initiativeDb([
      card("blocked-create", "detected", "https://example.test/blog/a", true),
      card("normal-update", "detected", "https://example.test/b", false),
    ]);
    const result = await acceptMonthlyInitiativeForSite(
      store.db,
      { siteId: "site-1", initiativeId: "init-1", decidedBy: "dana" },
      {
        authority: async () => ({ managed: false, executor: "crawlseo-agent" }),
        prepareFromCard: async () => ({ id: "agent-1", kind: "wix_page", status: "preparing", route: "/b" }),
        prepareFromInitiative: async () => ({ id: "agent-2", kind: "wix_page", status: "preparing", route: null }),
      },
    );
    expect(result.leadOpportunityId).toBe("normal-update");
    expect(store.map.get("blocked-create")).toMatchObject({ status: "detected" });
    expect(store.map.get("normal-update")).toMatchObject({ status: "accepted" });
  });

  it("refuses a legacy grouped acceptance whose only attached card is a blocked detected create", async () => {
    const store = initiativeDb([
      card("blocked-create", "detected", "https://example.test/blog/a", true),
    ]);
    await expect(
      acceptMonthlyInitiativeForSite(
        store.db,
        { siteId: "site-1", initiativeId: "init-1", decidedBy: "dana" },
        {
          authority: async () => ({ managed: false, executor: "crawlseo-agent" }),
          prepareFromCard: async () => ({ id: "agent-1", kind: "wix_page", status: "preparing", route: "/a" }),
          prepareFromInitiative: async () => ({ id: "agent-2", kind: "wix_page", status: "preparing", route: null }),
        },
      ),
    ).rejects.toThrow(/no executable/);
    expect(store.map.get("blocked-create")).toMatchObject({ status: "detected" });
  });

  it("filters a blocked detected create out of legacy grouped reporting", async () => {
    const store = initiativeDb([
      card("blocked-create", "detected", "https://example.test/blog/a", true),
      card("normal-update", "detected", "https://example.test/b", false),
    ]);
    const result = await reportOpportunityWork(store.db, "p1", {
      siteId: "site-1",
      opportunityId: "init-1",
      executorId: "mcp:test",
      workKind: "content",
      note: "Delivered.",
      commitSha: "abc1234",
    });
    expect(result.cardsReported).toBe(1);
    expect(store.map.get("blocked-create")).toMatchObject({ status: "detected" });
    expect(store.map.get("normal-update")).toMatchObject({ status: "delivered" });
  });
});
