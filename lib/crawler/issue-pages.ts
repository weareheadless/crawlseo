import type { PrismaClient } from "@prisma/client";
import { compactLegacyDuplicateDetails } from "./duplicate-metadata";
import type { HealthIssue } from "./health";

// Legacy duplicate details can exceed 154k characters per row. Bound the raw
// result (~5 MB at that size) for health reads and lossless history exports.
export const RAW_ISSUE_BATCH = 32;

export async function readHealthIssues(db: Pick<PrismaClient, "crawlIssue">, crawlId: string): Promise<HealthIssue[]> {
  const issues: HealthIssue[] = [];
  let afterId: string | undefined;
  while (true) {
    const batch = await db.crawlIssue.findMany({
      where: { crawlId, ...(afterId === undefined ? {} : { id: { gt: afterId } }) },
      orderBy: { id: "asc" },
      take: RAW_ISSUE_BATCH,
      select: { id: true, url: true, type: true, severity: true, message: true, details: true },
    });
    const nextId = batch.at(-1)?.id;
    if (batch.length === RAW_ISSUE_BATCH && (!nextId || nextId === afterId)) {
      throw new Error("Crawl health pagination did not advance");
    }
    for (const { url, type, severity, message, details } of batch) {
      issues.push({ url, type, severity, message, details: compactLegacyDuplicateDetails(type, url, details) });
    }
    if (batch.length < RAW_ISSUE_BATCH) return issues;
    afterId = nextId;
  }
}
