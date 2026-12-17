import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { JobKind, IntegrationProvider } from "@prisma/client";
import { db } from "@/lib/db";
import { encryptCredential } from "@/lib/encryption";
import { authenticateServiceToken } from "@/lib/auth/service-credentials";
import {
  ensurePlatformTenant,
  retirePlatformTenant,
  retirePlatformSite,
  upsertPlatformSite,
  platformExternalId,
} from "@/lib/platform/tenant-provisioning";
import { connectPlatformSiteGoogle } from "@/lib/platform/google-connect";
import type { PlatformGoogleApi } from "@/lib/integrations/google/platform-api";

const enabled = process.env.RUN_PLATFORM_TENANT_DB_TESTS === "1";
const fixtureDatabase = (() => {
  try {
    const url = new URL(process.env.DATABASE_URL ?? "");
    return url.protocol.startsWith("postgres") &&
      new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(url.hostname) &&
      url.username === "codex" &&
      url.pathname.slice(1).endsWith("_validation");
  } catch {
    return false;
  }
})();
if (enabled && !fixtureDatabase) {
  throw new Error("RUN_PLATFORM_TENANT_DB_TESTS requires the disposable local codex _validation PostgreSQL database");
}

const dbDescribe = enabled ? describe : describe.skip;
const ownedOrganizations = new Set<string>();

