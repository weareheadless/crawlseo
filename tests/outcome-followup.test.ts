import { describe, expect, it, vi } from "vitest";

import { followUpDedupKey, openOutcomeFollowUp, shouldOpenFollowUp } from "@/lib/funnel/outcome-followup";
import type { OutcomeMeasurement } from "@/lib/funnel/outcome-measurement";

/**
 * The end of the loop: what happens after the measurement says it did not work.
 *
 * The rule this pins is the answer to "should a row close forever?". No: a measured decline
 * opens one follow-up row on the board, carrying what was tried and what the judgement said
 * would settle it. A flat result on real traffic does not — re-proposing the same work is the
 * churn that made the board untrustworthy in the first place.
 */

const measurement = (over: Partial<OutcomeMeasurement> = {}): OutcomeMeasurement => ({
  taskId: "t1",
  query: "puerto morelos condos",
  scope: "query",
  baseline: {
    position: 13.24,
    competitorDomain: null,
    competitorPosition: null,
    url: "https://oursite.com/puerto-morelos",
    query: "puerto morelos condos",
    impressions: 434,
    clicks: 3,
    observedAt: new Date("2026-11-18T00:00:00Z"),
    unobserved: false,
    reason: null,
    scope: "query",
  },
  afterPosition: 15.36,
  afterImpressions: 437,
  afterClicks: 1,
  afterObservedAt: new Date("2026-12-01T00:00:00Z"),
  positionDelta: -2.12,
  competitorAfterPosition: null,
  competitorDelta: null,
  passedCompetitor: null,
  verdict: "declined",
  reason: "Lost 2.12 places over 30 days (declined, medium confidence). The page slipped while a rival gained.",
  judgement: {
    verdict: "declined",
    confidence: "medium",
    reasoning: "The page slipped while a rival gained.",
    whatWouldSettleIt: "A later window after the rival's new page settles.",
    model: "test-model",
    arithmeticVerdict: "unchanged",
    unjudged: false,
  },
  limitation: "A position change is not proof this work caused it.",
  ...over,
});

function mockDb(input: { existing?: { id: string } | null; clusterId?: string | null } = {}) {
  const created: Array<Record<string, unknown>> = [];
  return {
    created,
    db: {
      task: {
        findUnique: vi.fn(async () => ({
          title: "Point the Puerto Morelos page at the queries it ranks for",
          opportunity: { projectId: "p1", siteId: "s1", clusterId: input.clusterId ?? null },
        })),
      },
      opportunity: {
        findUnique: vi.fn(async () => input.existing ?? null),
        create: vi.fn(async (args: { data: Record<string, unknown> }) => {
          created.push(args.data);
          return { id: "new-follow-up" };
        }),
      },
      demandMapCluster: { findFirst: vi.fn() },
    },
  };
}

describe("which results deserve follow-up work", () => {
  it("opens follow-up on a measured decline", () => {
    expect(shouldOpenFollowUp(measurement())).toBe(true);
  });

  it("does not re-propose work that produced no change on real traffic", () => {
    // A flat result on substantial traffic is a real answer. Re-proposing it is the churn
    // that made the board untrustworthy, and the operator should spend the slot elsewhere.
    expect(shouldOpenFollowUp(measurement({ verdict: "unchanged", positionDelta: 0.4 }))).toBe(false);
  });

  it("does not follow up a win", () => {
    expect(shouldOpenFollowUp(measurement({ verdict: "improved", positionDelta: 4 }))).toBe(false);
  });

  it("follows up an inconclusive result only when the judgement named what would settle it", () => {
    const withNextStep = measurement({
      verdict: "inconclusive",
      judgement: { ...measurement().judgement!, whatWouldSettleIt: "A hundred impressions before and after." },
    });
    expect(shouldOpenFollowUp(withNextStep)).toBe(true);

    const withoutNextStep = measurement({
      verdict: "inconclusive",
      judgement: { ...measurement().judgement!, whatWouldSettleIt: null },
    });
    expect(shouldOpenFollowUp(withoutNextStep)).toBe(false);
  });

  it("does not follow up work that was never measured", () => {
    expect(shouldOpenFollowUp(measurement({ verdict: "unmeasurable" }))).toBe(false);
  });
});

describe("the follow-up row", () => {
  const owner = { projectId: "p1", siteId: "s1", taskId: "t1" };
  it("opens exactly one row, deduped on the task it came from", async () => {
    const { db, created } = mockDb();
    const first = await openOutcomeFollowUp(db as never, { ...owner, measurement: measurement() });
    expect(first.created).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].dedupKey).toBe(followUpDedupKey("t1"));
    expect(created[0].siteId).toBe("s1");
    // A person still decides: the machine noticed, it did not accept.
    expect(created[0].status).toBe("detected");
    expect(created[0].detectedBy).toBe("outcome-review");
  });

  it("rechecks active ownership and rejects a measurement for another task", async () => {
    const { db, created } = mockDb();
    const result = await openOutcomeFollowUp(db as never, { ...owner, measurement: measurement({ taskId: "other" }) });
    expect(result.created).toBe(false);
    expect(db.task.findUnique).not.toHaveBeenCalled();
    db.task.findUnique.mockResolvedValueOnce(null as never);
    const retired = await openOutcomeFollowUp(db as never, { ...owner, measurement: measurement() });
    expect(retired.created).toBe(false);
    expect(db.task.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "t1", status: "delivered",
        opportunity: { projectId: "p1", siteId: "s1", site: { projectId: "p1", retiredAt: null } },
      },
    }));
    expect(created).toEqual([]);
  });

  it("does not stack a second row on a re-run", async () => {
    const { db, created } = mockDb({ existing: { id: "already" } });
    const result = await openOutcomeFollowUp(db as never, { ...owner, measurement: measurement() });
    expect(result).toEqual({ created: false, reason: "a follow-up already exists for this delivery" });
    expect(created).toHaveLength(0);
  });

  it("carries the samples, the judgement and the next step", async () => {
    const { db, created } = mockDb();
    await openOutcomeFollowUp(db as never, { ...owner, measurement: measurement() });
    const row = created[0];
    const inputs = row.scoreInputs as { followUp: Record<string, unknown> };
    expect(inputs.followUp.verdict).toBe("declined");
    expect(inputs.followUp.positionBefore).toBe(13.24);
    expect(inputs.followUp.positionAfter).toBe(15.36);
    expect(inputs.followUp.whatWouldSettleIt).toContain("rival");
    expect(String(row.summary)).toContain("13.24");
    expect(String(row.summary)).toContain("15.36");
    // It is a measured finding, not a hypothesis.
    expect(row.evidenceClass).toBe("measured");
  });

  it("keeps the original proposal's cluster", async () => {
    const { db, created } = mockDb({ clusterId: "cluster-7" });
    await openOutcomeFollowUp(db as never, { ...owner, measurement: measurement() });
    expect(created[0].clusterId).toBe("cluster-7");
  });

  it("names a page when the measurement was page-scoped", async () => {
    const { db, created } = mockDb();
    await openOutcomeFollowUp(db as never, {
      ...owner,
      measurement: measurement({
        scope: "page",
        query: null,
        baseline: {
          ...measurement().baseline,
          query: null,
          url: "https://oursite.com/puerto-morelos",
          scope: "page",
        },
      }),
    });
    expect(String(created[0].title)).toContain("puerto-morelos");
    expect(String(created[0].title)).toContain("(page)");
  });
});
