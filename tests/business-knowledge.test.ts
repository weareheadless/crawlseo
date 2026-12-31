import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv from "ajv";

type MockRow = Record<string, unknown>;
type MockWhere = { id: string; revision: number };
type RevisionSelector = { documentId_revision: { documentId: string; revision: number } };
type ReceiptSelector = {
  projectId_operation_idempotencyKey: { projectId: string; operation: string; idempotencyKey: string };
};
type AcceptanceSelector = {
  documentId_idempotencyKey: { documentId: string; idempotencyKey: string };
};

const state = vi.hoisted(() => ({
  project: { id: "project-1", workspaceId: "workspace-1", workspace: { externalOrganizationId: "helloada:owner-1" }, sites: [{ id: "site-1" }] },
  head: null as MockRow | null, actions: [{ id: "action-1", siteId: "site-1" }], dispatchActive: true,
  revisions: new Map<string, MockRow>(), receipts: new Map<string, MockRow>(), acceptances: new Map<string, MockRow>(), events: [] as MockRow[], sequence: 0,
}));
const key = (documentId: string, revision: number) => `${documentId}:${revision}`;
const currentHead = () => {
  const head = state.head;
  if (!head || typeof head.id !== "string" || typeof head.logicalId !== "string" || typeof head.revision !== "number") {
    throw new Error("expected a complete business knowledge head");
  }
  return { ...head, id: head.id, logicalId: head.logicalId, revision: head.revision };
};
const receiptKey = (projectId: string, operation: string, idempotencyKey: string) => `${projectId}:${operation}:${idempotencyKey}`;
vi.mock("@/lib/db", () => {
  const tx = {
    project: { findUnique: vi.fn(async () => ({ id: state.project.id, workspaceId: state.project.workspaceId })), findFirst: vi.fn(async () => state.project) },
    businessKnowledgeDocument: {
      findUnique: vi.fn(async () => state.head ? { ...state.head, revisions: [...state.revisions.values()] } : null),
      create: vi.fn(async ({ data }: { data: MockRow }) => (state.head = { ...data, acceptedRevision: null, updatedAt: new Date() })),
      update: vi.fn(async ({ data }: { data: MockRow }) => (state.head = { ...state.head, ...data, updatedAt: new Date() })),
      updateMany: vi.fn(async ({ where, data }: { where: MockWhere; data: MockRow }) => { if (!state.head || state.head.id !== where.id || state.head.revision !== where.revision) return { count: 0 }; state.head = { ...state.head, ...data, updatedAt: new Date() }; return { count: 1 }; }),
      findUniqueOrThrow: vi.fn(async () => state.head),
    },
    businessKnowledgeRevision: {
      findUnique: vi.fn(async ({ where }: { where: RevisionSelector }) => state.revisions.get(key(where.documentId_revision.documentId, where.documentId_revision.revision)) ?? null),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: RevisionSelector }) => state.revisions.get(key(where.documentId_revision.documentId, where.documentId_revision.revision))),
      findFirst: vi.fn(async ({ where }: { where: { revision: number } }) => {
        const head = state.head;
        const row = head && typeof head.id === "string" ? state.revisions.get(key(head.id, where.revision)) : null;
        return row && head && typeof head.logicalId === "string" ? { ...row, document: { logicalId: head.logicalId } } : null;
      }),
      create: vi.fn(async ({ data }: { data: MockRow & { documentId: string; revision: number } }) => { const row = { id: `rev-${data.revision}`, ...data, createdAt: new Date() }; state.revisions.set(key(data.documentId, data.revision), row); return row; }),
    },
    businessKnowledgeReceipt: {
      findUnique: vi.fn(async ({ where }: { where: ReceiptSelector }) => state.receipts.get(receiptKey(where.projectId_operation_idempotencyKey.projectId, where.projectId_operation_idempotencyKey.operation, where.projectId_operation_idempotencyKey.idempotencyKey)) ?? null),
      create: vi.fn(async ({ data }: { data: MockRow & { projectId: string; operation: string; idempotencyKey: string } }) => { state.receipts.set(receiptKey(data.projectId, data.operation, data.idempotencyKey), data); return data; }),
    },
    businessKnowledgeAcceptance: {
      findUnique: vi.fn(async ({ where }: { where: AcceptanceSelector }) => state.acceptances.get(`${where.documentId_idempotencyKey.documentId}:${where.documentId_idempotencyKey.idempotencyKey}`) ?? null),
      findFirst: vi.fn(async ({ where }: { where: { documentId: string; revision: number } }) => [...state.acceptances.values()].find((row) => row.documentId === where.documentId && row.revision === where.revision) ?? null),
      create: vi.fn(async ({ data }: { data: MockRow & { documentId: string; idempotencyKey: string } }) => { state.acceptances.set(`${data.documentId}:${data.idempotencyKey}`, data); return data; }),
    },
    connectorEventCounter: {
      upsert: vi.fn(async ({ update }: { update: { sequence: { increment: number } } }) => { state.sequence += update.sequence.increment; return { sequence: state.sequence }; }),
      findUniqueOrThrow: vi.fn(async () => ({ sequence: state.sequence })),
    },
    connectorEvent: { create: vi.fn(async ({ data }: { data: MockRow }) => { state.events.push(data); return data; }) },
    researchAction: { findMany: vi.fn(async () => state.actions) },
    researchRun: { findUnique: vi.fn(async () => state.dispatchActive ? { id: "run-1" } : null) },
    $queryRaw: vi.fn(async () => [{ id: "locked" }]),
  };
  return { db: { ...tx, $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)) } };
});

