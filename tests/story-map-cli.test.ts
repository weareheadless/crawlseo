import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runTopicMap: vi.fn(),
  siteFindUnique: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock("@next/env", () => ({ loadEnvConfig: vi.fn() }));
vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    site = { findUnique: mocks.siteFindUnique };
    $disconnect = mocks.disconnect;
  },
}));
vi.mock("@/lib/research/job-map", () => ({
  loadJobMap: vi.fn(),
  proposeJobMap: vi.fn(),
}));
vi.mock("@/lib/research/story-map-settle", () => ({ settleStoryMapJobs: vi.fn() }));
vi.mock("@/lib/research/story-pages", () => ({
  attributeStoryPages: vi.fn(() => []),
  loadStoryPageTraffic: vi.fn(async () => []),
}));
vi.mock("@/lib/research/topic-map-run", () => ({
  buildJobMapProposalContext: vi.fn(),
  jobMapRefreshGate: vi.fn(),
  runTopicMap: mocks.runTopicMap,
}));

describe("story-map CLI", () => {
  const originalArgv = [...process.argv];
  let stdout: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mocks.siteFindUnique.mockResolvedValue({
      id: "s1",
      domain: "example.test",
      projectId: "p1",
      retiredAt: null,
    });
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    process.argv = [...originalArgv];
    process.exitCode = undefined;
    stdout.mockRestore();
  });

  it("exits 1 when the execute-mode save gate refuses", async () => {
    mocks.runTopicMap.mockResolvedValue({
      status: "completed",
      month: "2026-12",
      site: { id: "s1", domain: "example.test", projectId: "p1" },
      jobMap: { jobs: [], pageJobs: [] },
      taxonomy: null,
      map: null,
      runId: "run-1",
      report: null,
      stored: null,
      approvalReference: null,
      warnings: [],
      jobMapRefresh: {
        status: "refused",
        issues: [{ title: "job x", reason: "bad" }],
      },
    });
    const { main } = await import("../scripts/story-map");
    process.argv = ["node", "scripts/story-map.ts", "--site", "s1"];
    await main();
    expect(process.exitCode).toBe(1);
    expect(mocks.runTopicMap).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ siteId: "s1", mode: "execute", refreshJobMap: true })
    );
  });

  it("leaves the exit code clean when the save gate saves", async () => {
    mocks.runTopicMap.mockResolvedValue({
      status: "completed",
      month: "2026-12",
      site: { id: "s1", domain: "example.test", projectId: "p1" },
      jobMap: { jobs: [], pageJobs: [] },
      taxonomy: null,
      map: null,
      runId: "run-1",
      report: null,
      stored: null,
      approvalReference: null,
      warnings: [],
      jobMapRefresh: { status: "saved", issues: [] },
    });
    const { main } = await import("../scripts/story-map");
    process.argv = ["node", "scripts/story-map.ts", "--site", "s1"];
    await main();
    expect(process.exitCode).toBeUndefined();
  });
});
