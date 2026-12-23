import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DOCUMENT_SCOPES,
  OPS_BASE_URL,
  PRINCIPAL_NAME,
  classifyBindings,
  idempotencyKeyFor,
  parseInput,
  redact,
  runDocumentCredentialMapping,
  type Dependencies,
  type MappingInput,
} from "@/scripts/backfill-document-credentials";

const OPS_TOKEN = "ops-secret-token";
const ISSUED_TOKEN = "cseo_issued_secret_token_value";

type SiteRow = {
  id: string;
  projectId: string | null;
  project: { id: string; workspaceId: string } | null;
};

function binding(overrides: Partial<MappingInput> = {}): MappingInput {
  return {
    customerId: "customer-1",
    siteId: "site-1",
    projectId: "project-1",
    ...overrides,
  };
}

function siteRow(overrides: Partial<SiteRow> = {}): SiteRow {
  return {
    id: "site-1",
    projectId: "project-1",
    project: { id: "project-1", workspaceId: "workspace-1" },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setup(options: {
  sites?: Record<string, SiteRow | null>;
  platform?: Map<string, { workspaceId: string; scopes: string[]; issuedAt: string }>;
  applyPost?: boolean;
  postFailure?: boolean;
  verifyMismatch?: boolean;
} = {}) {
  const sites = options.sites ?? { "site-1": siteRow() };
  const platform = options.platform ?? new Map<string, { workspaceId: string; scopes: string[]; issuedAt: string }>();
  const db = {
    site: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => sites[where.id] ?? null),
    },
  };

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== OPS_BASE_URL || url.pathname !== "/api/ops/project-credential") {
      throw new Error(`unexpected URL ${url.toString()}`);
    }
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${OPS_TOKEN}`);

    if ((init?.method ?? "GET") === "GET") {
      const projectId = url.searchParams.get("projectId") ?? "";
      const existing = platform.get(projectId);
      if (options.verifyMismatch && platform.has(projectId)) {
        return jsonResponse({
          projectId,
          workspaceId: "wrong-workspace",
          scopes: ["document:read", "document:write"],
          issuedAt: new Date().toISOString(),
        });
      }
      return jsonResponse(
        existing
          ? { projectId, ...existing }
          : { projectId, credential: null },
      );
    }

    if (init?.method === "POST") {
      if (options.postFailure) return jsonResponse({ error: "no" }, 500);
      const body = JSON.parse(String(init.body)) as {
        projectId: string;
        workspaceId: string;
        token: string;
        scopes: string[];
      };
      platform.set(body.projectId, {
        workspaceId: body.workspaceId,
        scopes: body.scopes,
        issuedAt: new Date().toISOString(),
      });
      if (!options.applyPost) {
        return jsonResponse({ projectId: body.projectId, recorded: true, scopes: body.scopes });
      }
      return jsonResponse({ projectId: body.projectId, recorded: true, scopes: body.scopes });
    }
    throw new Error("unexpected method");
  });

  const createServiceCredential = vi.fn(async (projectId: string, scopes: string[], optionsArg: Record<string, unknown>) => {
    void optionsArg;
    platform.set(projectId, {
      workspaceId: "workspace-1",
      scopes,
      issuedAt: new Date().toISOString(),
    });
    return {
      credentialId: "credential-1",
      servicePrincipalId: "principal-1",
      token: ISSUED_TOKEN,
      reused: false,
    };
  });

  const deps: Dependencies = {
    db: db as unknown as Dependencies["db"],
    fetch: fetchMock as unknown as typeof fetch,
    createServiceCredential,
    opsToken: OPS_TOKEN,
  };
  return { deps, db, fetchMock, platform, createServiceCredential };
}

describe("backfill document credential mapping input", () => {
  it("parses only the mapping fields and rejects invalid input", () => {
    expect(parseInput(JSON.stringify([{ ...binding(), extra: "ignored" }]))).toEqual([binding()]);
    expect(() => parseInput("not json")).toThrow(/valid JSON/);
    expect(() => parseInput("{}")).toThrow(/JSON array/);
    expect(() => parseInput(JSON.stringify([{ customerId: "", siteId: "s", projectId: "p" }]))).toThrow(/customerId/);
  });

  it("skips exact duplicates and ambiguous customer/site/project bindings", () => {
    const { unique, skipped } = classifyBindings([
      binding(),
      binding(),
      binding({ customerId: "customer-2", siteId: "site-2", projectId: "project-2" }),
      binding({ customerId: "customer-2", siteId: "site-3", projectId: "project-2" }),
      binding({ customerId: "customer-3", siteId: "site-4", projectId: "project-4" }),
    ]);
    expect(unique).toEqual([binding({ customerId: "customer-3", siteId: "site-4", projectId: "project-4" })]);
    expect(skipped.map((row) => row.reason).sort()).toEqual(["ambiguous", "ambiguous", "duplicate"]);
  });
});

describe("backfill document credential mapping run", () => {
  beforeEach(() => vi.clearAllMocks());

  it("dry-runs by default without creating or recording credentials", async () => {
    const harness = setup();
    const report = await runDocumentCredentialMapping([binding()], { apply: false, deps: harness.deps });

    expect(report.mode).toBe("dry-run");
    expect(report.results).toEqual([
      {
        ...binding(),
        status: "would_issue",
        workspaceId: "workspace-1",
        scopes: [...DOCUMENT_SCOPES],
      },
    ]);
    expect(harness.db.site.findUnique).toHaveBeenCalledWith({
      where: { id: "site-1" },
      select: {
        id: true,
        projectId: true,
        project: { select: { id: true, workspaceId: true } },
      },
    });
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
    expect(harness.fetchMock.mock.calls[0][1]?.method).toBe("GET");
    expect(harness.createServiceCredential).not.toHaveBeenCalled();
  });

  it("skips duplicate, ambiguous, missing and mismatched sites without issuing", async () => {
    const harness = setup({
      sites: {
        "site-1": siteRow(),
        "site-3": siteRow({ id: "site-3", projectId: "project-other" }),
        "site-4": null,
      },
    });
    const report = await runDocumentCredentialMapping(
      [
        binding(),
        binding(),
        binding({ customerId: "customer-2", siteId: "site-3", projectId: "project-3" }),
        binding({ customerId: "customer-3", siteId: "site-4", projectId: "project-4" }),
        binding({ customerId: "customer-4", siteId: "site-5", projectId: "project-5" }),
        binding({ customerId: "customer-4", siteId: "site-6", projectId: "project-5" }),
      ],
      { apply: true, deps: harness.deps },
    );

    expect(report.results.map((row) => row.status).sort()).toEqual([
      "skipped_ambiguous",
      "skipped_ambiguous",
      "skipped_duplicate",
      "skipped_site_not_found",
      "skipped_site_project_mismatch",
    ]);
    expect(harness.createServiceCredential).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });

  it("never replaces an existing platform credential, even with different scopes", async () => {
    const platform = new Map([
      ["project-1", {
        workspaceId: "workspace-1",
        scopes: ["seo:read"],
        issuedAt: "2026-01-01T00:00:00.000Z",
      }],
    ]);
    const harness = setup({ platform });
    const report = await runDocumentCredentialMapping([binding()], { apply: true, deps: harness.deps });

    expect(report.results[0]).toMatchObject({
      status: "skipped_existing",
      workspaceId: "workspace-1",
      scopes: ["seo:read"],
    });
    expect(harness.createServiceCredential).not.toHaveBeenCalled();
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts preflight before issuing anything when the platform lookup fails", async () => {
    const harness = setup();
    const normalFetch = harness.fetchMock.getMockImplementation()!;
    let getCount = 0;
    harness.fetchMock.mockImplementation(async (input, init) => {
      if ((init?.method ?? "GET") === "GET" && input.toString().includes("project-2")) {
        return jsonResponse({ error: "boom" }, 503);
      }
      getCount += 1;
      return normalFetch(input, init);
    });

    await expect(runDocumentCredentialMapping(
      [
        binding(),
        binding({ customerId: "customer-2", siteId: "site-2", projectId: "project-2" }),
      ],
      {
        apply: true,
        deps: {
          ...harness.deps,
          db: {
            site: {
              findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
                where.id === "site-1"
                  ? siteRow()
                  : siteRow({ id: "site-2", projectId: "project-2", project: { id: "project-2", workspaceId: "workspace-2" } })
              )),
            },
          } as unknown as Dependencies["db"],
        },
      },
    )).rejects.toThrow(/HTTP 503/);

    expect(getCount).toBe(1);
    expect(harness.createServiceCredential).not.toHaveBeenCalled();
  });

  it("applies only missing mappings with exact scopes, stable idempotency, POST and GET verification", async () => {
    const harness = setup();
    const report = await runDocumentCredentialMapping([binding()], { apply: true, deps: harness.deps });

    expect(report.mode).toBe("apply");
    expect(report.results[0]).toMatchObject({
      status: "issued_recorded_verified",
      workspaceId: "workspace-1",
      scopes: ["document:read", "document:write"],
    });

    expect(harness.createServiceCredential).toHaveBeenCalledWith("project-1", ["document:read", "document:write"], {
      idempotencyKey: idempotencyKeyFor("project-1"),
      principalName: PRINCIPAL_NAME,
      revokeExisting: false,
      reissueIfReused: false,
    });
    expect(idempotencyKeyFor("project-1")).toBe("headless-platform-document:project-1");

    expect(harness.fetchMock).toHaveBeenCalledTimes(4);
    const [preflightUrl, preflightInit] = harness.fetchMock.mock.calls[0];
    expect(String(preflightUrl)).toBe(`${OPS_BASE_URL}/api/ops/project-credential?projectId=project-1`);
    expect(preflightInit?.method).toBe("GET");
    expect(preflightInit?.redirect).toBe("error");

    const [recheckUrl, recheckInit] = harness.fetchMock.mock.calls[1];
    expect(String(recheckUrl)).toBe(`${OPS_BASE_URL}/api/ops/project-credential?projectId=project-1`);
    expect(recheckInit?.method).toBe("GET");

    const [postUrl, postInit] = harness.fetchMock.mock.calls[2];
    expect(String(postUrl)).toBe(`${OPS_BASE_URL}/api/ops/project-credential`);
    expect(postInit?.method).toBe("POST");
    expect(postInit?.redirect).toBe("error");
    expect(JSON.parse(String(postInit?.body))).toMatchObject({
      projectId: "project-1",
      workspaceId: "workspace-1",
      token: ISSUED_TOKEN,
      scopes: ["document:read", "document:write"],
    });

    const output = JSON.stringify(report);
    expect(output).not.toContain(ISSUED_TOKEN);
    expect(output).not.toContain(OPS_TOKEN);
  });

  it("refuses an already-used idempotency key without reissuing or revoking", async () => {
    const harness = setup();
    harness.createServiceCredential.mockResolvedValueOnce({
      credentialId: "credential-1",
      servicePrincipalId: "principal-1",
      token: null,
      reused: true,
    } as never);

    await expect(runDocumentCredentialMapping([binding()], { apply: true, deps: harness.deps }))
      .rejects.toThrow(/refusing to reissue/);
    expect(harness.createServiceCredential).toHaveBeenCalledWith(
      "project-1",
      ["document:read", "document:write"],
      expect.objectContaining({ revokeExisting: false, reissueIfReused: false }),
    );
    // Preflight and pre-issuance GET happened; no POST was attempted.
    expect(harness.fetchMock).toHaveBeenCalledTimes(2);
    expect(harness.fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("fails closed on POST errors, leaks no secrets, and does not continue to the next project", async () => {
    const harness = setup({ postFailure: true });
    await expect(runDocumentCredentialMapping(
      [
        binding(),
        binding({ customerId: "customer-2", siteId: "site-2", projectId: "project-2" }),
      ],
      {
        apply: true,
        deps: {
          ...harness.deps,
          db: {
            site: {
              findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
                where.id === "site-1"
                  ? siteRow()
                  : siteRow({ id: "site-2", projectId: "project-2", project: { id: "project-2", workspaceId: "workspace-2" } })
              )),
            },
          } as unknown as Dependencies["db"],
        },
      },
    )).rejects.toSatisfy((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toMatch(/HTTP 500/);
      expect(message).not.toContain(ISSUED_TOKEN);
      expect(message).not.toContain(OPS_TOKEN);
      return true;
    });

    expect(harness.createServiceCredential).toHaveBeenCalledTimes(1);
    expect(harness.fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("fails verification when GET readback does not match workspace or scopes", async () => {
    const harness = setup({ verifyMismatch: true });
    await expect(runDocumentCredentialMapping([binding()], { apply: true, deps: harness.deps }))
      .rejects.toThrow(/verification failed/);
  });

  it("redacts CrawlSEO and ops tokens from error text", () => {
    const previous = process.env.OPS_TOKEN;
    process.env.OPS_TOKEN = OPS_TOKEN;
    try {
      const text = redact(`failed with ${ISSUED_TOKEN} and ${OPS_TOKEN}`);
      expect(text).not.toContain(ISSUED_TOKEN);
      expect(text).not.toContain(OPS_TOKEN);
    } finally {
      if (previous === undefined) delete process.env.OPS_TOKEN;
      else process.env.OPS_TOKEN = previous;
    }
  });
});
