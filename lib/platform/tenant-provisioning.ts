import { createHash, randomUUID } from "node:crypto";
import { JobKind, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { createServiceCredential } from "@/lib/auth/service-credentials";
import { enqueueJob } from "@/lib/jobs/queue";
import { PlatformHttpError } from "./http-error";
import { ensurePlatformResearchDefaults } from "./research-defaults";

/**
 * CrawlSEO side of the platform tenant flow (TENANT-FROM-ZERO step 4a).
 *
 * Every tenant is addressed by the dashboard's customer id. The CrawlSEO
 * workspace and project both carry `platform:<customerId>` as their external
 * id, so provisioning is idempotent for every tenant with no per-tenant state.
 */
export const PLATFORM_ORIGIN = "platform";
export const PLATFORM_CREDENTIAL_PRINCIPAL = "platform";
export const PLATFORM_CREDENTIAL_SCOPES = ["project:read", "document:read", "document:write"] as const;

export type PlatformCredential = {
  token: string;
  prefix: string;
  scopes: string[];
};

export type EnsurePlatformTenantResult = {
  projectId: string;
  workspaceId: string;
  created: boolean;
  /** True only when an existing legacy project was mapped to this customer. */
  adopted?: boolean;
  credential?: PlatformCredential;
};

export type RetiredTenantCounts = {
  project: number;
  sites: number;
  credentials: number;
  grants: number;
};

const CUSTOMER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SITE_REF_PATTERN = /^[^/\s]{1,200}$/;

function normalizedCustomerId(value: string): string {
  const customerId = value.trim();
  if (!CUSTOMER_ID_PATTERN.test(customerId)) {
    throw new PlatformHttpError(400, "Invalid customer id");
  }
  return customerId;
}

function normalizedSiteRef(value: string): string {
  const siteRef = value.trim();
  if (!SITE_REF_PATTERN.test(siteRef)) {
    throw new PlatformHttpError(400, "Invalid site ref");
  }
  return siteRef;
}

export function platformExternalId(customerId: string): string {
  return `${PLATFORM_ORIGIN}:${normalizedCustomerId(customerId)}`;
}

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

export function hostFromUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new PlatformHttpError(400, "A valid http(s) url is required");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PlatformHttpError(400, "A valid http(s) url is required");
  }
  if (url.username || url.password) {
    throw new PlatformHttpError(400, "The site url must not contain credentials");
  }
  const host = normalizeHost(url.hostname);
  if (!host) throw new PlatformHttpError(400, "A valid http(s) url is required");
  return host;
}

function keyDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function credentialValue(token: string): PlatformCredential {
  return {
    token,
    prefix: token.slice(0, 12),
    scopes: [...PLATFORM_CREDENTIAL_SCOPES],
  };
}

async function serializable<T>(
  run: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(run, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (error instanceof PlatformHttpError) throw error;
      const code = (error as { code?: string }).code;
      if ((code === "P2002" || code === "P2034") && attempt < 2) continue;
      throw error;
    }
  }
  throw new Error("Platform tenant transaction retry exhausted");
}

