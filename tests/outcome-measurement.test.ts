import { describe, expect, it, vi } from "vitest";

import {
  OUTCOME_MIN_DAYS,
  OUTCOME_MIN_MOVE,
  confirmOutcomeWin,
  measureOutcome,
  previewDeliveredOutcomes,
  readBaseline,
  storeOutcome,
  sweepDeliveredOutcomes,
} from "@/lib/funnel/outcome-measurement";

/**
 * CMP-009: the loop that was open.
 *
 * `OutcomeObservation` held **0 rows against 17 tasks**: every delivery and outcome path
 * existed in the schema and nothing wrote through it. These tests pin the two halves and
 * the four rules that keep the verdict honest:
 *
 *  - the baseline is read from the latest sample at acceptance,
 *  - `improved`/`unchanged`/`declined` are arithmetic at the named thresholds,
 *  - a task with no sample after delivery is `unmeasurable`, never `unchanged`,
 *  - the system's own verdict is never `verified_win`; a person records that.
 */

const NOW = new Date("2026-12-30T00:00:00Z");
const DELIVERED = new Date("2026-11-01T00:00:00Z");
const owner = { projectId: "p1", siteId: "s1" };
const site = { domain: "oursite.com" };

/**
 * A judge that answers with the arithmetic it was given.
 *
 * Most tests here are about the pipeline: does the baseline come from the right sample,
 * does the after-read refuse a stale row, does the write-through keep the verdict. Pinning
 * those to a fixed judge keeps them about the pipeline; the model's own contract is tested
 * in `tests/outcome-judgement.test.ts`.
 */
const echoJudge = async (input: { arithmetic: string }) => ({
  verdict: input.arithmetic === "improved" ? "improved" : input.arithmetic === "declined" ? "declined" : "unchanged",
  confidence: "high",
  reasoning: `Arithmetic said ${input.arithmetic} on the samples supplied.`,
  whatWouldSettleIt: null,
});

const rank = (
  query: string,
  position: number,
  observedAt = new Date("2026-11-01T00:00:00Z"),
  impressions = 100
) => ({
  dimensions: { query, url: `https://oursite.com/${query.replace(/\s+/g, "-")}` },
  metrics: {
    "first_party:position": { value: position, unit: "rank", source: "first_party" },
    "first_party:impressions": { value: impressions, unit: "count", source: "first_party" },
  },
  observedAt,
});

const competitor = (query: string, domain: string, position: number, observedAt = new Date("2026-11-01T00:00:00Z")) => ({
  dimensions: { query, domain },
  metrics: { "provider:position": { value: position, unit: "rank", source: "provider" } },
  observedAt,
});

function mockDb(input: {
  ranks?: ReturnType<typeof rank>[];
  competitors?: ReturnType<typeof competitor>[];
  pages?: Array<{ dimensions: { url: string }; metrics: Record<string, { value: number }>; observedAt: Date }>;
  baseline?: Record<string, unknown> | null;
  taskUpdatedAt?: Date;
  plan?: Record<string, unknown> | null;
}) {
  const created: Array<Record<string, unknown>> = [];
  const stored: Array<Record<string, unknown>> = [];
  const ranks = input.ranks ?? [];
  const competitors = input.competitors ?? [];
  const pages = input.pages ?? [];
  return {
    created,
    stored,
    db: {
      evidenceRecord: {
        findMany: vi.fn(async (args: { where: { kind: string; observedAt?: { gte?: Date; gt?: Date; lte?: Date } } }) => {
          const rows =
            args.where.kind === "keyword_rank"
              ? ranks
              : args.where.kind === "competitor_rank"
                ? competitors
                : args.where.kind === "gsc_page"
                  ? pages
                  : [];
          const floor = args.where.observedAt;
          if (!floor) return rows;
          return rows.filter((row) => {
            if (floor.gte && row.observedAt < floor.gte) return false;
            if (floor.gt && row.observedAt <= floor.gt) return false;
            if (floor.lte && row.observedAt > floor.lte) return false;
            return true;
          });
        }),
      },
      task: {
        findUnique: vi.fn(async () => ({
          id: "t1",
          updatedAt: input.taskUpdatedAt ?? DELIVERED,
          plan: input.plan ?? null,
          opportunity: {
            dedupKey: "O2:condos for sale:https://oursite.com/x",
            ...owner,
            title: "Condos for sale page",
            summary: "Make the condos page answer the query",
            recommendationDecision: null,
            site,
          },
          baselines: input.baseline
            ? [{ metrics: input.baseline, observedAt: new Date("2026-11-01T00:00:00Z") }]
            : [],
        })),
        findMany: vi.fn(async () => [
          {
            id: "t1",
            updatedAt: input.taskUpdatedAt ?? DELIVERED,
            opportunity: { siteId: owner.siteId },
            outcomeObservations: stored.length ? [{ id: "o1" }] : [],
          },
        ]),
      },
      opportunity: { findUnique: vi.fn() },
      baseline: { create: vi.fn(async (args: { data: Record<string, unknown> }) => { created.push(args.data); return { id: "b1" }; }) },
      outcomeObservation: {
        findFirst: vi.fn(async () => (stored.length ? { id: "existing", verdict: "no_effect", afterMetrics: {} } : null)),
        create: vi.fn(async (args: { data: Record<string, unknown> }) => {
          stored.push(args.data);
          return { id: `o-${stored.length}` };
        }),
        update: vi.fn(async (args: { data: Record<string, unknown> }) => ({ id: "o1", ...args.data })),
      },
    },
  };
}

