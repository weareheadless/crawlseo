import { describe, expect, it, vi } from "vitest";

import { rescoreAllProjects, rescoreProjectOpportunities } from "@/lib/funnel/rescore";
import { ASSESSMENT_VERSION, computeScore, type ScoreInputs } from "@/lib/funnel/scoring";

/**
 * `scoreValue` is computed once inside `writeOpportunity` and never again, so a row
 * keeps the score it had when first written. When a later bundle supplies impressions,
 * a competitor position or measured reach, the number does not move — which is why
 * "re-run the month and the board reorders" did not happen, and why any one-off backfill
 * would be correct for a day and then decay.
 *
 * The trigger, decided 2026-11-25: **pipeline end plus a nightly sweep**. This file
 * pins the entry point those two callers share.
 */

/**
 * The inputs a re-score writes for `inputs()`: the same facts plus the derived demand
 * fields. Used where a test needs a row already at steady state.
 */
function steadyInputs(businessValue = 0.85): ScoreInputs {
  const base = inputs(businessValue);
  return { ...base, worth: { ...base.worth, hasSerp: false, demandResolution: "candidate" } };
}

function inputs(businessValue = 0.85): ScoreInputs {
  return {
    worth: {
      change: "New Spanish article: apnea as a sport",
      volume: 1300,
      intentFit: 0.35,
      readiness: "actionable",
      technical: false,
      windowDays: 28,
      measurement: "observed_baseline",
      targetPages: ["https://example.test/es/apnea"],
      benefitTrack: "organic_growth",
      intervention: "create_asset",
      volumeSource: "provider",
      businessValue,
      businessValueSource: "cluster",
      targetPosition: 10,
      currentPosition: null,
      observedImpressions: 0,
      unmeasured: false,
    },
    effort: { sizeFactor: 1, playTypeBase: 8 },
    freshness: 0.9,
    stability: 0.8,
    evidenceCompleteness: "both",
    winProbability: {
      authorityGap: null,
      pageStrength: null,
      rankDistance: null,
      playTypeFactor: 0.6,
      serpCompetition: null,
    },
    winProbabilitySource: {
      authorityGap: "assumed",
      pageStrength: "assumed",
      rankDistance: "assumed",
      playTypeFactor: "assumed",
      serpCompetition: "assumed",
    },
  } as unknown as ScoreInputs;
}

type Row = {
  id: string;
  title: string;
  status: string;
  scoreValue: number | null;
  assessmentVersion?: number;
  scoreInputs: unknown;
  evidenceClass?: string;
  updatedAt?: Date;
  siteId?: string;
};

/** A client that records updates, like the mocks the rest of the funnel tests use. */
function mockDb(rows: Row[]) {
  const updates: { where: Record<string, unknown>; data: Record<string, unknown> }[] = [];
  for (const row of rows) {
    row.siteId ??= "only-site";
    row.assessmentVersion ??= ASSESSMENT_VERSION;
    row.updatedAt ??= new Date("2026-12-01T00:00:00.000Z");
  }
  return {
    updates,
    db: {
      // The re-score reads the site's declared offer values and the cluster's intent, so
      // a row written before the index ranked on them can learn them. No offers declared
      // and no cluster means both stay unknown, which is the state these fixtures test.
      // `site` carries both reads: the sweep filters retired sites, and the re-score
      // reads the site's declared offer values for this project.
      site: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => [{ id: "only-site" }]),
        findUnique: vi.fn(async () => ({ id: "only-site", projectId: "p1", retiredAt: null })),
      },
      siteProfile: { findUnique: vi.fn(async () => null) },
      opportunity: {
        findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
          rows.filter((row) => row.siteId === args.where.siteId)
        ),
        updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          updates.push(args);
          const row = rows.find((candidate) =>
            candidate.id === args.where.id &&
            candidate.siteId === args.where.siteId &&
            candidate.status === args.where.status &&
            candidate.updatedAt === args.where.updatedAt
          );
          if (row) Object.assign(row, args.data);
          return { count: row ? 1 : 0 };
        }),
      },
    },
  };
}