async function reissuePlatformCredential(
  tx: Prisma.TransactionClient,
  projectId: string
): Promise<PlatformCredential | undefined> {
  const principal = await tx.servicePrincipal.findUnique({
    where: { projectId_name: { projectId, name: PLATFORM_CREDENTIAL_PRINCIPAL } },
    select: { id: true, status: true },
  });
  if (principal) {
    if (principal.status !== "ACTIVE") {
      await tx.servicePrincipal.update({
        where: { id: principal.id },
        data: { status: "ACTIVE" },
      });
    }
    await tx.serviceCredential.updateMany({
      where: { servicePrincipalId: principal.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
  const issued = await createServiceCredential(projectId, [...PLATFORM_CREDENTIAL_SCOPES], {
    idempotencyKey: `platform-tenant-reissue:${projectId}:${randomUUID()}`,
    principalName: PLATFORM_CREDENTIAL_PRINCIPAL,
    revokeExisting: false,
    transaction: tx,
  });
  return issued.token ? credentialValue(issued.token) : undefined;
}

/**
 * Create or resolve one tenant's project. The credential exists only when the
 * project was created on this call, or when `reissue` is set; a reissue revokes
 * the previous platform-issued credential first.
 *
 * An existing legacy project can be mapped to the customer once with
 * `adoptProjectId`. It keeps its workspace, gets `platform:<customerId>` as its
 * external id, and records the previous id for audit. Re-running with the same
 * adoptProjectId is a no-op; a conflicting one is refused.
 */
export async function ensurePlatformTenant(input: {
  customerId: string;
  name: string;
  reissue?: boolean;
  adoptProjectId?: string;
}): Promise<EnsurePlatformTenantResult> {
  const customerId = normalizedCustomerId(input.customerId);
  const name = input.name.trim();
  if (!name || name.length > 500) {
    throw new PlatformHttpError(400, "A non-empty name is required");
  }
  const adoptProjectId = input.adoptProjectId === undefined ? undefined : input.adoptProjectId.trim();
  if (input.adoptProjectId !== undefined && !adoptProjectId) {
    throw new PlatformHttpError(400, "Invalid adoptProjectId");
  }
  const externalId = platformExternalId(customerId);

  return serializable(async (tx) => {
    const existingProject = await tx.project.findFirst({
      where: { externalProjectId: externalId },
      select: {
        id: true,
        workspaceId: true,
        name: true,
        status: true,
        retiredAt: true,
        workspace: { select: { externalOrganizationId: true, name: true } },
      },
    });
    if (existingProject) {
      if (adoptProjectId && adoptProjectId !== existingProject.id) {
        throw new PlatformHttpError(409, "A platform project already exists for this customer");
      }
      if (
        existingProject.name !== name ||
        existingProject.status !== "ACTIVE" ||
        existingProject.retiredAt !== null
      ) {
        await tx.project.update({
          where: { id: existingProject.id },
          data: { name, status: "ACTIVE", retiredAt: null },
        });
      }
      // A legacy shared workspace stays as it is; only the dedicated platform
      // workspace follows the tenant name.
      if (
        existingProject.workspace.externalOrganizationId === externalId &&
        existingProject.workspace.name !== name
      ) {
        await tx.workspace.update({ where: { id: existingProject.workspaceId }, data: { name } });
      }
      await ensurePlatformResearchDefaults(tx, { projectId: existingProject.id });
      const credential = input.reissue === true
        ? await reissuePlatformCredential(tx, existingProject.id)
        : undefined;
      return {
        projectId: existingProject.id,
        workspaceId: existingProject.workspaceId,
        created: false,
        ...(credential ? { credential } : {}),
      };
    }

    if (adoptProjectId) {
      const target = await tx.project.findUnique({
        where: { id: adoptProjectId },
        select: { id: true, workspaceId: true, externalProjectId: true, retiredAt: true },
      });
      if (!target) throw new PlatformHttpError(404, "Project to adopt was not found");
      if (target.retiredAt) throw new PlatformHttpError(409, "Project to adopt is retired");
      if (target.externalProjectId.startsWith(`${PLATFORM_ORIGIN}:`)) {
        throw new PlatformHttpError(409, "Project already belongs to a platform tenant");
      }
      await tx.project.update({
        where: { id: target.id },
        data: {
          externalProjectId: externalId,
          name,
          status: "ACTIVE",
          retiredAt: null,
          adoptedFromExternalProjectId: target.externalProjectId,
          adoptedAt: new Date(),
        },
      });
      await ensurePlatformResearchDefaults(tx, { projectId: target.id });
      const credential = input.reissue === true
        ? await reissuePlatformCredential(tx, target.id)
        : undefined;
      return {
        projectId: target.id,
        workspaceId: target.workspaceId,
        created: false,
        adopted: true,
        ...(credential ? { credential } : {}),
      };
    }

    const existingWorkspace = await tx.workspace.findUnique({
      where: { externalOrganizationId: externalId },
      select: { id: true, name: true },
    });
    let workspaceId: string;
    if (existingWorkspace) {
      workspaceId = existingWorkspace.id;
      if (existingWorkspace.name !== name) {
        await tx.workspace.update({ where: { id: workspaceId }, data: { name } });
      }
    } else {
      const workspace = await tx.workspace.create({
        data: { externalOrganizationId: externalId, name },
        select: { id: true },
      });
      workspaceId = workspace.id;
    }

    const project = await tx.project.create({
      data: {
        workspaceId,
        externalProjectId: externalId,
        name,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    await ensurePlatformResearchDefaults(tx, { projectId: project.id });
    const issued = await createServiceCredential(project.id, [...PLATFORM_CREDENTIAL_SCOPES], {
      idempotencyKey: `platform-tenant:${project.id}`,
      principalName: PLATFORM_CREDENTIAL_PRINCIPAL,
      revokeExisting: false,
      transaction: tx,
    });
    const credential = issued.token ? credentialValue(issued.token) : undefined;

    return {
      projectId: project.id,
      workspaceId,
      created: true,
      ...(credential ? { credential } : {}),
    };
  });
}

/** Resolve a provisioned tenant project by customer id. */
export async function findPlatformProject(customerId: string): Promise<{ id: string }> {
  const externalId = platformExternalId(customerId);
  const project = await db.project.findFirst({
    where: { externalProjectId: externalId },
    select: { id: true },
  });
  if (!project) throw new PlatformHttpError(404, "Tenant not found");
  return project;
}

/**
 * Retire one tenant: project and sites are marked retired, credentials and
 * grants revoked, queued jobs cancelled. Counts are rows changed by this call,
 * so a second delete returns zeros.
 */
export async function retirePlatformTenant(customerIdInput: string): Promise<{
  retired: RetiredTenantCounts;
}> {
  const customerId = normalizedCustomerId(customerIdInput);
  const externalId = platformExternalId(customerId);
  const retired: RetiredTenantCounts = { project: 0, sites: 0, credentials: 0, grants: 0 };

  await db.$transaction(async (tx) => {
    const projects = await tx.project.findMany({
      where: { externalProjectId: externalId },
      select: { id: true },
    });
    if (projects.length === 0) return;
    const now = new Date();
    for (const project of projects) {
      const projectResult = await tx.project.updateMany({
        where: { id: project.id, retiredAt: null },
        data: { retiredAt: now },
      });
      retired.project += projectResult.count;

      const siteResult = await tx.site.updateMany({
        where: { projectId: project.id, retiredAt: null },
        data: { retiredAt: now },
      });
      retired.sites += siteResult.count;

      const credentialResult = await tx.serviceCredential.updateMany({
        where: { servicePrincipal: { projectId: project.id }, revokedAt: null },
        data: { revokedAt: now },
      });
      retired.credentials += credentialResult.count;

      const grantResult = await tx.integrationGrant.updateMany({
        where: { projectId: project.id, status: { not: "REVOKED" } },
        data: { status: "REVOKED", safeErrorCode: "TENANT_RETIRED" },
      });
      retired.grants += grantResult.count;

      const sites = await tx.site.findMany({
        where: { projectId: project.id },
        select: { id: true },
      });
      await tx.job.updateMany({
        where: {
          OR: [
            { projectId: project.id },
            ...(sites.length ? [{ siteId: { in: sites.map((site) => site.id) } }] : []),
          ],
          status: { in: ["PENDING", "RUNNING"] },
        },
        data: { status: "CANCELLED", lastErrorCode: "TENANT_RETIRED" },
      });
    }
  });

  return { retired };
}

/**
 * Create or update the CrawlSEO site the dashboard maps to `siteRef`. A new
 * site or a changed host queues the first crawl and a vitals run. A host that
 * is already an active site of another project is a conflict.
 */
export async function upsertPlatformSite(input: {
  customerId: string;
  siteRef: string;
  url: string;
  name?: string;
}): Promise<{
  siteId: string;
  created: boolean;
  crawlQueued: boolean;
  vitalsQueued: boolean;
}> {
  const customerId = normalizedCustomerId(input.customerId);
  const siteRef = normalizedSiteRef(input.siteRef);
  const domain = hostFromUrl(input.url);
  if (input.name !== undefined && (typeof input.name !== "string" || input.name.trim().length > 500)) {
    throw new PlatformHttpError(400, "Invalid site name");
  }
  const project = await findPlatformProject(customerId);

  let existing = await db.site.findFirst({
    where: { projectId: project.id, siteRef },
    select: { id: true, domain: true, retiredAt: true },
  });

  const foreignConflict = await db.site.findFirst({
    where: {
      projectId: { not: project.id },
      domain: { equals: domain, mode: "insensitive" },
      retiredAt: null,
    },
    select: { id: true },
  });
  if (foreignConflict) {
    throw new PlatformHttpError(409, `Host ${domain} is already an active site of another project`);
  }

  // A host already owned by a legacy site of this tenant is that site's
  // history — crawls, pages and Google grants. Re-point that record to the
  // dashboard's siteRef instead of refusing or creating a duplicate; a
  // platform-created placeholder that held the same siteRef is retired.
  const hostSite = await db.site.findFirst({
    where: {
      projectId: project.id,
      domain: { equals: domain, mode: "insensitive" },
    },
    select: { id: true, siteRef: true, retiredAt: true },
  });

  let adoptedLegacySite = false;
  if (hostSite && hostSite.siteRef === null && hostSite.id !== existing?.id) {
    const placeholder = existing;
    if (placeholder) {
      await db.$transaction(async (tx) => {
        await tx.site.update({
          where: { id: placeholder.id },
          data: { siteRef: null, retiredAt: placeholder.retiredAt ?? new Date() },
        });
        await tx.site.update({
          where: { id: hostSite.id },
          data: { siteRef, ...(hostSite.retiredAt ? { retiredAt: null } : {}) },
        });
      });
    } else {
      await db.site.update({
        where: { id: hostSite.id },
        data: { siteRef, ...(hostSite.retiredAt ? { retiredAt: null } : {}) },
      });
    }
    existing = { id: hostSite.id, domain, retiredAt: null };
    adoptedLegacySite = true;
  }

  const localConflict = await db.site.findFirst({
    where: {
      projectId: project.id,
      domain: { equals: domain, mode: "insensitive" },
      ...(existing ? { id: { not: existing.id } } : {}),
    },
    select: { id: true, retiredAt: true },
  });
  if (localConflict) {
    throw new PlatformHttpError(409, `Host ${domain} already belongs to another site of this tenant`);
  }

  let siteId: string;
  let created = false;
  let hostChanged = false;
  if (existing) {
    siteId = existing.id;
    hostChanged = !adoptedLegacySite && normalizeHost(existing.domain) !== domain;
    if (!adoptedLegacySite && (hostChanged || existing.retiredAt)) {
      await db.site.update({
        where: { id: siteId },
        data: { domain, retiredAt: null },
      });
    }
  } else {
    try {
      const site = await db.site.create({
        data: { projectId: project.id, siteRef, domain },
        select: { id: true },
      });
      siteId = site.id;
      created = true;
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        throw new PlatformHttpError(409, `Host ${domain} is already an active site`);
      }
      throw error;
    }
  }

  // Every call, not only on create: a site provisioned before research defaults existed inherits them.
  await db.$transaction((tx) => ensurePlatformResearchDefaults(tx, { projectId: project.id, siteId }));

  let crawlQueued = false;
  let vitalsQueued = false;
  if (created || hostChanged) {
    const keyBase = `platform-site:${siteId}:${keyDigest(domain)}`;
    await enqueueJob({
      projectId: project.id,
      siteId,
      kind: JobKind.CRAWL,
      payload: { source: "platform" },
      idempotencyKey: `${keyBase}:crawl`,
    });
    crawlQueued = true;
    await enqueueJob({
      projectId: project.id,
      siteId,
      kind: JobKind.VITALS_SYNC,
      payload: { limit: 5 },
      idempotencyKey: `${keyBase}:vitals`,
    });
    vitalsQueued = true;
  }

  return { siteId, created, crawlQueued, vitalsQueued };
}

/** Retire one site by the dashboard's site ref. A repeat is a no-op. */
export async function retirePlatformSite(input: {
  customerId: string;
  siteRef: string;
}): Promise<{ siteId: string; retired: boolean }> {
  const customerId = normalizedCustomerId(input.customerId);
  const siteRef = normalizedSiteRef(input.siteRef);
  const project = await findPlatformProject(customerId);
  const site = await db.site.findFirst({
    where: { projectId: project.id, siteRef },
    select: { id: true, retiredAt: true },
  });
  if (!site) throw new PlatformHttpError(404, "Site not found");
  if (site.retiredAt) return { siteId: site.id, retired: false };
  const result = await db.site.updateMany({
    where: { id: site.id, retiredAt: null },
    data: { retiredAt: new Date() },
  });
  return { siteId: site.id, retired: result.count === 1 };
}

export type WorkspaceMove = {
  customerId: string;
  projectId: string;
  /** The workspace the project was in, by CrawlSEO id and external organization id. */
  fromWorkspaceId: string;
  fromWorkspace: string;
  /** The customer's own workspace; null on a dry run that would create it. */
  workspaceId: string | null;
  /** False when the project already lives in its own workspace. */
  moved: boolean;
  applied: boolean;
};

/**
 * Move a live `platform:<customerId>` project into the customer's own workspace
 * (`externalOrganizationId` = `platform:<customerId>`), creating it when missing.
 *
 * The project row moves; its sites, jobs, documents, grants and service
 * credentials follow it, because every one of them is keyed by the project. A
 * service credential's workspace is read from its project on each call, so the
 * token keeps working; a caller that stored the old workspace id must refresh it
 * (the response names the new one). Google grants keep pointing at their
 * connection, which stays where it is. Dry run unless `apply`; a repeat is a no-op.
 */
export async function moveTenantToOwnWorkspace(
  customerIdInput: string,
  options: { apply: boolean },
): Promise<WorkspaceMove> {
  const customerId = normalizedCustomerId(customerIdInput);
  const externalId = platformExternalId(customerId);
  return serializable(async (tx) => {
    const project = await tx.project.findFirst({
      where: { externalProjectId: externalId, retiredAt: null },
      select: { id: true, name: true, workspaceId: true, workspace: { select: { externalOrganizationId: true } } },
    });
    if (!project) throw new PlatformHttpError(404, "Tenant not found");
    const base = {
      customerId,
      projectId: project.id,
      fromWorkspaceId: project.workspaceId,
      fromWorkspace: project.workspace.externalOrganizationId,
    };
    if (project.workspace.externalOrganizationId === externalId) {
      return { ...base, workspaceId: project.workspaceId, moved: false, applied: false };
    }
    const target = await tx.workspace.findUnique({
      where: { externalOrganizationId: externalId },
      select: { id: true },
    });
    if (target) {
      const clash = await tx.project.findFirst({
        where: { workspaceId: target.id, externalProjectId: externalId },
        select: { id: true },
      });
      if (clash) throw new PlatformHttpError(409, "The customer's workspace already holds a project for this customer");
    }
    if (!options.apply) return { ...base, workspaceId: target?.id ?? null, moved: true, applied: false };
    const workspaceId = target
      ? target.id
      : (await tx.workspace.create({
          data: { externalOrganizationId: externalId, name: project.name },
          select: { id: true },
        })).id;
    await tx.project.update({ where: { id: project.id }, data: { workspaceId } });
    return { ...base, workspaceId, moved: true, applied: true };
  });
}

/**
 * Every live platform project into its own workspace: the fleet run of
 * `moveTenantToOwnWorkspace`. Retired projects stay where they are. Dry run
 * unless `apply`. One project's failure is reported and does not stop the rest.
 */
export async function separatePlatformWorkspaces(options: { apply: boolean }): Promise<{
  items: WorkspaceMove[];
  errors: { externalProjectId: string; error: string }[];
}> {
  const projects = await db.project.findMany({
    where: { retiredAt: null },
    select: { externalProjectId: true },
    orderBy: { createdAt: "asc" },
  });
  const items: WorkspaceMove[] = [];
  const errors: { externalProjectId: string; error: string }[] = [];
  for (const { externalProjectId } of projects) {
    if (!externalProjectId.startsWith(`${PLATFORM_ORIGIN}:`)) continue;
    try {
      items.push(await moveTenantToOwnWorkspace(externalProjectId.slice(PLATFORM_ORIGIN.length + 1), options));
    } catch (error) {
      errors.push({
        externalProjectId,
        error: error instanceof PlatformHttpError ? error.message : "move failed",
      });
    }
  }
  return { items, errors };
}
