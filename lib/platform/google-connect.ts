import { IntegrationProvider, JobKind } from "@prisma/client";
import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { credentialProviderForConnection, type GoogleConnectionCredentialRow } from "@/lib/integrations/google/connections";
import {
  defaultPlatformGoogleApi,
  type PlatformGoogleApi,
} from "@/lib/integrations/google/platform-api";
import { gscPropertyCoversDomain } from "@/lib/projects/provision-project";
import { enqueueJob } from "@/lib/jobs/queue";
import { PlatformHttpError } from "./http-error";
import { findPlatformProject } from "./tenant-provisioning";

/**
 * Platform Google connect (TENANT-FROM-ZERO step 4a).
 *
 * One service-account GoogleConnection serves every tenant on this CrawlSEO
 * instance. It is located by `CRAWLSEO_PLATFORM_GOOGLE_CONNECTION_ID` when set,
 * otherwise by the well-known workspace `platform` (externalOrganizationId
 * "platform") and its active SERVICE_ACCOUNT / PLATFORM_MANAGED connection.
 * That is shell configuration, identical for every tenant — no tenant maps a
 * Google connection of its own.
 */
export const PLATFORM_WORKSPACE_EXTERNAL_ID = "platform";

export type GoogleConnectResult = {
  gsc?: { status: "granted" | "refused"; reason?: string };
  ga4?: { status: "granted" | "refused"; reason?: string };
};

function normalizedHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

function hostKey(value: string): string {
  return normalizedHost(value).replace(/^www\./, "");
}

