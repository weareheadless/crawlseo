import { isDeepStrictEqual } from "node:util";
import { Prisma, type ResearchAction, type Task } from "@prisma/client";
import type { MarketingConfirmationRecord } from "./marketing-confirmation";

// Status and runtime preparation/delivery metadata are deliberately not content.
// Assignees, exact plan/evidence, and all action routing/instruction fields are.
const taskFields = ["title", "assignedTo", "plan", "agentPreparedById"] as const satisfies readonly (keyof Task)[];
const actionFields = [
  "runId", "findingId", "source", "kind", "format", "title", "primaryQuery", "targetUrl",
  "recommendation", "priorityRationale", "evidence", "requiredCapabilities", "acceptanceCriteria",
  "dependencies", "reassessmentConditions", "priority", "automationMode", "dedupeKey", "owner",
] as const satisfies readonly (keyof ResearchAction)[];

export type MarketingAcceptedTaskScope = { business: string; project: string; site: string };
export type MarketingAcceptedTaskInput = {
  scope: MarketingAcceptedTaskScope;
  /** Native registry identities, not the WAH organization or owner identities. */
  workspaceId: string;
  siteRef: string;
  acceptanceId: string;
  acceptedBy: string;
  /** Canonical UTC ISO timestamp, including milliseconds. */
  acceptedAt: string;
  /** Explicit, independently proven mapping; never default to command.opportunity. */
  opportunityId: string;
  taskId: string;
  actionId: string;
  actionRevision: number;
  binding: {
    confirmation: MarketingConfirmationRecord & { authority: { organizationId: string } };
    /** Exact immutable provenance established by the original history/review validation. */
    historyBinding: Prisma.InputJsonObject;
    taskSnapshot: Pick<Task, (typeof taskFields)[number]>;
    actionSnapshot: Pick<ResearchAction, (typeof actionFields)[number]>;
  };
};

export class MarketingAcceptedTaskError extends Error {
  constructor(readonly code: "invalid" | "not_current" | "conflict") {
    super(`Marketing accepted task: ${code}`);
    this.name = "MarketingAcceptedTaskError";
  }
}

type SqlClient = { $queryRaw<T>(statement: Prisma.Sql): Promise<T> };
export type MarketingAcceptedTaskStoreClient = SqlClient & {
  $transaction<T>(work: (tx: SqlClient) => Promise<T>, options: { isolationLevel: "Serializable" }): Promise<T>;
};
type Row = Omit<MarketingAcceptedTaskInput, "scope" | "acceptedAt"> & {
  businessId: string; projectId: string; siteId: string; decisionId: string; acceptedAt: Date;
};

const id = (value: string) => typeof value === "string" && value.length > 0 && value === value.trim();
const platformId = (value: string) => id(value) && !/[:\s]/.test(value);

function valid(input: MarketingAcceptedTaskInput) {
  const { scope, binding } = input;
  const { command, authority } = binding?.confirmation ?? {};
  if (!scope || !command || !authority?.scope) return false;
  const { historyBinding } = binding;
  const acceptedAt = new Date(input.acceptedAt);
  const { business, project, site, owner } = authority.scope;
  return platformId(scope.business) && platformId(input.siteRef) &&
    [scope.project, scope.site, input.workspaceId, input.acceptanceId, input.acceptedBy, input.opportunityId,
      input.taskId, input.actionId, command.decisionId, command.opportunity, owner, authority.organizationId,
      authority.designationId].every(id) &&
    Number.isInteger(input.actionRevision) && input.actionRevision > 0 && input.actionRevision <= 2147483647 &&
    Number.isFinite(acceptedAt.getTime()) && acceptedAt.toISOString() === input.acceptedAt &&
    isDeepStrictEqual(scope, command.scope) && isDeepStrictEqual(scope, { business, project, site }) &&
    command.decisionId === authority.decisionId && command.actorId === owner &&
    command.designationId === authority.designationId && command.revision === authority.planRevision &&
    command.storyRevision === authority.storyRevision && command.contextRevision === authority.contextRevision &&
    historyBinding !== null && typeof historyBinding === "object" &&
    !Array.isArray(historyBinding) && Object.keys(historyBinding).length > 0;
}

function inputFromRow({ businessId, projectId, siteId, decisionId, acceptedAt, ...fields }: Row) {
  if (decisionId !== fields.binding?.confirmation?.command?.decisionId) return null;
  const input = { ...fields, scope: { business: businessId, project: projectId, site: siteId },
    acceptedAt: acceptedAt.toISOString() };
  return valid(input) ? input : null;
}

function snapshot(table: "a" | "t", fields: readonly string[]) {
  // Identifiers come only from the above schema field constants, never input.
  return Prisma.sql`jsonb_build_object(${Prisma.join(fields.flatMap(field =>
    [Prisma.sql`${field}::text`, Prisma.raw(`${table}."${field}"`)]))})`;
}

