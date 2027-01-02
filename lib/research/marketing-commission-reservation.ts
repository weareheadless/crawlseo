import { isDeepStrictEqual as equal } from "node:util";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { marketingAcceptedTasks } from "./marketing-accepted-task";
import {
  lockExactMarketingAcceptedTask, retryableMarketingTransaction,
  type MarketingAcceptedTaskInput, type MarketingAcceptedTaskStoreClient,
} from "./marketing-accepted-task-store";
import {
  marketingConfirmationAuthoritySchema, marketingConfirmationCommandSchema,
} from "./marketing-confirmation";

const id = z.string().min(1).refine(value => value.trim() === value && !value.includes("\0"));
const text = z.string().refine(value => value.trim().length > 0 && !value.includes("\0"));
const revision = z.number().int().positive().max(2147483647);
const expiry = z.iso.datetime({ precision: 3 }).refine(value => new Date(value).toISOString() === value);
const scope = z.strictObject({ business: id, project: id, site: id });
const occurrence = z.strictObject({
  occurrenceId: id, jobId: id, definitionRevision: revision, occurrenceKey: id,
  definition: z.record(id, z.json()).refine(value => Object.keys(value).length > 0),
});
const grant = z.strictObject({
  grantId: id, retryId: id, expiresAt: expiry,
  preview: z.strictObject({
    taskId: id, actionId: id, actionRevision: revision,
    taskTitle: text, taskInstructions: text, actionTitle: text, instructions: text, acceptanceCriteria: z.array(text).min(1),
    content: text,
    destination: text, channel: text,
    cost: z.strictObject({ minorUnits: z.number().int().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/) }),
  }),
});
const command = z.strictObject({
  issuer: id, commissionId: id, operationId: id, scope, taskId: id, grant, occurrence,
});
const proof = z.strictObject({ claimId: id, command, version: z.literal(1) });
const currentWAH = z.strictObject({
  issuer: id, commissionId: id, operationId: id,
  grant, occurrence,
  acceptedTask: z.strictObject({
    acceptanceId: id, workspaceId: id, siteRef: id, opportunityId: id, taskId: id, actionId: id, actionRevision: revision,
    confirmation: z.strictObject({
      command: marketingConfirmationCommandSchema,
      authority: marketingConfirmationAuthoritySchema.extend({ organizationId: id }),
    }),
  }),
});

export type MarketingCommissionCommand = z.infer<typeof command>;
export type MarketingCommissionClaim = z.infer<typeof proof>;
export type MarketingCommissionWAHPin = z.infer<typeof currentWAH>;
export type MarketingCommissionSources = {
  acceptedTask: Parameters<typeof marketingAcceptedTasks>[2];
  /** Independently resolve the exact grant under current owner authority, decision,
   * and native mapping. Read the operation, issuer, commission, and occurrence
   * from the frozen non-runnable WAH row; do not echo candidate fields.
   * Return null when unavailable, stale, revoked or ambiguous. */
  readCurrentWAH(candidate: MarketingCommissionCommand): Promise<MarketingCommissionWAHPin | null>;
  /** Independently read the durable WAH claim for this operation, not queue state
   * or caller-supplied proof. Only the exact immutable claim of v1 may match. */
  readDurableWAHClaim(candidate: MarketingCommissionClaim): Promise<MarketingCommissionClaim | null>;
};

type ReservationData = { command: MarketingCommissionCommand; association: MarketingAcceptedTaskInput };
type ReservedReceipt = ReservationData & { version: 1; claimId: null };
type AcknowledgedReceipt = ReservationData & { version: 2; claimId: string };
type Receipt = ReservedReceipt | AcknowledgedReceipt;
type Row = {
  command: MarketingCommissionCommand; association: MarketingAcceptedTaskInput; version: number; claimId: string | null;
};
type Reader = Pick<MarketingAcceptedTaskStoreClient, "$queryRaw">;