const measuredBaseline = {
  unobserved: false,
  reason: null,
  query: "condos for sale",
  position: 12,
  competitorDomain: "rival.com",
  competitorPosition: 4,
  url: "https://oursite.com/condos",
};

describe("CMP-009 the baseline is read at acceptance", () => {
  it("captures our position and the competitor URL ahead of us", async () => {
    const { db } = mockDb({
      ranks: [rank("condos for sale", 12)],
      competitors: [competitor("condos for sale", "rival.com", 4), competitor("condos for sale", "below.com", 20)],
    });
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "O2:condos for sale:https://oursite.com/x",
      siteDomain: "oursite.com",
    });
    expect(baseline.unobserved).toBe(false);
    expect(baseline.position).toBe(12);
    expect(baseline.competitorDomain).toBe("rival.com");
    expect(baseline.competitorPosition).toBe(4);
    expect(baseline.query).toBe("condos for sale");
  });

  it("limits every baseline evidence read to the exact active site", async () => {
    const { db } = mockDb({ ranks: [rank("condos for sale", 12)] });
    await readBaseline(db as never, {
      ...owner,
      dedupKey: "O2:condos for sale:https://oursite.com/x",
      siteDomain: site.domain,
    });
    const calls = (db.evidenceRecord.findMany as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [args] of calls) {
      expect(args.where).toMatchObject({
        projectId: owner.projectId,
        siteId: owner.siteId,
        site: { projectId: owner.projectId, retiredAt: null },
      });
    }
  });

  it("does not name a competitor that ranks below us as the page to beat", async () => {
    const { db } = mockDb({
      ranks: [rank("condos for sale", 3)],
      competitors: [competitor("condos for sale", "below.com", 9)],
    });
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "O2:condos for sale:https://oursite.com/x",
      siteDomain: "oursite.com",
    });
    expect(baseline.position).toBe(3);
    // Nobody was ahead of us, so there is no page to pass.
    expect(baseline.competitorDomain).toBeNull();
  });

  it("records unobserved with a reason when no sample names the query", async () => {
    const { db } = mockDb({ ranks: [], competitors: [] });
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "O2:unmeasured query:https://oursite.com/x",
      siteDomain: "oursite.com",
    });
    expect(baseline.unobserved).toBe(true);
    expect(baseline.position).toBeNull();
    expect(baseline.reason).toBeTruthy();
  });

  it("records unobserved when the opportunity names no query", async () => {
    const { db } = mockDb({});
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "phase3:content_business:abc123",
      siteDomain: "oursite.com",
    });
    expect(baseline.unobserved).toBe(true);
    expect(baseline.reason).toContain("does not name a query");
  });

  it("takes the newest measurement, not the best position ever recorded", async () => {
    // Measured 2026-11-24 on atelier-harmonie's `renover abat jour`: the history holds a
    // 6 three weeks before the opportunity existed and a 9.125 on the newest date. A
    // baseline built from the page's best day would make the delivery look like a
    // three-place fall it did not cause.
    const { db } = mockDb({
      ranks: [
        rank("condos for sale", 6, new Date("2026-10-30T00:00:00Z")),
        rank("condos for sale", 9.13, new Date("2026-11-22T00:00:00Z")),
      ],
    });
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "O1:condos for sale:https://oursite.com/x",
      siteDomain: "oursite.com",
    });
    expect(baseline.position).toBe(9.13);
    expect(baseline.observedAt?.toISOString().slice(0, 10)).toBe("2026-11-22");
  });

  it("weights several rows on one day by impressions, because a day is not a position", async () => {
    // Two rows for one date: one position on 1 impression, one on 900. The 900 must
    // dominate — an unweighted mean would let the single-impression row move the number.
    const { db } = mockDb({
      ranks: [
        rank("condos for sale", 20, new Date("2026-11-01T00:00:00Z"), 1),
        rank("condos for sale", 6, new Date("2026-11-01T00:00:00Z"), 900),
      ],
    });
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "O1:condos for sale:https://oursite.com/x",
      siteDomain: "oursite.com",
    });
    expect(baseline.position).toBeCloseTo((20 * 1 + 6 * 900) / 901, 2);
  });

  it("keeps a sampled SERP with no impression count rather than discarding it", async () => {
    // A provider sample has no impressions. It must still count — at weight 1 — or a
    // site with no Search Console history could never be measured at all.
    const { db } = mockDb({
      ranks: [
        {
          dimensions: { query: "condos for sale", url: "https://oursite.com/x" },
          metrics: { "provider:position": { value: 7, unit: "rank", source: "provider" } },
          observedAt: new Date("2026-11-05T00:00:00Z"),
        },
      ] as never,
    });
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "O1:condos for sale:https://oursite.com/x",
      siteDomain: "oursite.com",
    });
    expect(baseline.position).toBe(7);
    expect(baseline.unobserved).toBe(false);
  });
});

