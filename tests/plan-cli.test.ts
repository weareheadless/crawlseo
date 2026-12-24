import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadPlanContext: vi.fn(),
  siteFindUnique: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock("@next/env", () => ({ loadEnvConfig: vi.fn() }));
vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    site = { findUnique: mocks.siteFindUnique };
    get planItem() {
      throw new Error("PlanItem must not be queried in a dry run");
    }
    $disconnect = mocks.disconnect;
  },
}));
vi.mock("@/lib/plan/context", () => ({
  loadPlanContext: mocks.loadPlanContext,
}));

function contextStub() {
  return {
    siteId: "site-1",
    projectId: "project-1",
    storySegments: [
      { key: "alpha", name: "Alpha" },
      { key: "beta", name: "Beta" },
    ],
    segmentKeys: ["alpha", "beta"],
    segmentOrder: new Map([
      ["alpha", 0],
      ["beta", 1],
    ]),
    jobMap: {
      version: 1,
      proposedBy: "ai",
      model: null,
      generatedAt: "2026-12-24T00:00:00.000Z",
      jobs: [],
      verdicts: [],
      summary: null,
      pageTypeRules: [],
      excludePaths: [],
      pageJobs: [],
      newsQueries: [],
      counts: { queries: 0, sent: 0, assigned: 0, unassigned: 0, deferred: 0, judged: 0, carried: 0 },
    },
    crawl: { id: "crawl-1", window: { start: "2026-12-24", end: "2026-12-24" } },
    attribution: [],
    attributionByPageIdentity: new Map(),
    links: [],
    linkCoverage: new Map(),
    crawledPageIdentities: new Set(),
    redirects: new Map(),
    hasSearchConsole: false,
    window28: null,
    windowPrevious28: null,
    window90: null,
    pageStatsCurrent: new Map(),
    pageStatsPrevious: new Map(),
    queryImpressions28: new Map(),
    volumes: new Map(),
    volumeWindow: null,
  };
}

describe("plan CLI", () => {
  const originalArgv = [...process.argv];
  let stdout: ReturnType<typeof vi.spyOn>;
  let dir: string | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mocks.siteFindUnique.mockResolvedValue({
      id: "site-1",
      domain: "example.test",
      projectId: "project-1",
      retiredAt: null,
    });
    mocks.loadPlanContext.mockResolvedValue({ ok: true, context: contextStub() });
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    process.argv = [...originalArgv];
    process.exitCode = undefined;
    stdout.mockRestore();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it("writes the dry-run JSON file without querying PlanItem and passes overrides through", async () => {
    dir = await mkdtemp(join(tmpdir(), "plan-cli-"));
    const storyMapFile = join(dir, "story-map.json");
    const out = join(dir, "plan.json");
    await writeFile(
      storyMapFile,
      JSON.stringify({ proposal: { jobMap: { jobs: [], verdicts: [] } } }),
      "utf8"
    );
    const { main } = await import("../scripts/plan");
    process.argv = [
      "node",
      "scripts/plan.ts",
      "--site",
      "site-1",
      "--dry-run",
      "--no-search-console",
      "--segment-order",
      "beta,alpha",
      "--story-map-file",
      storyMapFile,
      "--out",
      out,
    ];
    await main();
    expect(mocks.loadPlanContext).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        siteId: "site-1",
        projectId: "project-1",
        noSearchConsole: true,
        hasJobMapOverride: true,
        jobMapOverride: { jobs: [], verdicts: [] },
        segmentOrderOverride: ["beta", "alpha"],
      })
    );
    const written = JSON.parse(await readFile(out, "utf8"));
    expect(written.dryRun).toBe(true);
    expect(written.options).toMatchObject({ noSearchConsole: true, segmentOrder: ["beta", "alpha"] });
    expect(written.plan.map((item: { key: string }) => item.key)).toEqual([
      "missing_page:segment:alpha",
      "missing_page:segment:beta",
    ]);
    expect(written.wouldBeItems).toHaveLength(2);
    expect(written.linkCoverage).toEqual({
      pagesWithSegments: 0,
      complete: 0,
      linksNotStored: 0,
      linksOutsideCrawl: 0,
    });
  });

  it("writes an empty plan with the reason when there is no trusted story", async () => {
    mocks.loadPlanContext.mockResolvedValue({
      ok: false,
      code: "no_trusted_story",
      reason: "No trusted story.",
    });
    dir = await mkdtemp(join(tmpdir(), "plan-cli-"));
    const out = join(dir, "plan.json");
    const { main } = await import("../scripts/plan");
    process.argv = ["node", "scripts/plan.ts", "--site", "site-1", "--dry-run", "--out", out];
    await main();
    const written = JSON.parse(await readFile(out, "utf8"));
    expect(written.reasonCode).toBe("no_trusted_story");
    expect(written.reason).toBe("No trusted story.");
    expect(written.items).toEqual([]);
  });
});
