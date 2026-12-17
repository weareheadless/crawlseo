import type { GoogleCredentialProvider } from "./credential-provider";
import { GA4_SCOPE, GSC_SCOPE } from "./connections";

/**
 * The two Google reads the platform Google connect performs, behind an
 * interface so route tests never call Google.
 *
 * - GSC: `sites.get` proves the service account can read the exact property.
 * - GA4 Admin: `properties.get` proves read access, and `dataStreams.list`
 *   supplies the web stream `defaultUri` hosts the domain match checks.
 */
export type GoogleCheckResult = { ok: true } | { ok: false; reason: string };
export type GoogleWebStreamsResult =
  | { ok: true; urls: string[] }
  | { ok: false; reason: string };

export interface PlatformGoogleApi {
  searchConsoleSiteReadable(
    provider: GoogleCredentialProvider,
    property: string
  ): Promise<GoogleCheckResult>;
  analyticsPropertyReadable(
    provider: GoogleCredentialProvider,
    propertyId: string
  ): Promise<GoogleCheckResult>;
  analyticsWebStreamUrls(
    provider: GoogleCredentialProvider,
    propertyId: string
  ): Promise<GoogleWebStreamsResult>;
}

const GSC_API_BASE = "https://www.googleapis.com/webmasters/v3";
const GA4_ADMIN_API = "https://analyticsadmin.googleapis.com/v1beta";

async function tokenOrReason(
  provider: GoogleCredentialProvider,
  scopes: string[]
): Promise<{ ok: true; token: string } | { ok: false; reason: string }> {
  try {
    const token = await provider.getAccessToken(scopes);
    if (!token) return { ok: false, reason: "Google did not return an access token" };
    return { ok: true, token };
  } catch {
    return { ok: false, reason: "Platform Google credential could not obtain an access token" };
  }
}

export const defaultPlatformGoogleApi: PlatformGoogleApi = {
  async searchConsoleSiteReadable(provider, property) {
    const token = await tokenOrReason(provider, [GSC_SCOPE]);
    if (!token.ok) return token;
    let response: Response;
    try {
      response = await fetch(`${GSC_API_BASE}/sites/${encodeURIComponent(property)}`, {
        headers: { Authorization: `Bearer ${token.token}`, accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return { ok: false, reason: "Search Console could not be reached" };
    }
    if (response.ok) return { ok: true };
    if (response.status === 403 || response.status === 404) {
      return { ok: false, reason: "Search Console property is not accessible to the platform service account" };
    }
    return { ok: false, reason: `Search Console check failed (HTTP ${response.status})` };
  },

  async analyticsPropertyReadable(provider, propertyId) {
    const token = await tokenOrReason(provider, [GA4_SCOPE]);
    if (!token.ok) return token;
    let response: Response;
    try {
      response = await fetch(`${GA4_ADMIN_API}/properties/${propertyId}`, {
        headers: { Authorization: `Bearer ${token.token}`, accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return { ok: false, reason: "Google Analytics Admin API could not be reached" };
    }
    if (response.ok) return { ok: true };
    if (response.status === 403 || response.status === 404) {
      return { ok: false, reason: "GA4 property is not accessible to the platform service account" };
    }
    return { ok: false, reason: `GA4 property check failed (HTTP ${response.status})` };
  },

  async analyticsWebStreamUrls(provider, propertyId) {
    const token = await tokenOrReason(provider, [GA4_SCOPE]);
    if (!token.ok) return token;
    const urls: string[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (;;) {
      const query = new URLSearchParams({ pageSize: "200" });
      if (pageToken) query.set("pageToken", pageToken);
      let response: Response;
      try {
        response = await fetch(
          `${GA4_ADMIN_API}/properties/${propertyId}/dataStreams?${query.toString()}`,
          {
            headers: { Authorization: `Bearer ${token.token}`, accept: "application/json" },
            signal: AbortSignal.timeout(30_000),
          }
        );
      } catch {
        return { ok: false, reason: "GA4 data streams could not be reached" };
      }
      if (!response.ok) {
        return { ok: false, reason: `GA4 data streams could not be read (HTTP ${response.status})` };
      }
      const body = (await response.json().catch(() => null)) as {
        dataStreams?: Array<{
          type?: unknown;
          webStreamData?: { defaultUri?: unknown };
        }>;
        nextPageToken?: unknown;
      } | null;
      if (!body) return { ok: false, reason: "GA4 data streams response was invalid" };
      for (const stream of body.dataStreams ?? []) {
        if (stream?.type !== "WEB_DATA_STREAM") continue;
        if (typeof stream.webStreamData?.defaultUri === "string") {
          urls.push(stream.webStreamData.defaultUri);
        }
      }
      const next = typeof body.nextPageToken === "string" ? body.nextPageToken : undefined;
      if (!next || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    }
    return { ok: true, urls };
  },
};
