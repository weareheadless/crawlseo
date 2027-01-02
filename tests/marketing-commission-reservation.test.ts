import { Prisma, type PrismaClient } from "@prisma/client";
import { expect, expectTypeOf, it, vi } from "vitest";
import type { MarketingAcceptedTaskInput } from "@/lib/research/marketing-accepted-task-store";
import {
  marketingCommissionReservations, type MarketingCommissionClaim, type MarketingCommissionCommand,
  type MarketingCommissionWAHPin,
} from "@/lib/research/marketing-commission-reservation";

const readAccepted = vi.hoisted(() => vi.fn<() => Promise<MarketingAcceptedTaskInput | null>>());
vi.mock("@/lib/research/marketing-accepted-task", () => ({
  marketingAcceptedTasks: () => ({ read: readAccepted }),
}));

function fixtures() {
  const scope = { business: "business", project: "project", site: "site" };
  const decision = { decisionId: "decision", designationId: "designation", contextRevision: 3, storyRevision: 2 };
  const task = { taskId: "task", actionId: "action", actionRevision: 4 };
  const association: MarketingAcceptedTaskInput = {
    scope, ...task, workspaceId: "workspace", siteRef: "native-site", opportunityId: "opportunity",
    acceptanceId: "accepted", acceptedBy: "owner", acceptedAt: "2027-01-01T01:00:00.000Z",
    binding: {
      confirmation: {
        command: {
          ...decision, scope, actorId: "owner", revision: 2, previousRevision: 1, historyVersion: 6,
          cycle: "cycle", proposalIndex: 0, opportunity: "director-item", recommendationRevision: 2,
          objective: "Clarify offer", metric: "Qualified inquiries", unit: "count", reason: "Confirmed",
          proposal: {
            title: "Clarify offer", case: "People need to find the offer", change: "Show the offer",
            uncertainty: "Demand varies", observation: "The page omits the offer", ownerRole: "No help needed",
            measure: "Qualified inquiries", sources: ["pages:page"],
          },
        },
        authority: { ...decision, scope: { ...scope, owner: "owner" }, planRevision: 2, organizationId: "org" },
      },
      historyBinding: { contextDigest: "digest", original: { review: "review" } },
      taskSnapshot: { title: "Task", assignedTo: "executor", plan: { steps: ["Clarify offer"] }, agentPreparedById: null },
      actionSnapshot: {
        runId: null, findingId: null, source: "manual", kind: "improve_page", format: "page_update", title: "Action",
        primaryQuery: null, targetUrl: "https://example.test/offer", recommendation: "Clarify offer",
        priorityRationale: null, evidence: null, requiredCapabilities: [], acceptanceCriteria: { done: "Reviewed" },
        dependencies: [], reassessmentConditions: null, priority: 50, automationMode: "MANUAL",
        dedupeKey: "action-key", owner: "executor",
      },
    },
  };
  const command: MarketingCommissionCommand = {
    issuer: "issuer", commissionId: "commission", operationId: "operation", scope, taskId: task.taskId,
    occurrence: { occurrenceId: "run", jobId: "job", definitionRevision: 3, occurrenceKey: "occurrence",
      definition: { revision: 3, purpose: "Draft" } },
    grant: {
      grantId: "grant", retryId: "retry", expiresAt: "2027-01-02T01:00:00.000Z",
      preview: { ...task, taskTitle: "Task", taskInstructions: "Clarify offer", actionTitle: "Action",
        instructions: "Use confirmed details", acceptanceCriteria: ["Reviewed"], content: "One draft",
        destination: "Job workspace", channel: "Internal draft", cost: { minorUnits: 0, currency: "USD" } },
    },
  };
  const { acceptanceId, workspaceId, siteRef, opportunityId, binding, acceptedAt, acceptedBy } = association;
  const wah: MarketingCommissionWAHPin = {
    issuer: command.issuer, commissionId: command.commissionId, operationId: command.operationId,
    grant: command.grant, occurrence: command.occurrence,
    acceptedTask: { acceptanceId, workspaceId, siteRef, opportunityId, ...task, confirmation: binding.confirmation } };
  const nativeRow = { acceptanceId, workspaceId, siteRef, opportunityId, binding, acceptedBy, ...task,
    businessId: scope.business, projectId: scope.project, siteId: scope.site,
    decisionId: decision.decisionId, acceptedAt: new Date(acceptedAt) };
  return { command, association, wah, nativeRow,
    claim: { command, claimId: "claim", version: 1 } satisfies MarketingCommissionClaim,
    v1: { command, association, version: 1, claimId: null },
    v2: { command, association, version: 2, claimId: "claim" },
  };
}

