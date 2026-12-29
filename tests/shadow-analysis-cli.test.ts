import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  findSites: vi.fn(),
  findCrawl: vi.fn(),
  findOpportunities: vi.fn(),
  refresh: vi.fn(),
  runDetectors: vi.fn(),
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    constructor() { mocks.connect(); }
    $disconnect = mocks.disconnect;
    site = { findMany: mocks.findSites };
    opportunity = { findMany: mocks.findOpportunities };
    crawl = { findFirst: mocks.findCrawl };
  },
}));
vi.mock("@/lib/funnel/backfill", () => ({ refreshEvidenceForSite: mocks.refresh }));
vi.mock("@/lib/funnel/detectors", () => ({
  brandTermsFromDomain: (domain: string) => [domain],
  runDetectors: mocks.runDetectors,
}));

import { main, parseShadowArgs } from "../scripts/shadow-analysis";
import { ALL_CAPABILITIES } from "@/lib/funnel/capabilities";

const initialExitCode = process.exitCode;

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  mocks.findSites.mockResolvedValue([
    { id: "site-a", domain: "a.example", projectId: "project-1" },
    { id: "site-b", domain: "b.example", projectId: "project-1" },
  ]);
  mocks.findOpportunities.mockResolvedValue([]);
  mocks.findOpportunities.mockResolvedValue([]);
  mocks.findCrawl.mockResolvedValue(null);
  mocks.runDetectors.mockResolvedValue({ candidates: [], disabled: [] });
});

afterEach(() => {
  process.exitCode = initialExitCode;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("shadow analysis CLI parsing", () => {
  it.each([
    ["unknown option", ["--wat"]],
    ["positional argument", ["site-a"]],
    ["duplicate option", ["--site=site-a", "--site", "site-b"]],
    ["empty site", ["--site="]],
    ["missing JSON path", ["--json"]],
    ["conflicting scopes", ["--all", "--rebuild", "--site", "site-a"]],
    ["all without rebuild", ["--all"]],
    ["rebuild without scope", ["--rebuild"]],
  ] as const)("rejects %s before opening Prisma", async (_label, args) => {
    await expect(main([...args])).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("keeps fleet preview as the default and accepts scoped rebuild forms", () => {
    expect(parseShadowArgs([])).toEqual({ siteId: undefined, jsonPath: undefined, rebuild: false, all: false });
    expect(parseShadowArgs(["--rebuild", "--site=site-a"])).toMatchObject({ siteId: "site-a", rebuild: true });
    expect(parseShadowArgs(["--rebuild", "--all"])).toMatchObject({ all: true, rebuild: true });
    expect(parseShadowArgs(["--json", "report.json"]).jsonPath).toBe("report.json");
  });
});

it("previews every live site independently, even when sites share a project", async () => {
  await main([]);
  expect(mocks.findSites).toHaveBeenCalledWith(expect.objectContaining({
    where: { retiredAt: null, project: { retiredAt: null } },
  }));
  expect(mocks.runDetectors).toHaveBeenCalledTimes(2);
  expect(mocks.runDetectors).toHaveBeenNthCalledWith(1, expect.anything(), "project-1", expect.objectContaining({ siteId: "site-a" }));
  expect(mocks.runDetectors).toHaveBeenNthCalledWith(2, expect.anything(), "project-1", expect.objectContaining({ siteId: "site-b" }));
  expect(mocks.findOpportunities).toHaveBeenCalledTimes(4);
  expect(mocks.findOpportunities).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({
      projectId: "project-1",
      siteId: "site-a",
      status: "detected",
      type: { in: expect.any(Array) },
    }),
  }));
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.disconnect).toHaveBeenCalledOnce();
});

it("disconnects when a site comparison fails", async () => {
  mocks.runDetectors.mockRejectedValueOnce(new Error("comparison failed"));
  await expect(main([])).rejects.toThrow("comparison failed");
  expect(mocks.disconnect).toHaveBeenCalledOnce();
});

it("uses each site's active types and completed crawl for preview and published comparison", async () => {
  mocks.findOpportunities.mockImplementation(async (args: { where: Record<string, unknown>; distinct?: string[] }) => {
    if (args.distinct) {
      return args.where.siteId === "site-a"
        ? [{ type: "O3_content_gap" }]
        : [{ type: "O14_offer_positioning_gap" }];
    }
    return [];
  });
  mocks.findCrawl.mockResolvedValueOnce({ pagesFound: 630 }).mockResolvedValueOnce({ pagesFound: 0 });
  await main([]);
  for (const [index, siteId] of ["site-a", "site-b"].entries()) {
    expect(mocks.findOpportunities).toHaveBeenNthCalledWith(index * 2 + 1, {
      where: {
        projectId: "project-1",
        siteId,
        detectedBy: "phase3:topic-map",
        status: "detected",
        type: { in: expect.any(Array) },
      },
      select: { type: true },
      distinct: ["type"],
    });
    expect(mocks.findCrawl).toHaveBeenNthCalledWith(index + 1, {
      where: { siteId, status: "COMPLETED" }, orderBy: { finishedAt: "desc" }, select: { pagesFound: true },
    });
    const active = index === 0 ? ["O3_content_gap"] : ["O14_offer_positioning_gap"];
    expect(mocks.findOpportunities.mock.calls[index * 2 + 1][0].where.type.in).toEqual(
      ALL_CAPABILITIES.filter((type) => !active.includes(type))
    );
    expect(mocks.runDetectors.mock.calls[index][2]).toMatchObject({ dryRun: true, siteId, topicMapTypes: active });
  }
  expect(mocks.runDetectors.mock.calls[0][2].crawledPages).toBe(630);
  expect(mocks.runDetectors.mock.calls[1][2]).not.toHaveProperty("crawledPages");
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it("reports a missing or retired explicit target before rebuilding", async () => {
  mocks.findSites.mockResolvedValueOnce([]);
  await expect(main(["--site", "missing", "--rebuild"])).rejects.toThrow("No active site");
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.disconnect).toHaveBeenCalledOnce();
});
