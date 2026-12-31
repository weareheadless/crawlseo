import { createHash } from "node:crypto";
import { z } from "zod";

export const mappingDigest = (m: { business: string; project: string; site: string; siteRef: string }) =>
  createHash("sha256").update(JSON.stringify([m.business, m.project, m.site, m.siteRef])).digest("hex");

export const attemptFile = (digest: string) => `attempt-${digest}.json`;

const utc = z.iso.datetime().regex(/T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);

export function compareAttemptTimes(a: string, b: string) {
  const milliseconds = Date.parse(a) - Date.parse(b);
  if (milliseconds !== 0) return milliseconds;
  // Date.parse truncates sub-millisecond precision. Compare the remaining
  // digits without converting them to floating point or rounding them away.
  const remainder = (value: string) => (/\.\d{3}(\d+)Z$/.exec(value)?.[1] ?? "").replace(/0+$/, "");
  const left = remainder(a), right = remainder(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

const refresh = z.object({
  state: z.enum(["started", "failed"]),
  cutoff: utc,
  attemptedAt: utc,
  attempt: z.int().positive(),
}).strict().refine(row => compareAttemptTimes(row.cutoff, row.attemptedAt) <= 0);

export type MarketingRefresh = z.infer<typeof refresh>;
export const attemptRecord = z.object({ mappingDigest: z.string().regex(/^[0-9a-f]{64}$/), refresh }).strict();