import { acceptBusinessKnowledge, BusinessKnowledgeError, businessKnowledgeFieldsSchema, readBusinessKnowledge, readBusinessKnowledgeCorrectionImpact, writeBusinessKnowledge } from "@/lib/projects/business-knowledge";

const principal = { credentialId: "credential-1", servicePrincipalId: "principal-1", workspaceId: "workspace-1", projectId: "project-1", scopes: ["document:read", "document:write"] };
const fact = (value: string) => ({ value, provenance: { kind: "intake", sourceId: "intake-1", originSystem: "helloada", originRecordId: "owner-1", originRevision: 1,
  actor: { type: "owner", id: "owner-1" }, status: "owner_confirmed", recordedAt: "2026-10-26T00:00:00.000Z", observedAt: "2026-10-26T00:00:00.000Z", evidenceUri: "https://helloada.test/intake/1" }, publicationUse: "internal_only" });
const writeInput = (overrides: Record<string, unknown> = {}) => ({ workspaceId: "workspace-1", projectId: "project-1", documentId: "document-1", expectedRevision: 0,
  idempotencyKey: "intake-write-0001", reason: "confirmed intake", changes: { businessName: fact("Acme") }, ...overrides });
const contractSchema = JSON.parse(readFileSync(resolve(process.cwd(), "contracts/business-knowledge-v1.schema.json"), "utf8"));
const validateDocument = new Ajv({ allErrors: true }).compile(contractSchema);
const canonicalFixtures = JSON.parse(readFileSync(resolve(process.cwd(), "examples/business-knowledge-v1-fixtures.json"), "utf8")) as { valid: Array<Record<string, unknown>> };