dbDescribe("platform tenant provisioning on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await db.$connect();
  });

  afterEach(async () => {
    for (const organization of ownedOrganizations) {
      await db.workspace.deleteMany({ where: { externalOrganizationId: organization } });
    }
    ownedOrganizations.clear();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("provisions, reissues, attaches sites, grants Google and retires with counts", async () => {
    vi.stubEnv("CREDENTIAL_ENCRYPTION_KEY", "platform-postgres-integration-only-key");
    const suffix = randomUUID().replaceAll("-", "");
    const customerId = `cust_${suffix}`;
    const otherCustomer = `cust_other_${suffix}`;
    ownedOrganizations.add(platformExternalId(customerId));
    ownedOrganizations.add(platformExternalId(otherCustomer));

    const first = await ensurePlatformTenant({ customerId, name: "Fixture Tenant" });
    expect(first.created).toBe(true);
    expect(first.credential?.token.startsWith("cseo_")).toBe(true);
    expect(first.credential?.prefix).toBe(first.credential!.token.slice(0, 12));
    expect(first.credential?.scopes).toEqual(["project:read", "document:read", "document:write"]);
    const project = await db.project.findUniqueOrThrow({
      where: { id: first.projectId },
      include: { workspace: true },
    });
    expect(project.externalProjectId).toBe(`platform:${customerId}`);
    expect(project.workspace.externalOrganizationId).toBe(`platform:${customerId}`);

    const replay = await ensurePlatformTenant({ customerId, name: "Fixture Tenant" });
    expect(replay.created).toBe(false);
    expect(replay.credential).toBeUndefined();
    expect(replay.projectId).toBe(first.projectId);

    const oldToken = first.credential!.token;
    const reissued = await ensurePlatformTenant({ customerId, name: "Fixture Tenant", reissue: true });
    expect(reissued.credential).toBeDefined();
    expect(reissued.credential!.token).not.toBe(oldToken);
    await expect(authenticateServiceToken(oldToken)).rejects.toThrow();
    await expect(authenticateServiceToken(reissued.credential!.token)).resolves.toMatchObject({
      projectId: first.projectId,
      workspaceId: first.workspaceId,
      scopes: ["project:read", "document:read", "document:write"],
    });
    expect(await db.serviceCredential.count({
      where: { servicePrincipal: { projectId: first.projectId }, revokedAt: null },
    })).toBe(1);
    expect(await db.serviceCredential.count({
      where: { servicePrincipal: { projectId: first.projectId }, revokedAt: { not: null } },
    })).toBe(1);

    const site = await upsertPlatformSite({
      customerId,
      siteRef: "dash_site",
      url: "https://www.example.com/",
      name: "Main site",
    });
    expect(site).toMatchObject({ created: true, crawlQueued: true, vitalsQueued: true });
    expect(await db.site.findUniqueOrThrow({ where: { id: site.siteId } })).toMatchObject({
      projectId: first.projectId,
      siteRef: "dash_site",
      domain: "www.example.com",
    });
    const firstJobs = await db.job.findMany({ where: { siteId: site.siteId }, orderBy: { kind: "asc" } });
    expect(firstJobs.map((job) => job.kind).sort()).toEqual([JobKind.CRAWL, JobKind.VITALS_SYNC].sort());
    expect(firstJobs.every((job) => job.projectId === first.projectId && job.status === "PENDING")).toBe(true);

    const siteReplay = await upsertPlatformSite({
      customerId,
      siteRef: "dash_site",
      url: "https://www.example.com/",
    });
    expect(siteReplay).toEqual({ siteId: site.siteId, created: false, crawlQueued: false, vitalsQueued: false });
    expect(await db.job.count({ where: { siteId: site.siteId } })).toBe(2);

    const siteChanged = await upsertPlatformSite({
      customerId,
      siteRef: "dash_site",
      url: "https://example.com/",
    });
    expect(siteChanged).toEqual({ siteId: site.siteId, created: false, crawlQueued: true, vitalsQueued: true });
    expect(await db.site.findUniqueOrThrow({ where: { id: site.siteId }, select: { domain: true } }))
      .toEqual({ domain: "example.com" });
    expect(await db.job.count({ where: { siteId: site.siteId } })).toBe(4);

    const other = await ensurePlatformTenant({ customerId: otherCustomer, name: "Other Tenant" });
    await expect(upsertPlatformSite({
      customerId: otherCustomer,
      siteRef: "other_site",
      url: "https://example.com/",
    })).rejects.toMatchObject({ status: 409 });

    const platformWorkspace = await db.workspace.upsert({
      where: { externalOrganizationId: "platform" },
      create: { externalOrganizationId: "platform", name: "Platform" },
      update: {},
      select: { id: true },
    });
    ownedOrganizations.add("platform");
    await db.googleConnection.create({
      data: {
        workspaceId: platformWorkspace.id,
        type: "SERVICE_ACCOUNT",
        label: `platform-google-${suffix}`,
        encryptedCredentials: encryptCredential(JSON.stringify({
          client_email: "platform@example.iam.gserviceaccount.com",
          private_key: "-----BEGIN PRIVATE KEY-----\nfake-key\n-----END PRIVATE KEY-----",
          project_id: "platform-test",
        })),
        scopes: [],
        metadata: { clientEmail: "platform@example.iam.gserviceaccount.com" },
      },
    });

    const api: PlatformGoogleApi = {
      searchConsoleSiteReadable: vi.fn(async () => ({ ok: true as const })),
      analyticsPropertyReadable: vi.fn(async () => ({ ok: true as const })),
      analyticsWebStreamUrls: vi.fn(async () => ({ ok: true as const, urls: ["https://www.example.com/"] })),
    };
    const granted = await connectPlatformSiteGoogle({
      customerId,
      siteRef: "dash_site",
      gscProperty: "sc-domain:example.com",
      ga4Property: "properties/551030734",
    }, { api });
    expect(granted).toEqual({
      gsc: { status: "granted" },
      ga4: { status: "granted" },
    });
    const grants = await db.integrationGrant.findMany({
      where: { projectId: first.projectId, siteId: site.siteId },
      orderBy: { provider: "asc" },
    });
    expect(grants).toHaveLength(2);
    expect(grants.find((grant) => grant.provider === IntegrationProvider.GOOGLE_SEARCH_CONSOLE)).toMatchObject({
      externalResourceId: "sc-domain:example.com",
      status: "ACTIVE",
    });
    expect(grants.find((grant) => grant.provider === IntegrationProvider.GOOGLE_ANALYTICS)).toMatchObject({
      externalResourceId: "551030734",
      status: "ACTIVE",
    });
    expect(await db.site.findUniqueOrThrow({ where: { id: site.siteId }, select: { gscProperty: true } }))
      .toEqual({ gscProperty: "sc-domain:example.com" });
    expect(await db.job.count({
      where: { siteId: site.siteId, kind: { in: [JobKind.GSC_SYNC, JobKind.GA4_SYNC] } },
    })).toBe(2);

    const refused = await connectPlatformSiteGoogle({
      customerId,
      siteRef: "dash_site",
      gscProperty: "sc-domain:other.example",
      ga4Property: "999999",
    }, {
      api: {
        searchConsoleSiteReadable: vi.fn(async () => ({ ok: true as const })),
        analyticsPropertyReadable: vi.fn(async () => ({ ok: true as const })),
        analyticsWebStreamUrls: vi.fn(async () => ({ ok: true as const, urls: ["https://elsewhere.example/"] })),
      },
    });
    expect(refused.gsc?.status).toBe("refused");
    expect(refused.ga4?.status).toBe("refused");
    expect(await db.integrationGrant.count({ where: { projectId: first.projectId, siteId: site.siteId } })).toBe(2);

    // A second site is retired individually, then the tenant deletes with counts.
    const siteTwo = await upsertPlatformSite({
      customerId,
      siteRef: "dash_site_two",
      url: "https://second.example/",
    });
    const retiredSite = await retirePlatformSite({ customerId, siteRef: "dash_site_two" });
    expect(retiredSite).toEqual({ siteId: siteTwo.siteId, retired: true });
    expect(await db.site.findUniqueOrThrow({ where: { id: siteTwo.siteId }, select: { retiredAt: true } }))
      .toMatchObject({ retiredAt: expect.any(Date) });

    const deleted = await retirePlatformTenant(customerId);
    expect(deleted).toEqual({
      retired: { project: 1, sites: 1, credentials: 1, grants: 2 },
    });
    expect(await db.project.findUniqueOrThrow({ where: { id: first.projectId }, select: { retiredAt: true } }))
      .toMatchObject({ retiredAt: expect.any(Date) });
    expect(await db.site.findUniqueOrThrow({ where: { id: site.siteId }, select: { retiredAt: true } }))
      .toMatchObject({ retiredAt: expect.any(Date) });
    expect(await db.serviceCredential.count({
      where: { servicePrincipal: { projectId: first.projectId }, revokedAt: null },
    })).toBe(0);
    expect(await db.integrationGrant.count({
      where: { projectId: first.projectId, status: { not: "REVOKED" } },
    })).toBe(0);
    expect(await db.job.count({
      where: { projectId: first.projectId, status: { in: ["PENDING", "RUNNING"] } },
    })).toBe(0);

    const deletedAgain = await retirePlatformTenant(customerId);
    expect(deletedAgain).toEqual({
      retired: { project: 0, sites: 0, credentials: 0, grants: 0 },
    });
    expect(other.created).toBe(true);
  }, 60_000);
});
