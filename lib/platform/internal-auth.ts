import { createHash, createPublicKey, timingSafeEqual, verify as nodeVerify, type JsonWebKey as NodeJsonWebKey } from "node:crypto";

/**
 * One authorization helper for the platform endpoints.
 *
 * The platform is a read-only consumer: it holds a single token, compares it in constant time
 * against its own digest, and never receives a browser session or a customer credential. The
 * token is its own setting (`PLATFORM_INTERNAL_TOKEN`), not a borrowed site-intel or
 * provisioning key.
 *
 * The tenant gateway is a second caller: `WORKSPACE_GATEWAY_TOKEN` proves the caller is the
 * sandbox Worker, and a signed tenant assertion (`X-Tenant-Assertion`) proves which tenant the
 * request acts on. Only the two routes in the tenant-gateway contract use the gateway caller;
 * every other platform endpoint keeps accepting only `PLATFORM_INTERNAL_TOKEN`.
 */

const ISSUER = "https://app.weareheadless.com";
const SKEW_SECONDS = 60;
const JWKS_TTL_MS = 10 * 60 * 1000;
const DEFAULT_JWKS_URL = "https://app.weareheadless.com/.well-known/tenant-assertions/jwks.json";

export type PublicJwk = {
  kty: string;
  crv: string;
  x: string;
  y: string;
  kid?: string;
};

export type TenantAssertionClaims = {
  iss: string;
  sub: string;
  aud: string;
  scope: string;
  iat: number;
  exp: number;
  jti: string;
  editorial_tenant: string;
  crawlseo_projects: string[];
  crawlseo_sites: string[];
};

export type PlatformCaller =
  | { actor: "platform" }
  | { actor: "workspace-gateway"; claims: TenantAssertionClaims };

const jwksCache = new Map<string, { at: number; keys: PublicJwk[] }>();

