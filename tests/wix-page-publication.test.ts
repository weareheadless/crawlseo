/* eslint-disable @typescript-eslint/no-explicit-any -- public delivery functions use a focused offline Prisma/bridge harness. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResearchActionStatus } from "@prisma/client";

const h = vi.hoisted(() => {
  const state: any = {
    task: null,
    site: {
      id: "site-1",
      projectId: "project-1",
      domain: "example.com",
      retiredAt: null,
      siteProfile: { language: "en" },
      connectorBinding: { status: "ACTIVE", executor: "crawlseo-agent" },
    },
    publishStatus: "verified",
    supersedeAtGuard: false,
    supersedeDuringRecord: false,
    recordResult: true,
    pageMutations: [] as unknown[],
  };

  const db: any = {
    agentTask: {
      findUnique: vi.fn(async () => {
        if (state.task.status === "PUBLISHING" && state.supersedeAtGuard) return null;
        return structuredClone(state.task);
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (where.id !== state.task.id || where.actionRevision !== state.task.actionRevision ||
            where.status !== state.task.status || (where.pageApproval &&
              where.pageApproval.equals.claimId !== state.task.pageApproval?.claimId)) return { count: 0 };
        Object.assign(state.task, structuredClone(data));
        return { count: 1 };
      }),
    },
    site: {
      findUnique: vi.fn(async () => structuredClone(state.site)),
      findMany: vi.fn(async () => []),
    },
    $transaction: vi.fn(async (fn: any) => fn(db)),
    delivery: { create: vi.fn(async () => ({})) },
    deliveryTarget: { findUnique: vi.fn(async () => null) },
  };

  return {
    state,
    db,
    mocks: {
      updateTask: vi.fn(async (id: string, data: any) => {
        if (state.task?.id !== id) throw new Error("wrong task");
        Object.assign(state.task, data);
        return structuredClone(state.task);
      }),
      applyNavigation: vi.fn(async () => ({
        status: state.navigationStatus, target: "src/public/custom-elements/nav.js", component: "nav",
        packets: state.navigationPackets,
      })),
      readEmbed: vi.fn(async (_alias: string, id: string) => ({ embed: { htmlSha256: state.stored[id] } })),
      deliverComponent: vi.fn(async () => ({
        tag: "crawlseo-agenda",
        placement: state.placement,
        packets: [{ id: "page", readback: state.readback, htmlSha256: "a".repeat(64) }],
        sourcePath: "/repo/src/public/custom-elements/crawlseo-agenda.js",
        packetKey: "packet-key",
      })),
      publishPages: vi.fn(async () => ({
        status: state.publishStatus,
        attempts: 1,
        publishes: 1,
        packetKey: "packet-key",
        seo: null,
        pages: [{ url: "https://example.com/agenda", packet: true }],
      })),
      checkPlacement: vi.fn(async () => "found"),
      checkLive: vi.fn(async () => ({ httpStatus: 200, marker: state.marker })),
      publishSite: vi.fn(async () => ({ status: "ok", published: state.published })),
      disable: vi.fn(),
      enqueue: vi.fn(),
      prepareSeo: vi.fn(async () => ({
        result: { status: "updated", route: "/agenda", pageId: "page-1", title: "Agenda", description: "Agenda page" },
        wrote: true,
        liveMatched: false,
      })),
      verifySeo: vi.fn(async () => ({
        status: "updated",
        route: "/agenda",
        pageId: "page-1",
        title: "Agenda",
        description: "Agenda page",
      })),
      recordPublication: vi.fn(async () => {
        if (state.supersedeDuringRecord) state.task.action.revision += 1;
        return state.recordResult;
      }),
      closeFunnel: vi.fn(async () => undefined),
    },
  };
});

vi.mock("@/lib/db", () => ({ db: h.db }));
vi.mock("@/lib/agent-tasks/service", () => ({ updateAgentTask: h.mocks.updateTask }));
vi.mock("@/lib/agent-tasks/chat", () => ({ addAgentArtifact: vi.fn(), addAgentMessage: vi.fn() }));
vi.mock("@/lib/agent-tasks/progress", () => ({ progressLineForEvent: vi.fn() }));
vi.mock("@/lib/agent-tasks/timeouts", () => ({ agentTimeouts: {} }));
vi.mock("@/lib/agent-tasks/opportunity-task", () => ({
  markOpportunityTaskDelivered: h.mocks.closeFunnel,
}));
vi.mock("@/lib/research/service", () => ({
  ResearchServiceError: class ResearchServiceError extends Error {
    constructor(message: string, readonly status = 400) {
      super(message);
    }
  },
  recordVerifiedPublication: h.mocks.recordPublication,
}));
vi.mock("@/lib/delivery/wix-page", () => ({
  deliverWixPageHtml: vi.fn(async () => {
    h.state.pageMutations.push("embed");
    return {
      snippetId: "embed-1",
      targetKey: "page:/agenda",
      url: "https://example.com/agenda",
      created: true,
      htmlSha256: "hash",
      readback: "match",
      live: { httpStatus: 200, marker: "found" },
    };
  }),
  probeWixRoute: vi.fn(async () => h.state.httpStatus),
  checkLiveEmbed: h.mocks.checkLive,
}));
vi.mock("@/lib/delivery/wix-early-packet", () => ({
  checkComponentPlacement: h.mocks.checkPlacement,
  deliverWixPageComponent: h.mocks.deliverComponent,
  publishDeliveredPages: h.mocks.publishPages,
}));
vi.mock("@/lib/delivery/page-seo", () => ({
  preparePageSeo: h.mocks.prepareSeo,
  verifyPageSeo: h.mocks.verifySeo,
  ensurePageSeo: vi.fn(),
}));
vi.mock("@/lib/bridge/client", () => ({
  assertNegotiatedWixBridgeOperations: vi.fn(),
  disableBridgeEmbed: h.mocks.disable,
  publishBridgeSite: h.mocks.publishSite,
  readBridgeEmbed: h.mocks.readEmbed,
}));
vi.mock("@/lib/delivery/wix-navigation", () => ({ applyNavigationEdit: h.mocks.applyNavigation }));
vi.mock("@/lib/agent-tasks/code-sync", () => ({
  commitAndPushFiles: vi.fn(async (_repo, files) => ({
    status: h.state.sync, files: h.state.emptySync ? [] : files, commitSha: h.state.emptySync ? undefined : "sha",
  })),
}));
vi.mock("@/lib/site-delivery/config", () => ({
  getSiteDeliveryConfig: vi.fn(async () => h.state.config),
}));
vi.mock("@/lib/jobs/queue", () => ({ enqueueJob: h.mocks.enqueue }));
vi.mock("@/lib/agent-tasks/wix-page-prompt", () => ({
  buildWixPagePrompt: vi.fn(),
  markerFor: vi.fn(() => "marker"),
  pageProblems: vi.fn(() => []),
  MAX_PAGE_BYTES: 20_000,
}));
vi.mock("@/lib/design/profile", () => ({ designProfileForSite: vi.fn() }));
vi.mock("@/lib/site-locales", () => ({
  getSiteLocales: vi.fn(async () => null),
  localeQuery: vi.fn(),
  localeVariants: vi.fn(),
}));
vi.mock("@/lib/research/local-preparation", () => ({
  assertPreparation: vi.fn(),
  latestReadyDraft: vi.fn(),
  savePreparedTask: vi.fn(),
}));

import { approveAndDeliverWixPage, resumeWixPageDelivery } from "@/lib/agent-tasks/wix-page";
import { pageReview } from "@/lib/agent-tasks/wix-page-review";

const action = () => ({
  id: "action-1",
  siteId: "site-1",
  projectId: "project-1",
  revision: 7,
  targetUrl: "https://example.com/agenda",
  status: "DRAFT_READY" as ResearchActionStatus,
});

const task = (status: string, result: Record<string, unknown> = {}) => ({
  id: "task-1",
  siteId: "site-1",
  actionId: "action-1",
  actionRevision: 7,
  site: structuredClone(h.state.site),
  action: action(),
  draftId: null,
  draft: null,
  updatedAt: new Date("2026-12-28T12:00:00Z"),
  pageApproval: null,
  artifacts: [
    { kind: "page_html", content: "<section><h1>Agenda</h1><p>Useful page copy for this route.</p></section>" },
    { kind: "navigation_edits", content: "null" },
  ],
  route: "/agenda",
  status,
  kind: "wix_page",
  title: "Agenda",
  result,
  publishedUrl: null as string | null,
});

async function version() {
  return { taskUpdatedAt: h.state.task.updatedAt.toISOString(), pageDigest: (await pageReview(h.state.task)).pageDigest };
}

async function approve() {
  return approveAndDeliverWixPage("task-1", "owner-1", await version());
}

beforeEach(() => {
  h.state.task = task("AWAITING_REVIEW");
  h.state.config = { enabled: true, bridgeAlias: "example", repoPath: "/repo" };
  h.state.placement = "found";
  h.state.readback = "match";
  h.state.marker = "found";
  h.state.published = true;
  h.state.httpStatus = 200;
  h.state.sync = "pushed";
  h.state.emptySync = false;
  h.state.navigationStatus = "applied";
  h.state.navigationPackets = [{ id: "nav", readback: "match", htmlSha256: "b".repeat(64) }];
  h.state.stored = { page: "a".repeat(64), nav: "b".repeat(64) };
  h.state.publishStatus = "verified";
  h.state.supersedeAtGuard = false;
  h.state.supersedeDuringRecord = false;
  h.state.recordResult = true;
  h.state.pageMutations = [];
});

afterEach(() => vi.clearAllMocks());

describe("Wix page public publication flows", () => {
  it("publishes a component after owner review and then records action and funnel completion", async () => {
    const result = await approve();

    expect(result.status).toBe("published");
    expect(h.mocks.applyNavigation).not.toHaveBeenCalled();
    expect(h.mocks.deliverComponent).toHaveBeenCalledOnce();
    expect(h.mocks.recordPublication).toHaveBeenCalledWith(
      expect.objectContaining({ id: "action-1", revision: 7 }),
      "https://example.com/agenda",
      "owner-1",
    );
    expect(h.mocks.closeFunnel).toHaveBeenCalledWith("task-1", "owner-1");
  });

  it.each(["failed", "skipped", "nothing"])("blocks incomplete repository sync (%s) before SEO or parking", async (status) => {
    h.state.sync = status;
    h.state.emptySync = true;
    h.state.placement = "missing";
    expect(await approve()).toMatchObject({ status: "failed" });
    expect(h.state.task.result.codeSync.status).toBe(status);
    expect(h.mocks.enqueue).not.toHaveBeenCalled();
    expect(h.mocks.prepareSeo).not.toHaveBeenCalled();
    expect(h.mocks.publishPages).not.toHaveBeenCalled();
  });

  it("accepts an already synchronized commit with all reviewed files", async () => {
    h.state.sync = "nothing";
    expect(await approve()).toMatchObject({ status: "published" });
  });

  it.each(["skipped", "empty", "mismatch"])("blocks incomplete navigation (%s)", async (status) => {
    h.state.task.artifacts[1].content = '{"target":"reviewed"}';
    if (status === "skipped") h.state.navigationStatus = "skipped";
    if (status === "empty") h.state.navigationPackets = [];
    if (status === "mismatch") h.state.navigationPackets[0].readback = "mismatch";
    expect(await approve()).toMatchObject({ status: "failed" });
    expect(h.mocks.applyNavigation).toHaveBeenCalledOnce();
    expect(h.mocks.prepareSeo).not.toHaveBeenCalled();
    expect(h.mocks.publishPages).not.toHaveBeenCalled();
  });

  it.each(["page", "nav"])("rechecks the %s packet after placement and a further route wait", async (id) => {
    h.state.task.artifacts[1].content = '{"target":"reviewed"}';
    h.state.placement = "missing";
    expect(await approve()).toMatchObject({ status: "awaiting_target" });
    h.state.httpStatus = 404;
    expect(await resumeWixPageDelivery("task-1")).toMatchObject({ status: "awaiting_target" });
    h.state.httpStatus = 200;
    h.state.task.result.delivery = {};
    h.state.stored[id] = "c".repeat(64);
    await expect(resumeWixPageDelivery("task-1")).rejects.toMatchObject({ status: 409 });
    expect(h.mocks.deliverComponent).toHaveBeenCalledOnce();
    expect(h.mocks.applyNavigation).toHaveBeenCalledOnce();
    expect(h.mocks.disable).not.toHaveBeenCalled();
    expect(h.mocks.prepareSeo).not.toHaveBeenCalled();
    expect(h.mocks.publishPages).not.toHaveBeenCalled();
    expect(h.mocks.closeFunnel).not.toHaveBeenCalled();
  });

  it.each(["pending", "failed"] as const)(
    "%s publication preserves its receipt but does not advance action or funnel",
    async (publishStatus) => {
      h.state.publishStatus = publishStatus;

      const result = await approve();

      expect(result.status).toBe("failed");
      expect(h.state.task.status).toBe("FAILED");
      expect(h.state.task.publishedUrl).toBeNull();
      expect(h.state.task.result.delivery.publish.status).toBe(publishStatus);
      expect(h.mocks.recordPublication).not.toHaveBeenCalled();
      expect(h.mocks.closeFunnel).not.toHaveBeenCalled();
    },
  );

  it("does not apply navigation or mutate a page when the reviewed task is superseded before writes", async () => {
    h.state.supersedeAtGuard = true;

    await expect(approve()).rejects.toThrow(/superseded/);

    expect(h.mocks.applyNavigation).not.toHaveBeenCalled();
    expect(h.mocks.deliverComponent).not.toHaveBeenCalled();
    expect(h.state.pageMutations).toEqual([]);
    expect(h.mocks.recordPublication).not.toHaveBeenCalled();
    expect(h.mocks.closeFunnel).not.toHaveBeenCalled();
  });

  it("resume keeps the published receipt on the original task and skips closure when action publication is superseded", async () => {
    h.state.placement = "missing";
    expect(await approve()).toMatchObject({ status: "awaiting_target" });
    expect(h.mocks.publishPages).not.toHaveBeenCalled();
    expect(h.mocks.closeFunnel).not.toHaveBeenCalled();
    h.state.task.result.delivery.variants[0].packetKey = "wrong";
    h.db.deliveryTarget.findUnique.mockResolvedValueOnce({ snippetId: "legacy-embed" });
    h.state.supersedeDuringRecord = true;
    h.state.recordResult = false;

    const result = await resumeWixPageDelivery("task-1");

    expect(result.status).toBe("published");
    expect(h.state.task.publishedUrl).toBe("https://example.com/agenda");
    expect(h.state.task.result.delivery.publish.status).toBe("verified");
    expect(h.mocks.publishPages).toHaveBeenCalledWith(expect.objectContaining({
      pages: [expect.objectContaining({ packetKey: "packet-key" })],
    }));
    expect(h.mocks.disable).toHaveBeenCalledWith("example", "legacy-embed", true);
    expect(h.mocks.deliverComponent).toHaveBeenCalledOnce();
    expect(h.mocks.recordPublication).toHaveBeenCalledOnce();
    expect(h.mocks.recordPublication).toHaveBeenCalledWith(expect.anything(), "https://example.com/agenda", "owner-1");
    expect(h.mocks.closeFunnel).not.toHaveBeenCalled();
  });

  it("rejects an unapproved parked task even when its result claims approval", async () => {
    h.state.task = task("AWAITING_TARGET", { confirmedBy: "owner-1", liveVerified: true });
    await expect(resumeWixPageDelivery("task-1")).rejects.toMatchObject({ status: 409 });
    expect(h.mocks.deliverComponent).not.toHaveBeenCalled();
  });

  it("checks the original site, destination, job claim and reviewed bytes before a retry", async () => {
    h.state.httpStatus = 404;
    expect(await approve()).toMatchObject({ status: "awaiting_target" });
    const { claimId } = h.state.task.pageApproval;
    expect(h.mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      siteId: "site-1", delaySeconds: 900, payload: { agentTaskId: "task-1", claimId },
    }), h.db);
    const retry = (site = "site-1", claim = claimId) => resumeWixPageDelivery("task-1", site, claim);
    await expect(retry("sibling")).rejects.toMatchObject({ status: 409 });
    expect(await retry("site-1", "obsolete")).toEqual({ status: "skipped" });
    h.state.config.bridgeAlias = "other";
    await expect(retry()).rejects.toMatchObject({ status: 409 });
    h.state.config.bridgeAlias = "example";
    h.state.task.artifacts[0].content = "changed";
    await expect(retry()).rejects.toMatchObject({ status: 409 });
    expect(h.mocks.deliverComponent).not.toHaveBeenCalled();
    expect(h.state.task.status).toBe("AWAITING_TARGET");
  });

  it("rejects a changed artifact at approval even if the task timestamp is unchanged", async () => {
    const reviewed = await version();
    h.state.task.artifacts[1].content = "changed";
    await expect(approveAndDeliverWixPage("task-1", "owner-1", reviewed)).rejects.toMatchObject({ status: 409 });
    expect(h.mocks.deliverComponent).not.toHaveBeenCalled();
  });

  it("only one concurrent reviewer can publish", async () => {
    const results = await Promise.allSettled([approve(), approve()]);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(h.mocks.publishPages).toHaveBeenCalledOnce();
    expect(h.mocks.closeFunnel).toHaveBeenCalledOnce();
  });

  it("stops before publishing on a different packet readback", async () => {
    h.state.readback = "mismatch";
    expect(await approve()).toMatchObject({ status: "failed" });
    expect(h.mocks.publishPages).not.toHaveBeenCalled();
    expect(h.mocks.recordPublication).not.toHaveBeenCalled();
  });

  it("rechecks placement after a verified packet before completing the action", async () => {
    h.mocks.checkPlacement.mockResolvedValueOnce("missing");
    expect(await approve()).toMatchObject({ status: "awaiting_target" });
    expect(h.state.task.result.delivery.publish.status).toBe("verified");
    expect(h.mocks.recordPublication).not.toHaveBeenCalled();
    expect(h.mocks.closeFunnel).not.toHaveBeenCalled();
  });

  it.each([
    [false, "found", "failed"],
    [true, "missing", "failed"],
    [true, "found", "published"],
  ])("requires a successful publish (%s) and a fresh live marker (%s) for an embed", async (published, marker, expected) => {
    h.state.config.repoPath = null;
    h.state.marker = marker;
    h.state.published = published;
    expect((await approve()).status).toBe(expected);
    if (published) expect(h.mocks.publishSite).toHaveBeenCalledBefore(h.mocks.checkLive);
    else expect(h.mocks.checkLive).not.toHaveBeenCalled();
    expect(h.mocks.closeFunnel).toHaveBeenCalledTimes(expected === "published" ? 1 : 0);
  });
});
