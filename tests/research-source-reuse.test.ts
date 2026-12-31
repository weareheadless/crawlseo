import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  claims: new Map<string, { owner: string; leaseExpiresAt: Date }>(),
  identities: [] as Array<{ projectId: string; provider: string; normalizedUrl: string; currentHash: string | null; observations: Array<Record<string, unknown>> }>,
  creates: [] as Array<Record<string, unknown>>,
  observations: [] as Array<{ run: { projectId: string; siteId: string }; provider: string } & Record<string, unknown>>,
  sourceId: 0,
  bundleOwner: true,
  bundleActive: true,
  run: { id: "run", projectId: "p1", promptVersion: "ordinary" } as { id: string; projectId: string; promptVersion: string } | null,
  runUpdates: [] as Array<Record<string, unknown>>,
  identityUpserts: [] as Array<Record<string, unknown>>,
  bundleFindWhere: [] as Array<Record<string, unknown>>,
  sourceFindFirstCalls: 0,
}));

vi.mock("@/lib/db", () => ({ db: {
  $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback({
    $queryRaw: vi.fn(async () => state.bundleOwner ? [{ id: "s1" }] : []),
    researchSourceIdentity: {
      upsert: vi.fn(async (args: { where: { projectId_provider_normalizedUrl: { projectId: string; provider: string; normalizedUrl: string } }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        state.identityUpserts.push(args);
        const { where, create, update } = args;
        const key = where.projectId_provider_normalizedUrl;
        let identity = state.identities.find((item) => item.projectId === key.projectId && item.provider === key.provider && item.normalizedUrl === key.normalizedUrl);
        if (!identity) { identity = { id: `identity-${state.identities.length + 1}`, ...create, observations: [] } as unknown as typeof state.identities[number]; state.identities.push(identity); }
        else Object.assign(identity, update);
        return identity;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => { const row = state.identities.find((item) => (item as unknown as { id: string }).id === where.id); if (row) Object.assign(row, data); }),
    },
    researchSource: {
      findFirst: vi.fn(async ({ where }: { where: { runId: string; contentHash?: string; url?: string } }) => {
        state.sourceFindFirstCalls += 1;
        const row = state.creates.find((item) => item.runId === where.runId &&
          (where.contentHash ? item.contentHash === where.contentHash : item.url === where.url));
        return row ? {
          id: row.id, provider: row.provider, url: row.url, title: row.title, community: row.community,
          publishedAt: row.publishedAt, excerpt: row.excerpt, contentHash: row.contentHash,
        } : null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const observation = { id: `src-${++state.sourceId}`, ...data, retrievedAt: data.retrievedAt ?? new Date() };
        state.creates.push(observation);
        const identity = state.identities.find((item) => (item as unknown as { id: string }).id === data.identityId);
        identity?.observations.push(observation);
        return { id: observation.id, provider: data.provider, url: data.url, title: data.title, community: data.community, publishedAt: data.publishedAt, excerpt: data.excerpt, contentHash: data.contentHash };
      }),
    },
    researchRun: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { state.runUpdates.push(data); }),
      findUnique: vi.fn(async () => state.run),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        state.bundleFindWhere.push(where);
        return state.bundleActive ? { id: "run" } : null;
      }),
    },
  })),
  researchDispatchClaim: {
    createMany: vi.fn(async ({ data }: { data: Array<{ projectId: string; provider: string; requestKey: string; owner: string; leaseExpiresAt: Date }> }) => {
      const row = data[0]!; const key = `${row.projectId}:${row.provider}:${row.requestKey}`;
      if (state.claims.has(key)) return { count: 0 };
      state.claims.set(key, { owner: row.owner, leaseExpiresAt: row.leaseExpiresAt }); return { count: 1 };
    }),
    updateMany: vi.fn(async ({ where, data }: { where: { projectId: string; provider: string; requestKey: string; owner?: string; leaseExpiresAt?: { lte: Date } }; data: { owner?: string; leaseExpiresAt: Date } }) => {
      const key = `${where.projectId}:${where.provider}:${where.requestKey}`; const current = state.claims.get(key);
      if (!current || (where.owner && where.owner !== current.owner) || (where.leaseExpiresAt && current.leaseExpiresAt > where.leaseExpiresAt.lte)) return { count: 0 };
      state.claims.set(key, { owner: data.owner ?? current.owner, leaseExpiresAt: data.leaseExpiresAt }); return { count: 1 };
    }),
  },
  researchSource: { findMany: vi.fn(async ({ where }: { where: { run: { projectId: string; siteId: string }; provider: string } }) =>
    state.observations.filter((row) =>
      row.run.projectId === where.run.projectId && row.run.siteId === where.run.siteId && row.provider === where.provider)) },
} }));

import { claimResearchDispatch, releaseResearchDispatch, reusableResearchSources, saveResearchSources } from "@/lib/research/service";

const scope = { projectId: "p1", siteId: "s1", provider: "news", queries: ["topic"], recencyDays: 30, excludedDomains: [] };
const observation = (overrides: Record<string, unknown> = {}) => ({
  run: { projectId: "p1", siteId: "s1" }, provider: "news", url: "https://example.com/news", contentHash: "h1",
  retrievedAt: new Date(), publishedAt: new Date(), title: "Headline", metadata: { query: "topic" }, ...overrides,
});

