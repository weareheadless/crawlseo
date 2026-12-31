import { z } from "zod";
import { investigation } from "./opportunity-session";
import { strategy } from "./opportunity-review";

const identity = z.string().trim().min(1);
const entry = z.object({
  projectId: identity, siteId: identity, cutoff: z.string().datetime(),
  fingerprint: identity, assessment: identity, notes: identity,
  strategy: strategy.optional(),
  bookmarks: z.object({
    competition: identity, market: identity, analytics: identity, search: identity, website: identity,
    brand: identity, copywriting: identity, social: identity,
  }).partial().strict().optional(),
  investigations: z.object({
    competition: investigation, market: investigation, analytics: investigation,
    search: investigation, website: investigation,
    brand: investigation.optional(), copywriting: investigation.optional(), social: investigation.optional(),
  }).strict().optional(),
  proposals: z.array(z.object({
    title: identity, change: identity, retained: z.boolean(),
    measure: identity.optional(), uncertainty: identity.optional(),
  })),
  priorityOrder: z.array(z.number().int().nonnegative()).optional(),
}).refine(({ proposals, priorityOrder }) => {
  if (!priorityOrder) return true; // Earlier cycles recorded membership only.
  return new Set(priorityOrder).size === priorityOrder.length &&
    priorityOrder.length === proposals.filter(p => p.retained).length &&
    priorityOrder.every(index => proposals[index]?.retained);
}, {
  message: "Review order does not match retained proposals",
});

/** Historical decisions are context only. They are never accepted as current
 * observations, nor treated as approval or delivery of a recommendation. */
export function indexOpportunityHistory(inputs: unknown[], cutoff: Date) {
  const owners = new Map<string, z.infer<typeof entry>[]>();
  const key = (projectId: string, siteId: string) => JSON.stringify([projectId, siteId]);
  for (const input of inputs) {
    for (const row of z.array(entry).parse(input)) {
      if (Date.parse(row.cutoff) >= cutoff.getTime()) throw new Error("History is not earlier than snapshot");
      const owner = key(row.projectId, row.siteId);
      const history = owners.get(owner) ?? [];
      if (history.some(old => Date.parse(old.cutoff) === Date.parse(row.cutoff))) throw new Error("Duplicate site cycle");
      history.push(row);
      owners.set(owner, history);
    }
  }
  for (const history of owners.values()) history.sort((a, b) => Date.parse(a.cutoff) - Date.parse(b.cutoff));
  return (projectId: string, siteId: string) => owners.get(key(projectId, siteId)) ?? [];
}
