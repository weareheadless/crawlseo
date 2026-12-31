import { describe, expect, it, vi } from "vitest";

import {
  consumesBundle,
  mapStaleness,
  matchesMapScope,
  readLatestTopicMapStaleness,
  readTopicMapStaleness,
  usableTopicMap,
} from "@/lib/research/map-staleness";
import type { TopicMap } from "@/lib/research/topic-map";

const completion = "2026-11-05T05:57:00.000Z";
const revision = {
  siteId: "site-1",
  projectId: "project-1",
  domain: "example.test",
  month: "2026-11",
  bundleRunId: "bundle-1",
  bundleCompletedAt: completion,
};

function topicMap(overrides: Partial<TopicMap> = {}): TopicMap {
  return {
    siteId: revision.siteId,
    projectId: revision.projectId,
    domain: "example.test",
    month: revision.month,
    generatedAt: "2026-11-05T06:00:00.000Z",
    inputs: { bundleRunId: revision.bundleRunId, bundleCompletedAt: completion },
    clusters: [{ slug: "topic-one", queries: ["query one"], pages: [] }],
    marketScope: { kind: "national", country: "US" },
    ...overrides,
  } as TopicMap;
}

describe("map staleness", () => {
  it("is current when the consumed bundle id and completion revision match", () => {
    expect(mapStaleness({
      mapBundleRunId: "bundle-1",
      mapBundleCompletedAt: completion,
      latestBundleRunId: "bundle-1",
      latestBundleCompletedAt: new Date(completion),
      latestBundleStatus: "COMPLETED",
    })).toBe("current");
  });

  it("is stale when the same bundle id has a newer completion revision", () => {
    expect(mapStaleness({
      mapBundleRunId: "bundle-1",
      mapBundleCompletedAt: completion,
      latestBundleRunId: "bundle-1",
      latestBundleCompletedAt: new Date("2026-11-06T08:15:00.000Z"),
      latestBundleStatus: "COMPLETED",
    })).toBe("stale");
  });

  it("is stale when a different completed bundle exists than the one the map consumed", () => {
    expect(mapStaleness({
      mapBundleRunId: "bundle-1",
      mapBundleCompletedAt: completion,
      latestBundleRunId: "bundle-2",
      latestBundleCompletedAt: new Date("2026-11-06T08:15:00.000Z"),
      latestBundleStatus: "COMPLETED",
    })).toBe("stale");
  });

  it("reports no-bundle when no evidence-producing bundle exists", () => {
    expect(mapStaleness({
      mapBundleRunId: null,
      mapBundleCompletedAt: null,
      latestBundleRunId: null,
      latestBundleCompletedAt: null,
      latestBundleStatus: null,
    })).toBe("no-bundle");
  });

  it("treats an unproven or malformed consumed revision as stale", () => {
    expect(mapStaleness({
      mapBundleRunId: "bundle-1",
      mapBundleCompletedAt: "not-a-date",
      latestBundleRunId: "bundle-1",
      latestBundleCompletedAt: new Date(completion),
      latestBundleStatus: "COMPLETED",
    })).toBe("stale");
  });

  it("requires a non-empty usable map with matching site, project, month, and scope shape", () => {
    expect(usableTopicMap(topicMap(), revision)).toBe(true);
    expect(usableTopicMap(topicMap({ domain: "other.test" }), revision)).toBe(false);
    expect(usableTopicMap(topicMap({ projectId: "other-project" }), revision)).toBe(false);
    expect(usableTopicMap(topicMap({ siteId: "other-site" }), revision)).toBe(false);
    expect(usableTopicMap(topicMap({ month: "2026-10" }), revision)).toBe(false);
    expect(usableTopicMap(topicMap({ clusters: [] }), revision)).toBe(false);
    expect(usableTopicMap(topicMap({ marketScope: null as never }), revision)).toBe(true);
  });

  it("consumes only the exact scoped bundle revision", () => {
    expect(consumesBundle(topicMap(), revision)).toBe(true);
    expect(consumesBundle(topicMap({ inputs: { bundleRunId: "bundle-1", bundleCompletedAt: "2026-11-06T08:15:00.000Z" } }), revision)).toBe(false);
    expect(consumesBundle(topicMap({ projectId: "other-project" }), revision)).toBe(false);
    expect(consumesBundle(topicMap({ domain: "other.test" }), revision)).toBe(false);
  });

  it("matches the active site's project and domain, not only its identifiers", () => {
    expect(matchesMapScope(topicMap(), revision)).toBe(true);
    expect(matchesMapScope(topicMap({ domain: "other.test" }), revision)).toBe(false);
    expect(matchesMapScope(topicMap({ projectId: "other-project" }), revision)).toBe(false);
  });

  it("scopes monthly map and bundle reads to the board site's project", async () => {
    const findFirst = vi.fn()
      .mockResolvedValueOnce({
        id: "map-run",
        report: { map: topicMap() },
        createdAt: new Date("2026-11-05T06:00:00.000Z"),
        status: "COMPLETED",
      })
      .mockResolvedValueOnce({
        id: "bundle-1",
        completedAt: new Date(completion),
        status: "COMPLETED",
        report: null,
      });
    const result = await readTopicMapStaleness(
      { researchRun: { findFirst } } as never,
      { siteId: revision.siteId, projectId: revision.projectId, domain: revision.domain, month: revision.month },
    );
    expect(result?.state).toBe("current");
    expect(findFirst).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({
        siteId: revision.siteId,
        projectId: revision.projectId,
        idempotencyKey: `topic-map:${revision.siteId}:${revision.month}`,
      }),
    }));
    expect(findFirst).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({
        siteId: revision.siteId,
        projectId: revision.projectId,
      }),
    }));
  });

  it("rejects a monthly run whose map belongs to another domain", async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: "map-run",
      report: { map: topicMap({ domain: "other.test" }) },
      createdAt: new Date("2026-11-05T06:00:00.000Z"),
      status: "COMPLETED",
    });
    const result = await readTopicMapStaleness(
      { researchRun: { findFirst } } as never,
      { siteId: revision.siteId, projectId: revision.projectId, domain: revision.domain, month: revision.month },
    );
    expect(result).toBeNull();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it("pins the latest board lookup to its project and rejects a mismatched domain without fallback", async () => {
    const findFirst = vi.fn().mockResolvedValueOnce({
      idempotencyKey: `topic-map:${revision.siteId}:2026-12`,
      brief: { month: "2026-12" },
      report: { map: topicMap({ month: "2026-12", domain: "other.test" }) },
    });
    const result = await readLatestTopicMapStaleness(
      { researchRun: { findFirst } } as never,
      { siteId: revision.siteId, projectId: revision.projectId, domain: revision.domain },
    );
    expect(result).toBeNull();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        siteId: revision.siteId,
        projectId: revision.projectId,
        idempotencyKey: { startsWith: `topic-map:${revision.siteId}:` },
      }),
    }));
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["report.bundle.domain", { report: { bundle: { domain: "other.test" } }, brief: { domain: "example.test" } }],
    ["brief.domain", { report: { bundle: { domain: "example.test" } }, brief: { domain: "other.test" } }],
  ])("board rejects conflicting %s even when the other receipt domain matches", async (_label, receipt) => {
    const findFirst = vi.fn()
      .mockResolvedValueOnce({
        id: "map-run",
        report: { map: topicMap() },
        createdAt: new Date("2026-11-05T06:00:00.000Z"),
        status: "COMPLETED",
      })
      .mockResolvedValueOnce({
        id: "bundle-1",
        completedAt: new Date(completion),
        status: "COMPLETED",
        ...receipt,
      });
    const result = await readTopicMapStaleness(
      { researchRun: { findFirst } } as never,
      { siteId: revision.siteId, projectId: revision.projectId, domain: revision.domain, month: revision.month },
    );
    expect(result).toBeNull();
    expect(findFirst).toHaveBeenCalledTimes(2);
  });
});
