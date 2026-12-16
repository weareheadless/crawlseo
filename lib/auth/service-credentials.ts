import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

const TOKEN_PREFIX = "cseo_";
const TOKEN_BYTES = 32;
const MAX_TOKEN_LENGTH = 512;

const KNOWN_SCOPES = new Set([
  "project:read",
  "document:read",
  "document:write",
  "seo:read",
  "seo:research:request",
  "analytics:read",
  "crawl:read",
  "crawl:run",
  "connector:read",
  "connector:write",
]);

export type ServicePrincipalContext = {
  credentialId: string;
  servicePrincipalId: string;
  workspaceId: string;
  projectId: string;
  scopes: string[];
};

export class ServiceAuthError extends Error {
  readonly statusCode: 401 | 403;

  constructor(message: string, statusCode: 401 | 403 = 401) {
    super(message);
    this.name = "ServiceAuthError";
    this.statusCode = statusCode;
  }
}

export function hashServiceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function normalizeScopes(scopes: string[]): string[] {
  const normalized = [...new Set(scopes.map((scope) => scope.trim()).filter(Boolean))];
  if (normalized.some((scope) => !KNOWN_SCOPES.has(scope))) {
    throw new Error("Unknown service credential scope");
  }
  return normalized;
}

function parseScopes(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((scope) => typeof scope !== "string")) {
    return [];
  }
  return value;
}

