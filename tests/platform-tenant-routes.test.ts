import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;

const state = vi.hoisted(() => {
  let nextId = 0;
  const id = (prefix: string) => `${prefix}_${++nextId}`;
  const rows = {
    workspaces: [] as Row[],
    projects: [] as Row[],
    sites: [] as Row[],
    principals: [] as Row[],
    credentials: [] as Row[],
    jobs: [] as Row[],
    grants: [] as Row[],
    connections: [] as Row[],
  };
  const now = () => new Date();
  const eqInsensitive = (value: string, target: string) =>
    value.toLowerCase() === target.toLowerCase();
  const matchDomain = (site: Row, domain: unknown) => {
    if (domain === undefined) return true;
    if (typeof domain === "string") return site.domain === domain;
    const wanted = (domain as { equals?: string; mode?: string }).equals ?? "";
    return (domain as { mode?: string }).mode === "insensitive"
      ? eqInsensitive(site.domain, wanted)
      : site.domain === wanted;
  };
  const matchSite = (site: Row, where: Row): boolean => {
    if (where.projectId !== undefined) {
      if (typeof where.projectId === "object" && where.projectId !== null) {
        if ("not" in where.projectId && site.projectId === where.projectId.not) return false;
      } else if (site.projectId !== where.projectId) return false;
    }
    if (where.id !== undefined) {
      if (typeof where.id === "object" && where.id !== null) {
        if ("not" in where.id && site.id === where.id.not) return false;
      } else if (site.id !== where.id) return false;
    }
    if (where.siteRef !== undefined && site.siteRef !== where.siteRef) return false;
    if (where.retiredAt === null && site.retiredAt !== null) return false;
    if (!matchDomain(site, where.domain)) return false;
    return true;
  };
  const matchProject = (project: Row, where: Row): boolean => {
    if (where.workspaceId !== undefined && project.workspaceId !== where.workspaceId) return false;
    if (where.externalProjectId !== undefined && project.externalProjectId !== where.externalProjectId) return false;
    if (where.workspace?.externalOrganizationId !== undefined) {
      const workspace = rows.workspaces.find((w) => w.id === project.workspaceId);
      if (!workspace || workspace.externalOrganizationId !== where.workspace.externalOrganizationId) return false;
    }
    if (where.id !== undefined && project.id !== where.id) return false;
    if (where.retiredAt === null && project.retiredAt !== null) return false;
    return true;
  };
  const matchJob = (job: Row, where: Row): boolean => {
    if (where.OR) {
      if (!(where.OR as Row[]).some((cond) => matchJob(job, cond))) return false;
    }
    if (where.projectId !== undefined && job.projectId !== where.projectId) return false;
    if (where.siteId !== undefined) {
      if (typeof where.siteId === "object" && where.siteId !== null) {
        if ("in" in where.siteId && !where.siteId.in.includes(job.siteId)) return false;
      } else if (job.siteId !== where.siteId) return false;
    }
    if (where.status !== undefined) {
      if (typeof where.status === "string") {
        if (job.status !== where.status) return false;
      } else if ("in" in where.status && !where.status.in.includes(job.status)) return false;
    }
    if (where.siteId === null && job.siteId !== null) return false;
    return true;
  };
  const matchGrant = (grant: Row, where: Row): boolean => {
    for (const key of ["connectionId", "projectId", "siteId", "provider", "externalResourceId"]) {
      if (where[key] !== undefined && grant[key] !== where[key]) return false;
    }
    if (where.status !== undefined) {
      if (typeof where.status === "string") {
        if (grant.status !== where.status) return false;
      } else if ("not" in where.status && grant.status === where.status.not) return false;
    }
    if (where.id !== undefined) {
      if (typeof where.id === "object" && where.id !== null) {
        if ("not" in where.id && grant.id === where.id.not) return false;
      } else if (grant.id !== where.id) return false;
    }
    return true;
  };
  const matchCredential = (credential: Row, where: Row): boolean => {
    if (where.servicePrincipalId !== undefined && credential.servicePrincipalId !== where.servicePrincipalId) return false;
    if (where.servicePrincipal?.projectId !== undefined) {
      const principal = rows.principals.find((p) => p.id === credential.servicePrincipalId);
      if (!principal || principal.projectId !== where.servicePrincipal.projectId) return false;
    }
    if (where.revokedAt === null && credential.revokedAt !== null) return false;
    if (where.id !== undefined && credential.id !== where.id) return false;
    return true;
  };
  const matchConnection = (connection: Row, where: Row): boolean => {
    if (where.id !== undefined && connection.id !== where.id) return false;
    if (where.workspaceId !== undefined && connection.workspaceId !== where.workspaceId) return false;
    if (where.status !== undefined && connection.status !== where.status) return false;
    if (where.type !== undefined) {
      if (typeof where.type === "string") {
        if (connection.type !== where.type) return false;
      } else if ("in" in where.type && !where.type.in.includes(connection.type)) return false;
    }
    return true;
  };

  const googleApi = {
    searchConsoleSiteReadable: vi.fn(async (_provider: unknown, _property: string): Promise<{ ok: boolean; reason?: string }> => ({ ok: true })),
    analyticsPropertyReadable: vi.fn(async (_provider: unknown, _propertyId: string): Promise<{ ok: boolean; reason?: string }> => ({ ok: true })),
    analyticsWebStreamUrls: vi.fn(async (_provider: unknown, _propertyId: string): Promise<{ ok: boolean; urls?: string[]; reason?: string }> => ({ ok: true, urls: ["https://www.example.com/"] })),
  };

  const client = {
    workspace: {
      findUnique: vi.fn(async ({ where }: Row) => rows.workspaces.find((w) => w.externalOrganizationId === where.externalOrganizationId) ?? null),
      update: vi.fn(async ({ where, data }: Row) => {
        const row = rows.workspaces.find((w) => w.id === where.id)!;
        Object.assign(row, data, { updatedAt: now() });
        return row;
      }),
      create: vi.fn(async ({ data }: Row) => {
        const row = { status: "ACTIVE", createdAt: now(), updatedAt: now(), ...data, id: id("workspace") };
        rows.workspaces.push(row);
        return row;
      }),
    },
    project: {
      findFirst: vi.fn(async ({ where }: Row) => {
        const row = rows.projects.find((p) => matchProject(p, where));
        if (!row) return null;
        const workspace = rows.workspaces.find((w) => w.id === row.workspaceId);
        return {
          ...row,
          workspace: workspace
            ? { externalOrganizationId: workspace.externalOrganizationId, name: workspace.name }
            : null,
        };
      }),
      findUnique: vi.fn(async ({ where }: Row) => rows.projects.find((p) => p.id === where.id) ?? null),
      findMany: vi.fn(async ({ where }: Row) => rows.projects.filter((p) => matchProject(p, where))),
      update: vi.fn(async ({ where, data }: Row) => {
        const row = rows.projects.find((p) => p.id === where.id)!;
        Object.assign(row, data, { updatedAt: now() });
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const matches = rows.projects.filter((p) => matchProject(p, where));
        for (const row of matches) Object.assign(row, data, { updatedAt: now() });
        return { count: matches.length };
      }),
      create: vi.fn(async ({ data }: Row) => {
        const row = { status: "ACTIVE", retiredAt: null, createdAt: now(), updatedAt: now(), ...data, id: id("project") };
        rows.projects.push(row);
        return row;
      }),
    },
    servicePrincipal: {
      findUnique: vi.fn(async ({ where }: Row) => rows.principals.find(
        (p) => p.projectId === where.projectId_name.projectId && p.name === where.projectId_name.name
      ) ?? null),
      update: vi.fn(async ({ where, data }: Row) => {
        const row = rows.principals.find((p) => p.id === where.id)!;
        Object.assign(row, data, { updatedAt: now() });
        return row;
      }),
      upsert: vi.fn(async ({ where, create, update }: Row) => {
        const key = where.projectId_name;
        let row = rows.principals.find((p) => p.projectId === key.projectId && p.name === key.name);
        if (row) Object.assign(row, update, { updatedAt: now() });
        else {
          row = { status: "ACTIVE", createdAt: now(), updatedAt: now(), ...create, id: id("principal") };
          rows.principals.push(row!);
        }
        return row!;
      }),
    },
    serviceCredential: {
      findUnique: vi.fn(async ({ where }: Row) => {
        if (where.issuanceIdempotencyKey !== undefined) {
          return rows.credentials.find((c) => c.issuanceIdempotencyKey === where.issuanceIdempotencyKey) ?? null;
        }
        if (where.tokenHash !== undefined) {
          return rows.credentials.find((c) => c.tokenHash === where.tokenHash) ?? null;
        }
        return null;
      }),
      create: vi.fn(async ({ data }: Row) => {
        if (rows.credentials.some((c) => c.issuanceIdempotencyKey === data.issuanceIdempotencyKey) ||
            rows.credentials.some((c) => c.tokenHash === data.tokenHash)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const row = {
          expiresAt: null,
          lastUsedAt: null,
          revokedAt: null,
          createdAt: now(),
          ...data,
          id: id("credential"),
        };
        rows.credentials.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: Row) => {
        const row = rows.credentials.find((c) => c.id === where.id)!;
        Object.assign(row, data);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const matches = rows.credentials.filter((c) => matchCredential(c, where));
        for (const row of matches) Object.assign(row, data);
        return { count: matches.length };
      }),
    },
    site: {
      findFirst: vi.fn(async ({ where }: Row) => rows.sites.find((s) => matchSite(s, where)) ?? null),
      findMany: vi.fn(async ({ where }: Row) => rows.sites.filter((s) => matchSite(s, where))),
      update: vi.fn(async ({ where, data }: Row) => {
        const row = rows.sites.find((s) => s.id === where.id)!;
        Object.assign(row, data, { updatedAt: now() });
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const matches = rows.sites.filter((s) => matchSite(s, where));
        for (const row of matches) Object.assign(row, data, { updatedAt: now() });
        return { count: matches.length };
      }),
      create: vi.fn(async ({ data }: Row) => {
        if (data.projectId && rows.sites.some((s) => s.projectId === data.projectId && s.domain === data.domain)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        if (data.projectId && data.siteRef && rows.sites.some((s) => s.projectId === data.projectId && s.siteRef === data.siteRef)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const row = {
          gscProperty: null,
          siteRef: null,
          retiredAt: null,
          userId: null,
          domainVerificationMethod: null,
          createdAt: now(),
          updatedAt: now(),
          ...data,
          id: id("site"),
        };
        rows.sites.push(row);
        return row;
      }),
    },
    job: {
      findUnique: vi.fn(async ({ where }: Row) => {
        const key = where.siteId_kind_idempotencyKey;
        return rows.jobs.find(
          (j) => j.siteId === key.siteId && j.kind === key.kind && j.idempotencyKey === key.idempotencyKey
        ) ?? null;
      }),
      findFirst: vi.fn(async ({ where }: Row) => rows.jobs.find((j) => matchJob(j, where)) ?? null),
      create: vi.fn(async ({ data }: Row) => {
        const row = {
          status: "PENDING",
          attempts: 0,
          lastErrorCode: null,
          createdAt: now(),
          updatedAt: now(),
          ...data,
          id: id("job"),
        };
        rows.jobs.push(row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const matches = rows.jobs.filter((j) => matchJob(j, where));
        for (const row of matches) Object.assign(row, data, { updatedAt: now() });
        return { count: matches.length };
      }),
    },
    integrationGrant: {
      findFirst: vi.fn(async ({ where }: Row) => rows.grants.find((g) => matchGrant(g, where)) ?? null),
      create: vi.fn(async ({ data }: Row) => {
        const row = {
          lastValidatedAt: null,
          lastSuccessfulAt: null,
          safeErrorCode: null,
          createdAt: now(),
          updatedAt: now(),
          ...data,
          id: id("grant"),
        };
        rows.grants.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: Row) => {
        const row = rows.grants.find((g) => g.id === where.id)!;
        Object.assign(row, data, { updatedAt: now() });
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const matches = rows.grants.filter((g) => matchGrant(g, where));
        for (const row of matches) Object.assign(row, data, { updatedAt: now() });
        return { count: matches.length };
      }),
    },
    googleConnection: {
      findUnique: vi.fn(async ({ where }: Row) => rows.connections.find((c) => matchConnection(c, where)) ?? null),
      findFirst: vi.fn(async ({ where }: Row) => rows.connections.find((c) => matchConnection(c, where)) ?? null),
    },
  };
  const db = {
    ...client,
    $transaction: vi.fn(async (run: (tx: typeof client) => unknown) => run(client)),
  };
  return { rows, client, db, googleApi };
});

vi.mock("@/lib/db", () => ({ db: state.db }));
// Covered by tests/platform-research-defaults.test.ts; this fake has no grant/policy tables.
const researchDefaults = vi.hoisted(() => vi.fn(async () => ({ grantCreated: false, policyCreated: false })));
vi.mock("@/lib/platform/research-defaults", () => ({ ensurePlatformResearchDefaults: researchDefaults }));
vi.mock("@/lib/integrations/google/platform-api", () => {
  class PlatformGoogleApi {}
  return {
    defaultPlatformGoogleApi: state.googleApi,
    PlatformGoogleApi,
  };
});

import { encryptCredential } from "@/lib/encryption";
import { hashServiceToken } from "@/lib/auth/service-credentials";
import { JobKind } from "@prisma/client";
import { PUT as putTenant, DELETE as deleteTenant } from "@/app/api/internal/platform/tenants/[customerId]/route";
import { POST as moveWorkspace } from "@/app/api/internal/platform/tenants/[customerId]/workspace/route";
import { POST as separateWorkspaces } from "@/app/api/internal/platform/workspaces/route";
import { PUT as putSite, DELETE as deleteSite } from "@/app/api/internal/platform/tenants/[customerId]/sites/[siteRef]/route";
import { POST as connectGoogle } from "@/app/api/internal/platform/tenants/[customerId]/sites/[siteRef]/google/route";
import { gscPropertyMatchesSite, ga4DefaultUriMatchesHost } from "@/lib/platform/google-connect";

const DASHBOARD_TOKEN = "dashboard-token-fake";
const COLLECTOR_TOKEN = "collector-token-fake";
const EVIDENCE_TOKEN = "evidence-token-fake";
const GATEWAY_TOKEN = "gateway-token-fake";

const ENV_NAMES = [
  "PLATFORM_INTERNAL_TOKEN",
  "COLLECTOR_CRAWLSEO_TOKEN",
  "EVIDENCE_CRAWLSEO_TOKEN",
  "WORKSPACE_GATEWAY_TOKEN",
  "CRAWLSEO_PLATFORM_GOOGLE_CONNECTION_ID",
  "CREDENTIAL_ENCRYPTION_KEY",
] as const;
const originalEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

function reset() {
  for (const list of Object.values(state.rows)) (list as Row[]).splice(0);
  state.client.workspace.findUnique.mockClear();
  state.client.workspace.update.mockClear();
  state.client.workspace.create.mockClear();
  state.client.project.findFirst.mockClear();
  state.client.project.findUnique.mockClear();
  state.client.project.findMany.mockClear();
  state.client.project.update.mockClear();
  state.client.project.updateMany.mockClear();
  state.client.project.create.mockClear();
  state.client.servicePrincipal.findUnique.mockClear();
  state.client.servicePrincipal.update.mockClear();
  state.client.servicePrincipal.upsert.mockClear();
  state.client.serviceCredential.findUnique.mockClear();
  state.client.serviceCredential.create.mockClear();
  state.client.serviceCredential.update.mockClear();
  state.client.serviceCredential.updateMany.mockClear();
  state.client.site.findFirst.mockClear();
  state.client.site.findMany.mockClear();
  state.client.site.update.mockClear();
  state.client.site.updateMany.mockClear();
  state.client.site.create.mockClear();
  state.client.job.findUnique.mockClear();
  state.client.job.findFirst.mockClear();
  state.client.job.create.mockClear();
  state.client.job.updateMany.mockClear();
  state.client.integrationGrant.findFirst.mockClear();
  state.client.integrationGrant.create.mockClear();
  state.client.integrationGrant.update.mockClear();
  state.client.integrationGrant.updateMany.mockClear();
  state.client.googleConnection.findUnique.mockClear();
  state.client.googleConnection.findFirst.mockClear();
  state.db.$transaction.mockClear();
  state.googleApi.searchConsoleSiteReadable.mockReset();
  state.googleApi.searchConsoleSiteReadable.mockResolvedValue({ ok: true });
  state.googleApi.analyticsPropertyReadable.mockReset();
  state.googleApi.analyticsPropertyReadable.mockResolvedValue({ ok: true });
  state.googleApi.analyticsWebStreamUrls.mockReset();
  state.googleApi.analyticsWebStreamUrls.mockResolvedValue({ ok: true, urls: ["https://www.example.com/"] });
}

beforeEach(() => {
  for (const name of ["PLATFORM_INTERNAL_TOKEN", "COLLECTOR_CRAWLSEO_TOKEN", "EVIDENCE_CRAWLSEO_TOKEN", "WORKSPACE_GATEWAY_TOKEN"] as const) {
    delete process.env[name];
  }
  process.env.PLATFORM_INTERNAL_TOKEN = DASHBOARD_TOKEN;
  process.env.COLLECTOR_CRAWLSEO_TOKEN = COLLECTOR_TOKEN;
  process.env.EVIDENCE_CRAWLSEO_TOKEN = EVIDENCE_TOKEN;
  process.env.WORKSPACE_GATEWAY_TOKEN = GATEWAY_TOKEN;
  delete process.env.CRAWLSEO_PLATFORM_GOOGLE_CONNECTION_ID;
  process.env.CREDENTIAL_ENCRYPTION_KEY = "platform-route-test-only-key";
  reset();
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (originalEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[name];
  }
});

function req(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = DASHBOARD_TOKEN
): Request {
  return new Request(`https://crawlseo.test/crawlseo/api/internal/platform/${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const tenantParams = (customerId: string) => ({ params: Promise.resolve({ customerId }) });
const siteParams = (customerId: string, siteRef: string) => ({
  params: Promise.resolve({ customerId, siteRef }),
});

async function createTenant(customerId = "cust_one", name = "Acme") {
  const response = await putTenant(req("PUT", `tenants/${customerId}`, { name }), tenantParams(customerId));
  expect(response.status).toBe(200);
  return (await response.json()) as {
    projectId: string;
    workspaceId: string;
    created: boolean;
    credential?: { token: string; prefix: string; scopes: string[] };
  };
}

async function createSite(customerId = "cust_one", siteRef = "site_1", url = "https://example.com/") {
  const response = await putSite(req("PUT", `tenants/${customerId}/sites/${siteRef}`, { url }), siteParams(customerId, siteRef));
  expect(response.status).toBe(200);
  return (await response.json()) as {
    siteId: string;
    created: boolean;
    crawlQueued: boolean;
    vitalsQueued: boolean;
  };
}

function seedPlatformGoogleConnection() {
  const workspace = {
    id: "workspace_platform",
    externalOrganizationId: "platform",
    name: "Platform",
    status: "ACTIVE",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const connection = {
    id: "connection_platform",
    workspaceId: workspace.id,
    type: "SERVICE_ACCOUNT",
    status: "ACTIVE",
    label: "platform-google-service-account",
    encryptedCredentials: encryptCredential(JSON.stringify({
      client_email: "platform@example.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nfake-key\n-----END PRIVATE KEY-----",
      project_id: "platform-test",
    })),
    metadata: { clientEmail: "platform@example.iam.gserviceaccount.com" },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  state.rows.workspaces.push(workspace);
  state.rows.connections.push(connection);
  return connection;
}

describe("platform tenant provisioning routes: auth", () => {
  it("accepts only the dashboard token; other valid callers are 403 and unrecognized is 401", async () => {
    await createTenant("cust_auth", "Auth");
    await putSite(req("PUT", "tenants/cust_auth/sites/site_1", { url: "https://auth.example/" }), siteParams("cust_auth", "site_1"))
      .catch(() => undefined);

    const calls: Array<() => Promise<Response>> = [
      () => putTenant(req("PUT", "tenants/cust_auth", { name: "Auth" }, COLLECTOR_TOKEN), tenantParams("cust_auth")),
      () => deleteTenant(req("DELETE", "tenants/cust_auth", undefined, EVIDENCE_TOKEN), tenantParams("cust_auth")),
      () => putSite(req("PUT", "tenants/cust_auth/sites/site_1", { url: "https://auth.example/" }, COLLECTOR_TOKEN), siteParams("cust_auth", "site_1")),
      () => deleteSite(req("DELETE", "tenants/cust_auth/sites/site_1", undefined, EVIDENCE_TOKEN), siteParams("cust_auth", "site_1")),
      () => connectGoogle(req("POST", "tenants/cust_auth/sites/site_1/google", { gscProperty: "sc-domain:auth.example" }, GATEWAY_TOKEN), siteParams("cust_auth", "site_1")),
    ];
    for (const call of calls) expect((await call()).status).toBe(403);

    const anonymous = await putTenant(req("PUT", "tenants/cust_auth", { name: "Auth" }, null), tenantParams("cust_auth"));
    expect(anonymous.status).toBe(401);
    const wrong = await deleteTenant(req("DELETE", "tenants/cust_auth", undefined, "not-a-token"), tenantParams("cust_auth"));
    expect(wrong.status).toBe(401);
  });
});

describe("PUT/DELETE platform tenant", () => {
  it("creates once, replays without rotating, and updates the name", async () => {
    const first = await createTenant("cust_1", "Acme One");
    expect(first.created).toBe(true);
    expect(first.credential).toBeDefined();
    expect(first.credential!.token.startsWith("cseo_")).toBe(true);
    expect(first.credential!.prefix).toBe(first.credential!.token.slice(0, 12));
    expect(first.credential!.scopes).toEqual(["project:read", "document:read", "document:write"]);

    const workspace = state.rows.workspaces.find((w) => w.externalOrganizationId === "platform:cust_1")!;
    const project = state.rows.projects.find((p) => p.id === first.projectId)!;
    expect(workspace.name).toBe("Acme One");
    expect(project.externalProjectId).toBe("platform:cust_1");
    expect(project.workspaceId).toBe(first.workspaceId);

    const replay = await createTenant("cust_1", "Acme One");
    expect(replay.created).toBe(false);
    expect(replay.projectId).toBe(first.projectId);
    expect(replay.workspaceId).toBe(first.workspaceId);
    expect(replay.credential).toBeUndefined();
    expect(state.rows.credentials).toHaveLength(1);

    const renamed = await createTenant("cust_1", "Acme Renamed");
    expect(renamed.created).toBe(false);
    expect(renamed.credential).toBeUndefined();
    expect(state.rows.projects.find((p) => p.id === first.projectId)!.name).toBe("Acme Renamed");
    expect(state.rows.workspaces.find((w) => w.id === first.workspaceId)!.name).toBe("Acme Renamed");
  });

  it("reissues with ?reissue=1, revoking the previous platform credential", async () => {
    const first = await createTenant("cust_2", "Acme Two");
    const oldToken = first.credential!.token;
    const oldRow = state.rows.credentials[0]!;

    const reissueResponse = await putTenant(
      req("PUT", "tenants/cust_2?reissue=1", { name: "Acme Two" }),
      tenantParams("cust_2")
    );
    expect(reissueResponse.status).toBe(200);
    const reissued = (await reissueResponse.json()) as {
      created: boolean;
      credential?: { token: string; prefix: string; scopes: string[] };
    };
    expect(reissued.created).toBe(false);
    expect(reissued.credential).toBeDefined();
    expect(reissued.credential!.token).not.toBe(oldToken);
    expect(reissued.credential!.prefix).toBe(reissued.credential!.token.slice(0, 12));
    expect(reissued.credential!.scopes).toEqual(["project:read", "document:read", "document:write"]);

    const rows = state.rows.credentials;
    expect(rows).toHaveLength(2);
    expect(oldRow.revokedAt).toBeInstanceOf(Date);
    const active = rows.find((c) => c.revokedAt === null)!;
    expect(active.tokenHash).toBe(hashServiceToken(reissued.credential!.token));
    expect(rows.find((c) => c.tokenHash === hashServiceToken(oldToken))!.revokedAt).toBeInstanceOf(Date);

    const replay = await createTenant("cust_2", "Acme Two");
    expect(replay.credential).toBeUndefined();
    expect(rows).toHaveLength(2);
  });

  it("deletes a tenant with counts, cancels queued jobs, and is idempotent", async () => {
    const tenant = await createTenant("cust_delete", "Delete Me");
    const siteA = await createSite("cust_delete", "site_a", "https://a.example/");
    const siteB = await createSite("cust_delete", "site_b", "https://b.example/");
    seedPlatformGoogleConnection();
    state.googleApi.analyticsWebStreamUrls.mockResolvedValue({ ok: true, urls: ["https://a.example/"] });
    const googleResponse = await connectGoogle(
      req("POST", "tenants/cust_delete/sites/site_a/google", {
        gscProperty: "sc-domain:a.example",
        ga4Property: "123456",
      }),
      siteParams("cust_delete", "site_a")
    );
    expect(googleResponse.status).toBe(200);

    state.rows.jobs.push({
      id: "job_completed",
      projectId: tenant.projectId,
      siteId: siteA.siteId,
      kind: JobKind.CRAWL,
      status: "COMPLETED",
      payload: {},
      idempotencyKey: "already-done",
      attempts: 1,
      maxAttempts: 3,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const pendingBefore = state.rows.jobs.filter((j) => j.status === "PENDING").length;

    const response = await deleteTenant(req("DELETE", "tenants/cust_delete"), tenantParams("cust_delete"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      retired: { project: 1, sites: 2, credentials: 1, grants: 2 },
    });
    expect(state.rows.projects.find((p) => p.id === tenant.projectId)!.retiredAt).toBeInstanceOf(Date);
    expect(state.rows.sites.find((s) => s.id === siteA.siteId)!.retiredAt).toBeInstanceOf(Date);
    expect(state.rows.sites.find((s) => s.id === siteB.siteId)!.retiredAt).toBeInstanceOf(Date);
    expect(state.rows.credentials.every((c) => c.revokedAt instanceof Date)).toBe(true);
    expect(state.rows.grants.every((g) => g.status === "REVOKED")).toBe(true);
    expect(state.rows.jobs.filter((j) => j.status === "CANCELLED")).toHaveLength(pendingBefore);
    expect(state.rows.jobs.find((j) => j.id === "job_completed")!.status).toBe("COMPLETED");

    const second = await deleteTenant(req("DELETE", "tenants/cust_delete"), tenantParams("cust_delete"));
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      retired: { project: 0, sites: 0, credentials: 0, grants: 0 },
    });
  });
});

describe("platform tenant adoption", () => {
  function seedLegacyTenant(customerId: string, suffix: string, options: { retired?: boolean; externalProjectId?: string } = {}) {
    const legacyWorkspace = {
      id: `workspace_legacy_${suffix}`,
      externalOrganizationId: `helloada_${suffix}`,
      name: `Legacy workspace ${suffix}`,
      status: "ACTIVE",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const legacyProject = {
      id: `project_legacy_${suffix}`,
      workspaceId: legacyWorkspace.id,
      externalProjectId: options.externalProjectId ?? `helloada:legacy_${suffix}`,
      name: `Old Project ${suffix}`,
      status: "ACTIVE",
      retiredAt: options.retired ? new Date() : null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    state.rows.workspaces.push(legacyWorkspace);
    state.rows.projects.push(legacyProject);
    return { legacyWorkspace, legacyProject };
  }

  it("adopts a legacy project, keeps its workspace, records the old id and is idempotent", async () => {
    const { legacyWorkspace, legacyProject } = seedLegacyTenant("cust_adopt", "a");
    const legacySite = {
      id: "site_legacy",
      projectId: legacyProject.id,
      userId: null,
      domain: "legacy.example",
      gscProperty: "sc-domain:legacy.example",
      domainVerificationMethod: null,
      siteRef: null,
      retiredAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    state.rows.sites.push(legacySite);

    const response = await putTenant(
      req("PUT", "tenants/cust_adopt", { name: "Adopted Tenant", adoptProjectId: legacyProject.id }),
      tenantParams("cust_adopt")
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      projectId: string;
      workspaceId: string;
      created: boolean;
      adopted: boolean;
      credential?: unknown;
    };
    expect(body).toEqual({
      projectId: legacyProject.id,
      workspaceId: legacyWorkspace.id,
      created: false,
      adopted: true,
    });
    expect(body.credential).toBeUndefined();
    const project = state.rows.projects.find((p) => p.id === legacyProject.id)!;
    expect(project.externalProjectId).toBe("platform:cust_adopt");
    expect(project.adoptedFromExternalProjectId).toBe("helloada:legacy_a");
    expect(project.adoptedAt).toBeInstanceOf(Date);
    expect(project.name).toBe("Adopted Tenant");
    expect(project.workspaceId).toBe(legacyWorkspace.id);
    expect(state.rows.workspaces.find((w) => w.id === legacyWorkspace.id)!.externalOrganizationId).toBe("helloada_a");
    expect(state.rows.workspaces.find((w) => w.id === legacyWorkspace.id)!.name).toBe("Legacy workspace a");
    expect(state.rows.workspaces.some((w) => w.externalOrganizationId === "platform:cust_adopt")).toBe(false);

    // Repeating the same adoptProjectId against the now-existing platform project is ignored.
    const replay = await putTenant(
      req("PUT", "tenants/cust_adopt", { name: "Adopted Tenant", adoptProjectId: legacyProject.id }),
      tenantParams("cust_adopt")
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      projectId: legacyProject.id,
      workspaceId: legacyWorkspace.id,
      created: false,
    });
    // A different adoptProjectId is a conflict.
    const conflict = await putTenant(
      req("PUT", "tenants/cust_adopt", { name: "Adopted Tenant", adoptProjectId: "project_other" }),
      tenantParams("cust_adopt")
    );
    expect(conflict.status).toBe(409);

    // Sites find the adopted tenant by externalProjectId in its legacy workspace
    // and adopt a legacy site of that host instead of creating a duplicate.
    const siteResponse = await putSite(
      req("PUT", "tenants/cust_adopt/sites/dash_legacy", { url: "https://LEGACY.example/path" }),
      siteParams("cust_adopt", "dash_legacy")
    );
    expect(siteResponse.status).toBe(200);
    expect(await siteResponse.json()).toEqual({
      siteId: "site_legacy",
      created: false,
      crawlQueued: false,
      vitalsQueued: false,
    });
    expect(state.rows.sites.find((s) => s.id === "site_legacy")!.siteRef).toBe("dash_legacy");
    expect(state.rows.jobs).toHaveLength(0);
  });

  it("reissues on adoption only with ?reissue=1", async () => {
    const { legacyProject } = seedLegacyTenant("cust_adopt_reissue", "r");
    const response = await putTenant(
      req("PUT", "tenants/cust_adopt_reissue?reissue=1", {
        name: "Adopted Reissue",
        adoptProjectId: legacyProject.id,
      }),
      tenantParams("cust_adopt_reissue")
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      projectId: string;
      created: boolean;
      adopted: boolean;
      credential?: { token: string; prefix: string; scopes: string[] };
    };
    expect(body.created).toBe(false);
    expect(body.adopted).toBe(true);
    expect(body.credential).toBeDefined();
    expect(body.credential!.token.startsWith("cseo_")).toBe(true);
    expect(body.credential!.scopes).toEqual(["project:read", "document:read", "document:write"]);
    expect(state.rows.credentials).toHaveLength(1);
  });

  it("refuses adoption of missing, retired, conflicting or already-platform projects", async () => {
    const { legacyProject } = seedLegacyTenant("cust_adopt_bad", "b", { retired: true });
    const retired = await putTenant(
      req("PUT", "tenants/cust_adopt_bad", { name: "Bad", adoptProjectId: legacyProject.id }),
      tenantParams("cust_adopt_bad")
    );
    expect(retired.status).toBe(409);

    const missing = await putTenant(
      req("PUT", "tenants/cust_adopt_bad", { name: "Bad", adoptProjectId: "project_missing" }),
      tenantParams("cust_adopt_bad")
    );
    expect(missing.status).toBe(404);

    const otherPlatform = seedLegacyTenant("cust_adopt_bad2", "c", {
      externalProjectId: "platform:cust_elsewhere",
    });
    const alreadyPlatform = await putTenant(
      req("PUT", "tenants/cust_adopt_bad2", { name: "Bad", adoptProjectId: otherPlatform.legacyProject.id }),
      tenantParams("cust_adopt_bad2")
    );
    expect(alreadyPlatform.status).toBe(409);

    const nonString = await putTenant(
      req("PUT", "tenants/cust_adopt_bad", { name: "Bad", adoptProjectId: 123 }),
      tenantParams("cust_adopt_bad")
    );
    expect(nonString.status).toBe(400);
  });

  it("runs google connect and delete against an adopted project in a legacy workspace", async () => {
    const { legacyProject } = seedLegacyTenant("cust_adopt_ops", "o");
    state.rows.sites.push({
      id: "site_adopt_ops",
      projectId: legacyProject.id,
      userId: null,
      domain: "ops.example",
      gscProperty: null,
      domainVerificationMethod: null,
      siteRef: null,
      retiredAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const adopt = await putTenant(
      req("PUT", "tenants/cust_adopt_ops", { name: "Adopt Ops", adoptProjectId: legacyProject.id }),
      tenantParams("cust_adopt_ops")
    );
    expect(adopt.status).toBe(200);
    await putSite(
      req("PUT", "tenants/cust_adopt_ops/sites/site_ops", { url: "https://ops.example/" }),
      siteParams("cust_adopt_ops", "site_ops")
    );
    seedPlatformGoogleConnection();
    state.googleApi.analyticsWebStreamUrls.mockResolvedValue({ ok: true, urls: ["https://ops.example/"] });
    const google = await connectGoogle(
      req("POST", "tenants/cust_adopt_ops/sites/site_ops/google", {
        gscProperty: "sc-domain:ops.example",
        ga4Property: "12345678",
      }),
      siteParams("cust_adopt_ops", "site_ops")
    );
    expect(google.status).toBe(200);
    expect(await google.json()).toEqual({
      gsc: { status: "granted" },
      ga4: { status: "granted" },
    });
    expect(state.rows.grants.filter((g) => g.projectId === legacyProject.id)).toHaveLength(2);

    const deleted = await deleteTenant(
      req("DELETE", "tenants/cust_adopt_ops"),
      tenantParams("cust_adopt_ops")
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({
      retired: { project: 1, sites: 1, credentials: 0, grants: 2 },
    });
    expect(state.rows.projects.find((p) => p.id === legacyProject.id)!.retiredAt).toBeInstanceOf(Date);
  });
});

describe("PUT/DELETE platform site", () => {
  it("creates a site, queues crawl and vitals once, and updates on host change", async () => {
    const tenant = await createTenant("cust_site", "Sites");
    const first = await createSite("cust_site", "dash_site_1", "https://Example.com/path");
    expect(first.created).toBe(true);
    expect(first.crawlQueued).toBe(true);
    expect(first.vitalsQueued).toBe(true);
    const site = state.rows.sites.find((s) => s.id === first.siteId)!;
    expect(site.domain).toBe("example.com");
    expect(site.siteRef).toBe("dash_site_1");
    expect(site.projectId).toBe(tenant.projectId);

    const jobs = state.rows.jobs.filter((j) => j.siteId === first.siteId);
    expect(jobs.map((j) => j.kind).sort()).toEqual([JobKind.CRAWL, JobKind.VITALS_SYNC].sort());
    expect(jobs.every((j) => j.projectId === tenant.projectId && j.status === "PENDING")).toBe(true);
    expect(jobs.find((j) => j.kind === JobKind.VITALS_SYNC)!.payload).toEqual({ limit: 5 });

    const replay = await createSite("cust_site", "dash_site_1", "https://example.com/");
    expect(replay).toEqual({ siteId: first.siteId, created: false, crawlQueued: false, vitalsQueued: false });
    expect(state.rows.jobs.filter((j) => j.siteId === first.siteId)).toHaveLength(2);

    const changed = await createSite("cust_site", "dash_site_1", "https://www.example.com/");
    expect(changed).toEqual({ siteId: first.siteId, created: false, crawlQueued: true, vitalsQueued: true });
    expect(state.rows.sites.find((s) => s.id === first.siteId)!.domain).toBe("www.example.com");
    expect(state.rows.jobs.filter((j) => j.siteId === first.siteId)).toHaveLength(4);
  });

  it("re-points a legacy site that owns the host instead of failing or duplicating", async () => {
    const tenant = await createTenant("cust_repoint", "Repoint");
    state.rows.sites.push({
      id: "site_repoint_legacy",
      projectId: tenant.projectId,
      userId: null,
      domain: "legacy.example",
      gscProperty: "sc-domain:legacy.example",
      domainVerificationMethod: null,
      siteRef: null,
      retiredAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    state.rows.grants.push({
      id: "grant_repoint",
      projectId: tenant.projectId,
      siteId: "site_repoint_legacy",
      provider: "GOOGLE_SEARCH_CONSOLE",
      status: "ACTIVE",
      externalResourceId: "sc-domain:legacy.example",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const placeholder = await createSite("cust_repoint", "site_repoint", "https://site-repoint.weareheadless.site/");
    expect(placeholder.created).toBe(true);
    const jobsBefore = state.rows.jobs.length;
    const response = await putSite(
      req("PUT", "tenants/cust_repoint/sites/site_repoint", { url: "https://LEGACY.example/home" }),
      siteParams("cust_repoint", "site_repoint")
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      siteId: "site_repoint_legacy",
      created: false,
      crawlQueued: false,
      vitalsQueued: false,
    });
    const legacy = state.rows.sites.find((s) => s.id === "site_repoint_legacy")!;
    expect(legacy.siteRef).toBe("site_repoint");
    expect(legacy.domain).toBe("legacy.example");
    expect(legacy.retiredAt).toBeNull();
    const duplicate = state.rows.sites.find((s) => s.id === placeholder.siteId)!;
    expect(duplicate.siteRef).toBeNull();
    expect(duplicate.retiredAt).toBeInstanceOf(Date);
    expect(state.rows.jobs).toHaveLength(jobsBefore);
    expect(state.rows.jobs.filter((j) => j.siteId === "site_repoint_legacy")).toHaveLength(0);
    expect(state.rows.grants.filter((g) => g.siteId === "site_repoint_legacy")).toHaveLength(1);
  });

  it("refuses (409) a host that is already an active site of another project", async () => {
    await createTenant("cust_a", "A");
    await createTenant("cust_b", "B");
    const existing = await createSite("cust_a", "site_a", "https://shared.example/");
    const conflict = await putSite(
      req("PUT", "tenants/cust_b/sites/site_b", { url: "https://SHARED.example/home" }),
      siteParams("cust_b", "site_b")
    );
    expect(conflict.status).toBe(409);
    expect(state.rows.sites.filter((s) => s.domain === "shared.example")).toHaveLength(1);
    expect(state.rows.jobs.filter((j) => j.siteId === existing.siteId)).toHaveLength(2);

    // A retired site of another project does not block the host.
    state.rows.sites.find((s) => s.id === existing.siteId)!.retiredAt = new Date();
    const allowed = await createSite("cust_b", "site_b", "https://shared.example/");
    expect(allowed.created).toBe(true);
  });

  it("retires a site idempotently", async () => {
    await createTenant("cust_retire_site", "Retire");
    const site = await createSite("cust_retire_site", "site_r", "https://retire.example/");
    const first = await deleteSite(
      req("DELETE", "tenants/cust_retire_site/sites/site_r"),
      siteParams("cust_retire_site", "site_r")
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ siteId: site.siteId, retired: true });
    expect(state.rows.sites.find((s) => s.id === site.siteId)!.retiredAt).toBeInstanceOf(Date);

    const second = await deleteSite(
      req("DELETE", "tenants/cust_retire_site/sites/site_r"),
      siteParams("cust_retire_site", "site_r")
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ siteId: site.siteId, retired: false });
  });
});

describe("POST platform site google", () => {
  beforeEach(() => {
    seedPlatformGoogleConnection();
  });

  it("grants matching GSC and GA4 properties and queues their syncs", async () => {
    await createTenant("cust_google", "Google");
    const site = await createSite("cust_google", "site_g", "https://www.example.com/");

    const response = await connectGoogle(
      req("POST", "tenants/cust_google/sites/site_g/google", {
        gscProperty: "sc-domain:example.com",
        ga4Property: "properties/551030734",
      }),
      siteParams("cust_google", "site_g")
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      gsc: { status: "granted" },
      ga4: { status: "granted" },
    });
    expect(state.googleApi.searchConsoleSiteReadable).toHaveBeenCalledTimes(1);
    expect(state.googleApi.searchConsoleSiteReadable.mock.calls[0]![1]).toBe("sc-domain:example.com");
    expect(state.googleApi.analyticsPropertyReadable).toHaveBeenCalledWith(expect.anything(), "551030734");
    expect(state.googleApi.analyticsWebStreamUrls).toHaveBeenCalledWith(expect.anything(), "551030734");

    expect(state.rows.grants).toHaveLength(2);
    const gsc = state.rows.grants.find((g) => g.provider === "GOOGLE_SEARCH_CONSOLE")!;
    const ga4 = state.rows.grants.find((g) => g.provider === "GOOGLE_ANALYTICS")!;
    expect(gsc).toMatchObject({
      connectionId: "connection_platform",
      siteId: site.siteId,
      projectId: expect.any(String),
      externalResourceId: "sc-domain:example.com",
      status: "ACTIVE",
    });
    expect(ga4).toMatchObject({
      connectionId: "connection_platform",
      siteId: site.siteId,
      externalResourceId: "551030734",
      status: "ACTIVE",
      metadata: { propertyType: "propertyId", hostName: "www.example.com" },
    });
    expect(state.rows.sites.find((s) => s.id === site.siteId)!.gscProperty).toBe("sc-domain:example.com");

    const syncKinds = state.rows.jobs
      .filter((j) => j.siteId === site.siteId && [JobKind.GSC_SYNC, JobKind.GA4_SYNC].includes(j.kind))
      .map((j) => j.kind)
      .sort();
    expect(syncKinds).toEqual([JobKind.GA4_SYNC, JobKind.GSC_SYNC].sort());
  });

  it("matches GA4 www-insensitively and URL-prefix GSC only on the site host", async () => {
    await createTenant("cust_match", "Match");
    await createSite("cust_match", "site_m", "https://example.com/");
    state.googleApi.analyticsWebStreamUrls.mockResolvedValue({ ok: true, urls: ["https://www.example.com/"] });
    const response = await connectGoogle(
      req("POST", "tenants/cust_match/sites/site_m/google", {
        gscProperty: "https://example.com/",
        ga4Property: "12345678",
      }),
      siteParams("cust_match", "site_m")
    );
    expect(await response.json()).toEqual({
      gsc: { status: "granted" },
      ga4: { status: "granted" },
    });

    expect(gscPropertyMatchesSite("https://example.com/", "example.com")).toBe(true);
    expect(gscPropertyMatchesSite("https://example.com/", "www.example.com")).toBe(false);
    expect(gscPropertyMatchesSite("https://www.example.com/", "www.example.com")).toBe(true);
    expect(gscPropertyMatchesSite("https://other.example/", "example.com")).toBe(false);
    expect(gscPropertyMatchesSite("sc-domain:example.com", "www.example.com")).toBe(true);
    expect(gscPropertyMatchesSite("sc-domain:other.com", "example.com")).toBe(false);
    expect(ga4DefaultUriMatchesHost("https://www.example.com/", "example.com")).toBe(true);
    expect(ga4DefaultUriMatchesHost("https://example.com/", "www.example.com")).toBe(true);
    expect(ga4DefaultUriMatchesHost("https://other.example/", "example.com")).toBe(false);
  });

  it("refuses mismatched or unreadable properties without creating grants", async () => {
    await createTenant("cust_refuse", "Refuse");
    await createSite("cust_refuse", "site_x", "https://example.com/");

    const mismatch = await connectGoogle(
      req("POST", "tenants/cust_refuse/sites/site_x/google", {
        gscProperty: "sc-domain:other.com",
        ga4Property: "12345678",
      }),
      siteParams("cust_refuse", "site_x")
    );
    expect(mismatch.status).toBe(200);
    const mismatchBody = (await mismatch.json()) as {
      gsc: { status: string; reason: string };
      ga4: { status: string };
    };
    expect(mismatchBody.gsc.status).toBe("refused");
    expect(mismatchBody.gsc.reason).toMatch(/does not cover/);
    expect(mismatchBody.ga4.status).toBe("granted");
    expect(state.rows.grants.filter((g) => g.provider === "GOOGLE_SEARCH_CONSOLE")).toHaveLength(0);
    expect(state.rows.grants.filter((g) => g.provider === "GOOGLE_ANALYTICS")).toHaveLength(1);

    // Separate tenant/site for the GA4 stream mismatch and unreadable checks.
    await createTenant("cust_refuse2", "Refuse Two");
    await createSite("cust_refuse2", "site_y", "https://second.example/");
    state.googleApi.searchConsoleSiteReadable.mockResolvedValue({
      ok: false,
      reason: "Search Console property is not accessible to the platform service account",
    });
    state.googleApi.analyticsWebStreamUrls.mockResolvedValue({ ok: true, urls: ["https://other.example/"] });
    const refused = await connectGoogle(
      req("POST", "tenants/cust_refuse2/sites/site_y/google", {
        gscProperty: "sc-domain:second.example",
        ga4Property: "12345678",
      }),
      siteParams("cust_refuse2", "site_y")
    );
    expect(refused.status).toBe(200);
    const refusedBody = (await refused.json()) as {
      gsc: { status: string; reason: string };
      ga4: { status: string; reason: string };
    };
    expect(refusedBody.gsc).toMatchObject({ status: "refused" });
    expect(refusedBody.gsc.reason).toMatch(/not accessible/);
    expect(refusedBody.ga4).toMatchObject({ status: "refused" });
    expect(refusedBody.ga4.reason).toMatch(/no web data stream/);
    expect(state.rows.grants.filter((g) => g.projectId === state.rows.projects.find((p) => p.name === "Refuse Two")!.id)).toHaveLength(0);
    expect(state.rows.jobs.filter((j) => j.siteId === state.rows.sites.find((s) => s.siteRef === "site_y")!.id && [JobKind.GSC_SYNC, JobKind.GA4_SYNC].includes(j.kind))).toHaveLength(0);
  });

  it("returns 400 for a missing property, 404 for unknown site, and 503 when no platform connection exists", async () => {
    await createTenant("cust_errors", "Errors");
    await createSite("cust_errors", "site_e", "https://example.com/");
    const empty = await connectGoogle(
      req("POST", "tenants/cust_errors/sites/site_e/google", {}),
      siteParams("cust_errors", "site_e")
    );
    expect(empty.status).toBe(400);
    const unknown = await connectGoogle(
      req("POST", "tenants/cust_errors/sites/missing/google", { gscProperty: "sc-domain:example.com" }),
      siteParams("cust_errors", "missing")
    );
    expect(unknown.status).toBe(404);

    state.rows.connections.splice(0);
    const platformWorkspace = state.rows.workspaces.findIndex((w) => w.externalOrganizationId === "platform");
    if (platformWorkspace >= 0) state.rows.workspaces.splice(platformWorkspace, 1);
    const unconfigured = await connectGoogle(
      req("POST", "tenants/cust_errors/sites/site_e/google", { gscProperty: "sc-domain:example.com" }),
      siteParams("cust_errors", "site_e")
    );
    expect(unconfigured.status).toBe(503);
  });

  it("locates the platform connection by CRAWLSEO_PLATFORM_GOOGLE_CONNECTION_ID when set", async () => {
    await createTenant("cust_env", "Env");
    await createSite("cust_env", "site_env", "https://example.com/");
    process.env.CRAWLSEO_PLATFORM_GOOGLE_CONNECTION_ID = "connection_platform";
    const platformWorkspace = state.rows.workspaces.findIndex((w) => w.externalOrganizationId === "platform");
    if (platformWorkspace >= 0) state.rows.workspaces.splice(platformWorkspace, 1);
    const response = await connectGoogle(
      req("POST", "tenants/cust_env/sites/site_env/google", { gscProperty: "sc-domain:example.com" }),
      siteParams("cust_env", "site_env")
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ gsc: { status: "granted" } });
  });
});


describe("platform tenant workspace move", () => {
  function seedShared(customerIds: string[]) {
    const shared = {
      id: "workspace_shared",
      externalOrganizationId: "helloada",
      name: "Shared",
      status: "ACTIVE",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    state.rows.workspaces.push(shared);
    for (const customerId of customerIds) {
      state.rows.projects.push({
        id: `project_${customerId}`,
        workspaceId: shared.id,
        externalProjectId: `platform:${customerId}`,
        name: `Name ${customerId}`,
        status: "ACTIVE",
        retiredAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
    return shared;
  }

  it("dry-runs, then moves one project into the customer's own workspace, and a repeat is a no-op", async () => {
    const shared = seedShared(["cust_move", "cust_stay"]);
    const dry = await moveWorkspace(req("POST", "tenants/cust_move/workspace"), tenantParams("cust_move"));
    expect(dry.status).toBe(200);
    expect(await dry.json()).toMatchObject({ projectId: "project_cust_move", fromWorkspace: "helloada", workspaceId: null, moved: true, applied: false });
    expect(state.rows.projects.find((p) => p.id === "project_cust_move")!.workspaceId).toBe(shared.id);

    const applied = await moveWorkspace(req("POST", "tenants/cust_move/workspace?apply=1"), tenantParams("cust_move"));
    const body = await applied.json();
    expect(body).toMatchObject({ moved: true, applied: true, fromWorkspaceId: shared.id });
    const own = state.rows.workspaces.find((w) => w.externalOrganizationId === "platform:cust_move")!;
    expect(own).toMatchObject({ id: body.workspaceId, name: "Name cust_move" });
    expect(state.rows.projects.find((p) => p.id === "project_cust_move")!.workspaceId).toBe(own.id);
    expect(state.rows.projects.find((p) => p.id === "project_cust_stay")!.workspaceId).toBe(shared.id);

    const again = await moveWorkspace(req("POST", "tenants/cust_move/workspace?apply=1"), tenantParams("cust_move"));
    expect(await again.json()).toMatchObject({ moved: false, applied: false, workspaceId: own.id });
    expect(state.rows.workspaces.filter((w) => w.externalOrganizationId === "platform:cust_move")).toHaveLength(1);
  });

  it("refuses non-dashboard callers, unknown customers and a clashing project in the target workspace", async () => {
    seedShared(["cust_clash"]);
    expect((await moveWorkspace(req("POST", "tenants/cust_clash/workspace?apply=1", undefined, COLLECTOR_TOKEN), tenantParams("cust_clash"))).status).toBe(403);
    expect((await moveWorkspace(req("POST", "tenants/nobody/workspace?apply=1"), tenantParams("nobody"))).status).toBe(404);
    state.rows.workspaces.push({ id: "workspace_own", externalOrganizationId: "platform:cust_clash", name: "x", status: "ACTIVE", createdAt: new Date(), updatedAt: new Date() });
    state.rows.projects.push({ id: "project_old", workspaceId: "workspace_own", externalProjectId: "platform:cust_clash", name: "old", status: "ACTIVE", retiredAt: new Date(), createdAt: new Date(), updatedAt: new Date() });
    expect((await moveWorkspace(req("POST", "tenants/cust_clash/workspace?apply=1"), tenantParams("cust_clash"))).status).toBe(409);
    expect(state.rows.projects.find((p) => p.id === "project_cust_clash")!.workspaceId).toBe("workspace_shared");
  });

  it("separates every live platform project in one fleet run and leaves retired and legacy projects alone", async () => {
    const shared = seedShared(["cust_a", "cust_b"]);
    state.rows.projects.push(
      { id: "project_retired", workspaceId: shared.id, externalProjectId: "platform:cust_gone", name: "gone", status: "ACTIVE", retiredAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
      { id: "project_legacy", workspaceId: shared.id, externalProjectId: "helloada:legacy", name: "legacy", status: "ACTIVE", retiredAt: null, createdAt: new Date(), updatedAt: new Date() },
    );
    const dry = await (await separateWorkspaces(req("POST", "workspaces"))).json();
    expect(dry.items.map((item: { customerId: string; applied: boolean }) => [item.customerId, item.applied])).toEqual([["cust_a", false], ["cust_b", false]]);
    expect(state.rows.workspaces).toHaveLength(1);

    const applied = await (await separateWorkspaces(req("POST", "workspaces?apply=1"))).json();
    expect(applied.errors).toEqual([]);
    expect(applied.items.every((item: { moved: boolean; applied: boolean }) => item.moved && item.applied)).toBe(true);
    const workspaceOf = (id: string) => state.rows.workspaces.find((w) => w.id === state.rows.projects.find((p) => p.id === id)!.workspaceId)!.externalOrganizationId;
    expect(workspaceOf("project_cust_a")).toBe("platform:cust_a");
    expect(workspaceOf("project_cust_b")).toBe("platform:cust_b");
    expect(workspaceOf("project_retired")).toBe("helloada");
    expect(workspaceOf("project_legacy")).toBe("helloada");
    const repeat = await (await separateWorkspaces(req("POST", "workspaces?apply=1"))).json();
    expect(repeat.items.every((item: { moved: boolean }) => !item.moved)).toBe(true);
    expect((await separateWorkspaces(req("POST", "workspaces", undefined, GATEWAY_TOKEN))).status).toBe(403);
  });
});
