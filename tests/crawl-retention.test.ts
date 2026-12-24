import { describe, expect, it } from "vitest";

import { keptCrawlIds, pruneCrawlHistory, type RetentionCrawl } from "@/lib/crawler/retention";

const AS_OF = new Date("2026-12-24T12:00:00Z");

function crawl(id: string, finishedAt: string | null, status = "COMPLETED", startedAt?: string): RetentionCrawl {
  return {
    id,
    status,
    finishedAt: finishedAt ? new Date(finishedAt) : null,
    startedAt: startedAt ? new Date(startedAt) : null,
  };
}

describe("keptCrawlIds", () => {
  it("keeps every crawl of the current and the previous calendar month", () => {
    const crawls = [
      crawl("nov-01", "2026-11-01T00:30:00Z"),
      crawl("nov-15", "2026-11-15T06:00:00Z"),
      crawl("nov-30", "2026-11-30T23:59:00Z"),
      crawl("dec-01", "2026-12-01T06:00:00Z"),
      crawl("dec-02", "2026-12-02T06:00:00Z", "FAILED"),
      crawl("dec-23", "2026-12-23T06:00:00Z"),
    ];
    expect([...keptCrawlIds(crawls, AS_OF)].sort()).toEqual(crawls.map((c) => c.id).sort());
  });

  it("keeps only the first and the last completed crawl of an older month", () => {
    const kept = keptCrawlIds(
      [
        crawl("oct-31", "2026-10-31T06:00:00Z"),
        crawl("oct-02", "2026-10-02T06:00:00Z"),
        crawl("oct-15", "2026-10-15T06:00:00Z"),
        crawl("oct-16-failed", "2026-10-16T06:00:00Z", "FAILED"),
        crawl("oct-01-failed", "2026-10-01T01:00:00Z", "FAILED"),
        crawl("sep-10", "2026-09-10T06:00:00Z"),
      ],
      AS_OF
    );
    // The input order does not matter; a failed crawl is never a month's first or last.
    expect([...kept].sort()).toEqual(["oct-02", "oct-31", "sep-10"]);
  });

  it("dates months in UTC by when the crawl finished", () => {
    const kept = keptCrawlIds(
      [
        crawl("a", "2026-10-01T02:00:00Z", "COMPLETED", "2026-09-30T22:00:00Z"),
        crawl("b", "2026-10-10T06:00:00Z"),
        crawl("c", "2026-10-31T23:30:00Z"),
      ],
      AS_OF
    );
    expect([...kept].sort()).toEqual(["a", "c"]);
  });

  it("never touches a pending or running crawl, or one it cannot date", () => {
    const kept = keptCrawlIds(
      [
        crawl("pending", null, "PENDING"),
        crawl("running", null, "RUNNING", "2026-08-01T00:00:00Z"),
        crawl("undated", null, "COMPLETED"),
        crawl("failed-started", null, "FAILED", "2026-08-02T00:00:00Z"),
      ],
      AS_OF
    );
    expect([...kept].sort()).toEqual(["pending", "running", "undated"]);
  });

  it("moves the boundary with the month, not with the day", () => {
    const crawls = [
      crawl("nov-01", "2026-11-01T06:00:00Z"),
      crawl("nov-15", "2026-11-15T06:00:00Z"),
      crawl("nov-30", "2026-11-30T06:00:00Z"),
    ];
    expect(keptCrawlIds(crawls, new Date("2026-12-31T23:59:59Z")).has("nov-15")).toBe(true);
    expect(keptCrawlIds(crawls, new Date("2027-01-01T00:00:00Z")).has("nov-15")).toBe(false);
  });
});

type Row = { id: string; crawlId: string };

