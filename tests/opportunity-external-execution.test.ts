import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ExecutionError,
  readExecutionConfig,
  reportOpportunityWork,
} from "@/lib/opportunities/external-execution";

/**
 * An external executor may deliver work, and the claim is recorded rather than asserted.
 *
 * The decision this implements: an MCP client can move an opportunity to `delivered` on its
 * own, attributed as an external agent. What that must not become is an unattributed
 * "done" — the funnel plan's human-confirmation invariant exists so a person can always
 * answer "who did this and how do I check it", and widening execution must preserve the
 * answer rather than remove the question.
 */

type Row = { id: string; status: string; title: string };

function fakeDb(row: Row | null) {
  const created: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  return {
    created,
    updates,
    db: {
      $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
      opportunity: {
        findFirst: async () => row,
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          return row;
        },
      },
      opportunityExecution: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          created.push(data);
          return { id: "exec-1" };
        },
      },
    } as never,
  };
}

const base = {
  siteId: "site-1",
  opportunityId: "op-1",
  executorId: "mcp:claude-code",
  workKind: "code_change" as const,
  note: "Rewrote the page around the query and pushed it.",
  commitSha: "abc1234",
};

describe("a delivery is accepted when it can be checked", () => {
  it("records the delivery and moves the opportunity in one call", async () => {
    const { db, created, updates } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    const result = await reportOpportunityWork(db, "project-1", base);

    expect(result.status).toBe("delivered");
    expect(created).toHaveLength(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({ status: "delivered" });
  });

  it("attributes the work as an external agent, never as a human confirmation", async () => {
    // The invariant being protected: widening who may execute must not erase who did. A
    // delivery written into `humanConfirmedBy` would make "a person confirmed this"
    // indistinguishable from "an agent reported this".
    const { db, created } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    await reportOpportunityWork(db, "project-1", base);
    expect(created[0].executorKind).toBe("external_agent");
    expect(created[0].executorId).toBe("mcp:claude-code");
    expect(Object.keys(created[0])).not.toContain("humanConfirmedBy");
  });

  it("keeps the reason, because it is the next reader's first question", async () => {
    const { db, created } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    await reportOpportunityWork(db, "project-1", base);
    expect(created[0].note).toBe(base.note);
    expect(created[0].resultingStatus).toBe("delivered");
  });

  it("accepts a delivery that cites a PR or a live URL instead of a commit", async () => {
    for (const locator of [
      { pullRequestUrl: "https://github.com/o/r/pull/7" },
      { deployedUrl: "https://example.test/page" },
    ]) {
      const { db } = fakeDb({ id: "op-1", status: "in_progress", title: "t" });
      const result = await reportOpportunityWork(db, "project-1", { ...base, commitSha: null, ...locator });
      expect(result.status).toBe("delivered");
    }
  });

  it("allows progress without claiming completion", async () => {
    const { db, updates } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    const result = await reportOpportunityWork(db, "project-1", { ...base, status: "in_progress" });
    expect(result.status).toBe("in_progress");
    expect(updates[0]).toEqual({ status: "in_progress" });
  });
});

describe("a delivery is refused when it cannot be checked or attributed", () => {
  it("refuses a delivery with no locator at all", async () => {
    // Not because it is dishonest, but because nobody could verify it. A board of
    // unverifiable "done" rows is worse than a board of open work.
    const { db, created } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    await expect(
      reportOpportunityWork(db, "project-1", { ...base, commitSha: null })
    ).rejects.toThrow(/point at its evidence/);
    expect(created).toHaveLength(0);
  });

  it("allows a locator-free delivery only when the work is explicitly external", async () => {
    // A Wix editor change or a DNS record has no commit. The note is then the record, and it
    // is still required.
    const { db } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    const result = await reportOpportunityWork(db, "project-1", {
      ...base,
      commitSha: null,
      workKind: "external",
      note: "Placed the element in the Wix editor and recorded the component id.",
    });
    expect(result.status).toBe("delivered");
  });

  it("refuses an unattributed delivery", async () => {
    const { db } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    await expect(
      reportOpportunityWork(db, "project-1", { ...base, executorId: "   " })
    ).rejects.toThrow(/executorId is required/);
  });

  it("refuses an empty note", async () => {
    const { db } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    await expect(
      reportOpportunityWork(db, "project-1", { ...base, note: "" })
    ).rejects.toThrow(/note is required/);
  });

  it("refuses prose where a commit belongs", async () => {
    const { db } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    await expect(
      reportOpportunityWork(db, "project-1", { ...base, commitSha: "pushed it yesterday" })
    ).rejects.toThrow(/hex commit id/);
  });

  it("refuses a locator that is not openable", async () => {
    const { db } = fakeDb({ id: "op-1", status: "accepted", title: "t" });
    await expect(
      reportOpportunityWork(db, "project-1", { ...base, commitSha: null, deployedUrl: "not-a-url" })
    ).rejects.toThrow(/deployedUrl is not a URL/);
  });

  it("refuses work reported against a row nobody accepted", async () => {
    // `detected` means no one has decided this is worth doing. Delivering it silently would
    // skip the human decision the funnel exists to keep.
    const { db } = fakeDb({ id: "op-1", status: "detected", title: "t" });
    await expect(reportOpportunityWork(db, "project-1", base)).rejects.toThrow(/accept it before reporting/);
  });

  it("refuses to un-deliver work that is already delivered", async () => {
    // Progress on delivered work is a new opportunity or a task step, not a status walk
    // backwards that silently makes finished work look open again.
    const { db } = fakeDb({ id: "op-1", status: "delivered", title: "t" });
    await expect(
      reportOpportunityWork(db, "project-1", { ...base, status: "in_progress" })
    ).rejects.toThrow(/already delivered/);
  });

  it("allows a follow-up delivery against a delivered row", async () => {
    // A fix pushed after review is real and worth recording; only the backwards move is
    // refused.
    const { db, created } = fakeDb({ id: "op-1", status: "delivered", title: "t" });
    const result = await reportOpportunityWork(db, "project-1", {
      ...base,
      note: "Follow-up: fixed the canonical tag the first pass missed.",
    });
    expect(result.status).toBe("delivered");
    expect(created[0].note).toMatch(/Follow-up/);
  });

  it("refuses an opportunity outside the project", async () => {
    const { db } = fakeDb(null);
    await expect(reportOpportunityWork(db, "project-1", base)).rejects.toBeInstanceOf(ExecutionError);
  });
});

describe("a monthly initiative is reported as one decision and one execution per attached card", () => {
  function initiativeDb(input: {
    decision?: string;
    cards?: Array<Record<string, unknown>>;
    existingTask?: { id: string; status: string } | null;
  } = {}) {
    const initiativeUpdates: Array<Record<string, unknown>> = [];
    const cardUpdates: Array<Record<string, unknown>> = [];
    const executions: Array<Record<string, unknown>> = [];
    const taskCreates: Array<Record<string, unknown>> = [];
    const taskUpdates: Array<Record<string, unknown>> = [];
    const baselines: Array<Record<string, unknown>> = [];
    const cards = input.cards ?? [
      { id: "card-1", status: "detected", title: "Card one", summary: "s", dedupKey: "O3:https://example.test/a:GAP", scoreInputs: {}, recommendationDecision: {} },
      { id: "card-2", status: "accepted", title: "Card two", summary: "s", dedupKey: "O3:https://example.test/b:GAP", scoreInputs: {}, recommendationDecision: {} },
      { id: "card-parked", status: "parked", title: "Parked card", summary: "s", dedupKey: "O3:https://example.test/c:GAP", scoreInputs: {}, recommendationDecision: {} },
    ];
    return {
      initiativeUpdates,
      cardUpdates,
      executions,
      taskCreates,
      taskUpdates,
      baselines,
      db: {
        $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
        opportunity: {
          findFirst: async () => null,
          update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            cardUpdates.push({ id: where.id, ...data });
            return { id: where.id };
          },
        },
        monthlyInitiative: {
          findFirst: async () => ({
            id: "init-1",
            key: "recover-pages",
            decision: input.decision ?? "pending",
            opportunities: cards,
          }),
          update: async ({ data }: { data: Record<string, unknown> }) => {
            initiativeUpdates.push(data);
            return { id: "init-1" };
          },
        },
        opportunityExecution: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            const id = typeof data.id === "string" && data.id ? data.id : `exec-${executions.length + 1}`;
            executions.push({ ...data, id });
            return { id };
          },
          findUnique: async ({ where }: { where: { id: string } }) =>
            executions.find((execution) => execution.id === where.id) ?? null,
        },
        task: {
          findFirst: async () => input.existingTask ?? null,
          create: async ({ data }: { data: Record<string, unknown> }) => {
            taskCreates.push(data);
            return { id: `task-${taskCreates.length}` };
          },
          update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            taskUpdates.push({ id: where.id, ...data });
            return { id: where.id };
          },
        },
        baseline: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            baselines.push(data);
            return { id: `baseline-${baselines.length}` };
          },
        },
        evidenceRecord: { findMany: async () => [] },
        site: { findFirst: async () => ({ domain: "example.test" }) },
      } as never,
    };
  }

  it("marks the initiative accepted as the owner's Implement-it and moves every attached card", async () => {
    const store = initiativeDb();
    const result = await reportOpportunityWork(store.db, "project-1", {
      ...base,
      opportunityId: "init-1",
    });
    expect(result).toMatchObject({
      opportunityId: "init-1",
      initiativeId: "init-1",
      status: "delivered",
      cardsReported: 2,
      executionIds: ["exec-1", "exec-2"],
    });
    expect(store.initiativeUpdates).toHaveLength(1);
    expect(store.initiativeUpdates[0]).toMatchObject({
      decision: "accepted",
      decidedBy: "mcp:claude-code",
      decisionReason: null,
    });
    expect(store.initiativeUpdates[0]?.decidedAt).toBeInstanceOf(Date);
    // The parked card is not revived; the other two move and each has its own record.
    expect(store.cardUpdates).toEqual([
      { id: "card-1", status: "delivered" },
      { id: "card-2", status: "delivered" },
    ]);
    expect(store.executions).toHaveLength(2);
    expect(store.executions[0]).toMatchObject({
      opportunityId: "card-1",
      executorKind: "external_agent",
      executorId: "mcp:claude-code",
      commitSha: "abc1234",
      resultingStatus: "delivered",
    });
    expect(String(store.executions[0]?.note)).toContain("delivered as part of initiative recover-pages");
    expect(String(store.executions[0]?.note)).toContain(base.note);
    expect(store.executions[1]).toMatchObject({ opportunityId: "card-2", resultingStatus: "delivered" });
  });

  it("records in_progress on an initiative the same way", async () => {
    const store = initiativeDb();
    const result = await reportOpportunityWork(store.db, "project-1", {
      ...base,
      opportunityId: "init-1",
      status: "in_progress",
    });
    expect(result.status).toBe("in_progress");
    expect(store.initiativeUpdates[0]).toMatchObject({ decision: "accepted", decidedBy: "mcp:claude-code" });
    expect(store.cardUpdates.map((update) => update.status)).toEqual(["in_progress", "in_progress"]);
    expect(store.executions.map((execution) => execution.resultingStatus)).toEqual(["in_progress", "in_progress"]);
    expect(String(store.executions[0]?.note)).toContain("in progress as part of initiative recover-pages");
  });

  it("keeps delivered tasks/baselines in step so delivered cards are measurable", async () => {
    const store = initiativeDb();
    await reportOpportunityWork(store.db, "project-1", { ...base, opportunityId: "init-1" });
    expect(store.taskCreates.map((task) => [task.opportunityId, task.status, task.assignedTo])).toEqual([
      ["card-1", "delivered", "mcp:claude-code"],
      ["card-2", "delivered", "mcp:claude-code"],
    ]);
    expect(store.baselines).toHaveLength(2);
    expect(store.baselines[0]?.taskId).toBe("task-1");
  });

  it("updates an existing task instead of creating a second one", async () => {
    const store = initiativeDb({ existingTask: { id: "task-existing", status: "in_progress" } });
    await reportOpportunityWork(store.db, "project-1", { ...base, opportunityId: "init-1" });
    expect(store.taskCreates).toHaveLength(0);
    expect(store.taskUpdates).toEqual(expect.arrayContaining([{ id: "task-existing", status: "delivered" }]));
    expect(store.baselines).toHaveLength(0);
  });

  it("refuses a parked or rejected initiative, a delivered card moving backwards, and missing locators", async () => {
    const parked = initiativeDb({ decision: "parked" });
    await expect(
      reportOpportunityWork(parked.db, "project-1", { ...base, opportunityId: "init-1" })
    ).rejects.toThrow(/initiative is parked/);
    expect(parked.executions).toHaveLength(0);
    expect(parked.initiativeUpdates).toHaveLength(0);

    const deliveredCard = initiativeDb({
      cards: [{ id: "card-1", status: "delivered", title: "Card one", dedupKey: "O3:x", scoreInputs: {}, recommendationDecision: {} }],
    });
    await expect(
      reportOpportunityWork(deliveredCard.db, "project-1", { ...base, opportunityId: "init-1", status: "in_progress" })
    ).rejects.toThrow(/already delivered/);
    expect(deliveredCard.executions).toHaveLength(0);

    const missingLocator = initiativeDb();
    await expect(
      reportOpportunityWork(missingLocator.db, "project-1", { ...base, opportunityId: "init-1", commitSha: null })
    ).rejects.toThrow(/point at its evidence/);
    expect(missingLocator.initiativeUpdates).toHaveLength(0);
  });
});