// `m` is either the proposed association or the one we have persisted. Both
// paths use exactly the same checks. A null/missing native link never matches.
// There is no pre-existing Task/Opportunity -> ResearchAction FK; neither the
// dedupe key nor legacy evidence can prove it. The caller must have established
// the association explicitly and independently before invoking the writer.
const current = Prisma.sql`
  JOIN "Task" t ON t.id = m."taskId" AND t."opportunityId" = m."opportunityId"
  JOIN "Opportunity" o ON o.id = t."opportunityId" AND o."projectId" = m."projectId"
  JOIN "ResearchAction" a ON a.id = m."actionId" AND a."revision" = m."actionRevision"
    AND a."siteId" = m."siteId" AND a."projectId" = m."projectId"
  JOIN "Site" s ON s.id = a."siteId" AND s."projectId" = m."projectId" AND s."siteRef" = m."siteRef"
  JOIN "Project" p ON p.id = s."projectId" AND p."workspaceId" = m."workspaceId"
    AND p."externalProjectId" = 'platform:' || m."businessId"
  JOIN "Workspace" w ON w.id = p."workspaceId"
  WHERE w.status = 'ACTIVE' AND p.status = 'ACTIVE' AND p."retiredAt" IS NULL AND s."retiredAt" IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "Project" other
      WHERE other."externalProjectId" = p."externalProjectId" AND other.id <> p.id
        AND other."retiredAt" IS NULL
    )
    AND o.status IN ('detected', 'accepted', 'in_progress')
    AND t.status IN ('todo', 'in_progress', 'awaiting_human')
    AND a.status IN ('PROPOSED', 'APPROVED', 'DRAFTING', 'DRAFT_READY', 'DELIVERY_APPROVED', 'DELIVERING')
    AND ${snapshot("t", taskFields)} = m.binding->'taskSnapshot'
    AND ${snapshot("a", actionFields)} = m.binding->'actionSnapshot'`;

const columns = Prisma.sql`"acceptanceId", "decisionId", "businessId", "workspaceId", "projectId", "siteId",
  "siteRef", "opportunityId", "taskId", "actionId", "actionRevision", "acceptedBy", "acceptedAt", "binding"`;

export function retryableMarketingTransaction(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2034" ||
      (error.code === "P2010" && ["40001", "40P01"].includes(String(error.meta?.code))));
}

/** Recheck the exact persisted association and the same native joins/content as
 * the #340 read. Use only within the caller's serializable write transaction. */
export async function lockExactMarketingAcceptedTask(tx: SqlClient, expected: MarketingAcceptedTaskInput) {
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
    SELECT m.* FROM "MarketingAcceptedTask" m ${current}
      AND m."acceptanceId" = ${expected.acceptanceId} FOR SHARE OF m, t, o, a, s, p, w`);
  return rows.length === 1 && isDeepStrictEqual(inputFromRow(rows[0]), expected);
}

/** Private persistence only. This does not validate WAH, review, or history
 * authority, and a successful read never authorizes downstream execution. */
export function marketingAcceptedTaskStore(db: MarketingAcceptedTaskStoreClient) {
  return {
    async record(trusted: MarketingAcceptedTaskInput): Promise<{ state: "recorded" | "replay" }> {
      // Freeze the caller's exact input before yielding to any database work.
      const input = structuredClone(trusted);
      if (!valid(input)) throw new MarketingAcceptedTaskError("invalid");
      const { scope, acceptedAt, binding } = input;
      const candidate = Prisma.sql`WITH candidate (${columns}) AS (VALUES (
        ${input.acceptanceId}, ${binding.confirmation.command.decisionId}, ${scope.business}, ${input.workspaceId},
        ${scope.project}, ${scope.site}, ${input.siteRef}, ${input.opportunityId}, ${input.taskId}, ${input.actionId},
        ${input.actionRevision}::integer, ${input.acceptedBy}, ${acceptedAt}::timestamp(3), ${JSON.stringify(binding)}::jsonb
      ))`;
      for (let attempt = 0; ; attempt++) {
        try {
          return await db.$transaction(async tx => {
            // Keep every checked native row stable until commit, including status
            // and same-revision content changes. Never lock or write the producers
            // by invoking their services.
            const matches = await tx.$queryRaw<{ valid: number }[]>(Prisma.sql`
              ${candidate} SELECT 1 AS valid FROM candidate m ${current} FOR SHARE OF t, o, a, s, p, w`);
            if (matches.length !== 1) throw new MarketingAcceptedTaskError("not_current");
            const created = await tx.$queryRaw<{ acceptanceId: string }[]>(Prisma.sql`
              ${candidate}
              INSERT INTO "MarketingAcceptedTask" (${columns}) SELECT * FROM candidate
              ON CONFLICT DO NOTHING RETURNING "acceptanceId"`);
            if (created.length === 1) return { state: "recorded" };
            const exact = await tx.$queryRaw<{ exact: number }[]>(Prisma.sql`
              ${candidate}
              SELECT 1 AS exact FROM "MarketingAcceptedTask" existing CROSS JOIN candidate m
              WHERE existing."acceptanceId" = m."acceptanceId" AND
                to_jsonb(existing) = to_jsonb(m)`);
            if (exact.length !== 1) throw new MarketingAcceptedTaskError("conflict");
            return { state: "replay" };
          }, { isolationLevel: "Serializable" });
        } catch (error) {
          // A unique-index contender can invalidate a serializable snapshot.
          // Rerun the entire guarded operation, not just the INSERT.
          if (attempt >= 2 || !retryableMarketingTransaction(error)) throw error;
        }
      }
    },

    async read(scope: Readonly<MarketingAcceptedTaskScope>, taskId: string): Promise<MarketingAcceptedTaskInput | null> {
      if (!platformId(scope.business) || ![scope.project, scope.site, taskId].every(id)) return null;
      const rows = await db.$queryRaw<Row[]>(Prisma.sql`
        SELECT m.* FROM "MarketingAcceptedTask" m ${current}
          AND m."businessId" = ${scope.business} AND m."projectId" = ${scope.project}
          AND m."siteId" = ${scope.site} AND m."taskId" = ${taskId}`);
      return rows.length === 1 ? inputFromRow(rows[0]) : null;
    },
  };
}