describe("canonical business knowledge revisions", () => {
  beforeEach(() => { state.head = null; state.revisions.clear(); state.receipts.clear(); state.acceptances.clear(); state.events.length = 0; state.sequence = 0; state.actions = [{ id: "action-1", siteId: "site-1" }]; state.dispatchActive = true; });

  it("locks and rechecks the research dispatch inside the knowledge write transaction", async () => {
    const { db } = await import("@/lib/db");
    const dispatch = { runId: "run-1", projectId: "project-1", siteId: "site-1" };
    const source = { client: db as never, siteId: "site-1", domain: "example.test", dispatch };
    const written = await writeBusinessKnowledge(writeInput(), principal, undefined, source);
    expect(written.revision).toBe(1);
    expect(db.$queryRaw).toHaveBeenCalledTimes(2); // active site and research-run row locks
  });

  it("does not persist when the research dispatch is lost before the transactional write", async () => {
    const { db } = await import("@/lib/db");
    state.dispatchActive = false;
    const dispatch = { runId: "run-1", projectId: "project-1", siteId: "site-1" };
    const source = { client: db as never, siteId: "site-1", domain: "example.test", dispatch };
    await expect(writeBusinessKnowledge(writeInput(), principal, undefined, source))
      .rejects.toThrow("RESEARCH_RUN_DISPATCH_LOST");
    expect(state.head).toBeNull();
  });

  it("creates a partial intake, preserves accepted history on correction, and reads pinned historical versions", async () => {
    const first = await writeBusinessKnowledge(writeInput(), principal);
    expect(first).toMatchObject({ revision: 1, state: "working", acceptedRevision: null, fields: { businessName: { value: "Acme" } } });
    expect(validateDocument(first)).toBe(true);
    const accepted = await acceptBusinessKnowledge({ workspaceId: "workspace-1", projectId: "project-1", documentId: "document-1", expectedRevision: 1, idempotencyKey: "accept-0001", reason: "owner accepted" }, principal, { actorId: "owner-1", externalOrganizationId: "helloada:owner-1" });
    expect(accepted).toMatchObject({ revision: 1, state: "accepted", acceptedRevision: 1 });
    expect(validateDocument(accepted)).toBe(true);
    const correction = await writeBusinessKnowledge(writeInput({ expectedRevision: 1, idempotencyKey: "correction-0001", reason: "corrected name", changes: { businessName: fact("Acme Studio") } }), principal);
    expect(correction).toMatchObject({ revision: 2, state: "working", acceptedRevision: 1 });
    expect(state.revisions.get(`${currentHead().id}:2`)).toMatchObject({ reason: "corrected name", changedFields: ["businessName"], affectedActionIds: ["action-1"], serviceCaller: "principal-1" });
    await expect(readBusinessKnowledgeCorrectionImpact("project-1", "document-1", 2)).resolves.toMatchObject({ affectedActionIds: ["action-1"], affectedActionsHaveMore: false });
    await expect(readBusinessKnowledge("project-1", "document-1", 1, "accepted")).resolves.toMatchObject({ revision: 1, state: "accepted", acceptedRevision: 1, fields: { businessName: { value: "Acme" } } });
    await expect(readBusinessKnowledge("project-1", "document-1")).resolves.toMatchObject({ revision: 2, state: "working", acceptedRevision: 1 });
    expect(state.events).toHaveLength(2);
    expect(state.events[1]).toMatchObject({ type: "business.knowledge.corrected", payload: { affectedActionIds: ["action-1"], changedFields: ["businessName"] } });
  });

  it("replays exact write retries, rejects changed key reuse, and detects stale revisions", async () => {
    const first = await writeBusinessKnowledge(writeInput(), principal);
    await expect(writeBusinessKnowledge(writeInput(), principal)).resolves.toEqual(first);
    await expect(writeBusinessKnowledge(writeInput({ changes: { businessName: fact("Other") } }), principal)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(writeBusinessKnowledge(writeInput({ idempotencyKey: "new-key-0002" }), principal)).rejects.toMatchObject({ code: "REVISION_CONFLICT", currentRevision: 1 });
  });

  it("records dashboard correction provenance, requires rationale over owner truth, preserves disputes, and replays exactly", async () => {
    await writeBusinessKnowledge(writeInput(), principal);
    const correction = { expectedRevision: 1, idempotencyKey: "dashboard-correct-01", reason: "Owner provided corrected name", changes: { businessName: fact("New") } };
    await expect(writeBusinessKnowledge(writeInput(correction), principal, { type: "workspace_admin", id: "operator-1" })).rejects.toMatchObject({ code: "VALIDATION_FAILED", message: expect.stringContaining("acknowledgement") });
    const corrected = await writeBusinessKnowledge(writeInput({ ...correction, acknowledgeOwnerOverride: true }), principal, { type: "workspace_admin", id: "operator-1" });
    expect(corrected.revision).toBe(2);
    expect(corrected.fields.businessName?.provenance).toMatchObject({ kind: "admin_input", status: "admin_confirmed", actor: { type: "workspace_admin", id: "operator-1" } });
    await expect(writeBusinessKnowledge(writeInput({ expectedRevision: 2, idempotencyKey: "dashboard-correct-02", reason: "", changes: { businessName: fact("No reason") } }), principal, { type: "workspace_admin", id: "operator-1" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(writeBusinessKnowledge(writeInput({ ...correction, acknowledgeOwnerOverride: true }), principal, { type: "workspace_admin", id: "operator-1" })).resolves.toEqual(corrected);
    expect(state.events.at(-1)?.payload).toMatchObject({ ownerOverrideAcknowledged: true });
    expect(currentHead().revision).toBe(2);
  });

  it("does not resurrect disputed facts as confirmed", async () => {
    const disputed = { ...fact("Old"), provenance: { ...fact("Old").provenance, status: "disputed" as const } };
    await writeBusinessKnowledge(writeInput({ changes: { businessName: disputed } }), principal);
    await expect(writeBusinessKnowledge(writeInput({ expectedRevision: 1, idempotencyKey: "disputed-correction-01", reason: "correction", changes: { businessName: fact("New") } }), principal, { type: "workspace_admin", id: "operator-1" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(currentHead().revision).toBe(1);
  });

  it("hides documents outside the credential project and enforces write scope", async () => {
    await expect(writeBusinessKnowledge({ ...writeInput(), projectId: "other-project", workspaceId: "other-workspace" }, principal)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(writeBusinessKnowledge(writeInput(), { ...principal, scopes: ["document:read"] })).rejects.toBeInstanceOf(BusinessKnowledgeError);
  });

  it("parses canonical fixtures, Python RFC3339 offsets, and opaque evidence URIs", () => {
    for (const fixture of canonicalFixtures.valid) {
      if (fixture.kind === "business_document") expect(businessKnowledgeFieldsSchema.parse(fixture.fields)).toEqual(fixture.fields);
      if (fixture.kind === "document_write") expect(businessKnowledgeFieldsSchema.parse(fixture.changes)).toEqual(fixture.changes);
    }
    const offsetFact = { ...fact("Offset-aware evidence"), validFrom: "2026-10-26T13:00:00+00:00", validUntil: null,
      provenance: { ...fact("Offset-aware evidence").provenance, observedAt: "2026-10-26T13:00:00+00:00", recordedAt: "2026-10-26T13:01:00+00:00", evidenceUri: "urn:source:owner-intake:42" } };
    expect(businessKnowledgeFieldsSchema.parse({ businessName: offsetFact }).businessName?.validFrom).toBe("2026-10-26T13:00:00+00:00");
  });

  it("rejects malformed selectors instead of treating them as missing revisions", async () => {
    await expect(readBusinessKnowledge("project-1", "document-1", 0 as never)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(readBusinessKnowledge("project-1", "document-1", Number.NaN)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(readBusinessKnowledge("project-1", "document-1", undefined, "other" as never)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("caps durable correction impact and signals remaining pending work", async () => {
    await writeBusinessKnowledge(writeInput(), principal);
    state.actions = Array.from({ length: 101 }, (_, index) => ({ id: `action-${index}`, siteId: "site-1" }));
    await writeBusinessKnowledge(writeInput({ expectedRevision: 1, idempotencyKey: "bounded-correction-0001", reason: "bounded correction", changes: { businessName: fact("Changed") } }), principal);
    await expect(readBusinessKnowledgeCorrectionImpact("project-1", "document-1", 2)).resolves.toMatchObject({
      affectedActionIds: expect.arrayContaining(["action-0", "action-99"]), affectedActionsHaveMore: true,
    });
    const impact = await readBusinessKnowledgeCorrectionImpact("project-1", "document-1", 2);
    expect(impact.affectedActionIds).toHaveLength(100);
  });
});
