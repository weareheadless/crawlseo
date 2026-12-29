import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  findSites: vi.fn(),
  count: vi.fn(),
  refresh: vi.fn(),
  reassess: vi.fn(),
  takeSnapshot: vi.fn(),
  restoreSnapshot: vi.fn(),
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    constructor() { mocks.connect(); }
    $disconnect = mocks.disconnect;
    site = { findMany: mocks.findSites };
    opportunity = { count: mocks.count };
  },
}));
vi.mock("@/lib/funnel/backfill", () => ({ refreshFunnelForSite: mocks.refresh }));
vi.mock("@/lib/ops/board-snapshot", () => ({
  takeBoardSnapshot: mocks.takeSnapshot,
  restoreBoardSnapshot: mocks.restoreSnapshot,
}));
vi.mock("@/lib/recommendation/reassess", () => ({ reassessProjectRecommendations: mocks.reassess }));

import { main, parseReanalyseArgs } from "../scripts/reanalyse-all";

const initialExitCode = process.exitCode;

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  mocks.findSites.mockResolvedValue([]);
  mocks.count.mockResolvedValue(0);
  mocks.takeSnapshot.mockResolvedValue({ sites: [] });
  mocks.restoreSnapshot.mockResolvedValue({ restored: 0, skipped: [], conflicts: [] });
});

afterEach(() => {
  process.exitCode = initialExitCode;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("reanalyse-all CLI parsing", () => {
  it.each([
    ["unknown option", ["--apply", "--snapshot", "snap.json", "--sitee", "site-a"]],
    ["positional argument", ["--apply", "--snapshot", "snap.json", "site-a"]],
    ["duplicate option", ["--apply", "--snapshot", "one.json", "--snapshot=two.json"]],
    ["empty snapshot", ["--apply", "--snapshot=  "]],
    ["empty site", ["--dry-run", "--site="]],
    ["empty restore", ["--restore=", "--all"]],
    ["missing option value", ["--apply", "--snapshot"]],
    ["conflicting modes", ["--dry-run", "--apply", "--snapshot", "snap.json"]],
    ["site and all", ["--restore", "snap.json", "--site", "site-a", "--all"]],
    ["all outside restore", ["--apply", "--snapshot", "snap.json", "--all"]],
    ["snapshot outside apply", ["--dry-run", "--snapshot", "snap.json"]],
    ["restore without scope", ["--restore", "snap.json"]],
    ["restore and snapshot", ["--restore", "snap.json", "--all", "--snapshot", "other.json"]],
  ] as const)("rejects %s before opening Prisma", async (_name, args) => {
    await expect(main([...args])).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("accepts space and equals forms and keeps apply fleet-wide by default", () => {
    expect(parseReanalyseArgs(["--apply", "--snapshot", "snap.json"])).toMatchObject({
      apply: true, snapshotPath: "snap.json", onlySite: undefined, all: false,
    });
    expect(parseReanalyseArgs(["--apply", "--snapshot=snap.json", "--site=site-a"])).toMatchObject({
      apply: true, snapshotPath: "snap.json", onlySite: "site-a",
    });
    expect(parseReanalyseArgs(["--restore=snap.json", "--site", "site-a"])).toMatchObject({
      restorePath: "snap.json", onlySite: "site-a",
    });
  });
});

it("passes apply site scope to selection and snapshot and disconnects", async () => {
  await main(["--apply", "--snapshot=snap.json", "--site=site-a"]);
  expect(mocks.findSites).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: "site-a" }),
  }));
  expect(mocks.takeSnapshot).toHaveBeenCalledWith(expect.anything(), "snap.json", { siteId: "site-a" });
  expect(mocks.disconnect).toHaveBeenCalledOnce();
});

it("uses explicit all scope for restore and disconnects even on restore failure", async () => {
  mocks.restoreSnapshot.mockRejectedValueOnce(new Error("restore failed"));
  await expect(main(["--restore=snap.json", "--all"])).rejects.toThrow("restore failed");
  expect(mocks.restoreSnapshot).toHaveBeenCalledWith(expect.anything(), "snap.json", { all: true });
  expect(mocks.disconnect).toHaveBeenCalledOnce();
});