function hostFromUri(uri: string): string | null {
  try {
    const url = new URL(uri.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = normalizedHost(url.hostname);
    return host || null;
  } catch {
    return null;
  }
}

/**
 * A GSC property covers a site when it is a `sc-domain:` for the host or a
 * parent domain, or a URL-prefix property on the site's own host.
 */
export function gscPropertyMatchesSite(property: string, siteHost: string): boolean {
  const normalizedProperty = property.trim().toLowerCase();
  const host = normalizedHost(siteHost);
  if (!gscPropertyCoversDomain(normalizedProperty, host)) return false;
  if (normalizedProperty.startsWith("sc-domain:")) return true;
  let url: URL;
  try {
    url = new URL(normalizedProperty);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return normalizedHost(url.hostname) === host;
}

/** GA4's web stream `defaultUri` matches the site host ignoring a leading www. */
export function ga4DefaultUriMatchesHost(defaultUri: string, siteHost: string): boolean {
  const uriHost = hostFromUri(defaultUri);
  if (!uriHost) return false;
  return hostKey(uriHost) === hostKey(siteHost);
}

function propertyKey(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

async function platformGoogleConnection(): Promise<GoogleConnectionCredentialRow> {
  const select = {
    id: true,
    type: true,
    status: true,
    encryptedCredentials: true,
    metadata: true,
  } as const;
  const usable = (connection: { type: string; status: string }): boolean =>
    connection.status === "ACTIVE" &&
    (connection.type === "SERVICE_ACCOUNT" || connection.type === "PLATFORM_MANAGED");

  const connectionId = process.env.CRAWLSEO_PLATFORM_GOOGLE_CONNECTION_ID?.trim();
  if (connectionId) {
    const connection = await db.googleConnection.findUnique({
      where: { id: connectionId },
      select,
    });
    if (!connection || !usable(connection)) {
      throw new PlatformHttpError(503, "Platform Google connection is not available");
    }
    return connection;
  }

  const workspace = await db.workspace.findUnique({
    where: { externalOrganizationId: PLATFORM_WORKSPACE_EXTERNAL_ID },
    select: { id: true },
  });
  if (!workspace) {
    throw new PlatformHttpError(503, "Platform Google connection is not configured");
  }
  const connection = await db.googleConnection.findFirst({
    where: {
      workspaceId: workspace.id,
      status: "ACTIVE",
      type: { in: ["SERVICE_ACCOUNT", "PLATFORM_MANAGED"] },
    },
    orderBy: { createdAt: "asc" },
    select,
  });
  if (!connection) {
    throw new PlatformHttpError(503, "Platform Google connection is not configured");
  }
  return connection;
}

async function saveGrantAndQueue(input: {
  connectionId: string;
  projectId: string;
  siteId: string;
  provider: IntegrationProvider;
  externalResourceId: string;
  metadata: Record<string, string>;
  jobKind: JobKind;
  jobPayload: Record<string, unknown>;
  jobIdempotencyKey: string;
  siteGscProperty?: string;
}): Promise<void> {
  const now = new Date();
  const matching = await db.integrationGrant.findFirst({
    where: {
      connectionId: input.connectionId,
      projectId: input.projectId,
      siteId: input.siteId,
      provider: input.provider,
      externalResourceId: input.externalResourceId,
    },
    select: { id: true },
  });
  let grantId: string;
  if (matching) {
    await db.integrationGrant.update({
      where: { id: matching.id },
      data: {
        connectionId: input.connectionId,
        externalResourceId: input.externalResourceId,
        metadata: input.metadata,
        status: "ACTIVE",
        safeErrorCode: null,
        lastValidatedAt: now,
        lastSuccessfulAt: now,
      },
    });
    grantId = matching.id;
  } else {
    const existing = await db.integrationGrant.findFirst({
      where: {
        projectId: input.projectId,
        siteId: input.siteId,
        provider: input.provider,
      },
      orderBy: { updatedAt: "desc" },
      select: { id: true },
    });
    if (existing) {
      await db.integrationGrant.update({
        where: { id: existing.id },
        data: {
          connectionId: input.connectionId,
          externalResourceId: input.externalResourceId,
          metadata: input.metadata,
          status: "ACTIVE",
          safeErrorCode: null,
          lastValidatedAt: now,
          lastSuccessfulAt: now,
        },
      });
      grantId = existing.id;
    } else {
      const created = await db.integrationGrant.create({
        data: {
          connectionId: input.connectionId,
          projectId: input.projectId,
          siteId: input.siteId,
          provider: input.provider,
          externalResourceId: input.externalResourceId,
          metadata: input.metadata,
          status: "ACTIVE",
          lastValidatedAt: now,
          lastSuccessfulAt: now,
        },
        select: { id: true },
      });
      grantId = created.id;
    }
  }

  await db.integrationGrant.updateMany({
    where: {
      projectId: input.projectId,
      siteId: input.siteId,
      provider: input.provider,
      status: { not: "REVOKED" },
      id: { not: grantId },
    },
    data: { status: "REVOKED", safeErrorCode: "REPLACED_BY_PLATFORM_CONNECT" },
  });

  if (input.siteGscProperty) {
    await db.site.update({
      where: { id: input.siteId },
      data: { gscProperty: input.siteGscProperty },
    });
  }

  await enqueueJob({
    projectId: input.projectId,
    siteId: input.siteId,
    kind: input.jobKind,
    payload: input.jobPayload,
    idempotencyKey: input.jobIdempotencyKey,
  });
}

export async function connectPlatformSiteGoogle(
  input: {
    customerId: string;
    siteRef: string;
    gscProperty?: string;
    ga4Property?: string;
  },
  options: { api?: PlatformGoogleApi } = {}
): Promise<GoogleConnectResult> {
  const gscProperty = input.gscProperty === undefined ? undefined : input.gscProperty.trim();
  if (gscProperty !== undefined && !gscProperty) {
    throw new PlatformHttpError(400, "gscProperty must not be empty");
  }
  const ga4Raw = input.ga4Property === undefined ? undefined : input.ga4Property.trim();
  if (ga4Raw !== undefined && !ga4Raw) {
    throw new PlatformHttpError(400, "ga4Property must not be empty");
  }
  if (gscProperty === undefined && ga4Raw === undefined) {
    throw new PlatformHttpError(400, "gscProperty or ga4Property is required");
  }
  let ga4PropertyId: string | undefined;
  if (ga4Raw !== undefined) {
    ga4PropertyId = ga4Raw.replace(/^properties\//, "");
    if (!/^\d+$/.test(ga4PropertyId)) {
      throw new PlatformHttpError(400, "GA4 property ID is invalid");
    }
  }

  const project = await findPlatformProject(input.customerId);
  const site = await db.site.findFirst({
    where: { projectId: project.id, siteRef: input.siteRef.trim() },
    select: { id: true, domain: true, retiredAt: true },
  });
  if (!site) throw new PlatformHttpError(404, "Site not found");
  if (site.retiredAt) throw new PlatformHttpError(409, "Site is retired");

  const connection = await platformGoogleConnection();
  const api = options.api ?? defaultPlatformGoogleApi;
  const result: GoogleConnectResult = {};

  if (gscProperty !== undefined) {
    if (!gscPropertyMatchesSite(gscProperty, site.domain)) {
      result.gsc = {
        status: "refused",
        reason: `Search Console property ${gscProperty} does not cover ${site.domain}`,
      };
    } else {
      const provider = await credentialProviderForConnection(
        connection,
        IntegrationProvider.GOOGLE_SEARCH_CONSOLE
      );
      const readable = await api.searchConsoleSiteReadable(provider, gscProperty);
      if (!readable.ok) {
        result.gsc = { status: "refused", reason: readable.reason };
      } else {
        await saveGrantAndQueue({
          connectionId: connection.id,
          projectId: project.id,
          siteId: site.id,
          provider: IntegrationProvider.GOOGLE_SEARCH_CONSOLE,
          externalResourceId: gscProperty,
          metadata: {
            propertyType: gscProperty.toLowerCase().startsWith("sc-domain:") ? "domain" : "siteUrl",
          },
          jobKind: JobKind.GSC_SYNC,
          jobPayload: { daysBack: 28 },
          jobIdempotencyKey: `platform-google:${site.id}:gsc:${propertyKey(gscProperty)}`,
          siteGscProperty: gscProperty,
        });
        result.gsc = { status: "granted" };
      }
    }
  }

  if (ga4PropertyId !== undefined) {
    const provider = await credentialProviderForConnection(
      connection,
      IntegrationProvider.GOOGLE_ANALYTICS
    );
    const readable = await api.analyticsPropertyReadable(provider, ga4PropertyId);
    if (!readable.ok) {
      result.ga4 = { status: "refused", reason: readable.reason };
    } else {
      const streams = await api.analyticsWebStreamUrls(provider, ga4PropertyId);
      if (!streams.ok) {
        result.ga4 = { status: "refused", reason: streams.reason };
      } else {
        const matched = streams.urls
          .map((uri) => ({ uri, host: hostFromUri(uri) }))
          .find(
            (entry): entry is { uri: string; host: string } =>
              entry.host !== null && ga4DefaultUriMatchesHost(entry.uri, site.domain)
          );
        if (!matched) {
          result.ga4 = {
            status: "refused",
            reason: `GA4 property ${ga4PropertyId} has no web data stream for ${site.domain}`,
          };
        } else {
          await saveGrantAndQueue({
            connectionId: connection.id,
            projectId: project.id,
            siteId: site.id,
            provider: IntegrationProvider.GOOGLE_ANALYTICS,
            externalResourceId: ga4PropertyId,
            metadata: { propertyType: "propertyId", hostName: matched.host },
            jobKind: JobKind.GA4_SYNC,
            jobPayload: {},
            jobIdempotencyKey: `platform-google:${site.id}:ga4:${propertyKey(ga4PropertyId)}`,
          });
          result.ga4 = { status: "granted" };
        }
      }
    }
  }

  return result;
}
