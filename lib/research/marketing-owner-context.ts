import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const text = z.string().regex(/\S/);
const id = text.refine(value => value === value.trim());
const wahId = z.string().min(1).max(200).regex(/^[^:\s]+$/);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
export const marketingReviewAuthoritySchema = z.strictObject({
  contextRevision: revision, storyRevision: revision,
  scope: z.strictObject({ business: wahId, project: id, site: id }),
  owner: z.strictObject({ actorId: wahId, organizationId: wahId, designationId: wahId }),
  planRevision: revision,
});
const source = marketingReviewAuthoritySchema.extend({
  storyRevision: revision.min(1),
  storyJson: text.refine(value => {
    try {
      const story: unknown = JSON.parse(value);
      return story !== null && typeof story === "object" && !Array.isArray(story);
    } catch { return false; }
  }, "Expected a serialized confirmed story object"),
  facts: z.array(z.strictObject({
    scope: z.enum(["business", "site"]), factId: wahId, revision: revision.positive(),
    value: text, kind: z.enum(["fact", "goal", "constraint"]).optional(),
  })),
});

type ReviewScope = z.infer<typeof marketingReviewAuthoritySchema>["scope"];
/** WAH supplies the exact effective records, scoped to this business and site. */
export type MarketingOwnerContextSource = (scope: Readonly<ReviewScope>) => unknown | Promise<unknown>;
export const ownerContextKey = "ownerContext";

export async function resolveMarketingOwnerContext(load: MarketingOwnerContextSource, expected: Readonly<ReviewScope>) {
  const { facts, storyJson, ...authority } = source.parse(await load(Object.freeze({ ...expected })));
  if (!isDeepStrictEqual(authority.scope, expected)) throw Error("Wrong owner context scope");
  if (facts.some(f => f.revision > authority.contextRevision)) throw Error("Fact revision exceeds accepted context");
  if (new Set(facts.map(f => JSON.stringify([f.scope, f.factId]))).size !== facts.length)
    throw Error("Duplicate owner context fact");
  // Fact order is not authority. Sort both the rendered input and its binding
  // so a source may return the same effective records in a different order.
  facts.sort((a, b) => a.scope < b.scope ? -1 : a.scope > b.scope ? 1 :
    a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0);
  // An accepted decision advances only the plan revision. Recompute its earlier
  // review binding from the current, independently validated records.
  const digestAtPlanRevision = (planRevision: number) => createHash("sha256")
    .update(JSON.stringify(["marketing-owner-context/1", { ...authority, planRevision }, storyJson, facts])).digest("hex");
  return {
    authority, digest: digestAtPlanRevision(authority.planRevision), digestAtPlanRevision,
    // Retain the exact WAH serialization (no numeric or whitespace normalization).
    prompt: { storyJson, facts: facts.map(({ scope, factId, value, kind }) => ({ scope, factId, value, kind })) },
  };
}