describe("a stored score follows its inputs", () => {
  it("raises a row whose inputs improved since it was written", async () => {
    // The row was scored when its business value was unknown; the cluster has since been
    // rated. Same work, different number.
    const stale = computeScore(inputs(0.25)).scoreValue;
    const fresh = computeScore(inputs(0.85)).scoreValue;
    expect(fresh).toBeGreaterThan(stale);

    const { db, updates } = mockDb([
      { id: "op-1", title: "apnea article", status: "detected", scoreValue: stale, scoreInputs: inputs(0.85) },
    ]);
    const result = await rescoreProjectOpportunities(db as never, { projectId: "p1" });

    expect(result.changed).toBe(1);
    expect(result.movements[0]).toMatchObject({ id: "op-1", from: stale, to: fresh, delta: 5.21 });
    expect(updates[0].data.scoreValue).toBe(fresh);
  });

  it("writes lastScoredAt, so a board can say how stale it is", async () => {
    // It was written at first insert and read by nothing. A re-score that does not
    // stamp it leaves the same silence in place.
    const stale = computeScore(inputs(0.25)).scoreValue;
    const { db, updates } = mockDb([
      { id: "op-1", title: "t", status: "detected", scoreValue: stale, scoreInputs: inputs(0.85) },
    ]);
    await rescoreProjectOpportunities(db as never, { projectId: "p1" });
    expect(updates[0].data.lastScoredAt).toBeInstanceOf(Date);
  });

  it("is idempotent: a second run changes nothing", async () => {
    // The property the nightly sweep depends on. A job that rewrites rows every run
    // makes "did anything change?" unanswerable. The stored row has to carry the class
    // as well as the score, because both are compared.
    //
    // It also has to carry the demand fields the re-score derives (`hasSerp`,
    // `demandResolution`). This fixture used to omit them, so the first run added them and
    // the test read that as a legitimate change — which is exactly right for a row that has
    // never been re-scored, and exactly wrong as a test of the steady state. A steady-state
    // row is one already written by this version.
    const scored = computeScore(steadyInputs());
    const { db, updates } = mockDb([
      {
        id: "op-1",
        title: "t",
        status: "detected",
        scoreValue: scored.scoreValue,
        evidenceClass: scored.evidenceClass,
        scoreInputs: steadyInputs(),
      },
    ]);
    const first = await rescoreProjectOpportunities(db as never, { projectId: "p1" });
    expect(first.changed).toBe(0);
    expect(first.unchanged).toBe(1);
    expect(updates).toHaveLength(0);
  });

  it("writes nothing in a dry run", async () => {
    const stale = computeScore(inputs(0.25)).scoreValue;
    const { db, updates } = mockDb([
      { id: "op-1", title: "t", status: "detected", scoreValue: stale, scoreInputs: inputs(0.85) },
    ]);
    const result = await rescoreProjectOpportunities(db as never, { projectId: "p1", dryRun: true });
    expect(result.changed).toBe(1);
    expect(updates).toHaveLength(0);
  });
});

describe("a re-score never moves work a person owns", () => {
  it.each(["accepted", "in_progress", "delivered"])("leaves a %s row alone", async (status) => {
    // That row carries a task and a brief chosen at its current priority. Moving the
    // number under it silently is the same defect as the backfill rewriting them.
    const stale = computeScore(inputs(0.25)).scoreValue;
    const { db, updates } = mockDb([
      { id: "op-1", title: "t", status, scoreValue: stale, scoreInputs: inputs(0.85) },
    ]);
    const result = await rescoreProjectOpportunities(db as never, { projectId: "p1" });
    expect(result.humanOwned).toBe(1);
    expect(result.changed).toBe(0);
    expect(updates).toHaveLength(0);
  });

  it("includes them only when explicitly asked", async () => {
    const stale = computeScore(inputs(0.25)).scoreValue;
    const { db } = mockDb([
      { id: "op-1", title: "t", status: "accepted", scoreValue: stale, scoreInputs: inputs(0.85) },
    ]);
    const result = await rescoreProjectOpportunities(db as never, { projectId: "p1", includeHumanOwned: true });
    expect(result.changed).toBe(1);
  });
});

