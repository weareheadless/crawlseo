/**
 * Standalone operator backfill for the app-to-app document credential mapping.
 *
 * Reads the unique D1 binding export from stdin:
 *
 *   [{ "customerId": "…", "siteId": "…", "projectId": "…" }]
 *
 * For each unique mapping it verifies in CrawlSEO that the site belongs to the
 * project, derives the workspace, asks the platform's ops endpoint whether a
 * credential is already recorded, and only when it is missing:
 *
 *   - dry run (default): report `would_issue`, write nothing;
 *   - `--apply`: create one additive `document:read` + `document:write`
 *     credential under its own service principal and stable idempotency key,
 *     record it through POST /api/ops/project-credential, then verify with GET.
 *
 * Guardrails:
 *   - ambiguous or duplicate bindings are skipped;
 *   - an existing platform credential is never replaced;
 *   - a credential is never re-issued or revoked;
 *   - redirects from the platform are refused;
 *   - tokens and OPS_TOKEN never appear in output, errors or files;
 *   - any preflight error aborts the whole run before issuance begins.
 *
 *   npx tsx scripts/backfill-document-credentials.ts < bindings.json
 *   npx tsx scripts/backfill-document-credentials.ts --apply < bindings.json
 */
export const OPS_BASE_URL = "https://app.weareheadless.com";
export const DOCUMENT_SCOPES = ["document:read", "document:write"] as const;
export const PRINCIPAL_NAME = "headless-platform-document";
export const CREDENTIAL_NOTE = "app-to-app document mapping for the headless platform";

export type MappingInput = {
  customerId: string;
  siteId: string;
  projectId: string;
};

export type SkippedResult = MappingInput & {
  status:
    | "skipped_duplicate"
    | "skipped_ambiguous"
    | "skipped_site_not_found"
    | "skipped_site_project_mismatch"
    | "skipped_existing";
  workspaceId?: string;
  scopes?: string[];
};

export type Result = MappingInput & {
  status:
    | "would_issue"
    | "issued_recorded_verified"
    | SkippedResult["status"];
  workspaceId?: string;
  scopes?: string[];
};

export type Report = {
  mode: "dry-run" | "apply";
  results: Result[];
  summary: Record<string, number>;
};

type SiteLookup = {
  id: string;
  projectId: string | null;
  project: { id: string; workspaceId: string } | null;
} | null;

export type Dependencies = {
  db: {
    site: {
      findUnique(args: {
        where: { id: string };
        select: {
          id: true;
          projectId: true;
          project: { select: { id: true; workspaceId: true } };
        };
      }): Promise<SiteLookup>;
    };
  };
  fetch: typeof fetch;
  createServiceCredential(
    projectId: string,
    scopes: string[],
    options: {
      idempotencyKey: string;
      principalName?: string;
      revokeExisting?: boolean;
      reissueIfReused?: boolean;
    },
  ): Promise<{
    credentialId: string;
    servicePrincipalId: string;
    token: string | null;
    reused: boolean;
  }>;
  opsToken: string;
  baseUrl?: string;
};

type ExistingCredential =
  | { kind: "missing" }
  | { kind: "existing"; workspaceId: string; scopes: string[]; issuedAt?: string };

export function idempotencyKeyFor(projectId: string): string {
  return `headless-platform-document:${projectId}`;
}

function keyOf(entry: MappingInput): string {
  return JSON.stringify([entry.customerId, entry.siteId, entry.projectId]);
}

export function parseInput(raw: string): MappingInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("stdin is not valid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("stdin must be a JSON array of bindings");
  return parsed.map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`binding at index ${index} must be an object`);
    }
    const row = value as Record<string, unknown>;
    const read = (field: keyof MappingInput): string => {
      const rawValue = row[field];
      if (typeof rawValue !== "string" || rawValue.trim() === "") {
        throw new Error(`binding at index ${index} has an invalid ${field}`);
      }
      return rawValue.trim();
    };
    return {
      customerId: read("customerId"),
      siteId: read("siteId"),
      projectId: read("projectId"),
    };
  });
}

export function classifyBindings(input: MappingInput[]): {
  unique: MappingInput[];
  skipped: Array<MappingInput & { reason: "duplicate" | "ambiguous" }>;
} {
  const counts = new Map<string, number>();
  const firstByKey = new Map<string, MappingInput>();
  for (const entry of input) {
    const key = keyOf(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!firstByKey.has(key)) firstByKey.set(key, entry);
  }

  const customers = new Map<string, Set<string>>();
  const sites = new Map<string, Set<string>>();
  const projects = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, id: string, key: string) => {
    const values = map.get(id) ?? new Set<string>();
    values.add(key);
    map.set(id, values);
  };
  for (const [key, entry] of firstByKey) {
    add(customers, entry.customerId, key);
    add(sites, entry.siteId, key);
    add(projects, entry.projectId, key);
  }

  const unique: MappingInput[] = [];
  const skipped: Array<MappingInput & { reason: "duplicate" | "ambiguous" }> = [];
  for (const [key, entry] of firstByKey) {
    if ((counts.get(key) ?? 0) > 1) {
      skipped.push({ ...entry, reason: "duplicate" });
      continue;
    }
    if (
      (customers.get(entry.customerId)?.size ?? 0) > 1
      || (sites.get(entry.siteId)?.size ?? 0) > 1
      || (projects.get(entry.projectId)?.size ?? 0) > 1
    ) {
      skipped.push({ ...entry, reason: "ambiguous" });
      continue;
    }
    unique.push(entry);
  }
  return { unique, skipped };
}

