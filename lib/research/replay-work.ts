import { Prisma, type OpportunityStatus } from "@prisma/client";
import { decisionView, taskTarget } from "@/lib/opportunities/decision-view";

type OpportunityRow = ({
  id: string;
  status: OpportunityStatus;
  title: string;
  summary: string;
  decidedAt: Date | null;
  recommendationDecision: unknown;
} | { id: null }) & {
  ambiguousOwnership: number;
  unassignedOwnership: number;
  unavailableOpportunities: number;
};

const CHILD_BATCH = 500;

function measurement(value: unknown) {
  const fields = value as Record<string, unknown> | null;
  const output: Record<string, string | number | null> = {};
  for (const key of ["url", "query", "scope", "competitorDomain", "limitation"]) {
    const entry = fields?.[key];
    if (typeof entry === "string" || entry === null) output[key] = entry;
  }
  for (const key of ["clicks", "impressions", "position", "competitorPosition"]) {
    const entry = fields?.[key];
    if (entry === null || (typeof entry === "number" && Number.isFinite(entry))) output[key] = entry;
  }
  return output;
}

function recordedTargets(value: unknown): string[] {
  const stored = value as { target?: { url?: unknown }; targetPages?: unknown; targets?: unknown } | null;
  const urls = [
    stored?.target?.url,
    ...(Array.isArray(stored?.targets) ? stored.targets.map((target) => target?.pageUrl) : []),
    ...(Array.isArray(stored?.targetPages) ? stored.targetPages : []),
  ];
  return [...new Set(urls.filter((url): url is string => typeof url === "string" && !!url.trim()).map(url => url.trim()))];
}

/**
 * Read surviving versions, not today's state projected backwards. Ownership is
 * a separate safety check: a later conflicting link may veto a legacy row, but
 * a later link alone cannot make that row available at the cutoff.
 */
