import { db } from "@/lib/db";
import { allowRequest, clientIp } from "@/lib/public/rate-limit";
import { buildPublicTelemetry, clampWindowHours, DEFAULT_WINDOW_HOURS } from "@/lib/public/telemetry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The marketing site's live "engine tape": real work, anonymised.
 *
 * Public and unauthenticated on purpose — the response carries no client data, only an
 * operator-set category, an ISO country and a count-shaped line. It is cached for 15
 * seconds and rate-limited per IP so a public page cannot turn it into a database load
 * generator. A failure returns a generic 503 with no error text, which is the same rule
 * the events themselves follow.
 */
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "content-type",
} as const;

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(request: Request): Promise<Response> {
  if (!allowRequest(clientIp(request))) {
    return Response.json(
      { error: "Too many requests" },
      { status: 429, headers: { ...CORS_HEADERS, "cache-control": "no-store" } },
    );
  }

  const rawHours = new URL(request.url).searchParams.get("hours");
  const hours = clampWindowHours(rawHours === null || rawHours === "" ? DEFAULT_WINDOW_HOURS : Number(rawHours));

  try {
    const body = await buildPublicTelemetry(db, { hours });
    return Response.json(body, {
      headers: { ...CORS_HEADERS, "cache-control": "public, max-age=15" },
    });
  } catch {
    return Response.json(
      { error: "Telemetry unavailable" },
      { status: 503, headers: { ...CORS_HEADERS, "cache-control": "no-store" } },
    );
  }
}
