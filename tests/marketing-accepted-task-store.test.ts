import { Prisma, type PrismaClient } from "@prisma/client";
import { expect, expectTypeOf, it, vi } from "vitest";
import { marketingAcceptedTaskStore, type MarketingAcceptedTaskInput } from "@/lib/research/marketing-accepted-task-store";

function fixture(): MarketingAcceptedTaskInput {
  const scope = { business: "customer", project: "project", site: "site" };
  const revisions = { contextRevision: 3, storyRevision: 1 };
  const identities = { decisionId: "wah-decision", designationId: "designation" };
  return {
    scope, workspaceId: "workspace", siteRef: "native-site",
    acceptanceId: "acceptance", acceptedAt: "2026-12-30T11:01:02.003Z", acceptedBy: "owner",
    opportunityId: "relational-opportunity", taskId: "task", actionId: "action", actionRevision: 2,
    binding: {
      confirmation: {
        command: {
          scope, ...revisions, ...identities, actorId: "owner", revision: 2, previousRevision: 1,
          historyVersion: 6, cycle: "cycle", proposalIndex: 0, opportunity: "director-item",
          recommendationRevision: 4, objective: "More inquiries", metric: "Qualified inquiries",
          unit: "count", reason: "Approved", proposal: {
            title: "Show the offer", case: "People need to find the offer", change: "Show the offer",
            uncertainty: "Demand varies", observation: "The page omits the offer", ownerRole: "No help needed",
            measure: "Qualified inquiries", sources: ["pages:page"],
          },
        },
        authority: { scope: { ...scope, owner: "owner" }, ...revisions, ...identities,
          planRevision: 2, organizationId: "wah-org" },
      },
      historyBinding: { version: 7, original: { review: "owner-review" } },
      taskSnapshot: { title: "Update the offer", assignedTo: "executor", plan: { steps: ["Update hero"] },
        agentPreparedById: null },
      actionSnapshot: {
        runId: null, findingId: null, source: "manual", kind: "improve_page", format: "page_update",
        title: "Update the hero", primaryQuery: null, targetUrl: "https://example.test/offer",
        recommendation: "Update the offer; don't guess", priorityRationale: null, evidence: null,
        requiredCapabilities: ["cms"], acceptanceCriteria: { done: "Reviewed hero" }, dependencies: [],
        reassessmentConditions: null, priority: 50, automationMode: "MANUAL", dedupeKey: "action-key", owner: "executor",
      },
    },
  };
}

function harness(...answers: unknown[]) {
  const queries: Prisma.Sql[] = [];
  const events: string[] = [];
  const sql = {
    async $queryRaw<T>(statement: Prisma.Sql): Promise<T> {
      queries.push(statement);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return await (typeof answer === "function" ? answer() : answer) as T;
    },
  };
  const db = {
    ...sql,
    async $transaction<T>(work: (tx: typeof sql) => Promise<T>, { isolationLevel }: { isolationLevel: "Serializable" }) {
      events.push(isolationLevel);
      return work(sql);
    },
  };
  return { store: marketingAcceptedTaskStore(db), queries, events };
}

function row(input: MarketingAcceptedTaskInput) {
  const { scope, acceptedAt, ...rest } = input;
  return {
    ...rest, acceptedAt: new Date(acceptedAt), businessId: scope.business, projectId: scope.project, siteId: scope.site,
    decisionId: input.binding.confirmation.command.decisionId,
  };
}

it("checks current joins and complete content under lock before a parameterized create-only insert", async () => {
  expectTypeOf<PrismaClient>().toExtend<Parameters<typeof marketingAcceptedTaskStore>[0]>();
  const input = fixture();
  const { store, queries, events } = harness([{ valid: 1 }], [{ acceptanceId: input.acceptanceId }]);
  await expect(store.record(input)).resolves.toEqual({ state: "recorded" });
  expect(events).toEqual(["Serializable"]);
  const [check, insert] = queries;
  for (const condition of [
    't."opportunityId" = m."opportunityId"', 'o."projectId" = m."projectId"',
    'a."revision" = m."actionRevision"', 'a."siteId" = m."siteId"', 'a."projectId" = m."projectId"',
    's."siteRef" = m."siteRef"', 'p."workspaceId" = m."workspaceId"', 'p."retiredAt" IS NULL',
    'w.status = \'ACTIVE\'', 'NOT EXISTS', "IN ('todo', 'in_progress', 'awaiting_human')",
    "m.binding->'taskSnapshot'", "m.binding->'actionSnapshot'", 't."assignedTo"', 't."plan"',
    'a."owner"', 'a."targetUrl"', 'a."recommendation"', 'a."acceptanceCriteria"', 'a."evidence"',
    "FOR SHARE OF t, o, a, s, p, w",
  ]) expect(check.text).toContain(condition);
  expect(insert.text).toContain('INSERT INTO "MarketingAcceptedTask"');
  expect(insert.text).toContain("ON CONFLICT DO NOTHING");
  expect(insert.text).not.toContain("DO UPDATE");
  expect(insert.text).not.toContain(input.binding.actionSnapshot.recommendation);
  expect(insert.values).toContain(input.opportunityId);
  expect(insert.values).toContain(input.acceptedBy);
  expect(insert.values).toContain(JSON.stringify(input.binding));
});