async function readPlatformCredential(
  fetchImpl: typeof fetch,
  opsToken: string,
  baseUrl: string,
  projectId: string,
): Promise<ExistingCredential> {
  const url = new URL("/api/ops/project-credential", baseUrl);
  url.searchParams.set("projectId", projectId);

  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${opsToken}` },
    });
  } catch {
    throw new Error(`Platform credential lookup failed for project ${projectId}`);
  }
  if (!response.ok) {
    throw new Error(`Platform credential lookup returned HTTP ${response.status} for project ${projectId}`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Platform credential lookup returned invalid JSON for project ${projectId}`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`Platform credential lookup returned an invalid body for project ${projectId}`);
  }
  const record = body as Record<string, unknown>;
  if (record.projectId !== projectId) {
    throw new Error(`Platform credential lookup returned the wrong project for ${projectId}`);
  }
  if (record.credential === null) {
    if (record.workspaceId !== undefined) {
      throw new Error(`Platform credential lookup returned an inconsistent missing body for project ${projectId}`);
    }
    return { kind: "missing" };
  }
  if (
    typeof record.workspaceId === "string"
    && Array.isArray(record.scopes)
    && record.scopes.every((scope) => typeof scope === "string")
  ) {
    return {
      kind: "existing",
      workspaceId: record.workspaceId,
      scopes: record.scopes as string[],
      ...(typeof record.issuedAt === "string" ? { issuedAt: record.issuedAt } : {}),
    };
  }
  throw new Error(`Platform credential lookup returned an invalid body for project ${projectId}`);
}