export function clearTenantAssertionJwksCache(): void {
  jwksCache.clear();
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function tokenMatches(given: string, expected: string | undefined): boolean {
  if (!expected) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

function bearer(req: Request): string | null {
  return req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
}

export function authorizedPlatformRequest(req: Request): boolean {
  const header = bearer(req);
  if (!header) return false;
  return tokenMatches(header, process.env.PLATFORM_INTERNAL_TOKEN);
}

export function unauthorized(): Response {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}

/** Every platform endpoint is read-only and must never be cached. */
export function noStore(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function forbidden(): Response {
  return noStore({ error: "Forbidden" }, 403);
}

type JwksResult = { ok: true; keys: PublicJwk[] } | { ok: false; unavailable: boolean };

async function fetchJwks(url: string): Promise<PublicJwk[]> {
  const response = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store" });
  if (!response.ok) throw new Error(`JWKS answered ${response.status}`);
  const body = (await response.json()) as { keys?: unknown };
  if (!Array.isArray(body.keys)) throw new Error("JWKS has no keys list");
  return body.keys.filter(
    (key): key is PublicJwk =>
      Boolean(key) &&
      typeof key === "object" &&
      typeof (key as PublicJwk).kty === "string" &&
      typeof (key as PublicJwk).crv === "string" &&
      typeof (key as PublicJwk).x === "string" &&
      typeof (key as PublicJwk).y === "string",
  );
}

async function keysFor(url: string, force = false): Promise<JwksResult> {
  const now = Date.now();
  const cached = jwksCache.get(url);
  if (!force && cached && now - cached.at < JWKS_TTL_MS) return { ok: true, keys: cached.keys };
  try {
    const keys = await fetchJwks(url);
    jwksCache.set(url, { at: now, keys });
    return { ok: true, keys };
  } catch {
    if (cached) return { ok: true, keys: cached.keys };
    return { ok: false, unavailable: true };
  }
}

export type AssertionResult =
  | { ok: true; claims: TenantAssertionClaims }
  | { ok: false; status: 401 | 503 };

/**
 * Verify an assertion's signature and registered claims. Scope and tenant membership are checked
 * by the route, because only it knows which project, site and operation the request names.
 */
export async function verifyTenantAssertion(
  token: string,
  options: { audience?: string; jwksUrl?: string; now?: number } = {},
): Promise<AssertionResult> {
  const audience = options.audience ?? "crawlseo";
  const jwksUrl = options.jwksUrl ?? process.env.TENANT_ASSERTION_JWKS_URL ?? DEFAULT_JWKS_URL;
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, status: 401 };
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: { alg?: unknown; kid?: unknown };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as { alg?: unknown; kid?: unknown };
    claims = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return { ok: false, status: 401 };
  }
  if (header.alg !== "ES256" || typeof header.kid !== "string" || !header.kid) {
    return { ok: false, status: 401 };
  }

  let fetched = await keysFor(jwksUrl);
  if (!fetched.ok) return { ok: false, status: 503 };
  let key = fetched.keys.find((candidate) => candidate.kid === header.kid);
  if (!key) {
    // A rotation can publish a new key between cache fills: refresh once.
    fetched = await keysFor(jwksUrl, true);
    if (!fetched.ok) return { ok: false, status: 503 };
    key = fetched.keys.find((candidate) => candidate.kid === header.kid);
  }
  if (!key) return { ok: false, status: 401 };

  let verified = false;
  try {
    const publicKey = createPublicKey({
      key: { kty: key.kty, crv: key.crv, x: key.x, y: key.y } as unknown as NodeJsonWebKey,
      format: "jwk",
    });
    const signature = Buffer.from(signaturePart, "base64url");
    verified = nodeVerify(
      "sha256",
      Buffer.from(`${headerPart}.${payloadPart}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      signature,
    );
  } catch {
    verified = false;
  }
  if (!verified) return { ok: false, status: 401 };

  if (claims.iss !== ISSUER) return { ok: false, status: 401 };
  if (claims.aud !== audience) return { ok: false, status: 401 };
  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return { ok: false, status: 401 };
  if (nowSeconds > claims.exp + SKEW_SECONDS) return { ok: false, status: 401 };
  if (
    typeof claims.sub !== "string" ||
    !claims.sub ||
    typeof claims.scope !== "string" ||
    typeof claims.iat !== "number" ||
    typeof claims.jti !== "string"
  ) {
    return { ok: false, status: 401 };
  }
  const projects = Array.isArray(claims.crawlseo_projects)
    ? claims.crawlseo_projects.filter((value): value is string => typeof value === "string")
    : [];
  const sites = Array.isArray(claims.crawlseo_sites)
    ? claims.crawlseo_sites.filter((value): value is string => typeof value === "string")
    : [];
  return {
    ok: true,
    claims: {
      iss: ISSUER,
      sub: claims.sub,
      aud: audience,
      scope: claims.scope,
      iat: claims.iat,
      exp: claims.exp,
      jti: claims.jti,
      editorial_tenant: typeof claims.editorial_tenant === "string" ? claims.editorial_tenant : "",
      crawlseo_projects: projects,
      crawlseo_sites: sites,
    },
  };
}

export function scopeCovers(scope: string, required: string): boolean {
  return scope.split(/\s+/).includes(required);
}

/**
 * Resolve the caller for a route that accepts both the platform token and the tenant gateway.
 * For the gateway caller the assertion is required, signature/claims checked, and the `read`
 * scope required (the contract's gateway routes are GET only).
 */
export async function authorizePlatformCaller(req: Request): Promise<PlatformCaller | Response> {
  const token = bearer(req);
  if (!token) return unauthorized();
  if (tokenMatches(token, process.env.PLATFORM_INTERNAL_TOKEN)) return { actor: "platform" };
  if (!tokenMatches(token, process.env.WORKSPACE_GATEWAY_TOKEN)) return unauthorized();

  const assertion = req.headers.get("x-tenant-assertion");
  if (!assertion) return unauthorized();
  const result = await verifyTenantAssertion(assertion, { audience: "crawlseo" });
  if (!result.ok) {
    if (result.status === 503) return noStore({ error: "Tenant assertion verifier unavailable" }, 503);
    return unauthorized();
  }
  if (!scopeCovers(result.claims.scope, "read")) return forbidden();
  return { actor: "workspace-gateway", claims: result.claims };
}
