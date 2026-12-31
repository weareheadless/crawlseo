import { describe, expect, it, vi } from "vitest";

import {
  DEMAND_TREND_CAPS,
  DEMAND_TREND_THRESHOLD_PCT,
  readDemandTrends,
  summarisePlanSignals,
  type DemandTrends,
} from "@/lib/research/trend-delta";

/**
 * Demand trends are arithmetic over evidence the system already bought. These
 * tests hold that line: a dated monthly series is compared month against month, a
 * bare positional list is never called a trend, and every bound is counted.
 */

type Row = {
  id: string;
  producer: string;
  observedAt: Date;
  rawResponseId: string | null;
  dimensions: { query: string; [key: string]: unknown };
  metrics: Record<string, { value: number | null }>;
};

function row(query: string, observedAt: string, volume: number | null, rawResponseId: string | null = null): Row {
  return {
    observedAt: new Date(observedAt),
    rawResponseId,
    id: rawResponseId ?? observedAt,
    producer: "dataforseo",
    dimensions: { query, locale: "fr:2250", product: "keyword_overview" },
    metrics: volume === null ? {} : { "provider:volume": { value: volume } },
  };
}

function dbWith(rows: Row[], payloads: Record<string, unknown> = {}) {
  return {
    evidenceRecord: {
      findMany: vi.fn(async () => rows),
      count: vi.fn(async () => rows.length),
    },
    rawProviderResponse: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] } } }) =>
        args.where.id.in.map((id) => ({ id, payload: payloads[id] ?? null }))),
    },
  } as never;
}

/** Twelve dated months, oldest first, with the last three at `recent`. */
function datedSeries(prior: number, recent: number) {
  return Array.from({ length: 12 }, (_, index) => ({
    year: 2026,
    month: index + 1,
    volume: index >= 9 ? recent : prior,
  }));
}

describe("demand trend from a dated monthly series", () => {
  it("compares the last three months with the three before and names the period", async () => {
    const rows = [row("lampe artisanale", "2027-01-02T10:00:00Z", 150, "raw-1")];
    const db = dbWith(rows, {
      "raw-1": [{ keyword: "lampe artisanale", trend: [100, 150], trendMonths: datedSeries(100, 150) }],
    });

    const trends = await readDemandTrends(db, { siteId: "site-1", projectId: "project-1" });

    expect(trends.rising).toHaveLength(1);
    expect(trends.rising[0]).toMatchObject({
      query: "lampe artisanale",
      direction: "rising",
      changePct: 50,
      recentVolume: 150,
      priorVolume: 100,
      period: "2026-10..2026-12",
      basis: "monthly_series",
    });
    expect(trends.measured).toBe(1);
    expect(trends.withoutHistory).toBe(0);
    expect(trends.omitted).toBe(0);
  });

  it("calls a movement inside the threshold flat instead of rising", async () => {
    const rows = [row("abat jour", "2027-01-02T10:00:00Z", 105, "raw-1")];
    const db = dbWith(rows, {
      "raw-1": [{ keyword: "abat jour", trendMonths: datedSeries(100, 105) }],
    });

    const trends = await readDemandTrends(db, { siteId: "site-1", projectId: null });

    expect(DEMAND_TREND_THRESHOLD_PCT).toBe(10);
    expect(trends.flat).toHaveLength(1);
    expect(trends.flat[0].changePct).toBe(5);
    expect(trends.rising).toHaveLength(0);
  });

  it("merges revisions, excludes partial/future months and compares matched months a year apart", async () => {
    const rows = [row("a", "2027-01-02", 999, "future"), row("A", "2026-12-02", 50, "new"), row("a", "2026-04-01", 80, "old")];
    const series = datedSeries(0, 90);
    const db = dbWith(rows, {
      future: [{ keyword: "a", trendMonths: datedSeries(999, 999) }],
      new: [{ keyword: "a", trendMonths: series }],
      old: [{ keyword: "a", trendMonths: datedSeries(30, 30).map(m => ({ ...m, year: 2025 })) }],
    });
    const trends = await readDemandTrends(db, { siteId: "s", projectId: "p", cutoff: new Date("2026-12-31") });
    expect(trends.rising[0]).toMatchObject({
      locale: "fr:2250", period: "2026-09..2026-11", priorPeriod: "2026-06..2026-08",
      priorVolume: 0, recentVolume: 60, changePct: null, evidenceIds: ["old", "new"],
      yearAgo: { period: "2025-09..2025-11", volume: 30, changePct: 100 },
    });
    expect(trends.rising[0].monthly).toHaveLength(15);
  });

  it("rejects a missing month inside either window", async () => {
    const rows = [row("a", "2027-01-02", 100, "raw")];
    const db = dbWith(rows, { raw: [{ keyword: "a", trendMonths: datedSeries(50, 100).filter(m => m.month !== 10) }] });
    expect((await readDemandTrends(db, { siteId: "s", projectId: "p" })).withoutHistory).toBe(1);
  });

  it("keeps products, producers and markets apart and never joins unscoped measurements", async () => {
    const rows = Array.from({ length: 6 }, (_, i) => row("a", `2026-0${i + 1}-01`, i));
    rows[1].dimensions.locale = "fr:2124";
    rows[2].dimensions.product = "keyword_related";
    rows[3].producer = "other";
    delete rows[4].dimensions.locale;
    delete rows[5].dimensions.locale;
    expect(await readDemandTrends(dbWith(rows), { siteId: "s", projectId: "p" })).toMatchObject({ measured: 5, withoutHistory: 5 });
  });

  it("ignores an undated positional slice rather than reading a trend into it", async () => {
    // The provider list that predates dated months: twelve numbers, no months.
    const rows = [row("lampe artisanale", "2026-12-02T10:00:00Z", 100, "raw-1")];
    const db = dbWith(rows, {
      "raw-1": [{ keyword: "lampe artisanale", trend: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120] }],
    });

    const trends = await readDemandTrends(db, { siteId: "site-1", projectId: null });

    expect(trends.rising).toHaveLength(0);
    expect(trends.flat).toHaveLength(0);
    expect(trends.withoutHistory).toBe(1);
    expect(trends.notes.join(" ")).toContain("not evidence that demand is flat");
  });
});