function harness(f: ReturnType<typeof fixtures>, ...answers: unknown[]) {
  const statements: Prisma.Sql[] = [];
  const transactions: string[] = [];
  const sql = {
    async $queryRaw<T>(statement: Prisma.Sql): Promise<T> {
      statements.push(statement);
      if (!answers.length) throw new Error(`Unexpected SQL: ${statement.text}`);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return (typeof answer === "function" ? answer() : answer) as T;
    },
  };
  const db = {
    ...sql,
    async $transaction<T>(work: (tx: typeof sql) => Promise<T>, { isolationLevel }: { isolationLevel: "Serializable" }) {
      transactions.push(isolationLevel);
      return work(sql);
    },
  };
  readAccepted.mockReset().mockResolvedValue(f.association);
  const readCurrentWAH = vi.fn<(candidate: MarketingCommissionCommand) => Promise<MarketingCommissionWAHPin | null>>()
    .mockResolvedValue(f.wah);
  const readDurableWAHClaim = vi.fn<(candidate: MarketingCommissionClaim) => Promise<MarketingCommissionClaim | null>>()
    .mockResolvedValue(f.claim);
  const reservations = marketingCommissionReservations("unused", db, {
    acceptedTask: { readAcknowledgedDecision: vi.fn(), readTaskAcceptance: vi.fn() },
    readCurrentWAH, readDurableWAHClaim,
  });
  return { reservations, statements, transactions, readCurrentWAH, readDurableWAHClaim };
}

it("binds exact current native rows and the full immutable command at reserve", async () => {
  expectTypeOf<PrismaClient>().toExtend<Parameters<typeof marketingCommissionReservations>[1]>();
  const f = fixtures();
  const h = harness(f, [], [], [f.nativeRow], [f.v1], [{ unexpired: true }]);
  await expect(h.reservations.reserve(f.command)).resolves.toEqual({ kind: "recorded", receipt: f.v1 });
  expect(h.transactions).toEqual(["Serializable"]);
  expect(h.readCurrentWAH).toHaveBeenCalledTimes(2);
  expect(h.readDurableWAHClaim).not.toHaveBeenCalled();
  const [, , lock, insert, deadline] = h.statements;
  expect(lock.text).toContain('FROM "MarketingAcceptedTask" m');
  expect(lock.text).toContain("FOR SHARE OF m, t, o, a, s, p, w");
  expect(lock.text).toContain("m.binding->'actionSnapshot'");
  expect(lock.text).toContain("m.binding->'taskSnapshot'");
  expect(insert.text).toContain('INSERT INTO "MarketingCommissionReservation"');
  expect(insert.text).toContain('"jobId", "definitionRevision", "occurrenceKey"');
  expect(insert.text).toContain("WHERE clock_timestamp() <");
  expect(insert.text).toContain("ON CONFLICT DO NOTHING");
  expect(JSON.parse(String(insert.values.at(-3)))).toEqual(f.command);
  expect(JSON.parse(String(insert.values.at(-2)))).toEqual(f.association);
  expect(deadline.text).toContain("clock_timestamp()");
});

it.each(["native action snapshot", "stored association"] as const)("withholds writes after %s drift", async kind => {
  const f = fixtures();
  const changed = structuredClone(f.nativeRow);
  changed.binding.historyBinding = { contextDigest: "different" };
  const h = harness(f, [], [], kind === "native action snapshot" ? [] : [changed]);
  await expect(h.reservations.reserve(f.command)).rejects.toMatchObject({ code: "not_current" });
  expect(h.statements).toHaveLength(3);
  expect(h.statements[2].text).toContain('a."targetUrl"');
  expect(h.statements[2].text).toContain('a."recommendation"');
});

it("rechecks exact acceptance and WAH grant, scope and owner across the proof await", async () => {
  const f = fixtures();
  const h = harness(f, [f.v1]);
  h.readDurableWAHClaim.mockImplementationOnce(async () => {
    h.readCurrentWAH.mockResolvedValueOnce({
      ...f.wah, acceptedTask: { ...f.wah.acceptedTask, siteRef: "other-native-mapping" },
    });
    return f.claim;
  });
  await expect(h.reservations.acknowledge(f.claim)).rejects.toMatchObject({ code: "not_current" });
  expect(readAccepted).toHaveBeenCalledTimes(2);
  expect(h.transactions).toEqual([]);
});