async function recordPlatformCredential(
  fetchImpl: typeof fetch,
  opsToken: string,
  baseUrl: string,
  input: { projectId: string; workspaceId: string; token: string },
): Promise<void> {
  const url = new URL("/api/ops/project-credential", baseUrl);
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${opsToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        token: input.token,
        scopes: [...DOCUMENT_SCOPES],
        note: CREDENTIAL_NOTE,
      }),
    });
  } catch {
    throw new Error(`Platform credential record failed for project ${input.projectId}`);
  }
  if (!response.ok) {
    throw new Error(`Platform credential record returned HTTP ${response.status} for project ${input.projectId}`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Platform credential record returned invalid JSON for project ${input.projectId}`);
  }
  if (
    !body
    || typeof body !== "object"
    || Array.isArray(body)
    || (body as Record<string, unknown>).projectId !== input.projectId
    || (body as Record<string, unknown>).recorded !== true
  ) {
    throw new Error(`Platform credential record was not confirmed for project ${input.projectId}`);
  }
}

function scopesAreExact(scopes: string[]): boolean {
  const expected = new Set<string>(DOCUMENT_SCOPES);
  return scopes.length === expected.size && scopes.every((scope) => expected.has(scope));
}

function summarize(results: Result[]): Record<string, number> {
  const summary: Record<string, number> = {};
  for (const result of results) {
    summary[result.status] = (summary[result.status] ?? 0) + 1;
  }
  return summary;
}

export async function runDocumentCredentialMapping(
  input: MappingInput[],
  options: { apply: boolean; deps: Dependencies },
): Promise<Report> {
  const { apply, deps } = options;
  const opsToken = deps.opsToken.trim();
  if (!opsToken) throw new Error("OPS_TOKEN is required");
  const baseUrl = deps.baseUrl ?? OPS_BASE_URL;
  const results: Result[] = [];

  const classified = classifyBindings(input);
  for (const skipped of classified.skipped) {
    results.push({
      customerId: skipped.customerId,
      siteId: skipped.siteId,
      projectId: skipped.projectId,
      status: skipped.reason === "duplicate" ? "skipped_duplicate" : "skipped_ambiguous",
    });
  }

  // Preflight every candidate before any issuance. An unexpected error here
  // aborts the run with nothing written on the CrawlSEO side.
  const candidates: Array<{ entry: MappingInput; workspaceId: string }> = [];
  for (const entry of classified.unique) {
    let site: SiteLookup;
    try {
      site = await deps.db.site.findUnique({
        where: { id: entry.siteId },
        select: {
          id: true,
          projectId: true,
          project: { select: { id: true, workspaceId: true } },
        },
      });
    } catch {
      throw new Error(`CrawlSEO site lookup failed for site ${entry.siteId}`);
    }
    if (!site) {
      results.push({
        customerId: entry.customerId,
        siteId: entry.siteId,
        projectId: entry.projectId,
        status: "skipped_site_not_found",
      });
      continue;
    }
    if (
      site.projectId !== entry.projectId
      || !site.project
      || site.project.id !== entry.projectId
      || typeof site.project.workspaceId !== "string"
      || site.project.workspaceId.trim() === ""
    ) {
      results.push({
        customerId: entry.customerId,
        siteId: entry.siteId,
        projectId: entry.projectId,
        status: "skipped_site_project_mismatch",
      });
      continue;
    }
    const workspaceId = site.project.workspaceId;
    const existing = await readPlatformCredential(deps.fetch, opsToken, baseUrl, entry.projectId);
    if (existing.kind === "existing") {
      results.push({
        customerId: entry.customerId,
        siteId: entry.siteId,
        projectId: entry.projectId,
        status: "skipped_existing",
        workspaceId: existing.workspaceId,
        scopes: existing.scopes,
      });
      continue;
    }
    candidates.push({ entry, workspaceId });
  }

  if (!apply) {
    for (const { entry, workspaceId } of candidates) {
      results.push({
        customerId: entry.customerId,
        siteId: entry.siteId,
        projectId: entry.projectId,
        status: "would_issue",
        workspaceId,
        scopes: [...DOCUMENT_SCOPES],
      });
    }
    return { mode: "dry-run", results, summary: summarize(results) };
  }

  for (let index = 0; index < candidates.length; index += 1) {
    const { entry, workspaceId } = candidates[index];
    // Re-check immediately before issuance so a concurrent record cannot be
    // replaced by the POST below.
    const current = await readPlatformCredential(deps.fetch, opsToken, baseUrl, entry.projectId);
    if (current.kind === "existing") {
      results.push({
        customerId: entry.customerId,
        siteId: entry.siteId,
        projectId: entry.projectId,
        status: "skipped_existing",
        workspaceId: current.workspaceId,
        scopes: current.scopes,
      });
      continue;
    }
    let issued: Awaited<ReturnType<Dependencies["createServiceCredential"]>>;
    try {
      issued = await deps.createServiceCredential(entry.projectId, [...DOCUMENT_SCOPES], {
        idempotencyKey: idempotencyKeyFor(entry.projectId),
        principalName: PRINCIPAL_NAME,
        revokeExisting: false,
        reissueIfReused: false,
      });
    } catch {
      throw new Error(`Credential creation failed for project ${entry.projectId}`);
    }
    if (
      !issued
      || issued.reused
      || typeof issued.token !== "string"
      || !issued.token.startsWith("cseo_")
    ) {
      throw new Error(
        `Credential for project ${entry.projectId} already exists for the idempotency key but its plaintext is unavailable; refusing to reissue`,
      );
    }

    await recordPlatformCredential(deps.fetch, opsToken, baseUrl, {
      projectId: entry.projectId,
      workspaceId,
      token: issued.token,
    });

    const verified = await readPlatformCredential(deps.fetch, opsToken, baseUrl, entry.projectId);
    if (
      verified.kind !== "existing"
      || verified.workspaceId !== workspaceId
      || !scopesAreExact(verified.scopes)
    ) {
      throw new Error(`Platform credential verification failed for project ${entry.projectId}`);
    }

    results.push({
      customerId: entry.customerId,
      siteId: entry.siteId,
      projectId: entry.projectId,
      status: "issued_recorded_verified",
      workspaceId,
      scopes: verified.scopes,
    });
  }

  return { mode: "apply", results, summary: summarize(results) };
}

export function redact(text: string): string {
  const opsToken = process.env.OPS_TOKEN?.trim();
  let safe = text.replace(/cseo_[A-Za-z0-9_-]+/g, "[redacted]");
  if (opsToken) safe = safe.split(opsToken).join("[redacted]");
  return safe;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  for (const arg of args) {
    if (arg !== "--apply") throw new Error("Usage: backfill-document-credentials.ts [--apply]");
  }
  const apply = args.includes("--apply");

  const { loadEnvConfig } = await import("@next/env");
  loadEnvConfig(process.cwd());

  const opsToken = process.env.OPS_TOKEN?.trim();
  if (!opsToken) throw new Error("OPS_TOKEN is required");

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const input = parseInput(Buffer.concat(chunks).toString("utf8"));

  const { db } = await import("@/lib/db");
  const { createServiceCredential } = await import("@/lib/auth/service-credentials");
  try {
    const report = await runDocumentCredentialMapping(input, {
      apply,
      deps: { db, fetch, createServiceCredential, opsToken },
    });
    process.stdout.write(`${redact(JSON.stringify(report, null, 2))}\n`);
  } finally {
    await db.$disconnect();
  }
}

const entrypoint = process.argv[1] ?? "";
if (entrypoint.endsWith("backfill-document-credentials.ts")) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "document credential mapping failed";
    process.stderr.write(`${redact(message).slice(0, 500)}\n`);
    process.exitCode = 1;
  });
}
