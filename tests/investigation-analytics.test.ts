import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { readAnalyticsHistory } from "@/lib/research/investigation-analytics";

const scope = {
  projectId: "project-1",
  siteId: "site-1",
  cutoff: new Date("2026-12-01T00:00:00.000Z"),
};

function database(overrides: Record<string, unknown> = {}) {
  const client = {
    site: { findFirst: vi.fn(async () => ({ id: scope.siteId })) },
    analyticsSnapshot: {
      count: vi.fn(async () => 1),
      findMany: vi.fn(async () => [{
        id: "ga4-1",
        source: "GA4",
        periodStart: new Date("2026-11-23T00:00:00Z"),
        periodEnd: new Date("2026-11-29T23:59:59.999Z"),
        capturedAt: new Date("2026-11-30T02:00:00Z"),
        data: {
          dimensions: [{ name: "landingPage", value: "/zero" }],
          metrics: [{ name: "sessions", value: "0" }, { name: "keyEvents", value: "0" }],
        },
      }]),
    },
    ...overrides,
  };
  return client as unknown as PrismaClient & typeof client;
}

describe("readAnalyticsHistory", () => {
  it("returns raw GA4 snapshots and guards both observation and capture times", async () => {
    const db = database();
    const result = await readAnalyticsHistory(db, scope, "ga4", 20);

    expect(result).toMatchObject({
      total: 1,
      rows: [{
        id: "ga4-1",
        source: "GA4",
        data: {
          dimensions: [{ name: "landingPage", value: "/zero" }],
          metrics: [{ name: "sessions", value: "0" }, { name: "keyEvents", value: "0" }],
        },
      }],
    });
    expect(db.analyticsSnapshot.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        siteId: scope.siteId,
        source: "GA4",
        periodStart: { lte: scope.cutoff },
        periodEnd: { lte: scope.cutoff },
        capturedAt: { lte: scope.cutoff },
      }),
      orderBy: [{ periodEnd: "desc" }, { capturedAt: "desc" }, { id: "desc" }],
      skip: 20,
      take: 20,
    }));
  });

  it("rejects invalid offsets and inactive or mismatched site ownership", async () => {
    const db = database({ site: { findFirst: vi.fn(async () => null) } });
    await expect(readAnalyticsHistory(db, scope, "ga4", -1)).rejects.toThrow("Invalid analytics offset");
    await expect(readAnalyticsHistory(db, scope, "gsc", 0)).rejects.toThrow("Invalid analytics scope");
    expect(db.analyticsSnapshot.findMany).not.toHaveBeenCalled();
  });
});