describe("CMP-009 verdicts are the judgement's, with the arithmetic shown to it", () => {
  /**
   * A judge that answers with whatever the arithmetic says.
   *
   * The point of these tests is the *plumbing*: the arithmetic delta, the evidence bundle,
   * the bar and the write-through. A fixed judge proves the pipeline carries the answer
   * without re-testing the model, which has its own tests in
   * `tests/outcome-judgement.test.ts`.
   */
  const echoJudge = async (input: { arithmetic: string }) =>
    ({
      verdict: input.arithmetic === "improved" ? "improved" : input.arithmetic === "declined" ? "declined" : "unchanged",
      confidence: "high",
      reasoning: `Arithmetic said ${input.arithmetic} on the samples supplied.`,
      whatWouldSettleIt: null,
    });

  const measure = async (afterPosition: number, over: { competitors?: ReturnType<typeof competitor>[] } = {}) => {
    const { db } = mockDb({
      baseline: measuredBaseline,
      ranks: [rank("condos for sale", afterPosition, new Date("2026-12-15T00:00:00Z"))],
      competitors: over.competitors ?? [competitor("condos for sale", "rival.com", 3, new Date("2026-12-15T00:00:00Z"))],
    });
    return measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: DELIVERED,
      now: NOW,
      judge: echoJudge as never,
    });
  };

  it("is improved at exactly the minimum move, and not one place less", async () => {
    // Baseline 12; a gain is baseline − after, so 12 − 9 = 3 places is the threshold.
    expect((await measure(12 - OUTCOME_MIN_MOVE)).verdict).toBe("improved");
    expect((await measure(12 - OUTCOME_MIN_MOVE + 1)).verdict).toBe("unchanged");
  });

  it("is declined at exactly the minimum move the other way", async () => {
    expect((await measure(12 + OUTCOME_MIN_MOVE)).verdict).toBe("declined");
    expect((await measure(12 + OUTCOME_MIN_MOVE - 1)).verdict).toBe("unchanged");
  });

  it("is unchanged inside the band, in both directions", async () => {
    expect((await measure(11)).verdict).toBe("unchanged");
    expect((await measure(13)).verdict).toBe("unchanged");
  });

  it("reports the signed places moved", async () => {
    const improved = await measure(5);
    expect(improved.positionDelta).toBe(7);
    const declined = await measure(18);
    expect(declined.positionDelta).toBe(-6);
  });

  it("states the limitation on every measurement", async () => {
    const result = await measure(5);
    expect(result.limitation).toContain("not proof this work caused it");
    expect(result.limitation).toContain("seasonality");
  });
});

describe("CMP-009 task ownership is an exact active-site boundary", () => {
  it("refuses a sibling-site task even when its identifier is known", async () => {
    const { db } = mockDb({ baseline: measuredBaseline, ranks: [rank("condos for sale", 4)] });
    await expect(
      measureOutcome(db as never, {
        taskId: "t1",
        projectId: owner.projectId,
        siteId: "sibling-site",
        deliveredAt: DELIVERED,
        now: NOW,
        judge: echoJudge as never,
      }),
    ).rejects.toThrow("delivered task not found for this site");
    expect((db.task.findUnique as ReturnType<typeof vi.fn>).mock.calls[0][0].where.opportunity).toMatchObject({
      projectId: owner.projectId,
      siteId: "sibling-site",
      site: { projectId: owner.projectId, retiredAt: null },
    });
  });
});