export async function createServiceCredential(
  projectId: string,
  scopes: string[],
  options: {
    idempotencyKey: string;
    principalName?: string;
    expiresAt?: Date;
    revokeExisting?: boolean;
    reissueIfReused?: boolean;
    requestHash?: string;
    transaction?: Prisma.TransactionClient;
  }
): Promise<{
  credentialId: string;
  servicePrincipalId: string;
  token: string | null;
  reused: boolean;
}> {
  const idempotencyKey = options.idempotencyKey.trim();
  if (!idempotencyKey || idempotencyKey.length > 240) {
    throw new Error("A non-empty credential idempotency key is required");
  }
  const normalizedScopes = normalizeScopes(scopes);
  const principalName = options.principalName?.trim() || "site-agent";
  const client = options.transaction ?? db;

  const principal = await client.servicePrincipal.upsert({
    where: { projectId_name: { projectId, name: principalName } },
    create: { projectId, name: principalName },
    update: {},
    select: { id: true, status: true },
  });

  if (principal.status !== "ACTIVE") {
    throw new ServiceAuthError("Service principal is revoked", 403);
  }

  const existing = await client.serviceCredential.findUnique({
    where: { issuanceIdempotencyKey: idempotencyKey },
    select: { id: true, servicePrincipalId: true, scopes: true, expiresAt: true, revokedAt: true, issuanceRequestHash: true },
  });
  if (existing) {
    if (existing.servicePrincipalId !== principal.id) {
      throw new Error("Credential idempotency key is already in use");
    }
    if (options.requestHash !== undefined && existing.issuanceRequestHash !== options.requestHash) {
      throw new Error("Credential idempotency key was already used for different request inputs");
    }
    const existingScopes = normalizeScopes(parseScopes(existing.scopes)).sort();
    const requestedScopes = [...normalizedScopes].sort();
    if (existingScopes.length !== requestedScopes.length
        || existingScopes.some((scope, index) => scope !== requestedScopes[index])) {
      throw new Error("Credential idempotency key was already used with different scopes");
    }
    if (options.reissueIfReused === true) {
      if (existing.revokedAt || (existing.expiresAt && existing.expiresAt <= new Date())) {
        throw new ServiceAuthError("Service credential for this idempotency key is no longer active", 403);
      }
      const token = `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
      await client.serviceCredential.update({
        where: { id: existing.id },
        data: {
          tokenPrefix: token.slice(0, 12),
          tokenHash: hashServiceToken(token),
          scopes: normalizedScopes,
          expiresAt: options.expiresAt,
          revokedAt: null,
          secretDeliveredAt: new Date(),
        },
      });
      return {
        credentialId: existing.id,
        servicePrincipalId: principal.id,
        token,
        reused: true,
      };
    }
    if (existing.revokedAt || (existing.expiresAt && existing.expiresAt <= new Date())) {
      throw new ServiceAuthError("Service credential for this idempotency key is no longer active", 403);
    }
    return {
      credentialId: existing.id,
      servicePrincipalId: principal.id,
      token: null,
      reused: true,
    };
  }

  const token = `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
  const now = new Date();

  if (options.revokeExisting !== false) {
    await client.serviceCredential.updateMany({
      where: { servicePrincipalId: principal.id, revokedAt: null },
      data: { revokedAt: now },
    });
  }

  try {
    const credential = await client.serviceCredential.create({
      data: {
        servicePrincipalId: principal.id,
        tokenPrefix: token.slice(0, 12),
        tokenHash: hashServiceToken(token),
        issuanceIdempotencyKey: idempotencyKey,
        issuanceRequestHash: options.requestHash,
        scopes: normalizedScopes,
        expiresAt: options.expiresAt,
        secretDeliveredAt: now,
      },
      select: { id: true },
    });

    return {
      credentialId: credential.id,
      servicePrincipalId: principal.id,
      token,
      reused: false,
    };
  } catch (error) {
    // A concurrent retry may have won the unique idempotency key race.
    if ((error as { code?: string }).code === "P2002") {
      const winner = await client.serviceCredential.findUnique({
        where: { issuanceIdempotencyKey: idempotencyKey },
        select: { id: true, servicePrincipalId: true, scopes: true, expiresAt: true, revokedAt: true, issuanceRequestHash: true },
      });
      if (winner?.servicePrincipalId === principal.id) {
        if (options.requestHash !== undefined && winner.issuanceRequestHash !== options.requestHash) {
          throw new Error("Credential idempotency key was already used for different request inputs");
        }
        const winnerScopes = normalizeScopes(parseScopes(winner.scopes)).sort();
        const requestedScopes = [...normalizedScopes].sort();
        if (winnerScopes.length !== requestedScopes.length
            || winnerScopes.some((scope, index) => scope !== requestedScopes[index])) {
          throw new Error("Credential idempotency key was already used with different scopes");
        }
        if (winner.revokedAt || (winner.expiresAt && winner.expiresAt <= new Date())) {
          throw new ServiceAuthError("Service credential for this idempotency key is no longer active", 403);
        }
        return {
          credentialId: winner.id,
          servicePrincipalId: principal.id,
          token: null,
          reused: true,
        };
      }
    }
    throw error;
  }
}

export async function authenticateServiceToken(
  token: string | null | undefined
): Promise<ServicePrincipalContext> {
  if (!token || token.length > MAX_TOKEN_LENGTH) {
    throw new ServiceAuthError("Invalid service credentials");
  }

  const tokenHash = hashServiceToken(token);
  const credential = await db.serviceCredential.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      tokenHash: true,
      scopes: true,
      expiresAt: true,
      revokedAt: true,
      servicePrincipal: {
        select: {
          id: true,
          status: true,
          projectId: true,
          project: {
            select: {
              workspaceId: true,
              status: true,
              workspace: { select: { status: true } },
            },
          },
        },
      },
    },
  });

  const expected = Buffer.from(credential?.tokenHash ?? "", "hex");
  const actual = Buffer.from(tokenHash, "hex");
  if (!credential || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new ServiceAuthError("Invalid service credentials");
  }
  if (
    credential.revokedAt ||
    (credential.expiresAt && credential.expiresAt <= new Date()) ||
    credential.servicePrincipal.status !== "ACTIVE"
  ) {
    throw new ServiceAuthError("Service credentials are no longer active", 401);
  }
  if (
    credential.servicePrincipal.project.status !== "ACTIVE" ||
    credential.servicePrincipal.project.workspace.status !== "ACTIVE"
  ) {
    throw new ServiceAuthError("Project is not active", 403);
  }

  void db.serviceCredential
    .update({ where: { id: credential.id }, data: { lastUsedAt: new Date() } })
    .catch(() => undefined);

  return {
    credentialId: credential.id,
    servicePrincipalId: credential.servicePrincipal.id,
    workspaceId: credential.servicePrincipal.project.workspaceId,
    projectId: credential.servicePrincipal.projectId,
    scopes: parseScopes(credential.scopes),
  };
}

export function requireProjectScope(
  principal: ServicePrincipalContext,
  scope: string
): void {
  if (!principal.scopes.includes(scope)) {
    throw new ServiceAuthError("Service credential lacks required scope", 403);
  }
}

export async function revokeServiceCredential(
  credentialId: string,
  projectId: string
): Promise<void> {
  await db.serviceCredential.updateMany({
    where: {
      id: credentialId,
      servicePrincipal: { projectId },
      revokedAt: null,
    },
    data: { revokedAt: new Date() },
  });
}