export class MarketingCommissionError extends Error {
  constructor(readonly code: "invalid" | "not_current" | "conflict" | "expired") {
    super(`Marketing commission: ${code}`);
    this.name = "MarketingCommissionError";
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new MarketingCommissionError("invalid");
  return parsed.data;
}

function receipt(row: Row): Receipt {
  const { command, association, version, claimId } = row;
  if (version === 1 && claimId === null) return { command, association, version, claimId };
  if (version === 2 && claimId) return { command, association, version, claimId };
  throw new MarketingCommissionError("conflict");
}

const table = Prisma.sql`"MarketingCommissionReservation"`;
const fields = Prisma.sql`"command", "association", "version", "claimId"`;

async function readExact(db: Reader, candidate: MarketingCommissionCommand) {
  const [row] = await db.$queryRaw<Row[]>(Prisma.sql`
    SELECT ${fields} FROM ${table} WHERE "operationId" = ${candidate.operationId}`);
  if (!row) return null;
  if (!equal(row.command, candidate)) throw new MarketingCommissionError("conflict");
  return receipt(row);
}

async function throwWriteRefusal(db: Reader, expiresAt: string): Promise<never> {
  await requireUnexpired(db, expiresAt);
  throw new MarketingCommissionError("conflict");
}

async function requireUnexpired(db: Reader, expiresAt: string) {
  const [row] = await db.$queryRaw<{ unexpired: boolean }[]>(Prisma.sql`
    SELECT clock_timestamp() < ${expiresAt}::timestamptz AS unexpired`);
  if (row?.unexpired !== true) throw new MarketingCommissionError("expired");
}

// Private disconnected proof. These are coordination receipts, never execution
// rights. Remote checks and file history are outside the PostgreSQL transaction.
export function marketingCommissionReservations(root: string, db: MarketingAcceptedTaskStoreClient,
  sources: MarketingCommissionSources) {
  const acceptedTasks = marketingAcceptedTasks(root, db, sources.acceptedTask);
  const retry = async <T>(work: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (attempt < 2 && retryableMarketingTransaction(error)) continue;
        if (error instanceof Prisma.PrismaClientKnownRequestError &&
            (error.code === "P2002" || (error.code === "P2010" && error.meta?.code === "23505")))
          throw new MarketingCommissionError("conflict");
        throw error;
      }
    }
  };

  async function revalidate(candidate: MarketingCommissionCommand, claim?: MarketingCommissionClaim) {
    const currentAcceptance = () => acceptedTasks.read(candidate.scope, candidate.taskId);
    const association = structuredClone(await currentAcceptance());
    if (!association) throw new MarketingCommissionError("not_current");
    const { acceptanceId, workspaceId, siteRef, opportunityId, taskId, actionId, actionRevision, binding } = association;
    const { preview } = candidate.grant;
    if (preview.taskId !== taskId || preview.actionId !== actionId || preview.actionRevision !== actionRevision)
      throw new MarketingCommissionError("not_current");
    const { issuer, commissionId, operationId } = candidate;
    const expected = { issuer, commissionId, operationId, grant: candidate.grant, occurrence: candidate.occurrence,
      acceptedTask: { acceptanceId, workspaceId, siteRef, opportunityId, taskId, actionId, actionRevision,
        confirmation: binding.confirmation } };
    async function checkWAH() {
      const actual = currentWAH.safeParse(await sources.readCurrentWAH(structuredClone(candidate)));
      if (!actual.success || !equal(actual.data, expected)) throw new MarketingCommissionError("not_current");
    }
    await checkWAH();
    if (claim) {
      const actual = proof.safeParse(await sources.readDurableWAHClaim(structuredClone(claim)));
      if (!actual.success || !equal(actual.data, claim)) throw new MarketingCommissionError("not_current");
    }
    if (!equal(association, await currentAcceptance())) throw new MarketingCommissionError("not_current");
    await checkWAH();
    return association;
  }

  function reserveReplay(found: Receipt) {
    // Version 1 was the immutable response to reserve, even if an ACK has since
    // advanced the durable head. Only readHistory returns today's recorded head.
    return { kind: "history" as const, receipt: {
      command: found.command, association: found.association, version: 1 as const, claimId: null,
    } };
  }

  function ackReplay(found: Receipt, claim: MarketingCommissionClaim) {
    if (found.version !== 2 || found.claimId !== claim.claimId) throw new MarketingCommissionError("conflict");
    return { kind: "history" as const, receipt: found };
  }

  return {
    async readHistory(input: unknown) {
      const found = await readExact(db, parse(command, input));
      return found && { kind: "history" as const, receipt: found };
    },

    async reserve(input: unknown) {
      const candidate = parse(command, input);
      return retry(async () => {
        const prior = await readExact(db, candidate);
        if (prior) return reserveReplay(prior);
        const association = await revalidate(candidate);
        return db.$transaction(async tx => {
          const found = await readExact(tx, candidate);
          if (found) return reserveReplay(found);
          if (!await lockExactMarketingAcceptedTask(tx, association)) throw new MarketingCommissionError("not_current");
          const { issuer, commissionId, operationId, grant, occurrence } = candidate;
          const [created] = await tx.$queryRaw<Row[]>(Prisma.sql`
            INSERT INTO ${table} ("issuer", "commissionId", "operationId", "acceptanceId",
              "grantId", "occurrenceId", "jobId", "definitionRevision", "occurrenceKey", "expiresAt", "command", "association")
            SELECT ${issuer}, ${commissionId}, ${operationId}, ${association.acceptanceId},
              ${grant.grantId}, ${occurrence.occurrenceId}, ${occurrence.jobId}, ${occurrence.definitionRevision}::integer,
              ${occurrence.occurrenceKey}, ${grant.expiresAt}::timestamptz, ${JSON.stringify(candidate)}::jsonb,
              ${JSON.stringify(association)}::jsonb WHERE clock_timestamp() < ${grant.expiresAt}::timestamptz
            ON CONFLICT DO NOTHING RETURNING ${fields}`);
          if (created) {
            // A unique-index contender can block INSERT even after its WHERE
            // passed. If the deadline elapsed while waiting, roll it all back.
            await requireUnexpired(tx, grant.expiresAt);
            const result = receipt(created);
            if (result.version !== 1) throw new MarketingCommissionError("conflict");
            return { kind: "recorded" as const, receipt: result };
          }
          const replay = await readExact(tx, candidate);
          if (replay) return reserveReplay(replay);
          return throwWriteRefusal(tx, grant.expiresAt);
        }, { isolationLevel: "Serializable" });
      });
    },

    async acknowledge(input: unknown) {
      const claim = parse(proof, input);
      const { command: candidate, claimId } = claim;
      return retry(async () => {
        const prior = await readExact(db, candidate);
        if (!prior) throw new MarketingCommissionError("not_current");
        if (prior.version === 2) return ackReplay(prior, claim);
        const association = await revalidate(candidate, claim);
        if (!equal(prior.association, association)) throw new MarketingCommissionError("not_current");
        return db.$transaction(async tx => {
          const found = await readExact(tx, candidate);
          if (!found) throw new MarketingCommissionError("not_current");
          if (found.version === 2) return ackReplay(found, claim);
          if (!equal(found.association, association) || !await lockExactMarketingAcceptedTask(tx, association))
            throw new MarketingCommissionError("not_current");
          const [acknowledged] = await tx.$queryRaw<Row[]>(Prisma.sql`
            UPDATE ${table} SET "version" = 2, "claimId" = ${claimId}
            WHERE "operationId" = ${candidate.operationId} AND "version" = 1 AND "claimId" IS NULL
              AND clock_timestamp() < "expiresAt"
            RETURNING ${fields}`);
          if (acknowledged) {
            await requireUnexpired(tx, candidate.grant.expiresAt);
            const result = receipt(acknowledged);
            if (result.version !== 2 || result.claimId !== claimId) throw new MarketingCommissionError("conflict");
            return { kind: "recorded" as const, receipt: result };
          }
          return throwWriteRefusal(tx, candidate.grant.expiresAt);
        }, { isolationLevel: "Serializable" });
      });
    },
  };
}
