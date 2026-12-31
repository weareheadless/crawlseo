import { IssueType, type Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { backfillSiteEvidence, type BackfillDb } from "@/lib/funnel/backfill";

const finishedAt = new Date("2026-12-01T01:00:00Z");
const url = (path: string) => `https://example.test/${path}`;

function fixture(findMany: (args: Prisma.CrawlIssueFindManyArgs) => Promise<unknown[]>) {
  const crawlIssue = { findMany: vi.fn(findMany) };
  const crawl = { findFirst: vi.fn().mockResolvedValue({ id: "crawl-current", finishedAt }) };
  const auditPage = { findMany: vi.fn() };
  const evidenceRecord = { upsert: vi.fn(async ({ create }: { create: Prisma.EvidenceRecordUncheckedCreateInput }) => create) };
  const db = { crawl, crawlIssue, auditPage, evidenceRecord, keyword: { findFirst: vi.fn().mockResolvedValue(null) } };
  return { ...db, db: db as unknown as BackfillDb };
}

describe("funnel crawl evidence pagination", () => {
  it("reads every issue in disjoint bounded pages and keeps existing evidence semantics", async () => {
    // One shared string models over 563M characters in the unprojected result
    // without allocating that result in the test process.
    const duplicateDetails = { duplicateUrls: "x".repeat(65_536) };
    const ordinaryUrls = Array.from({ length: 9_003 }, (_, i) => url(`ordinary/${i}`));
    const schemaUrls = Array.from({ length: 1_003 }, (_, i) => url(`schema/${i}`));
    const schemaTypes = Object.values(IssueType).filter((type) => type === "MISSING_SCHEMA" || String(type) === "INVALID_SCHEMA");
    const row = (url: string, type: IssueType, details: unknown = null, crawlId = "crawl-current") => ({
      url, type, details, crawlId, severity: "WARNING", message: "not needed for funnel evidence",
    });
    const rows = [
      ...ordinaryUrls.map((address) => row(address, "DUPLICATE_TITLE", duplicateDetails)),
      ...schemaUrls.map((address) => row(address, "MISSING_SCHEMA", { kind: "schema_absence", schemaType: "Article" })),
      row(ordinaryUrls[0], "DUPLICATE_TITLE", duplicateDetails),
      row(url("blocked"), "MISSING_H1"),
      row(url("blocked"), "MISSING_SCHEMA", { kind: "identity_jsonld_absence" }),
      row(url("blocked"), "SLOW_PAGE"),
      row(url("failed"), "BROKEN_LINK"),
      row(url("other"), "MISSING_ALT"),
      row(url("other"), "MISSING_SCHEMA", { kind: "crawl_summary", schemaType: "NotAnObservation" }),
      row(url("legacy"), "MISSING_SCHEMA"),
      row(url("wrong-crawl"), "DUPLICATE_DESCRIPTION", duplicateDetails, "crawl-previous"),
      row(url("wrong-crawl"), "MISSING_SCHEMA", null, "crawl-previous"),
      row(url("exact?x=1"), "MISSING_TITLE"),
    ].map((issue, i) => ({ ...issue, id: `issue-${String(i).padStart(5, "0")}` })).reverse();
    const pageSizes = { ordinary: [] as number[], schema: [] as number[] };
    const readIds: string[] = [];
    const afterIds = { ordinary: undefined as string | undefined, schema: undefined as string | undefined };
    const fixtureDb = fixture(async ({ where, select, orderBy, take }) => {
      const withDetails = select?.details === true;
      const partition = withDetails ? "schema" : "ordinary";
      expect(where).toEqual({
        crawlId: "crawl-current",
        type: withDetails ? { in: schemaTypes } : { notIn: schemaTypes },
        ...(afterIds[partition] ? { id: { gt: afterIds[partition] } } : {}),
      });
      expect(orderBy).toEqual({ id: "asc" });
      expect(take).toBe(500);
      expect(select).toEqual({ id: true, url: true, type: true, severity: true, ...(withDetails ? { details: true } : {}) });
      const batch = rows
        .filter((issue) => issue.crawlId === "crawl-current" && schemaTypes.includes(issue.type) === withDetails
          && (afterIds[partition] === undefined || issue.id > afterIds[partition]))
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, take);
      pageSizes[partition].push(batch.length);
      readIds.push(...batch.map((issue) => issue.id));
      afterIds[partition] = batch.at(-1)?.id;
      return batch.map(({ id, url, type, severity, details }) => ({
        id, url, type, severity, ...(withDetails ? { details } : {}),
      }));
    });
    const page = (url: string, hasSchema = true, statusCode = 200, title = "A page") => ({
      url, hasSchema, statusCode, title, responseTimeMs: 342, h1Count: 0,
    });
    fixtureDb.auditPage.findMany.mockResolvedValue([
      ...ordinaryUrls.map((address) => page(address)),
      ...schemaUrls.map((address) => page(address, false)),
      page(url("blocked"), false, 200, "Just a moment"),
      page(url("failed"), false, 503),
      page(url("other")),
      page(url("legacy"), false),
      page(url("page-only"), false),
      page(url("wrong-crawl")),
      page(url("exact")),
    ]);
    const result = await backfillSiteEvidence(fixtureDb.db, "site-1", { projectId: "project-1" });
    expect(fixtureDb.crawl.findFirst).toHaveBeenCalledWith({
      where: { siteId: "site-1", status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { id: true, finishedAt: true },
    });
    expect(fixtureDb.auditPage.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { crawlId: "crawl-current" } }));
    expect(pageSizes).toEqual({ ordinary: [...Array(18).fill(500), 9], schema: [500, 500, 6] });
    expect(readIds.sort()).toEqual(rows.filter((issue) => issue.crawlId === "crawl-current").map((issue) => issue.id).sort());

    const evidence = fixtureDb.evidenceRecord.upsert.mock.calls.map(([{ create }]) => create);
    expect(result.crawlEvidence).toBe(ordinaryUrls.length + schemaUrls.length + 5);
    expect(evidence).toHaveLength(result.crawlEvidence);
    const byUrl = new Map(evidence.map((record) => [(record.dimensions as { url: string }).url, record]));
    expect(new Set(byUrl.keys())).toEqual(new Set([
      ...ordinaryUrls, ...schemaUrls, url("blocked"), url("failed"), url("legacy"), url("page-only"),
    ]));
    expect(evidence.filter(({ dimensions }) => (dimensions as { url: string }).url === ordinaryUrls[0]).map((r) => r.observationHash))
      .toEqual([byUrl.get(ordinaryUrls[0])?.observationHash, byUrl.get(ordinaryUrls[0])?.observationHash]);
    expect(byUrl.get(schemaUrls.at(-1)!)).toMatchObject({
      siteId: "site-1", projectId: "project-1", producer: "crawler", observedAt: finishedAt,
      dimensions: {
        url: schemaUrls.at(-1), crawlId: "crawl-current", statusCode: 200, issueType: "MISSING_SCHEMA",
        severity: "WARNING", impact: "structured_data", schemaMissing: "true", schemaType: "Article",
      },
      metrics: {
        "first_party:issueCount": { value: 1, unit: "count", source: "first_party" },
        "first_party:responseTimeMs": { value: 342, unit: "ms", source: "first_party" },
      },
    });
    expect(byUrl.get(url("blocked"))?.dimensions).toMatchObject({ issueType: "SLOW_PAGE", statusCode: 200, schemaType: null });
    expect(byUrl.get(url("failed"))?.dimensions).toMatchObject({ issueType: "BROKEN_LINK", statusCode: 503, schemaType: null });
    expect(byUrl.get(url("legacy"))?.dimensions).toMatchObject({ issueType: "MISSING_SCHEMA", severity: "WARNING", schemaType: null });
    expect(byUrl.get(url("page-only"))?.metrics).toEqual({ "first_party:issueCount": { value: 1, unit: "count", source: "first_party" } });
  });

  it("rejects a repeated full page instead of looping or emitting incomplete evidence", async () => {
    const repeating = Array.from({ length: 500 }, (_, i) => ({ id: `issue-${i}`, url: url("page"), type: "DUPLICATE_TITLE", severity: "WARNING" }));
    const { db, crawlIssue, evidenceRecord } = fixture(async () => repeating);
    await expect(backfillSiteEvidence(db, "site-1", { projectId: "project-1" })).rejects.toThrow("Crawl issue pagination did not advance");
    expect(crawlIssue.findMany).toHaveBeenCalledTimes(2);
    expect(evidenceRecord.upsert).not.toHaveBeenCalled();
  });
});
