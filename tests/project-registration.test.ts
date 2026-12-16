import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  workspaces: new Map<string, { id: string; externalOrganizationId: string; name: string }>(),
  projects: new Map<string, { id: string; workspaceId: string; externalProjectId: string; name: string; status: string; registrationRequestHash?: string | null; registrationDomain?: string | null }>(),
  receipts: new Map<string, { requestHash: string; result: unknown }>(),
  credentials: new Map<string, string>(),
  authBinding: { workspaceId: "workspace-1", projectId: "project-1" },
  authScopes: ["project:read", "document:read", "document:write"],
  nextId: 0,
  lock: Promise.resolve(),
}));

vi.mock("@/lib/db", () => {
  const workspace = {
    upsert: vi.fn(async ({ where, create, update }: any) => {
      const existing = state.workspaces.get(where.externalOrganizationId);
      const row = existing
        ? (existing.name = update.name, existing)
        : { id: `workspace-${++state.nextId}`, ...create };
      state.workspaces.set(row.externalOrganizationId, row);
      return { id: row.id };
    }),
    findUnique: vi.fn(async ({ where }: any) => state.workspaces.get(where.externalOrganizationId) ?? null),
  };
  const project = {
    findUnique: vi.fn(async ({ where }: any) => {
      if (where.id) {
        const row = [...state.projects.values()].find((candidate) => candidate.id === where.id);
        if (!row) return null;
        const workspace = [...state.workspaces.values()].find((candidate) => candidate.id === row.workspaceId);
        return { ...row, workspace: { externalOrganizationId: workspace?.externalOrganizationId, name: workspace?.name } };
      }
      const key = `${where.workspaceId_externalProjectId.workspaceId}:${where.workspaceId_externalProjectId.externalProjectId}`;
      return state.projects.get(key) ?? null;
    }),
    create: vi.fn(async ({ data }: any) => {
      const row = { id: `project-${++state.nextId}`, ...data, status: "ACTIVE" };
      state.projects.set(`${row.workspaceId}:${row.externalProjectId}`, row);
      return { id: row.id };
    }),
    update: vi.fn(async ({ where, data }: any) => {
      const row = [...state.projects.values()].find((candidate) => candidate.id === where.id)!;
      Object.assign(row, data);
      return { id: row.id };
    }),
  };
  const projectRegistrationReceipt = {
    findUnique: vi.fn(async ({ where }: any) => state.receipts.get(
      `${where.externalOrganizationId_operation_idempotencyKey.externalOrganizationId}:${where.externalOrganizationId_operation_idempotencyKey.operation}:${where.externalOrganizationId_operation_idempotencyKey.idempotencyKey}`,
    ) ?? null),
    create: vi.fn(async ({ data }: any) => {
      const key = `${data.externalOrganizationId}:${data.operation}:${data.idempotencyKey}`;
      if (state.receipts.has(key)) throw Object.assign(new Error("unique"), { code: "P2002" });
      state.receipts.set(key, { requestHash: data.requestHash, result: data.result });
    }),
  };
  const client = { workspace, project, projectRegistrationReceipt };
  const db = {
    ...client,
    $transaction: vi.fn(async (run: (tx: typeof client) => unknown) => {
      const previous = state.lock;
      let release!: () => void;
      state.lock = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try { return await run(client); } finally { release(); }
    }),
  };
  return { db };
});
vi.mock("@/lib/auth/service-credentials", () => ({
  authenticateServiceToken: vi.fn(async (token: string) => ({
    credentialId: "credential-1", servicePrincipalId: "principal-1", ...state.authBinding,
    scopes: token === "read-token" ? state.authScopes : [],
  })),
  requireProjectScope: vi.fn((principal: { scopes: string[] }, scope: string) => {
    if (!principal.scopes.includes(scope)) throw new Error("Service credential lacks required scope");
  }),
  createServiceCredential: vi.fn(async (_projectId: string, _scopes: string[], options: { idempotencyKey: string }) => {
    const existing = state.credentials.get(options.idempotencyKey);
    if (existing) return { credentialId: "credential-1", servicePrincipalId: "principal-1", token: null, reused: true };
    const token = options.idempotencyKey.startsWith("project-registration-recovery:")
      ? `cseo_recovered_secret_${state.credentials.size + 1}` : "cseo_registration_secret";
    state.credentials.set(options.idempotencyKey, token);
    return { credentialId: "credential-1", servicePrincipalId: "principal-1", token, reused: false };
  }),
}));