describe("CMP-009 the arithmetic is shown to the judge, and the bar is enforced", () => {
  it("passes the delta, both samples and the competitor to the judge", async () => {
    const seen: unknown[] = [];
    const { db } = mockDb({
      baseline: measuredBaseline,
      ranks: [rank("condos for sale", 9, new Date("2026-12-15T00:00:00Z"))],
      competitors: [competitor("condos for sale", "rival.com", 7, new Date("2026-12-15T00:00:00Z"))],
    });
    const result = await measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: DELIVERED,
      now: NOW,
      judge: (async (input: unknown) => {
        seen.push(input);
        return { verdict: "improved", confidence: "medium", reasoning: "Moved 3 places with steady impressions.", whatWouldSettleIt: null };
      }) as never,
    });

    const bundle = (seen[0] as { evidence: Record<string, unknown> }).evidence;
    expect(bundle.positionDelta).toBe(3);
    expect((bundle.baseline as Record<string, unknown>).position).toBe(12);
    expect((bundle.after as Record<string, unknown>).position).toBe(9);
    expect((bundle.competitor as Record<string, unknown>).delta).toBe(-3);
    expect(bundle.measuredOn).toBe("query");
    expect(result.verdict).toBe("improved");
  });

  it("rejects a directional verdict below the evidence bar, and asks once more", async () => {
    // 4 impressions before and 3 after is not evidence of a win, whatever the delta says.
    const calls: Array<string | undefined> = [];
    const { db } = mockDb({
      baseline: { ...measuredBaseline, impressions: 4 },
      ranks: [rank("condos for sale", 9, new Date("2026-12-15T00:00:00Z"), 3)],
    });
    const result = await measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: DELIVERED,
      now: NOW,
      judge: (async (input: { retryReason?: string }) => {
        calls.push(input.retryReason);
        // First answer contradicts the bar; the second respects it.
        if (!input.retryReason) {
          return { verdict: "improved", confidence: "high", reasoning: "Up 3 places.", whatWouldSettleIt: null };
        }
        return {
          verdict: "inconclusive",
          confidence: "low",
          reasoning: "Too little traffic: 4 impressions before and 3 after.",
          whatWouldSettleIt: "More impressions on this query in a later window.",
        };
      }) as never,
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("Too little traffic");
    expect(result.verdict).toBe("inconclusive");
    expect((result.judgement as { whatWouldSettleIt: string | null }).whatWouldSettleIt).toContain("impressions");
  });

  it("refuses verified_win from the judge", async () => {
    const { db } = mockDb({
      baseline: measuredBaseline,
      ranks: [rank("condos for sale", 2, new Date("2026-12-15T00:00:00Z"))],
    });
    const result = await measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: DELIVERED,
      now: NOW,
      judge: (async () => ({
        verdict: "verified_win",
        confidence: "high",
        reasoning: "Clearly a win.",
        whatWouldSettleIt: null,
      })) as never,
    });
    // The claim is refused and the retry is refused too, so nothing is asserted.
    expect(result.verdict).toBe("inconclusive");
    expect(result.judgement?.unjudged).toBe(true);
    expect(result.judgement?.reasoning).toContain("person's confirmation");
  });
});

describe("CMP-009 the competitor comparison is filled, or left null", () => {
  it("records that we passed the competitor we were chasing", async () => {
    const { db } = mockDb({
      baseline: measuredBaseline,
      ranks: [rank("condos for sale", 2, new Date("2026-12-15T00:00:00Z"))],
      competitors: [competitor("condos for sale", "rival.com", 5, new Date("2026-12-15T00:00:00Z"))],
    });
    const result = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    expect(result.passedCompetitor).toBe(true);
    expect(result.competitorAfterPosition).toBe(5);
    // They went 4 -> 5, one place worse.
    expect(result.competitorDelta).toBe(-1);
  });

  it("leaves the competitor null, not zero, when no sample named it", async () => {
    const { db } = mockDb({
      baseline: measuredBaseline,
      ranks: [rank("condos for sale", 2, new Date("2026-12-15T00:00:00Z"))],
      competitors: [],
    });
    const result = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    expect(result.competitorAfterPosition).toBeNull();
    expect(result.passedCompetitor).toBeNull();
    // Our own change is still measured.
    expect(result.verdict).toBe("improved");
  });
});