describe("demand trend from measurement deltas", () => {
  it("compares the latest measurement with the earliest one for the same query", async () => {
    const rows = [
      row("abat jour sur mesure", "2026-11-20T10:00:00Z", 40),
      row("abat jour sur mesure", "2026-10-20T10:00:00Z", 80),
    ];

    const trends = await readDemandTrends(dbWith(rows), { siteId: "site-1", projectId: null });

    expect(trends.falling).toHaveLength(1);
    expect(trends.falling[0]).toMatchObject({
      query: "abat jour sur mesure",
      changePct: -50,
      recentVolume: 40,
      priorVolume: 80,
      period: "2026-10-20..2026-11-20",
      basis: "measurement_delta",
    });
  });

  it("counts a single observation as no history, not as flat demand", async () => {
    const rows = [row("lampe artisanale", "2026-12-02T10:00:00Z", 100)];

    const trends = await readDemandTrends(dbWith(rows), { siteId: "site-1", projectId: null });

    expect(trends.measured).toBe(1);
    expect(trends.withoutHistory).toBe(1);
    expect(trends.rising.length + trends.flat.length + trends.falling.length).toBe(0);
  });

  it("will not compare two measurements from the same week", async () => {
    const rows = [
      row("lampe artisanale", "2026-12-02T10:00:00Z", 140),
      row("lampe artisanale", "2026-11-28T10:00:00Z", 100),
    ];

    const trends = await readDemandTrends(dbWith(rows), { siteId: "site-1", projectId: null });

    expect(trends.withoutHistory).toBe(1);
  });

  it("does not throw on a malformed payload and treats it as no history", async () => {
    const rows = [row("lampe artisanale", "2026-12-02T10:00:00Z", 100, "raw-bad")];
    const db = {
      evidenceRecord: { findMany: vi.fn(async () => rows) },
      rawProviderResponse: {
        findMany: vi.fn(async () => [
          { id: "raw-bad", payload: { not: "a keyword list" } },
        ]),
      },
    } as never;

    const trends = await readDemandTrends(db, { siteId: "site-1", projectId: null });

    expect(trends.withoutHistory).toBe(1);
    expect(trends.notes).toHaveLength(1);
    expect(summarisePlanSignals({ demandTrends: trends })[0]).toContain("0 rising");
  });

  it("reports an unreadable evidence table as an absent trend, not a crash", async () => {
    const db = {
      evidenceRecord: { findMany: vi.fn(async () => { throw new Error("relation does not exist"); }) },
      rawProviderResponse: { findMany: vi.fn() },
    } as never;

    const trends = await readDemandTrends(db, { siteId: "site-1", projectId: null });

    expect(trends.measured).toBe(0);
    expect(trends.notes.join(" ")).toContain("could not be read");
  });
});

