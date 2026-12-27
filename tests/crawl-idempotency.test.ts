import { describe, expect, it, vi } from "vitest";

import { clearCrawlChildren } from "@/lib/crawler/engine";

describe("crawl idempotency", () => {
  it("clears the crawl's children before a re-run stores its own", async () => {
    const calls: string[] = [];
    const deleteMany =
      (table: string) =>
        vi.fn(async (_args: unknown) => {
          calls.push(table);
          return { count: 0 };
        });
    const client = {
      auditLink: { deleteMany: deleteMany("auditLink") },
      crawlIssue: { deleteMany: deleteMany("crawlIssue") },
      auditPage: { deleteMany: deleteMany("auditPage") },
    };

    await clearCrawlChildren(client as never, "crawl-1");

    // Every child table is emptied, scoped to this crawl only, so a retried
    // crawl job replaces the earlier run instead of doubling every page.
    expect(calls).toEqual(["auditLink", "crawlIssue", "auditPage"]);
    for (const table of ["auditLink", "crawlIssue", "auditPage"] as const) {
      expect(client[table].deleteMany).toHaveBeenCalledWith({ where: { crawlId: "crawl-1" } });
    }
  });
});