it.each(["issuer", "commissionId", "operationId", "occurrence", "grant"] as const)(
  "does not conflate a competing %s with an exact replay", async field => {
    const f = fixtures();
    const other = structuredClone(f.command);
    if (field === "occurrence") other.occurrence.occurrenceId = "other-run";
    else if (field === "grant") other.grant.preview.destination = "other-destination";
    else other[field] = `other-${field}`;
    if (field === "operationId") {
      const h = harness(f, [], [], [f.nativeRow], [], [], [{ unexpired: true }]);
      h.readCurrentWAH.mockResolvedValue({ ...f.wah, operationId: other.operationId });
      await expect(h.reservations.reserve(other)).rejects.toMatchObject({ code: "conflict" });
      expect(h.statements[3].text).toContain("ON CONFLICT DO NOTHING");
    } else {
      const h = harness(f, [f.v1]);
      await expect(h.reservations.reserve(other)).rejects.toMatchObject({ code: "conflict" });
      expect(h.transactions).toEqual([]);
    }
  },
);

it.each(["issuer", "commissionId", "operationId"] as const)(
  "withholds authority when the independent frozen row has another %s", async field => {
    const f = fixtures();
    const h = harness(f, []);
    h.readCurrentWAH.mockResolvedValue({ ...f.wah, [field]: `another-${field}` });
    await expect(h.reservations.reserve(f.command)).rejects.toMatchObject({ code: "not_current" });
    expect(h.transactions).toEqual([]);
  },
);

it("replays the exact lost reserve and ACK as history, and reads the advanced durable version without WAH", async () => {
  const f = fixtures();
  const h = harness(f, [f.v2], [f.v2], [f.v2], [f.v2]);
  await expect(h.reservations.reserve(f.command)).resolves.toEqual({ kind: "history", receipt: f.v1 });
  await expect(h.reservations.acknowledge(f.claim)).resolves.toEqual({ kind: "history", receipt: f.v2 });
  await expect(h.reservations.readHistory(f.command)).resolves.toEqual({ kind: "history", receipt: f.v2 });
  await expect(h.reservations.acknowledge({ ...f.claim, claimId: "foreign" })).rejects.toMatchObject({ code: "conflict" });
  expect(h.transactions).toEqual([]);
  expect(readAccepted).not.toHaveBeenCalled();
  expect(h.readCurrentWAH).not.toHaveBeenCalled();
});

it("advances only exact v1 to v2 after trusted proof; refuses foreign proof and wrong versions", async () => {
  const f = fixtures();
  const h = harness(f, [f.v1], [f.v1], [f.v1], [f.nativeRow], [f.v2], [{ unexpired: true }]);
  h.readDurableWAHClaim.mockResolvedValueOnce({ ...f.claim, claimId: "foreign" });
  await expect(h.reservations.acknowledge({ ...f.claim, version: 2 })).rejects.toMatchObject({ code: "invalid" });
  await expect(h.reservations.acknowledge(f.claim)).rejects.toMatchObject({ code: "not_current" });
  await expect(h.reservations.acknowledge(f.claim)).resolves.toEqual({ kind: "recorded", receipt: f.v2 });
  const update = h.statements[4];
  expect(update.text).toContain('SET "version" = 2, "claimId"');
  expect(update.text).toContain('"version" = 1 AND "claimId" IS NULL');
  expect(update.text).toContain('clock_timestamp() < "expiresAt"');
});

it("an expired ACK cannot acquire authority, and v1 stays reserved as history", async () => {
  const f = fixtures();
  // Adapters read current before the write deadline; the DB clock crosses it.
  const h = harness(f, [f.v1], [f.v1], [f.nativeRow], [], [{ unexpired: false }], [f.v1]);
  await expect(h.reservations.acknowledge(f.claim)).rejects.toMatchObject({ code: "expired" });
  await expect(h.reservations.readHistory(f.command)).resolves.toEqual({ kind: "history", receipt: f.v1 });
  expect(h.statements.map(s => s.text).join("\n")).not.toMatch(/\bDELETE\b/i);
});

it("rejects a reserve that crosses expiry during its unique-index wait", async () => {
  const f = fixtures();
  const h = harness(f, [], [], [f.nativeRow], [f.v1], [{ unexpired: false }]);
  await expect(h.reservations.reserve(f.command)).rejects.toMatchObject({ code: "expired" });
  expect(h.transactions).toEqual(["Serializable"]);
});

it("a serialization race reloads durable state instead of repeating a lost insert or ACK", async () => {
  const f = fixtures();
  const error = new Prisma.PrismaClientKnownRequestError("serialization failure", {
    code: "P2010", clientVersion: "fixture", meta: { code: "40001" },
  });
  const reserve = harness(f, [], [], [f.nativeRow], error, [f.v1]);
  await expect(reserve.reservations.reserve(f.command)).resolves.toEqual({ kind: "history", receipt: f.v1 });
  const ack = harness(f, [f.v1], [f.v1], [f.nativeRow], error, [f.v2]);
  await expect(ack.reservations.acknowledge(f.claim)).resolves.toEqual({ kind: "history", receipt: f.v2 });
  expect(ack.readDurableWAHClaim).toHaveBeenCalledTimes(1);
});