describe("a missing input is reported, not invented", () => {
  it("counts a row with no worth block as unscorable", async () => {
    const { db, updates } = mockDb([
      { id: "op-1", title: "t", status: "detected", scoreValue: 12, scoreInputs: { effort: {} } },
    ]);
    const result = await rescoreProjectOpportunities(db as never, { projectId: "p1" });
    expect(result.unscorable).toBe(1);
    expect(result.changed).toBe(0);
    expect(updates).toHaveLength(0);
  });

  it("counts a row whose inputs are not an object at all", async () => {
    const { db } = mockDb([
      { id: "op-1", title: "t", status: "detected", scoreValue: 12, scoreInputs: null },
    ]);
    const result = await rescoreProjectOpportunities(db as never, { projectId: "p1" });
    expect(result.unscorable).toBe(1);
  });
});

describe("the sweep walks live sites only", () => {
  it("skips a project whose site is retired", async () => {
    // A retired site's board is history. Rewriting its numbers changes a record nobody
    // asked to change.
    const findMany = vi.fn(async () => []);
    const db = {
      opportunity: {
        findMany: vi.fn(async (args: { where: { projectId: string } }) =>
          args.where.projectId === "p1"
          ? [{ id: "op-1", title: "t", status: "detected", scoreValue: 0, scoreInputs: inputs(), siteId: "live-site" }]
            : []
        ),
        updateMany: vi.fn(),
      },
      site: { findMany, findUnique: vi.fn(async () => ({ id: "live-site", projectId: "p1", retiredAt: null })) },
      siteProfile: { findUnique: vi.fn(async () => null) },
      demandMapCluster: { findMany: vi.fn(async () => []) },
      evidenceRecord: { findMany: vi.fn(async () => []) },
    };
    const out = await rescoreAllProjects(db as never, { dryRun: true });
    expect([...out.keys()]).toEqual([]);
    // The query itself filters retired sites, so the sweep cannot see a retired one.
    expect((findMany.mock.calls[0] as unknown[])[0]).toMatchObject({ where: { retiredAt: null } });
  });

  it("orders reported movements by size, so the log shows what matters", async () => {
    const small = computeScore(inputs(0.3)).scoreValue;
    const { db } = mockDb([
      { id: "small", title: "small move", status: "detected", scoreValue: small, scoreInputs: inputs(0.35) },
      { id: "big", title: "big move", status: "detected", scoreValue: 0, scoreInputs: inputs(0.95) },
    ]);
    const result = await rescoreProjectOpportunities(db as never, { projectId: "p1" });
    expect(result.movements[0].id).toBe("big");
  });

  it("scopes opportunity, cluster and evidence reads and guards writes by site, status and updatedAt", async () => {
    const updatedAt = new Date("2026-12-01T00:00:00.000Z");
    const rows = [
      { id: "owned-one", title: "one", status: "detected", scoreValue: 0, scoreInputs: inputs(), updatedAt },
      { id: "owned-two", title: "two", status: "detected", scoreValue: 0, scoreInputs: inputs(), updatedAt },
    ];
    const updates: Array<{ where: Record<string, unknown> }> = [];
    const evidenceFindMany = vi.fn(async (args: { where: Record<string, unknown> }) => {
      if ("kind" in args.where) {
        return [{ dimensions: { windowRole: "current", windowDays: 90 } }];
      }
      return [];
    });
    const profileFindUnique = vi.fn(async () => ({ constraints: { offers: [] } }));
    const opportunityFindMany = vi.fn(async (args: { where: Record<string, unknown> }) =>
      args.where.siteId === "site-one" ? [rows[0]] : [rows[1]]
    );
    const db = {
      site: {
        findUnique: vi.fn(async () => ({ id: "site-one", projectId: "p1", retiredAt: null })),
      },
      evidenceRecord: { findMany: evidenceFindMany },
      siteProfile: { findUnique: profileFindUnique },
      demandMapCluster: { findMany: vi.fn(async () => []) },
      opportunity: {
        findMany: opportunityFindMany,
        updateMany: vi.fn(async (args: { where: Record<string, unknown> }) => {
          updates.push(args);
          return { count: 1 };
        }),
      },
    };

    const result = await rescoreProjectOpportunities(db as never, { projectId: "p1", siteId: "site-one" });

    expect(result.changed).toBe(1);
    expect(opportunityFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: "p1", siteId: "site-one" },
    }));
    expect(updates[0].where).toEqual({
      id: "owned-one", projectId: "p1", siteId: "site-one", status: "detected", updatedAt,
    });
    expect(evidenceFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: "p1", siteId: "site-one", kind: "keyword_rank" }),
    }));
    expect(profileFindUnique).toHaveBeenCalledWith({ where: { siteId: "site-one" }, select: { constraints: true } });
  });

  it("keeps legacy project-only calls scoped when the project has one live site", async () => {
    const profileFindUnique = vi.fn(async () => null);
    const opportunityFindMany = vi.fn(async (args: { where: Record<string, unknown> }) =>
      args.where.siteId === "only-site"
        ? [{ id: "op-1", title: "t", status: "detected", scoreValue: 0, scoreInputs: inputs(), siteId: "only-site", updatedAt: new Date() }]
        : []
    );
    const db = {
      site: {
        findMany: vi.fn(async () => [{ id: "only-site" }]),
        findUnique: vi.fn(async () => ({ id: "only-site", projectId: "p1", retiredAt: null })),
      },
      evidenceRecord: { findMany: vi.fn(async () => []) },
      siteProfile: { findUnique: profileFindUnique },
      demandMapCluster: { findMany: vi.fn(async () => []) },
      opportunity: {
        findMany: opportunityFindMany,
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };
    await rescoreProjectOpportunities(db as never, { projectId: "p1" });
    expect(profileFindUnique).toHaveBeenCalledWith({ where: { siteId: "only-site" }, select: { constraints: true } });
    expect(opportunityFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectId: "p1", siteId: "only-site" },
    }));
  });

  it("sweeps each live site independently and aggregates the project result", async () => {
    const sites = [{ id: "site-one", projectId: "p1" }, { id: "site-two", projectId: "p1" }];
    const rows = [
      { id: "op-one", recommendationEvidenceId: "e-one", title: "one", status: "detected", scoreValue: 0, scoreInputs: inputs() },
      { id: "op-two", recommendationEvidenceId: "e-two", title: "two", status: "detected", scoreValue: 0, scoreInputs: inputs() },
    ];
    const scopedProfileReads: string[] = [];
    const db = {
      site: {
        findMany: vi.fn(async () => sites),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id, projectId: "p1", retiredAt: null,
        })),
      },
      evidenceRecord: {
        findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
          "kind" in args.where
            ? []
            : [{ id: "e-one", siteId: "site-one" }, { id: "e-two", siteId: "site-two" }]
        ),
      },
      siteProfile: {
        findUnique: vi.fn(async ({ where }: { where: { siteId: string } }) => {
          scopedProfileReads.push(where.siteId);
          return null;
        }),
      },
      demandMapCluster: { findMany: vi.fn(async () => []) },
      opportunity: {
        findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
          rows.filter((_row, index) => index === (args.where.siteId === "site-one" ? 0 : 1))
        ),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };

    const result = await rescoreAllProjects(db as never);

    expect(scopedProfileReads).toEqual(["site-one", "site-two"]);
    expect(result.get("p1")?.changed).toBe(2);
    expect(result.get("p1")?.movements.map((movement) => movement.id).sort()).toEqual(["op-one", "op-two"]);
  });
});