describe("CMP-009 unmeasurable is not unchanged", () => {
  it("waits inside the 28-day window instead of claiming a result", async () => {
    const { db } = mockDb({ baseline: measuredBaseline, ranks: [rank("condos for sale", 2)] });
    const result = await measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: DELIVERED,
      now: new Date(DELIVERED.getTime() + (OUTCOME_MIN_DAYS - 1) * 86_400_000),
    });
    expect(result.verdict).toBe("unmeasurable");
    expect(result.reason).toContain(`${OUTCOME_MIN_DAYS} days`);
    expect(result.afterPosition).toBeNull();
  });

  it("is unmeasurable when the query has no sample after delivery", async () => {
    const { db } = mockDb({ baseline: measuredBaseline, ranks: [] });
    const result = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    expect(result.verdict).toBe("unmeasurable");
    expect(result.reason).toContain("No sample");
    expect(result.positionDelta).toBeNull();
  });

  it("is unmeasurable when no sample is newer than the baseline", async () => {
    // Measured 2026-11-24 on a real accepted task: the baseline came from the newest stored
    // sample, the after-read then read that same row back, and the result was "unchanged".
    // A verdict manufactured from zero new data is worse than no verdict, because it looks
    // like a measurement. The window had closed; nothing had been sampled since.
    const { db } = mockDb({
      baseline: measuredBaseline,
      // One sample, and it is the one the baseline was taken from. Delivered long ago, so
      // the 28-day window has closed *around* that sample — which is exactly the shape
      // that produced the false "unchanged".
      ranks: [rank("condos for sale", 12, new Date("2026-11-01T00:00:00Z"))],
    });
    const result = await measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: new Date("2026-10-01T00:00:00Z"),
      now: NOW,
    });
    expect(result.verdict).toBe("unmeasurable");
    expect(result.afterPosition).toBeNull();
    expect(result.positionDelta).toBeNull();
    expect(result.reason).toContain("after the baseline");
  });

  it("does measure once a genuinely newer sample exists", async () => {
    // The complement: the same task, with one sample after the baseline, is measured.
    const { db } = mockDb({
      baseline: measuredBaseline,
      ranks: [
        rank("condos for sale", 12, new Date("2026-11-01T00:00:00Z")),
        rank("condos for sale", 4, new Date("2026-12-15T00:00:00Z")),
      ],
    });
    const result = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    expect(result.verdict).toBe("improved");
    expect(result.afterPosition).toBe(4);
    expect(result.positionDelta).toBe(8);
  });

  it("reconstructs a baseline from dated evidence when none was captured", async () => {
    // The work was accepted before baselines were captured. The sample that existed at
    // delivery is still a fact, so the measurement uses it rather than giving up — and
    // the snapshot says it was reconstructed, so the judgement can discount it.
    const { db } = mockDb({
      baseline: null,
      ranks: [
        rank("condos for sale", 20, new Date("2026-10-25T00:00:00Z")),
        rank("condos for sale", 8, new Date("2026-12-15T00:00:00Z")),
      ],
    });
    const result = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    expect(result.baseline.position).toBe(20);
    expect(result.baseline.scope).toBe("query");
    expect(result.reason).not.toContain("No baseline");
  });

  it("is unmeasurable when neither a query nor a page can be reconstructed", async () => {
    const { db } = mockDb({ baseline: null, ranks: [] });
    (db.task.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "t1",
      updatedAt: DELIVERED,
      plan: null,
      opportunity: {
        dedupKey: "O8_structured_data_gap:site:identity",
        ...owner,
        title: "Missing structured data",
        summary: "Add schema",
        recommendationDecision: null,
        site,
      },
      baselines: [],
    });
    const result = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    expect(result.verdict).toBe("unmeasurable");
    // Either wording says the same thing: there is nothing here to measure.
    expect(result.reason).toMatch(/does not name a query or a page|neither a query nor a page/);
  });

  it("writes no OutcomeObservation row for unmeasurable work", async () => {
    const { db, stored } = mockDb({ baseline: measuredBaseline, ranks: [] });
    const result = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    const write = await storeOutcome(db as never, { ...owner, measurement: result, deliveredAt: DELIVERED });
    expect(write.created).toBe(false);
    expect(stored).toEqual([]);
  });
});