describe("a retried platform report does not create a second execution", () => {
  function singleDb(row: { id: string; status: string; title: string; summary?: string; dedupKey?: string; scoreInputs?: unknown; recommendationDecision?: unknown }) {
    const executions = new Map<string, Record<string, unknown>>();
    const created: Record<string, unknown>[] = [];
    const updates: Record<string, unknown>[] = [];
    return {
      created,
      executions,
      updates,
      db: {
        $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
        opportunity: {
          findFirst: async () => row,
          update: async ({ data }: { data: Record<string, unknown> }) => {
            updates.push(data);
            Object.assign(row, data);
            return row;
          },
        },
        opportunityExecution: {
          findUnique: async ({ where }: { where: { id: string } }) => executions.get(where.id) ?? null,
          create: async ({ data }: { data: Record<string, unknown> }) => {
            created.push(data);
            const id = String(data.id ?? `exec-${created.length}`);
            const record = { ...data, id };
            executions.set(id, record);
            return { id };
          },
        },
        task: { findFirst: async () => null },
      } as never,
    };
  }

  it("returns the execution already recorded for the same idempotency key", async () => {
    const store = singleDb({ id: "op-1", status: "accepted", title: "t" });
    const input = { ...base, idempotencyKey: "weareheadless:idea_run:run-1" };
    const first = await reportOpportunityWork(store.db, "project-1", input);
    const second = await reportOpportunityWork(store.db, "project-1", input);

    expect(store.created).toHaveLength(1);
    expect(store.created[0]?.id).toBe("weareheadless:idea_run:run-1");
    expect(second.executionId).toBe(first.executionId);
    expect(second.status).toBe("delivered");
    expect(store.updates).toHaveLength(1);
  });

  it("refuses an idempotency key already used by a different opportunity", async () => {
    const store = singleDb({ id: "op-1", status: "accepted", title: "t" });
    store.executions.set("weareheadless:idea_run:run-1", {
      id: "weareheadless:idea_run:run-1",
      opportunityId: "op-other",
      projectId: "project-1",
      siteId: "site-1",
      executorKind: "external_agent",
      executorId: "weareheadless",
      workKind: "content",
      commitSha: null,
      pullRequestUrl: null,
      deployedUrl: "https://example.test/page",
      note: "other",
      resultingStatus: "delivered",
    });
    await expect(
      reportOpportunityWork(store.db, "project-1", { ...base, idempotencyKey: "weareheadless:idea_run:run-1" })
    ).rejects.toThrow(/already used/);
  });

  it("reuses each card's execution when an initiative report is retried", async () => {
    const executions: Array<Record<string, unknown>> = [];
    const init = {
      id: "init-1",
      key: "recover-pages",
      decision: "accepted",
      opportunities: [
        { id: "card-1", status: "delivered", title: "Card one", summary: "s", dedupKey: "O3:x", scoreInputs: {}, recommendationDecision: {} },
        { id: "card-2", status: "delivered", title: "Card two", summary: "s", dedupKey: "O3:y", scoreInputs: {}, recommendationDecision: {} },
      ],
    };
    let initiativeUpdates = 0;
    const db = {
      $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
      opportunity: { findFirst: async () => null, update: async () => ({}) },
      monthlyInitiative: {
        findFirst: async () => init,
        update: async () => {
          initiativeUpdates += 1;
          return {};
        },
      },
      opportunityExecution: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          executions.find((execution) => execution.id === where.id) ?? null,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const id = String(data.id ?? `exec-${executions.length + 1}`);
          executions.push({ ...data, id });
          return { id };
        },
      },
      task: { findFirst: async () => ({ id: "task-1", status: "delivered" }), update: async () => ({}) },
    } as never;
    const input = { ...base, opportunityId: "init-1", idempotencyKey: "weareheadless:idea_run:run-init" };
    const first = await reportOpportunityWork(db, "project-1", input);
    const second = await reportOpportunityWork(db, "project-1", input);
    expect(executions).toHaveLength(2);
    expect(second.executionIds).toEqual(first.executionIds);
    // The owner already accepted; neither delivery nor replay replaces that decision.
    expect(initiativeUpdates).toBe(0);
  });
});