function fakeDb(crawls: Array<RetentionCrawl & { siteId: string }>, rows: { pages: Row[]; links: Row[]; issues: Row[] }) {
  const deletes: string[] = [];
  const table = (name: "pages" | "links" | "issues") => ({
    groupBy: async (args: { where: { crawlId: { in: string[] } } }) => {
      const counts = new Map<string, number>();
      for (const row of rows[name]) {
        if (args.where.crawlId.in.includes(row.crawlId)) counts.set(row.crawlId, (counts.get(row.crawlId) ?? 0) + 1);
      }
      return [...counts].map(([crawlId, count]) => ({ crawlId, _count: { _all: count } }));
    },
    deleteMany: async (args: { where: { crawlId: string } }) => {
      const before = rows[name].length;
      rows[name] = rows[name].filter((row) => row.crawlId !== args.where.crawlId);
      deletes.push(`${name}:${args.where.crawlId}`);
      return { count: before - rows[name].length };
    },
  });
  return {
    deletes,
    rows,
    db: {
      crawl: {
        findMany: async (args: { where: { siteId?: { in: string[] } } }) =>
          crawls.filter((c) => !args.where.siteId || args.where.siteId.in.includes(c.siteId)),
      },
      auditPage: table("pages"),
      auditLink: table("links"),
      crawlIssue: table("issues"),
    },
  };
}

describe("pruneCrawlHistory", () => {
  const crawls = [
    { ...crawl("oct-01", "2026-10-01T06:00:00Z"), siteId: "s1" },
    { ...crawl("oct-15", "2026-10-15T06:00:00Z"), siteId: "s1" },
    { ...crawl("oct-31", "2026-10-31T06:00:00Z"), siteId: "s1" },
    { ...crawl("dec-01", "2026-12-01T06:00:00Z"), siteId: "s1" },
    { ...crawl("t-oct-01", "2026-10-01T06:00:00Z"), siteId: "s2" },
    { ...crawl("t-oct-15", "2026-10-15T06:00:00Z"), siteId: "s2" },
    { ...crawl("t-oct-31", "2026-10-31T06:00:00Z"), siteId: "s2" },
  ];
  const rows = () => ({
    pages: crawls.map((c) => ({ id: `p-${c.id}`, crawlId: c.id })),
    links: crawls.flatMap((c) => [{ id: `l1-${c.id}`, crawlId: c.id }, { id: `l2-${c.id}`, crawlId: c.id }]),
    issues: crawls.map((c) => ({ id: `i-${c.id}`, crawlId: c.id })),
  });

  it("reports without deleting on a dry run, per site", async () => {
    const fake = fakeDb(crawls, rows());
    const report = await pruneCrawlHistory(fake.db as never, AS_OF, { dryRun: true });
    expect(report.crawls.map((c) => c.crawlId).sort()).toEqual(["oct-15", "t-oct-15"]);
    expect(report.totals).toEqual({ crawls: 2, pages: 2, links: 4, issues: 2 });
    expect(fake.deletes).toEqual([]);
  });

  it("removes the rows of dropped crawls only, and finds nothing the second time", async () => {
    const fake = fakeDb(crawls, rows());
    const report = await pruneCrawlHistory(fake.db as never, AS_OF, { siteIds: ["s1"] });
    expect(report.crawls.map((c) => c.crawlId)).toEqual(["oct-15"]);
    expect(fake.rows.pages.map((row) => row.crawlId)).not.toContain("oct-15");
    expect(fake.rows.links.filter((row) => row.crawlId === "oct-15")).toEqual([]);
    expect(fake.rows.issues.filter((row) => row.crawlId === "oct-15")).toEqual([]);
    // The other site is not in scope; the kept crawls keep everything.
    expect(fake.rows.pages).toHaveLength(crawls.length - 1);
    const again = await pruneCrawlHistory(fake.db as never, AS_OF, { siteIds: ["s1"] });
    expect(again.totals.crawls).toBe(0);
  });

  it("deletes nothing of a crawl whose export does not hold every row", async () => {
    const fake = fakeDb(crawls, rows());
    await expect(
      pruneCrawlHistory(fake.db as never, AS_OF, {
        siteIds: ["s1"],
        exportCrawl: async (c) => ({ pages: c.pages, links: c.links - 1, issues: c.issues }),
      })
    ).rejects.toThrow(/nothing of it was deleted/);
    expect(fake.deletes).toEqual([]);
  });

  it("deletes after an export that holds every row", async () => {
    const fake = fakeDb(crawls, rows());
    const exported: string[] = [];
    await pruneCrawlHistory(fake.db as never, AS_OF, {
      siteIds: ["s2"],
      exportCrawl: async (c) => {
        exported.push(c.crawlId);
        return { pages: c.pages, links: c.links, issues: c.issues };
      },
    });
    expect(exported).toEqual(["t-oct-15"]);
    expect(fake.deletes).toEqual(["links:t-oct-15", "issues:t-oct-15", "pages:t-oct-15"]);
  });
});
