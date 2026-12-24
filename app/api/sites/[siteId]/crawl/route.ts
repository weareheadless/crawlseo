import { randomUUID } from "node:crypto";
import { JobKind, JobStatus } from "@prisma/client";
import { getUserIdFromCookies } from "@/lib/session-helper";
import { CRAWL_PAGE_CEILING } from "@/lib/crawler/page-ceiling";
import { db } from "@/lib/db";
import { enqueueJob } from "@/lib/jobs/queue";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ siteId: string }> }
) {
  try {
    const userId = await getUserIdFromCookies();
    if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

    const { siteId } = await params;
    const site = await db.site.findUnique({
      where: { id: siteId },
      select: { userId: true, projectId: true },
    });
    if (!site) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    // Every crawl covers the whole site up to the crawler's ceiling; a page
    // budget in the request body is ignored.
    const idempotencyKey =
      req.headers.get("idempotency-key")?.trim() || `browser:${siteId}:${randomUUID()}`;
    const existingJob = await db.job.findUnique({
      where: { siteId_kind_idempotencyKey: { siteId, kind: JobKind.CRAWL, idempotencyKey } },
      select: { id: true, status: true, payload: true },
    });
    if (existingJob) {
      const payload = existingJob.payload as { crawlId?: string };
      return Response.json(
        { jobId: existingJob.id, crawlId: payload.crawlId ?? null, status: existingJob.status },
        { status: existingJob.status === JobStatus.COMPLETED ? 200 : 202 }
      );
    }

    const running = await db.crawl.findFirst({
      where: { siteId, status: { in: ["PENDING", "RUNNING"] } },
      orderBy: { startedAt: "desc" },
      select: { id: true },
    });
    if (running) {
      return Response.json(
        { error: "A crawl is already queued or running", crawlId: running.id },
        { status: 409 }
      );
    }

    const crawl = await db.crawl.create({
      data: { siteId, status: "PENDING", maxPages: CRAWL_PAGE_CEILING },
      select: { id: true },
    });
    try {
      const job = await enqueueJob({
        projectId: site.projectId,
        siteId,
        kind: JobKind.CRAWL,
        payload: { crawlId: crawl.id, userId },
        idempotencyKey,
      });
      return Response.json({ jobId: job.id, crawlId: crawl.id, status: job.status }, { status: 202 });
    } catch (error) {
      await db.crawl.delete({ where: { id: crawl.id } }).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    console.error("Crawl queue error:", error instanceof Error ? error.message : "unknown");
    return Response.json({ error: "Failed to queue crawl" }, { status: 500 });
  }
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ siteId: string }> }
) {
  try {
    const userId = await getUserIdFromCookies();
    if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

    const { siteId } = await params;
    const site = await db.site.findUnique({ where: { id: siteId }, select: { id: true } });
    if (!site) return Response.json({ error: "Not found" }, { status: 404 });

    const crawls = await db.crawl.findMany({
      where: { siteId },
      orderBy: { startedAt: "desc" },
      take: 10,
      include: { issues: { take: 200, orderBy: { severity: "asc" } } },
    });
    return Response.json(crawls);
  } catch (error) {
    console.error(error);
    return Response.json({ error: "Failed to load crawls" }, { status: 500 });
  }
}
