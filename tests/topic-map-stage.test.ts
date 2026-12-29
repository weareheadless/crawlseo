import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runTopicMap: vi.fn(),
  readTopicMapStaleness: vi.fn(),
  renderTopicMapMarkdown: vi.fn(),
}));

vi.mock("@/lib/research/topic-map-run", () => ({
  runTopicMap: mocks.runTopicMap,
  TopicMapRunError: class TopicMapRunError extends Error {},
}));
vi.mock("@/lib/research/map-staleness", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/research/map-staleness")>(),
  readTopicMapStaleness: mocks.readTopicMapStaleness,
  mapStaleness: () => ({ state: "unknown" }),
}));
vi.mock("@/lib/research/topic-map", () => ({
  topicMapKey: (siteId: string, month: string) => `topic-map:${siteId}:${month}`,
  renderTopicMapMarkdown: mocks.renderTopicMapMarkdown,
}));

import { runTopicMapStage } from "@/lib/research/topic-map-stage";

function makeDb(existing: unknown = null) {
  return {
    site: { findUnique: vi.fn(async () => ({ projectId: "p1", domain: "example.test" })) },
    researchRun: {
      findFirst: vi.fn(async () => existing),
    },
  } as never;
}

const map = {
  siteId: "s1", projectId: "p1", domain: "example.test", month: "2026-12",
  inputs: { bundleRunId: "bundle-1" },
  clusters: [],
  counts: { queries: 0, clusteredQueries: 0, unmappedQueries: 0 },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readTopicMapStaleness.mockResolvedValue({ state: "current", detail: "current" });
  mocks.renderTopicMapMarkdown.mockReturnValue("# map");
});

describe("runTopicMapStage", () => {
  it("requires approval before starting execute work", async () => {
    const db = makeDb();
    const result = await runTopicMapStage(db, { siteId: "s1", month: "2026-12", mode: "execute" });
    expect(result).toMatchObject({ status: "failed", detail: "execute requires an approval reference" });
    expect(mocks.runTopicMap).not.toHaveBeenCalled();
  });

  it("reuses a completed run without approval and preserves stale detail", async () => {
    const db = makeDb({ id: "run-1", status: "COMPLETED", report: { map } });
    mocks.readTopicMapStaleness.mockResolvedValue({ state: "stale", detail: "bundle changed" });
    const result = await runTopicMapStage(db, { siteId: "s1", month: "2026-12", mode: "execute" });
    expect(result).toMatchObject({ status: "skipped", runId: "run-1", map });
    expect(result.detail).toContain("stale: bundle changed");
    expect(mocks.readTopicMapStaleness).toHaveBeenCalledWith(db, {
      siteId: "s1", projectId: "p1", domain: "example.test", month: "2026-12",
    });
    expect(mocks.runTopicMap).not.toHaveBeenCalled();
  });

  it.each([{ siteId: "s2" }, { projectId: "p2" }, { domain: "old.test" }, { month: "2026-11" }])(
    "does not return cached content with foreign identity %o", async (identity) => {
      const db = makeDb({ id: "run-1", status: "COMPLETED", report: { map: { ...map, ...identity } } });
      const result = await runTopicMapStage(db, { siteId: "s1", month: "2026-12", mode: "execute" });
      expect(result).toMatchObject({ status: "failed", runId: null, map: null });
      expect(mocks.readTopicMapStaleness).not.toHaveBeenCalled();
      expect(mocks.runTopicMap).not.toHaveBeenCalled();
    },
  );

  it("stops a moved site even when a refresh was requested", async () => {
    const result = await runTopicMapStage(makeDb(), {
      siteId: "s1", month: "2026-12", mode: "execute", approval: "approved", refresh: true,
      expectedSite: { projectId: "p2", domain: "example.test" },
    });
    expect(result).toMatchObject({ status: "failed", map: null });
    expect(mocks.runTopicMap).not.toHaveBeenCalled();
  });

  it("adapts the canonical run, forwards refresh options, warnings and optional report", async () => {
    const refreshGate = { status: "refused", issues: [{ title: "row", reason: "bad" }] };
    mocks.runTopicMap.mockResolvedValue({
      status: "completed", month: "2026-12", site: { domain: "example.test" },
      map, runId: "run-2", stored: { created: 1, updated: 0, memberships: 2 },
      warnings: ["job map refresh refused"], jobMapRefresh: refreshGate,
    });
    const write = vi.fn();
    const onNote = vi.fn();
    const result = await runTopicMapStage(makeDb(), {
      siteId: "s1", month: "2026-12", mode: "execute", approval: "approved",
      refresh: true, refreshJobMap: true, ai: true, reports: { write }, onNote,
    });
    expect(mocks.runTopicMap).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      siteId: "s1", month: "2026-12", mode: "execute", approval: "approved",
      refresh: true, refreshJobMap: true, ai: true,
    }));
    expect(write).toHaveBeenCalledWith("example.test-topic-map-2026-12.md", "# map");
    expect(onNote).toHaveBeenCalledWith("job map refresh refused");
    expect(result).toMatchObject({ status: "completed", runId: "run-2", map, jobMapRefresh: refreshGate });
    expect(result.detail).toContain("job map refresh refused");
  });

  it("does not write a report when reports are omitted", async () => {
    mocks.runTopicMap.mockResolvedValue({
      status: "planned", month: "2026-12", site: { domain: "example.test" }, map,
      runId: null, warnings: [], jobMapRefresh: null,
    });
    const result = await runTopicMapStage(makeDb(), { siteId: "s1", month: "2026-12", mode: "dry-run" });
    expect(result.status).toBe("completed");
    expect(mocks.renderTopicMapMarkdown).not.toHaveBeenCalled();
  });
});