describe("demand trend caps", () => {
  it("keeps the largest movements and counts the rest by direction", async () => {
    const rows: Row[] = [];
    for (let index = 0; index < 15; index += 1) {
      const query = `form ${String(index).padStart(2, "0")}`;
      rows.push(row(query, "2026-11-20T10:00:00Z", 150));
      rows.push(row(query, "2026-10-20T10:00:00Z", 100));
    }

    const trends = await readDemandTrends(dbWith(rows), { siteId: "site-1", projectId: null });

    expect(trends.measured).toBe(15);
    expect(trends.rising).toHaveLength(DEMAND_TREND_CAPS.rising);
    expect(trends.omitted).toBe(15 - DEMAND_TREND_CAPS.rising);
    expect(trends.notes.join(" ")).toContain(`${trends.omitted} comparable form(s) were left out`);
  });

  it("keeps overview caps but returns all forms in neutral query/locale order when requested", async () => {
    const rows: Row[] = [];
    for (const [query, recent] of [["zebra", 150], ["apple", 120], ["mango", 115]] as const) {
      rows.push(row(query, "2026-11-20T10:00:00Z", recent));
      rows.push(row(query, "2026-10-20T10:00:00Z", 100));
    }
    const db = dbWith(rows);

    const overview = await readDemandTrends(db, { siteId: "site-1", projectId: null, limit: 6 });
    const planner = await readDemandTrends(db, { siteId: "site-1", projectId: "p", limit: 6, includeAll: true });

    expect(overview.rising.map(form => form.query)).toEqual(["zebra", "apple", "mango"]);
    expect(planner.rising.map(form => form.query)).toEqual(["apple", "mango", "zebra"]);
    expect(planner.omitted).toBe(0);
    expect(planner.observations).toHaveLength(6);
  });

  it("reports standalone measurements including zero, excluding unknown volume and conflicting markets", async () => {
    const time = "2026-12-02T10:00:00.000Z";
    const rows = [
      { ...row("one", time, 0, "raw"), id: "measurement" },
      row("two", time, -1), row("three", time, null), row("four", time, NaN),
      { ...row("five", time, 80), rawResponse: { locale: "en:2840" } },
    ];
    const trends = await readDemandTrends(dbWith(rows), { siteId: "s", projectId: "p", includeAll: true });
    expect(trends.observations).toEqual([{
      query: "one", locale: "fr:2250", volume: 0, evidenceId: "measurement", rawResponseId: "raw",
      observedAt: time, producer: "dataforseo", product: "keyword_overview",
    }]);
    expect(trends.unmeasuredRows).toBe(4);
    expect(trends.flat).toEqual([]);
    const unscoped = await readDemandTrends(dbWith(rows), { siteId: "s", projectId: null, includeAll: true });
    expect(unscoped.measured).toBe(0);
    expect(unscoped.notes.join(" ")).toContain("no project scope");
  });

  it("counts evidence rows beyond the limit using the same site and cutoff predicate", async () => {
    const rows = [
      row("a", "2026-11-20T10:00:00Z", 150),
      row("a", "2026-10-20T10:00:00Z", 100),
      row("b", "2026-11-20T10:00:00Z", 150),
      row("b", "2026-10-20T10:00:00Z", 100),
      row("c", "2026-11-20T10:00:00Z", 150),
    ];
    const db = dbWith(rows);
    const cutoff = new Date("2026-12-01T00:00:00Z");

    const trends = await readDemandTrends(db, { siteId: "site-1", projectId: "project-1", limit: 3, cutoff });
    const evidence = (db as unknown as { evidenceRecord: { findMany: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> } }).evidenceRecord;

    expect(trends.evidenceRowsOmitted).toBe(2);
    expect(evidence.count).toHaveBeenCalledWith({ where: evidence.findMany.mock.calls[0][0].where });
    expect(evidence.findMany.mock.calls[0][0].where).toMatchObject({
      siteId: "site-1",
      projectId: "project-1",
      observedAt: { lte: cutoff },
      createdAt: { lte: cutoff },
    });
  });
});

describe("plan signal summary", () => {
  it("names the counts a run report repeats, and says when a site has no words", () => {
    const trends: DemandTrends = {
      rising: [{ query: "a", direction: "rising", changePct: 20, recentVolume: 120, priorVolume: 100, period: "2026-10..2026-12", basis: "monthly_series" }],
      flat: [],
      falling: [],
      measured: 3,
      withoutHistory: 2,
      omitted: 0,
      evidenceRowsOmitted: 0,
      notes: [],
    };

    expect(summarisePlanSignals({
      demandTrends: trends,
      firstPartyVoice: { passages: [], pagesScanned: 4, notes: [] },
    })).toEqual([
      "plan: 3 demand forms examined, 1 rising, 0 falling, 2 with no history",
      "plan: no testimonial or review passage in the site's own pages; the plan was told not to invent one",
    ]);
  });
});