describe("CMP-009 one observation per task per window", () => {
  it("stores a measured outcome with both sides", async () => {
    const { db, stored } = mockDb({
      baseline: measuredBaseline,
      ranks: [rank("condos for sale", 4, new Date("2026-12-15T00:00:00Z"))],
      competitors: [competitor("condos for sale", "rival.com", 6, new Date("2026-12-15T00:00:00Z"))],
    });
    const measurement = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    const write = await storeOutcome(db as never, { ...owner, measurement, deliveredAt: DELIVERED });
    expect(write.created).toBe(true);
    expect(stored).toHaveLength(1);
    const row = stored[0];
    expect(row.task).toEqual({ connect: {
      id: "t1", updatedAt: DELIVERED, status: "delivered",
      opportunity: { ...owner, site: { projectId: owner.projectId, retiredAt: null } },
    } });
    // The model that judged is recorded, so a later reader can see who made the call.
    expect(String(row.measuredBy)).toMatch(/^judge/);
    const after = row.afterMetrics as Record<string, unknown>;
    expect(after.verdict).toBe("improved");
    expect(after.position).toBe(4);
    expect(after.limitation).toContain("not proof");
    // The verdict column now carries the judgement rather than collapsing it.
    expect(row.verdict).toBe("improved");
    expect(row.verdict).not.toBe("verified_win");
  });

  it("does not duplicate an observation for the same window", async () => {
    const { db, stored } = mockDb({
      baseline: measuredBaseline,
      ranks: [rank("condos for sale", 4, new Date("2026-12-15T00:00:00Z"))],
    });
    (db.outcomeObservation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "existing" });
    const measurement = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    const write = await storeOutcome(db as never, { ...owner, measurement, deliveredAt: DELIVERED });
    expect(write.created).toBe(false);
    expect(write.id).toBe("existing");
    expect(stored).toEqual([]);
  });

  it("sweeps waiting, unmeasurable and already-measured separately", async () => {
    const { db } = mockDb({ baseline: measuredBaseline, ranks: [], taskUpdatedAt: DELIVERED });
    const sweep = await sweepDeliveredOutcomes(db as never, { ...owner, now: NOW, judge: echoJudge as never });
    // The query has no sample after delivery, and the window has closed.
    expect(sweep.unmeasurable).toBe(1);
    expect(sweep.waiting).toBe(0);
    expect(sweep.measured).toBe(0);
    expect(sweep.unbaselined).toBe(0);
  });

  it("requires a site for previews and sweeps and keeps both on that site", async () => {
    const { db } = mockDb({ baseline: measuredBaseline, ranks: [] });
    const findMany = db.task.findMany as ReturnType<typeof vi.fn>;
    findMany.mockImplementation(async (args: { where: { opportunity: { siteId?: unknown } } }) => {
      const siteFilter = args.where.opportunity.siteId;
      const tasks = [
        { id: "s1-task", updatedAt: DELIVERED, opportunity: { siteId: "s1" }, outcomeObservations: [] },
        { id: "s2-task", updatedAt: DELIVERED, opportunity: { siteId: "s2" }, outcomeObservations: [] },
        { id: "unassigned", updatedAt: DELIVERED, opportunity: { siteId: null }, outcomeObservations: [] },
      ];
      return siteFilter === undefined || (typeof siteFilter === "object" && siteFilter !== null)
        ? tasks.filter((task) => task.opportunity.siteId !== null)
        : tasks.filter((task) => task.opportunity.siteId === siteFilter);
    });
    const findUnique = db.task.findUnique as ReturnType<typeof vi.fn>;
    findUnique.mockImplementation(async (args: { where: { opportunity: { siteId: string } } }) => {
      const siteId = args.where.opportunity.siteId;
      return {
        id: `${siteId}-task`,
        updatedAt: DELIVERED,
        plan: null,
        opportunity: {
          dedupKey: "O2:condos for sale:https://oursite.com/x",
          projectId: owner.projectId,
          siteId,
          title: "Task",
          summary: "Task summary",
          recommendationDecision: null,
          site,
        },
        baselines: [{ metrics: measuredBaseline, observedAt: DELIVERED }],
      };
    });
    const scoped = await previewDeliveredOutcomes(db as never, { ...owner, now: NOW });
    expect(scoped.delivered).toBe(1);
    expect((findMany.mock.calls[0][0] as { where: { opportunity: unknown } }).where.opportunity).toMatchObject({
      projectId: owner.projectId,
      siteId: owner.siteId,
      site: { projectId: owner.projectId, retiredAt: null },
    });

    const sweep = await sweepDeliveredOutcomes(db as never, {
      ...owner,
      now: NOW,
      judge: echoJudge as never,
    });
    expect(sweep.tasks.map((task) => task.taskId)).toEqual(["s1-task"]);
    expect((findMany.mock.calls[1][0] as { where: { opportunity: unknown } }).where.opportunity).toMatchObject({
      projectId: owner.projectId,
      siteId: owner.siteId,
      site: { projectId: owner.projectId, retiredAt: null },
    });
    expect(findUnique.mock.calls.map(([args]) => args.where.opportunity.siteId)).toEqual(["s1"]);
    const missing = { ...owner, siteId: "" };
    await expect(previewDeliveredOutcomes(db as never, missing)).rejects.toThrow("project and site");
    await expect(sweepDeliveredOutcomes(db as never, missing)).rejects.toThrow("project and site");
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("reports a task inside its window as waiting, not as unmeasurable", async () => {
    // Measured 2026-11-24: nine live delivered tasks were all inside or past their
    // window, so the two states must not be merged into one counter.
    const { db } = mockDb({ baseline: measuredBaseline, ranks: [rank("condos for sale", 4)], taskUpdatedAt: DELIVERED });
    const sweep = await sweepDeliveredOutcomes(db as never, {
      ...owner,
      now: new Date(DELIVERED.getTime() + 5 * 86_400_000),
      judge: echoJudge as never,
    });
    expect(sweep.waiting).toBe(1);
    expect(sweep.unmeasurable).toBe(0);
  });

  it("measures a page-scoped task whose opportunity names no query", async () => {
    // Twelve of fourteen delivered tasks on the live board are this shape: a content or
    // technical change proposed against a page. Measuring only queries left them
    // unmeasurable for a reason that had nothing to do with the work.
    const { db } = mockDb({
      baseline: null,
      ranks: [],
      pages: [
        {
          dimensions: { url: "https://oursite.com/condos" },
          metrics: {
            "first_party:position": { value: 18 },
            "first_party:impressions": { value: 900 },
            "first_party:clicks": { value: 4 },
          },
          observedAt: new Date("2026-10-25T00:00:00Z"),
        },
        {
          dimensions: { url: "https://www.oursite.com/condos/" },
          metrics: {
            "first_party:position": { value: 9 },
            "first_party:impressions": { value: 1100 },
            "first_party:clicks": { value: 12 },
          },
          observedAt: new Date("2026-12-15T00:00:00Z"),
        },
      ],
    });
    (db.task.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "t1",
      updatedAt: DELIVERED,
      plan: { target: { url: "https://oursite.com/condos", newAsset: false } },
      opportunity: {
        dedupKey: "phase3:content_business:abc123",
        ...owner,
        title: "Rewrite the condos page",
        summary: "Answer the condo queries",
        recommendationDecision: null,
        site,
      },
      baselines: [],
    });

    const result = await measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: DELIVERED,
      now: NOW,
      judge: echoJudge as never,
    });

    expect(result.scope).toBe("page");
    expect(result.query).toBeNull();
    expect(result.baseline.position).toBe(18);
    expect(result.baseline.impressions).toBe(900);
    expect(result.afterPosition).toBe(9);
    expect(result.positionDelta).toBe(9);
    expect(result.verdict).toBe("improved");
  });

  it("reconstructs a page baseline from the canonical target when the plan has no page", async () => {
    const { db } = mockDb({
      baseline: null,
      ranks: [],
      pages: [{
        dimensions: { url: "https://oursite.com/canonical-target" },
        metrics: { "first_party:position": { value: 11 }, "first_party:impressions": { value: 300 } },
        observedAt: new Date("2026-10-25T00:00:00Z"),
      }],
    });
    (db.task.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "t1",
      updatedAt: DELIVERED,
      plan: { intervention: "update_page" },
      opportunity: {
        dedupKey: "phase3:content_business:abc123",
        ...owner,
        title: "Update page",
        summary: "Improve the page",
        recommendationDecision: {
          targets: [{ role: "update", pageUrl: "https://oursite.com/canonical-target" }],
        },
        site,
      },
      baselines: [],
    });
    const result = await measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: DELIVERED,
      now: NOW,
      judge: echoJudge as never,
    });
    expect(result.scope).toBe("page");
    expect(result.baseline.url).toBe("https://oursite.com/canonical-target");
  });

  it("treats two spellings of one page as one page", async () => {
    // The crawl, Search Console and a proposal disagree about scheme, `www` and a
    // trailing slash. That is a fact, so it is normalised; path case is not.
    const { db } = mockDb({
      baseline: null,
      ranks: [],
      pages: [
        {
          dimensions: { url: "https://oursite.com/Condos" },
          metrics: { "first_party:position": { value: 10 }, "first_party:impressions": { value: 200 } },
          observedAt: new Date("2026-10-25T00:00:00Z"),
        },
      ],
    });
    (db.task.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "t1",
      updatedAt: DELIVERED,
      plan: { targetPages: ["http://www.oursite.com/Condos/"] },
      opportunity: {
        dedupKey: "phase3:content_business:abc123",
        ...owner,
        title: "Rewrite the condos page",
        summary: "Answer the condo queries",
        recommendationDecision: null,
        site,
      },
      baselines: [],
    });
    const result = await measureOutcome(db as never, {
      taskId: "t1",
      ...owner,
      deliveredAt: DELIVERED,
      now: NOW,
      judge: echoJudge as never,
    });
    expect(result.baseline.position).toBe(10);
    expect(result.scope).toBe("page");
  });

  it("does not report a task with no baseline as waiting", async () => {
    // A task with neither a query nor a page to measure was never measurable. Calling it
    // "waiting" promises a measurement that no amount of time will produce.
    const { db } = mockDb({ baseline: null, ranks: [] });
    (db.task.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "t1",
      updatedAt: DELIVERED,
      plan: null,
      opportunity: {
        dedupKey: "O8_structured_data_gap:site:identity",
        ...owner,
        title: "Missing structured data",
        summary: "Add schema",
        recommendationDecision: null,
        site,
      },
      baselines: [],
    });
    const sweep = await sweepDeliveredOutcomes(db as never, { ...owner, now: NOW, judge: echoJudge as never });
    expect(sweep.unbaselined).toBe(1);
    expect(sweep.waiting).toBe(0);
    expect(sweep.unmeasurable).toBe(0);
    expect(sweep.measured).toBe(0);
    expect(sweep.tasks[0].verdict).toBe("unbaselined");
    expect(sweep.tasks[0].reason).toMatch(/does not name a query or a page|neither a query nor a page/);
  });

  it("reports a task whose opportunity names no query as unbaselined", async () => {
    const { db } = mockDb({ baseline: null, ranks: [] });
    (db.task.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "t1",
      updatedAt: DELIVERED,
      opportunity: { dedupKey: "phase3:content_business:52ac11fcf047c488", ...owner, site },
      baselines: [],
    });
    const sweep = await sweepDeliveredOutcomes(db as never, { ...owner, now: NOW, judge: echoJudge as never });
    expect(sweep.unbaselined).toBe(1);
    // Not "waiting": a lane slug is not a query, so there is nothing to wait for.
    expect(sweep.tasks[0].reason).toContain("does not name a query");
  });
});