describe("site-scoped research reuse coordination", () => {
  beforeEach(() => {
    state.claims.clear(); state.identities = []; state.creates = []; state.observations = []; state.sourceId = 0;
    state.bundleOwner = true; state.bundleActive = true; state.run = { id: "run", projectId: "p1", promptVersion: "ordinary" };
    state.runUpdates = []; state.identityUpserts = []; state.bundleFindWhere = []; state.sourceFindFirstCalls = 0;
    vi.clearAllMocks();
  });

  it("allows only one simultaneous database-backed dispatch claim", async () => {
    let dispatches = 0;
    const run = async () => {
      const owner = await claimResearchDispatch("p1", "s1", "news", "same query");
      if (owner) dispatches += 1;
      return owner;
    };
    const owners = await Promise.all([run(), run()]);
    expect(owners.filter(Boolean)).toHaveLength(1);
    expect(dispatches).toBe(1);
    expect(await claimResearchDispatch("p1", "s2", "news", "same query")).toBeTruthy();
  });

  it("does not reuse another site or project's observation, even for the same URL", async () => {
    state.observations = [
      observation({ run: { projectId: "p2", siteId: "s1" }, contentHash: "wrong-project" }),
      observation({ run: { projectId: "p1", siteId: "s2" }, contentHash: "wrong-site" }),
      observation({ metadata: { query_keys: ["topic"] } }),
    ];
    expect(await reusableResearchSources(scope)).toMatchObject([{ contentHash: "h1", metadata: { query: "topic", reused: true } }]);
  });

  it("does not treat the identity's other observations as a query match for this site", async () => {
    state.observations = [
      observation({ run: { projectId: "p1", siteId: "s2" } }),
      observation({ metadata: { query: "different topic" } }),
    ];
    expect(await reusableResearchSources(scope)).toEqual([]);
  });

  it("does not reuse stale or excluded observations", async () => {
    state.observations = [
      observation({ retrievedAt: new Date("2020-01-01") }),
      observation({ url: "https://excluded.com/post" }),
    ];
    expect(await reusableResearchSources({ ...scope, excludedDomains: ["excluded.com"] })).toEqual([]);
  });

  it("releases an owned claim so a waiting retry can acquire it", async () => {
    const first = await claimResearchDispatch("p1", "s1", "news", "topic");
    expect(first).toBeTruthy();
    await releaseResearchDispatch("p1", "s1", "news", "topic", first!);
    expect(await claimResearchDispatch("p1", "s1", "news", "topic")).toBeTruthy();
  });

  it("creates a new immutable observation on changed content while retaining the previous mapping", async () => {
    const input = (contentHash: string) => [{ provider: "reddit_rss", url: "https://example.com/a?utm_source=x", title: "t", excerpt: contentHash, contentHash,
      metadata: { reddit_id: "source-1", query: "topic" } }];
    await saveResearchSources("run", input("hash-1"));
    await saveResearchSources("run", input("hash-2"));
    expect(state.identities).toHaveLength(1);
    expect(state.identities[0]?.currentHash).toBe("hash-2");
    expect(state.identities[0]?.observations.map((item) => item.contentHash)).toEqual(["hash-1", "hash-2"]);
  });

  const authority = {
    projectId: "p1", siteId: "s1", domain: "example.test", month: "2026-11",
    runId: "run", attemptToken: "attempt-1", approval: "owner-ref",
  };
  const bundleSource = [{ provider: "news", url: "https://example.com/bundle", title: "Bundle source", contentHash: "bundle-hash" }];

  it.each([
    ["missing authority", { ...authority, approval: "" }, true],
    ["stale authority", { ...authority, attemptToken: "old-attempt" }, false],
  ])("rejects %s before source or identity writes", async (_label, suppliedAuthority, active) => {
    state.bundleActive = active;
    await expect(saveResearchSources("run", bundleSource, suppliedAuthority)).rejects.toThrow(/No active approved bundle/);
    expect(state.creates).toHaveLength(0);
    expect(state.identities).toHaveLength(0);
    expect(state.identityUpserts).toHaveLength(0);
    expect(state.runUpdates).toHaveLength(0);
  });

  it("rejects changed site ownership before source or identity writes", async () => {
    state.bundleOwner = false;
    await expect(saveResearchSources("run", bundleSource, authority)).rejects.toThrow(/Bundle source owner changed/);
    expect(state.creates).toHaveLength(0);
    expect(state.identities).toHaveLength(0);
    expect(state.identityUpserts).toHaveLength(0);
    expect(state.runUpdates).toHaveLength(0);
  });

  it("rejects a mismatched run id before source or identity writes", async () => {
    await expect(saveResearchSources("another-run", bundleSource, authority)).rejects.toThrow(/Bundle source owner changed/);
    expect(state.creates).toHaveLength(0);
    expect(state.identities).toHaveLength(0);
    expect(state.identityUpserts).toHaveLength(0);
    expect(state.runUpdates).toHaveLength(0);
  });

  it("accepts active bundle authority under transaction and counts only newly created rows", async () => {
    const first = await saveResearchSources("run", bundleSource, authority);
    const second = await saveResearchSources("run", bundleSource, authority);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(state.creates).toHaveLength(1);
    expect(state.identityUpserts).toHaveLength(2);
    expect(state.runUpdates).toEqual([{ sourceCount: { increment: 1 } }]);
    expect(state.bundleFindWhere[0]).toMatchObject({
      id: authority.runId,
      projectId: authority.projectId,
      siteId: authority.siteId,
      kind: "SEO",
      status: "RUNNING",
      promptVersion: "monthly-bundle-v1",
      AND: [
        { brief: { path: ["attemptToken"], equals: authority.attemptToken } },
        { brief: { path: ["approvalReference"], equals: authority.approval } },
        { brief: { path: ["domain"], equals: authority.domain } },
      ],
    });
  });

  it("preserves ordinary run writes without bundle authority", async () => {
    await saveResearchSources("run", bundleSource);
    expect(state.creates).toHaveLength(1);
    expect(state.identityUpserts).toHaveLength(1);
    expect(state.runUpdates).toEqual([{ sourceCount: { increment: 1 } }]);
  });
});