import { registerProject, ProjectRegistrationError } from "@/lib/projects/register-project";
import { GET as identityGet } from "@/app/api/projects/identity/route";

const input = {
  schemaVersion: "business-knowledge/1" as const,
  kind: "project_registration" as const,
  externalOrganizationId: "org-1",
  workspaceName: "Acme",
  externalProjectId: "helloada:record:42",
  displayName: "Prelaunch",
  origin: { system: "helloada", externalId: "record:42" },
  idempotencyKey: "request-1",
  requestedCredentialScope: { audience: "business-knowledge" as const,
    requestedPermissions: ["project:read", "document:read", "document:write"] },
};

describe("domainless project registration", () => {
  beforeEach(() => {
    state.workspaces.clear();
    state.projects.clear();
    state.receipts.clear();
    state.credentials.clear();
    state.authBinding = { workspaceId: "workspace-1", projectId: "project-1" };
    state.authScopes = ["project:read", "document:read", "document:write"];
    state.nextId = 0;
    state.lock = Promise.resolve();
    vi.stubEnv("CREDENTIAL_ENCRYPTION_KEY", "a-separate-key-used-only-for-encrypted-project-tokens");
  });

  it("creates one project under concurrent identical registration and replays its original identity", async () => {
    const [first, concurrent] = await Promise.all([registerProject(input), registerProject(input)]);
    expect(first.identity).toEqual(concurrent.identity);
    expect([first.credentialToken, concurrent.credentialToken].filter(Boolean)).toHaveLength(1);
    expect(state.projects.size).toBe(1);
    expect(state.receipts.size).toBe(1);
    expect(first.identity.externalProjectId).toBe("helloada:record:42");
    expect(first.identity.credentialScope.permissions).toEqual(["document:read", "document:write", "project:read"]);
    expect(first.credentialToken).toBe("cseo_registration_secret");
    expect([...state.receipts.values()][0]!.result).not.toHaveProperty("credentialToken");
    await expect(registerProject(input)).resolves.toEqual({ identity: first.identity, credentialToken: null });
  });

  it("rejects reuse of an idempotency key with changed payload", async () => {
    await registerProject(input);
    await expect(registerProject({ ...input, displayName: "Changed" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("stores optional domain metadata without creating a Site and binds it to the origin payload", async () => {
    const result = await registerProject({ ...input, domain: "www.acme.example." });
    expect([...state.projects.values()][0]!.registrationDomain).toBe("www.acme.example");
    expect([...state.projects.values()][0]).not.toHaveProperty("siteId");
    await expect(registerProject({ ...input, domain: "other.example" }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("limits non-HelloAda origin profiles to read permissions even when write is requested", async () => {
    const result = await registerProject({
      ...input,
      externalProjectId: "partner:record:42",
      origin: { system: "partner", externalId: "record:42" },
    });
    expect(result.identity.credentialScope.permissions).toEqual(["document:read", "project:read"]);
  });

  it("rejects a conflicting registration for an existing origin under a new key", async () => {
    await registerProject(input);
    await expect(registerProject({ ...input, idempotencyKey: "request-2", displayName: "Different project" }))
      .rejects.toMatchObject({ code: "ORIGIN_CONFLICT" });
  });

  it("rejects ambiguous origin namespaces and empty external IDs", async () => {
    await expect(registerProject({ ...input, externalProjectId: "helloada:tenant:x", origin: { system: "helloada:tenant", externalId: "x" } }))
      .rejects.toBeInstanceOf(ProjectRegistrationError);
    await expect(registerProject({ ...input, origin: { system: "helloada", externalId: " " } }))
      .rejects.toBeInstanceOf(ProjectRegistrationError);
  });

  it("reads the canonical project identity under its project-scoped credential without requiring a Site", async () => {
    const registered = await registerProject(input);
    state.authBinding = { workspaceId: registered.identity.workspaceId, projectId: registered.identity.projectId };
    const response = await identityGet(new Request(`https://example.test/api/projects/identity?projectId=${registered.identity.projectId}`, {
      headers: { authorization: "Bearer read-token" },
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(registered.identity);
    const wrongProject = await identityGet(new Request("https://example.test/api/projects/identity?projectId=project-other", {
      headers: { authorization: "Bearer read-token" },
    }));
    expect(wrongProject.status).toBe(404);
  });

});
