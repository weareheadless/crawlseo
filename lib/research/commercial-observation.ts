import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Scope } from "./marketing-team";

const text = z.string().trim().min(1);
const instant = z.string().datetime({ offset: true });
const revision = z.number().int().positive();
const target = z.object({
  assignment: text, opportunity: text, recommendationRevision: revision,
  destination: text, destinationRevision: text, action: text, artifactRevision: text,
}).strict();
const period = z.object({
  start: instant, end: instant, source: text, value: z.number().nonnegative().nullable(),
  missingReason: text.optional(),
}).strict().refine(p => Date.parse(p.end) > Date.parse(p.start) &&
  (p.value === null) === Boolean(p.missingReason), "Invalid observation or missing reason");
const baseline = z.object({
  target, metric: z.enum(["qualifiedVisits", "qualifiedLeads", "bookings", "sales", "revenue", "contribution"]),
  unit: text, before: period, recordedAt: instant, decisionCriteria: text, comparisonLimits: text,
}).strict();
const approval = z.object({ target, owner: text, id: text, at: instant, expires: instant }).strict();
const delivery = z.object({
  target, approvalId: text, attempt: text, receipt: text, deliveredAt: instant, verifiedAt: instant, verification: text,
}).strict();
const observation = z.object({ after: period, attributionLimits: text }).strict();
const boundary = z.object({ business: text, project: text, site: text }).strict();
const scoped = <T extends z.ZodType>(data: T) => z.object({ scope: boundary, data }).strict();
const evidence = z.object({
  baseline: scoped(baseline), approval: scoped(approval), delivery: scoped(delivery), observation: scoped(observation),
}).strict();

/** Reads trusted WAH records and measurement evidence, never issues an
 * approval. Caller must supply the effective approval and verified receipt. */
export function commercialObservation(mapping: Scope, raw: unknown, now: Date) {
  const input = evidence.parse(raw);
  const { owner, ...scope } = mapping;
  for (const record of Object.values(input)) {
    if (!isDeepStrictEqual(record.scope, scope)) throw Error("Wrong measurement scope");
  }
  const { data: plan } = input.baseline;
  const { data: grant } = input.approval;
  const { data: sent } = input.delivery;
  const { after } = input.observation.data;
  const { before } = plan;
  if (grant.owner !== owner || grant.id !== sent.approvalId ||
      !isDeepStrictEqual(plan.target, sent.target) || !isDeepStrictEqual(grant.target, sent.target))
    throw Error("Approval or delivery mismatch");
  const deliveryTime = Date.parse(sent.deliveredAt);
  if (Date.parse(before.end) > Date.parse(plan.recordedAt) || Date.parse(plan.recordedAt) >= deliveryTime ||
      Date.parse(grant.at) > deliveryTime || Date.parse(grant.expires) <= deliveryTime ||
      Date.parse(sent.verifiedAt) < deliveryTime || Date.parse(after.start) < Date.parse(sent.verifiedAt) ||
      !Number.isFinite(now.getTime()) || Date.parse(after.end) > now.getTime()) throw Error("Invalid or immature window");
  if (Date.parse(after.end) - Date.parse(after.start) !== Date.parse(before.end) - Date.parse(before.start))
    throw Error("Incomparable periods");
  return { ...input, difference: before.value === null || after.value === null ? null : after.value - before.value,
    causalAttribution: "unestablished" as const };
}