describe("the execution config reports every lane, so a caller takes the one it can use", () => {
  /**
   * The correction this encodes: an agent session running on this host is the common
   * executor, and `repoPath` is exactly the fact it needs. Treating a local checkout as
   * "not executable" refused a site that was checked out and deployable right there.
   */
  function site(config: Record<string, unknown> | null) {
    return {
      site: {
        findFirst: async () => ({ id: "site-1", domain: "example.test", siteDeliveryConfig: config }),
      },
      opportunityExecution: { findMany: async () => [] },
    } as never;
  }

  /**
   * A throwaway tree, built here, so these tests prove the resolution rules without
   * depending on this machine's layout.
   *
   * The first version pointed at `/home/admin/susimacdonald-wix` and the real bridge
   * directory. It passed here and failed in CI, which has no `/home/admin` — and a test that
   * only passes on one host is not testing the code, it is testing the host.
   */
  let root = "";
  let checkout = "";
  let bridge = "";
  let sharedDoc = "";
  let siteDoc = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "crawlseo-exec-"));
    checkout = join(root, "a-site");
    await mkdir(join(checkout, ".git"), { recursive: true });
    bridge = join(root, "bridge");
    await mkdir(join(bridge, "sites", "site-with-doc"), { recursive: true });
    await mkdir(join(bridge, "docs"), { recursive: true });
    sharedDoc = join(bridge, "docs", "PAGE_DELIVERY.md");
    await writeFile(sharedDoc, "# Page delivery\n");
    siteDoc = join(bridge, "sites", "site-with-doc", "DEPLOYMENT.md");
    await writeFile(siteDoc, "# Deploy this site\n");
    process.env.WIX_BRIDGE_ROOT = bridge;
  });

  afterAll(() => {
    delete process.env.WIX_BRIDGE_ROOT;
  });

  const REAL_CHECKOUT = () => checkout;
  const REAL_DEPLOY_DOC = () => siteDoc;

  it("treats a checkout on this host as an executable lane", async () => {
    const config = await readExecutionConfig(
      site({
        repoPath: REAL_CHECKOUT(), repoUrl: null, defaultBranch: "main", deployDocPath: null,
        bridgeAlias: "site-with-doc", adapters: ["wix_embed"], enabled: true,
      }),
      "project-1",
      "site-1"
    );
    expect(config.lanes[0]).toMatchObject({ lane: "local_checkout", target: REAL_CHECKOUT(), usable: true });
    expect(config.canExecute).toBe(true);
  });

  it("finds the deploy document the site actually has", async () => {
    const config = await readExecutionConfig(
      site({
        repoPath: REAL_CHECKOUT(), repoUrl: null, defaultBranch: "main", deployDocPath: null,
        bridgeAlias: "site-with-doc", adapters: ["wix_embed"], enabled: true,
      }),
      "project-1",
      "site-1"
    );
    expect(config.repo.deployDocFound).toBe(true);
    expect(config.repo.deployDocPath).toBe(REAL_DEPLOY_DOC());
    expect(config.repo.deployDocAuthority).toBe("bridge_site");
  });

  it("uses a clone URL when there is no local checkout", async () => {
    const config = await readExecutionConfig(
      site({
        repoPath: null, repoUrl: "weareheadless/example-wix", defaultBranch: "main",
        deployDocPath: REAL_DEPLOY_DOC(), bridgeAlias: null, adapters: ["wix_embed"], enabled: true,
      }),
      "project-1",
      "site-1"
    );
    expect(config.lanes).toEqual([{ lane: "clone", target: "weareheadless/example-wix", usable: true, problem: null }]);
    expect(config.canExecute).toBe(true);
  });

  it("refuses a local path that does not resolve, and says why", async () => {
    const config = await readExecutionConfig(
      site({
        repoPath: join(root, "gone"), repoUrl: null, defaultBranch: "main",
        deployDocPath: REAL_DEPLOY_DOC(), bridgeAlias: null, adapters: ["wix_embed"], enabled: true,
      }),
      "project-1",
      "site-1"
    );
    expect(config.canExecute).toBe(false);
    expect(config.lanes[0].usable).toBe(false);
    expect(config.lanes[0].problem).toMatch(/not a git work tree|does not exist/);
  });

  it("reports a site with no configuration as missing one", async () => {
    const config = await readExecutionConfig(site(null), "project-1", "site-1");
    expect(config.canExecute).toBe(false);
    expect(config.missing[0]).toMatch(/no delivery configuration/);
    expect(config.adapters).toEqual([]);
    expect(config.lanes).toEqual([]);
  });

  it("reports a disabled delivery as disabled", async () => {
    const config = await readExecutionConfig(
      site({
        repoPath: REAL_CHECKOUT(), repoUrl: null, defaultBranch: "main", deployDocPath: REAL_DEPLOY_DOC(),
        bridgeAlias: "site-with-doc", adapters: ["wix_embed"], enabled: false,
      }),
      "project-1",
      "site-1"
    );
    expect(config.canExecute).toBe(false);
    expect(config.missing.join(" ")).toMatch(/disabled/);
  });

  it("uses the bridge's shared method for a site with no document of its own", async () => {
    // The correction: atelier has no DEPLOYMENT.md, and that is not a gap. It is delivered by
    // the same bridge as every other site — same HEAD packet, same create-snippet, same
    // publish-site — and the bridge states that method once for all of them. Reporting "no
    // deploy document" invited a per-site copy of a document that already exists, which is
    // exactly the duplication that drifts.
    const config = await readExecutionConfig(
      site({
        repoPath: REAL_CHECKOUT(), repoUrl: null, defaultBranch: "main", deployDocPath: null,
        bridgeAlias: "site-with-no-doc", adapters: ["wix_embed"], enabled: true,
      }),
      "project-1",
      "site-1"
    );
    expect(config.repo.deployDocFound).toBe(true);
    expect(config.repo.deployDocAuthority).toBe("bridge_shared");
    expect(config.repo.deployDocPath).toBe(sharedDoc);
    expect(config.canExecute).toBe(true);
  });

  it("prefers a per-site document over the shared method", async () => {
    // A site whose process genuinely differs keeps its own document, and it wins.
    const config = await readExecutionConfig(
      site({
        repoPath: REAL_CHECKOUT(), repoUrl: null, defaultBranch: "main", deployDocPath: null,
        bridgeAlias: "site-with-doc", adapters: ["wix_embed"], enabled: true,
      }),
      "project-1",
      "site-1"
    );
    expect(config.repo.deployDocAuthority).toBe("bridge_site");
    expect(config.repo.deployDocPath).toBe(siteDoc);
  });

  it("refuses a site that has no method at all", async () => {
    // No per-site document and not delivered through the bridge: there is genuinely nowhere
    // to learn how a change ships, so this stays refused.
    const config = await readExecutionConfig(
      site({
        repoPath: REAL_CHECKOUT(), repoUrl: null, defaultBranch: "main", deployDocPath: null,
        bridgeAlias: null, adapters: ["wix_embed"], enabled: true,
      }),
      "project-1",
      "site-1"
    );
    expect(config.canExecute).toBe(false);
    expect(config.missing.join(" ")).toMatch(/deploy method/);
  });

  it("states how to report back, so a client does not guess the shape", async () => {
    const config = await readExecutionConfig(site(null), "project-1", "site-1");
    expect(config.reporting.tool).toBe("seo_report_work");
    expect(config.reporting.requires.join(" ")).toMatch(/commit_sha|locator/i);
  });
});