describe("CMP-009 only a person records a win", () => {
  it("never writes verified_win from its own measurement", async () => {
    const { db, stored } = mockDb({
      baseline: measuredBaseline,
      ranks: [rank("condos for sale", 1, new Date("2026-12-15T00:00:00Z"))],
      competitors: [competitor("condos for sale", "rival.com", 2, new Date("2026-12-15T00:00:00Z"))],
    });
    const measurement = await measureOutcome(db as never, { taskId: "t1", ...owner, deliveredAt: DELIVERED, now: NOW, judge: echoJudge as never });
    await storeOutcome(db as never, { ...owner, measurement, deliveredAt: DELIVERED });
    // Even a dramatic improvement with the competitor passed is not a win the system
    // can declare.
    expect(measurement.passedCompetitor).toBe(true);
    expect(stored[0].verdict).not.toBe("verified_win");
  });

  it("records verified_win only through the human confirmation", async () => {
    const { db } = mockDb({ baseline: measuredBaseline, ranks: [rank("condos for sale", 1)] });
    (db.outcomeObservation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "o1",
      verdict: "no_effect",
      afterMetrics: { position: 3 },
    });
    const result = await confirmOutcomeWin(db as never, { ...owner, taskId: "t1", confirmedBy: "dana" });
    expect(result.id).toBe("o1");
    const update = (db.outcomeObservation.update as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      data: { verdict: string; afterMetrics: Record<string, unknown> };
    };
    expect(update.data.verdict).toBe("verified_win");
    expect(update.data.afterMetrics.confirmedBy).toBe("dana");
  });

  it("refuses to confirm a win on a task with no measured outcome", async () => {
    const { db } = mockDb({ baseline: null });
    (db.outcomeObservation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await expect(confirmOutcomeWin(db as never, { ...owner, taskId: "t1", confirmedBy: "dana" })).rejects.toThrow(
      /no measured outcome/
    );
  });

  it("requires a name on the confirmation", async () => {
    const { db } = mockDb({ baseline: measuredBaseline });
    await expect(confirmOutcomeWin(db as never, { ...owner, taskId: "t1", confirmedBy: "  " })).rejects.toThrow(/person who verified/);
  });
});

