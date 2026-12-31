import { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
import { replayWork } from "@/lib/research/replay-work";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const before = new Date("2026-01-01T00:00:00Z");
const cutoff = new Date("2026-02-01T00:00:00Z");
const after = new Date("2026-03-01T00:00:00Z");
const counts = { ambiguousOwnership: 0, unassignedOwnership: 0, unavailableOpportunities: 0 };

function fixtureTx() {
  const findSite = vi.fn().mockResolvedValue({ id: "a" });
  const findTasks = vi.fn().mockResolvedValue([]);
  const raw = vi.fn().mockResolvedValueOnce([{ explicit: true }]);
  return {
    findSite, findTasks, raw,
    tx: { site: { findFirst: findSite }, task: { findMany: findTasks }, $queryRaw: raw } as unknown as Prisma.TransactionClient,
  };
}

it("retains a parked decision with two tasks under one opportunity ID, without exporting plans or private JSON", async () => {
  const { tx, findTasks, raw } = fixtureTx();
  raw.mockResolvedValueOnce([{
    ...counts, id: "card", status: "parked", title: "Card", summary: "Summary", decidedAt: cutoff,
    recommendationDecision: { target: { url: "https://example.invalid/card" }, privateField: "private" },
  }]);
  const observation = { id: "outcome", verdict: "inconclusive", baselineObservedAt: before, afterObservedAt: cutoff, createdAt: cutoff };
  findTasks.mockResolvedValueOnce([
    {
      id: "task-1", opportunityId: "card", title: "Task 1", status: "delivered", updatedAt: cutoff,
      plan: { targets: [{ role: "new_asset", pageUrl: "/recorded" }, { role: "internal_link", pageUrl: "/related" }], privateBrief: "private" },
      outcomeObservations: [{ ...observation, baselineMetrics: { clicks: 0, position: null, plan: "private" },
        afterMetrics: { arbitraryBlob: "private", impressions: 10, limitation: "Sparse", scope: { private: true } } }],
    },
    {
      id: "task-2", opportunityId: "card", title: "Task 2", status: "awaiting_human", updatedAt: before,
      plan: null, outcomeObservations: [],
    },
    {
      id: "edited", opportunityId: "card", title: "future state", status: "delivered", updatedAt: after,
      plan: null, outcomeObservations: [
        { ...observation, id: "previous-measurement" },
        { ...observation, id: "future-confirmation", verdict: "verified_win", afterMetrics: { confirmedAt: after.toISOString() } },
      ],
    },
  ]);
  const result = await replayWork(tx, "p", "a", cutoff);
  expect(result.work).toEqual([{
    id: "card", status: "parked", title: "Card", summary: "Summary", decidedAt: cutoff,
    target: { pageUrl: "https://example.invalid/card", newAsset: null },
    recordedTargets: ["https://example.invalid/card"],
    tasks: [
      { id: "task-1", title: "Task 1", status: "delivered", target: { pageUrl: "/recorded", newAsset: true }, recordedTargets: ["/recorded", "/related"] },
      { id: "task-2", title: "Task 2", status: "awaiting_human", target: { pageUrl: null, newAsset: false }, recordedTargets: [] },
    ],
    outcomes: [
      { ...observation, taskId: "task-1", baseline: { clicks: 0, position: null }, after: { impressions: 10, limitation: "Sparse" } },
      { ...observation, id: "previous-measurement", taskId: "edited", baseline: {}, after: {} },
    ],
  }]);
  expect(result.coverage).toMatchObject({ ownership: "explicit", included: 1, unavailableTasks: 1, unavailableOutcomes: 1 });
  expect(JSON.stringify(result)).not.toMatch(/private|future/);
  expect(findTasks).toHaveBeenCalledWith(expect.objectContaining({
    where: { opportunityId: { in: ["card"] }, createdAt: { lte: cutoff } },
    select: expect.objectContaining({
      outcomeObservations: expect.objectContaining({
        where: { createdAt: { lte: cutoff }, baselineObservedAt: { lte: cutoff }, afterObservedAt: { lte: cutoff } },
      }),
    }),
  }));
});

it("checks the active site in the requested project before reading any work", async () => {
  const { tx, findSite, raw, findTasks } = fixtureTx();
  findSite.mockResolvedValue(null);
  await expect(replayWork(tx, "other-project", "a", cutoff)).rejects.toThrow("Invalid work replay scope");
  expect(raw).not.toHaveBeenCalled();
  expect(findTasks).not.toHaveBeenCalled();
  expect(findSite).toHaveBeenCalledWith({
    where: {
      id: "a", projectId: "other-project", retiredAt: null, createdAt: { lte: cutoff },
      project: { retiredAt: null, status: "ACTIVE", workspace: { status: "ACTIVE" } },
    },
    select: { id: true },
  });
});

it.runIf(postgresIntegrationOptedIn("RUN_REPLAY_WORK_POSTGRES_TESTS"))(
  "runs legacy and explicit ownership against PostgreSQL, including a retired sibling and late links",
  async () => {
    const { db } = await import("@/lib/db");
    await db.$transaction(async (pg) => {
      const fixture = fixtureTx();
      // Shadow only the raw query tables for this transaction; no persisted fixture or schema changes.
      const tx = { ...fixture.tx, $queryRaw: pg.$queryRaw.bind(pg) };
      const timestampColumns = `"createdAt" timestamp, "updatedAt" timestamp`;
      for (const ddl of [
        `"Site" (id text primary key, "projectId" text, "retiredAt" timestamp)`,
        `"Opportunity" (id text primary key, "projectId" text, "clusterId" text, "initiativeId" text,
          "recommendationEvidenceId" text, status text, title text, summary text, "decidedAt" timestamp,
          "recommendationDecision" jsonb, ${timestampColumns})`,
        `"OpportunityExecution" ("opportunityId" text, "siteId" text, "projectId" text, "createdAt" timestamp)`,
        `"DemandMapCluster" (id text primary key, "projectId" text, slug text)`,
        `"EvidenceRecord" (id text primary key, "projectId" text, "siteId" text, kind text, dimensions jsonb,
          "createdAt" timestamp, "observedAt" timestamp)`,
        `"EvidenceEdge" ("fromId" text, "toId" text, "fromType" text, "toType" text, "createdAt" timestamp)`,
        `"MonthlyInitiative" (id text primary key, "reviewId" text, "createdAt" timestamp)`,
        `"MonthlySiteReview" (id text primary key, "siteId" text, "projectId" text, cutoff timestamp, "createdAt" timestamp)`,
      ]) await pg.$executeRaw(Prisma.sql`CREATE TEMP TABLE ${Prisma.raw(ddl)} ON COMMIT DROP`);

      await pg.$executeRaw`INSERT INTO "Site" VALUES ('a', 'p', NULL), ('remote', 'other', NULL)`;
      await pg.$executeRaw`
        INSERT INTO "Opportunity" (id, "projectId", status, title, summary, "createdAt", "updatedAt", "decidedAt")
        SELECT id, p, s, id, id, created, edited, created FROM (VALUES
          ('sole', 'p', 'parked', ${before}, ${before}),
          ('owned', 'p', 'accepted', ${before}, ${before}),
          ('conflict', 'p', 'closed', ${before}, ${before}),
          ('linked', 'p', 'rejected', ${before}, ${before}),
          ('cluster', 'p', 'in_progress', ${before}, ${before}),
          ('retired-owner', 'p', 'parked', ${before}, ${before}),
          ('late-link', 'p', 'parked', ${before}, ${before}),
          ('edited', 'p', 'delivered', ${before}, ${after}),
          ('future', 'p', 'accepted', ${after}, ${after}),
          ('undecided', 'p', 'detected', ${before}, ${before}),
          ('foreign', 'other', 'accepted', ${before}, ${before})
        ) AS v(id, p, s, created, edited)
      `;
      await pg.$executeRaw`INSERT INTO "OpportunityExecution" VALUES ('conflict', 'remote', 'other', ${before})`;
      const sole = await replayWork(tx, "p", "a", cutoff);
      expect(sole.work.map(row => row.id)).toContain("sole");
      expect(sole.work.map(row => row.id)).toContain("undecided");
      expect(sole.work.map(row => row.id)).not.toContain("conflict");
      expect(sole.coverage.ambiguousOwnership).toBe(1);
      await pg.$executeRaw`DELETE FROM pg_temp."OpportunityExecution" WHERE "opportunityId" = 'conflict'`;
      await pg.$executeRaw`INSERT INTO "Site" VALUES ('retired', 'p', ${before})`;
      await pg.$executeRaw`
        INSERT INTO "OpportunityExecution" VALUES
          ('owned', 'a', 'p', ${before}), ('owned', 'a', 'p', ${before}), ('edited', 'a', 'p', ${before}),
          ('conflict', 'a', 'p', ${before}), ('conflict', 'retired', 'p', ${after}),
          ('retired-owner', 'retired', 'p', ${before}), ('late-link', 'a', 'p', ${after})
      `;
      await pg.$executeRaw`
        INSERT INTO "EvidenceRecord" VALUES
          ('e1', 'p', 'a', 'other', '{}', ${before}, ${before}),
          ('e2', 'p', 'a', 'keyword_universe_membership', '{"cluster":"known"}', ${before}, ${before})
      `;
      await pg.$executeRaw`
        INSERT INTO "EvidenceEdge" VALUES ('e1', 'linked', 'evidence_record', 'opportunity', ${before})
      `;
      await pg.$executeRaw`INSERT INTO "DemandMapCluster" VALUES ('c1', 'p', 'known')`;
      await pg.$executeRaw`UPDATE "Opportunity" SET "clusterId" = 'c1' WHERE id = 'cluster'`;
      const legacy = await replayWork(tx, "p", "a", cutoff);
      expect(legacy.work.map(row => row.id)).toEqual(["cluster", "linked", "owned"]);
      expect(legacy.coverage).toMatchObject({
        ownership: "legacy", ambiguousOwnership: 1, unassignedOwnership: 3, unavailableOpportunities: 1,
      });

      await pg.$executeRaw`ALTER TABLE pg_temp."Opportunity" ADD COLUMN "siteId" text`;
      await pg.$executeRaw`UPDATE pg_temp."Opportunity" SET "siteId" = 'a' WHERE id IN ('owned', 'edited', 'future', 'foreign')`;
      await pg.$executeRaw`UPDATE pg_temp."Opportunity" SET "siteId" = 'retired' WHERE id = 'retired-owner'`;
      const explicit = await replayWork(tx, "p", "a", cutoff);
      expect(explicit.work.map(row => row.id)).toEqual(["owned"]);
      expect(explicit.coverage).toMatchObject({
        ownership: "explicit", ambiguousOwnership: 0, unassignedOwnership: 6, unavailableOpportunities: 1,
      });
    }, { isolationLevel: "RepeatableRead" });
  },
);
