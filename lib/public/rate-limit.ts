/**
 * A best-effort in-memory IP rate limit for the public endpoints.
 *
 * Deliberately simple: a fixed window per IP, held in this process. On a serverless
 * platform each instance keeps its own counters, so this is a guard against one noisy
 * caller rather than a hard global quota. The public feed is cached for 15 seconds, which
 * does most of the work; this stops a caller from turning the cache into a load generator.
 */

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX = 60;

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

/** The caller's address, read from the proxy headers a deployment sits behind. */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

/** Whether this IP may make another request in the current window. */
export function allowRequest(ip: string, now: number = Date.now()): boolean {
  sweep(now);
  const bucket = buckets.get(ip);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (bucket.count >= RATE_LIMIT_MAX) return false;
  bucket.count += 1;
  return true;
}

/** Drop expired buckets once the map grows, so a busy day cannot leak memory. */
function sweep(now: number): void {
  if (buckets.size < 1000) return;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

/** Test seam: forget every counter. */
export function resetRateLimit(): void {
  buckets.clear();
}