export async function replayWork(tx: Prisma.TransactionClient, projectId: string, siteId: string, cutoff: Date) {
  if (!projectId || !siteId || !(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime())) {
    throw new Error("Invalid work replay scope");
  }
  const site = await tx.site.findFirst({
    where: {
      id: siteId, projectId, retiredAt: null, createdAt: { lte: cutoff },
      project: { retiredAt: null, status: "ACTIVE", workspace: { status: "ACTIVE" } },
    },
    select: { id: true },
  });
  if (!site) throw new Error("Invalid work replay scope");

  // Probing by selecting a missing column would abort the PostgreSQL transaction.
  const [schema] = await tx.$queryRaw<{ explicit: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = to_regclass('"Opportunity"') AND attname = 'siteId' AND NOT attisdropped
    ) AS explicit
  `;
  const ownership = schema.explicit ? Prisma.sql`
    SELECT o.id, o."siteId" AS owner, false AS ambiguous FROM candidates o
  ` : Prisma.sql`
    WITH sites AS (
      SELECT id FROM "Site" WHERE "projectId" = ${projectId}
    ), sole AS (
      -- Include retired sites (and never transfer their history to a survivor).
      SELECT min(id) AS site FROM sites HAVING count(*) = 1
    ), clusters AS (
      SELECT c.id, c."projectId", c.slug FROM candidates o
      JOIN "DemandMapCluster" c ON c.id = o."clusterId"
      GROUP BY c.id
    ), memberships AS (
      SELECT c.id,
             CASE WHEN count(DISTINCT e."siteId") = 1 AND count(e."siteId") = count(*)
                  THEN min(e."siteId") END AS site,
             bool_or(e."createdAt" <= ${cutoff} AND e."observedAt" <= ${cutoff}) AS available,
             count(DISTINCT e."siteId") > 1 OR
               bool_or(e."siteId" IS NOT NULL AND s.id IS NULL) AS conflicting
      FROM clusters c JOIN "EvidenceRecord" e
        ON e."projectId" = c."projectId" AND e.dimensions->>'cluster' = c.slug
      LEFT JOIN sites s ON s.id = e."siteId"
      WHERE e.kind = 'keyword_universe_membership'
      GROUP BY c.id
    ), signals AS (
      SELECT o.id, s.site, o."projectId" AS project, true AS available, false AS conflicting
      FROM candidates o CROSS JOIN sole s
      UNION ALL
      SELECT x."opportunityId", x."siteId", x."projectId", x."createdAt" <= ${cutoff}, false
      FROM candidates o JOIN "OpportunityExecution" x ON x."opportunityId" = o.id
      UNION ALL
      SELECT o.id, r."siteId", r."projectId",
             i."createdAt" <= ${cutoff} AND r."createdAt" <= ${cutoff} AND r.cutoff <= ${cutoff}, false
      FROM candidates o JOIN "MonthlyInitiative" i ON i.id = o."initiativeId"
      JOIN "MonthlySiteReview" r ON r.id = i."reviewId"
      UNION ALL
      SELECT o.id, e."siteId", e."projectId", e."createdAt" <= ${cutoff} AND e."observedAt" <= ${cutoff}, false
      FROM candidates o JOIN "EvidenceRecord" e ON e.id = o."recommendationEvidenceId"
      UNION ALL
      SELECT o.id, e."siteId", e."projectId",
             a."createdAt" <= ${cutoff} AND e."createdAt" <= ${cutoff} AND e."observedAt" <= ${cutoff}, false
      FROM candidates o JOIN "EvidenceEdge" a ON a."toId" = o.id
      JOIN "EvidenceRecord" e ON e.id = a."fromId"
      WHERE a."fromType" = 'evidence_record' AND a."toType" = 'opportunity'
      UNION ALL
      SELECT o.id, m.site, c."projectId", coalesce(m.available, false), coalesce(m.conflicting, false)
      FROM candidates o JOIN clusters c ON c.id = o."clusterId"
      LEFT JOIN memberships m ON m.id = c.id
    ), owners AS (
      SELECT a.id, min(a.site) FILTER (WHERE a.available) AS owner,
             count(DISTINCT a.site) > 1 OR
               bool_or(a.conflicting OR a.project <> ${projectId} OR (a.site IS NOT NULL AND s.id IS NULL)) AS ambiguous
      FROM signals a LEFT JOIN sites s ON s.id = a.site GROUP BY a.id
    )
    SELECT o.id, a.owner, coalesce(a.ambiguous, false) AS ambiguous
    FROM candidates o LEFT JOIN owners a ON a.id = o.id
  `;
  const rows = await tx.$queryRaw<OpportunityRow[]>(Prisma.sql`
    WITH candidates AS (
      SELECT o.id, o."projectId", o.status, o.title, o.summary, o."decidedAt", o."updatedAt",
             o."recommendationDecision", o."clusterId", o."initiativeId", o."recommendationEvidenceId"
             ${schema.explicit ? Prisma.sql`, o."siteId"` : Prisma.empty}
      FROM "Opportunity" o WHERE o."projectId" = ${projectId} AND o."createdAt" <= ${cutoff}
        ${schema.explicit ? Prisma.sql`AND (o."siteId" = ${siteId} OR o."siteId" IS NULL)` : Prisma.empty}
    ), ownership AS (${ownership}), classified AS (
      SELECT o.id, CASE
        WHEN a.ambiguous THEN 'ambiguous'
        WHEN a.owner IS NULL THEN 'unassigned'
        WHEN a.owner <> ${siteId} THEN 'other'
        WHEN o."updatedAt" > ${cutoff} OR o."decidedAt" > ${cutoff} THEN 'unavailable'
        ELSE 'available'
      END AS disposition
      FROM candidates o JOIN ownership a ON a.id = o.id
    ), counts AS (
      SELECT count(*) FILTER (WHERE disposition = 'ambiguous')::int AS "ambiguousOwnership",
             count(*) FILTER (WHERE disposition = 'unassigned')::int AS "unassignedOwnership",
             count(*) FILTER (WHERE disposition = 'unavailable')::int AS "unavailableOpportunities"
      FROM classified
    )
    SELECT o.id, o.status, o.title, o.summary, o."decidedAt", o."recommendationDecision", counts.*
    FROM counts LEFT JOIN classified a ON a.disposition = 'available'
    LEFT JOIN candidates o ON o.id = a.id
    ORDER BY o."decidedAt" DESC NULLS LAST, o.id
  `);
  const { ambiguousOwnership, unassignedOwnership, unavailableOpportunities } = rows[0];
  const coverage = {
    ownership: schema.explicit ? "explicit" as const : "legacy" as const,
    // Ownership exclusions are project-level counts; no excluded IDs or text are returned.
    ambiguousOwnership, unassignedOwnership, unavailableOpportunities,
    unavailableTasks: 0, unavailableOutcomes: 0, included: 0,
  };

  const work = rows.flatMap((row) => {
    if (row.id === null) return [];
    const target = decisionView(row.recommendationDecision);
    return [{
      id: row.id, status: row.status, title: row.title, summary: row.summary, decidedAt: row.decidedAt,
      target: { pageUrl: target.pageUrl, newAsset: target.newPage },
      recordedTargets: recordedTargets(row.recommendationDecision),
      tasks: [] as { id: string; title: string; status: string; target: ReturnType<typeof taskTarget>; recordedTargets: string[] }[],
      outcomes: [] as { id: string; taskId: string; verdict: string; baselineObservedAt: Date; afterObservedAt: Date; createdAt: Date;
        baseline: ReturnType<typeof measurement>; after: ReturnType<typeof measurement> }[],
    }];
  });
  coverage.included = work.length;
  const byId = new Map(work.map((row) => [row.id, row]));

  for (let offset = 0; offset < work.length; offset += CHILD_BATCH) {
    const tasks = await tx.task.findMany({
      where: { opportunityId: { in: work.slice(offset, offset + CHILD_BATCH).map((row) => row.id) }, createdAt: { lte: cutoff } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true, opportunityId: true, title: true, status: true, plan: true, humanConfirmedAt: true, updatedAt: true,
        outcomeObservations: {
          where: { createdAt: { lte: cutoff }, baselineObservedAt: { lte: cutoff }, afterObservedAt: { lte: cutoff } },
          orderBy: [{ afterObservedAt: "asc" }, { id: "asc" }],
          select: { id: true, verdict: true, baselineObservedAt: true, afterObservedAt: true, createdAt: true, baselineMetrics: true, afterMetrics: true },
        },
      },
    });
    for (const task of tasks) {
      const row = byId.get(task.opportunityId)!;
      if (task.updatedAt > cutoff || (task.humanConfirmedAt && task.humanConfirmedAt > cutoff)) {
        coverage.unavailableTasks++;
      } else {
        row.tasks.push({
          id: task.id, title: task.title, status: task.status, target: taskTarget(task.plan), recordedTargets: recordedTargets(task.plan),
        });
      }
      for (const { baselineMetrics, afterMetrics, ...outcome } of task.outcomeObservations) {
        // Human verification can overwrite the original verdict in place. The
        // confirmation date, not the observation's creation date, dates that edit.
        const confirmedAt = (afterMetrics as { confirmedAt?: unknown } | null)?.confirmedAt;
        if (outcome.verdict === "verified_win" && confirmedAt !== undefined &&
            !(typeof confirmedAt === "string" && Date.parse(confirmedAt) <= cutoff.getTime())) {
          coverage.unavailableOutcomes++;
        } else {
          row.outcomes.push({ ...outcome, taskId: task.id, baseline: measurement(baselineMetrics), after: measurement(afterMetrics) });
        }
      }
    }
  }
  return { work, coverage };
}