describe("CMP-009 the baseline describes acceptance, not today", () => {
  it("bounds the read to the acceptance moment", async () => {
    // Without the bound, re-running a baseline would return the newest sample and the
    // "before" in a before/after report would drift every time someone looked.
    const seen: Array<{ lte?: Date } | undefined> = [];
    const db = {
      evidenceRecord: {
        findMany: vi.fn(async (args: { where: { kind: string; observedAt?: { lte?: Date } } }) => {
          seen.push(args.where.observedAt);
          const rows =
            args.where.kind === "keyword_rank"
              ? [
                  rank("condos for sale", 12, new Date("2026-10-20T00:00:00Z")),
                  rank("condos for sale", 3, new Date("2026-12-20T00:00:00Z")),
                ]
              : [];
          const cutoff = args.where.observedAt?.lte;
          return cutoff ? rows.filter((row) => row.observedAt <= cutoff) : rows;
        }),
      },
    };
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "O1:condos for sale:https://oursite.com/x",
      siteDomain: "oursite.com",
      at: new Date("2026-11-01T00:00:00Z"),
    });
    // The December sample is after acceptance, so it must not be the baseline.
    expect(baseline.position).toBe(12);
    expect(baseline.observedAt?.toISOString().slice(0, 10)).toBe("2026-10-20");
    expect(seen.every((filter) => filter?.lte instanceof Date)).toBe(true);
  });

  it("reports an acceptance before any sample as unobserved, not as a stale number", async () => {
    const db = {
      evidenceRecord: {
        // Honours the bound, as the real query does: the only sample is after acceptance.
        findMany: vi.fn(async (args: { where: { observedAt?: { lte?: Date } } }) => {
          const cutoff = args.where.observedAt?.lte;
          const rows = [rank("condos for sale", 5, new Date("2026-12-01T00:00:00Z"))];
          return cutoff ? rows.filter((row) => row.observedAt <= cutoff) : rows;
        }),
      },
    };
    const baseline = await readBaseline(db as never, {
      ...owner,
      dedupKey: "O1:condos for sale:https://oursite.com/x",
      siteDomain: "oursite.com",
      at: new Date("2026-11-01T00:00:00Z"),
    });
    expect(baseline.unobserved).toBe(true);
    expect(baseline.position).toBeNull();
  });
});

describe("a page target is resolved against the site before matching evidence", () => {
  it("resolves a relative target, because a proposal may name a path", async () => {
    // Measured 2026-12-03 on atelier-harmonie: the delivered change targets
    // `/abat-jour-sur-mesure` while Search Console stores absolute URLs, so the path never
    // matched and the work was reported unmeasurable for a page whose samples existed.
    const { absolutePageUrl } = await import("@/lib/funnel/outcome-measurement");
    expect(absolutePageUrl("/abat-jour-sur-mesure", "atelier-harmonie.com")).toBe(
      "https://atelier-harmonie.com/abat-jour-sur-mesure"
    );
    expect(absolutePageUrl("abat-jour-sur-mesure", "https://www.atelier-harmonie.com/")).toBe(
      "https://www.atelier-harmonie.com/abat-jour-sur-mesure"
    );
    // An absolute URL is used as given, and a path with no known site is refused rather
    // than guessed onto some host.
    expect(absolutePageUrl("https://x.com/a", "atelier-harmonie.com")).toBe("https://x.com/a");
    expect(absolutePageUrl("/a", "")).toBeNull();
  });
});
