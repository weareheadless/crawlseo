import { createHash, timingSafeEqual } from "node:crypto";

/**
 * One authorization helper for the platform endpoints.
 *
 * The platform is a read-only consumer: it holds a single token, compares it in constant time
 * against its own digest, and never receives a browser session or a customer credential. The
 * token is its own setting (`PLATFORM_INTERNAL_TOKEN`), not a borrowed site-intel or
 * provisioning key.
 */
export function authorizedPlatformRequest(req: Request): boolean {
  const configured = process.env.PLATFORM_INTERNAL_TOKEN;
  const header = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!configured || !header) return false;
  const expected = createHash("sha256").update(configured).digest();
  const actual = createHash("sha256").update(header).digest();
  return timingSafeEqual(expected, actual);
}

export function unauthorized(): Response {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}

/** Every platform endpoint is read-only and must never be cached. */
export function noStore(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