it.each([
  ["reassignment or stale action revision", (input: MarketingAcceptedTaskInput) => { input.actionRevision++; }],
  ["unrelated relational opportunity named like the director item", (input: MarketingAcceptedTaskInput) => {
    input.opportunityId = input.binding.confirmation.command.opportunity;
  }],
  ["same-revision destination substitution", (input: MarketingAcceptedTaskInput) => {
    input.binding.actionSnapshot.targetUrl = "https://example.test/other";
  }],
  ["same-revision criteria substitution", (input: MarketingAcceptedTaskInput) => {
    input.binding.actionSnapshot.acceptanceCriteria = ["Other criteria"];
  }],
])("does not write on a missing current match: %s", async (_label, change) => {
  const input = fixture();
  change(input);
  const { store, queries } = harness([]);
  await expect(store.record(input)).rejects.toMatchObject({ code: "not_current" });
  expect(queries).toHaveLength(1);
  expect(queries[0].values).toContain(JSON.stringify(input.binding));
  expect(queries[0].values).toContain(input.opportunityId);
});

it("replays only a full match and withholds altered provenance or association conflicts", async () => {
  const input = fixture();
  const replay = harness([{ valid: 1 }], [], [{ exact: 1 }]);
  await expect(replay.store.record(input)).resolves.toEqual({ state: "replay" });
  expect(replay.queries[2].text).toContain('existing."acceptanceId" = m."acceptanceId"');
  expect(replay.queries[2].text).toContain("to_jsonb(existing) = to_jsonb(m)");
  const conflict = harness([{ valid: 1 }], [], []);
  input.binding.historyBinding = { version: 7, original: { review: "substituted-review" } };
  await expect(conflict.store.record(input)).rejects.toMatchObject({ code: "conflict" });
  expect(conflict.queries[2].values).toContain(JSON.stringify(input.binding));
});

it("restarts validation after a serializable conflict without rereading the mutable caller input", async () => {
  const input = fixture();
  const original = JSON.stringify(input.binding);
  const mutate = vi.fn(() => {
    input.binding.actionSnapshot.targetUrl = "https://example.test/changed-during-await";
    return [{ valid: 1 }];
  });
  const { store, queries, events } = harness(mutate, new Prisma.PrismaClientKnownRequestError("serialization failure", {
    code: "P2010", clientVersion: "fixture", meta: { code: "40001" },
  }), [{ valid: 1 }], [], [{ exact: 1 }]);
  await expect(store.record(input)).resolves.toEqual({ state: "replay" });
  expect(mutate).toHaveBeenCalledOnce();
  expect(events).toEqual(["Serializable", "Serializable"]);
  for (const query of queries) expect(query.values).toContain(original);
  expect(queries[2].text).toContain("FOR SHARE");
});

it("reads only one current association by all native scope keys and task id", async () => {
  const input = fixture();
  const current = harness([row(input)], [], [row(input), row(input)]);
  await expect(current.store.read(input.scope, input.taskId)).resolves.toEqual(input);
  expect(current.queries[0].text).toContain('SELECT m.* FROM "MarketingAcceptedTask" m');
  expect(current.queries[0].text).toContain('m."siteId" =');
  expect(current.queries[0].values.slice(-4)).toEqual(["customer", "project", "site", "task"]);
  const record = harness([{ valid: 1 }], [{ acceptanceId: input.acceptanceId }]);
  await record.store.record(input);
  const guardedSql = record.queries[0].strings.join("?").split("FROM candidate m ")[1].split(" FOR SHARE")[0];
  expect(current.queries[0].strings.join("?")).toContain(guardedSql);
  await expect(current.store.read({ ...input.scope, site: "wrong-site" }, input.taskId)).resolves.toBeNull();
  await expect(current.store.read(input.scope, input.taskId)).resolves.toBeNull();
});

it("rejects unbound or inconsistent input before querying even if legacy status/evidence might look accepted", async () => {
  const input = fixture();
  const { store, queries } = harness();
  await expect(store.record({ ...input, opportunityId: "" })).rejects.toMatchObject({ code: "invalid" });
  await expect(store.record({ ...input, actionRevision: 0 })).rejects.toMatchObject({ code: "invalid" });
  await expect(store.record({ ...input, scope: { ...input.scope, business: "different" } }))
    .rejects.toMatchObject({ code: "invalid" });
  expect(queries).toHaveLength(0);
});
