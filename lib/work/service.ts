import { db } from "@/lib/db";
import { ResearchServiceError } from "@/lib/research/service";

export async function getWorkData(siteId: string) {
  const [site, actions, agentTasks, runs] = await Promise.all([
    db.site.findUnique({ where: { id: siteId }, select: { id: true, domain: true, projectId: true } }),
    db.researchAction.findMany({
      where: { siteId },
      orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
      take: 200,
      include: {
        finding: { select: { evidenceSourceIds: true } },
        _count: { select: { drafts: true, agentTasks: true, deliveries: true } },
      },
    }),
    db.agentTask.findMany({
      where: { siteId, actionId: null },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { action: { select: { id: true, title: true } } },
    }),
    db.researchRun.findMany({
      where: { siteId },
      orderBy: { createdAt: "desc" },
      take: 20,
      include: { _count: { select: { sources: true, findings: true, actions: true } } },
    }),
  ]);
  if (!site) throw new ResearchServiceError("Site not found", 404);
  const prelaunchRuns = site.projectId ? await db.seoResearchRun.findMany({ where: { projectId: site.projectId, siteId: null }, orderBy: { periodStart: "desc" }, take: 10, select: { id: true, periodStart: true, status: true } }) : [];
  return { site, actions, drafts: [], agentTasks, runs, prelaunchRuns };
}
