import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { historyPath, type History } from "@/lib/research/marketing-cycle";
import { strategyView } from "@/lib/research/marketing-runtime";
import type { Scope } from "@/lib/research/marketing-team";
import { attemptFile, attemptRecord, compareAttemptTimes, mappingDigest, type MarketingRefresh } from "./marketing-attempt";

const id = z.string().min(1).refine(value => value === value.trim());
export const mappings = z.array(z.object({ business: id, project: id, site: id, owner: id.nullable(),
  snapshot: z.literal(true).optional(),
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1) }).strict()
  .refine(row => !row.snapshot || row.owner === null));

export async function readBoundReview(root: string, binding: z.infer<typeof mappings>[number]) {
  const { version, snapshot, ...mapping } = binding;
  const path = historyPath(root, mapping, version);
  const history: History = JSON.parse(await readFile(snapshot ? `${path}.snapshot` : path, "utf8"));
  if (mapping.owner === null && (history.team.events.length || history.team.planRevision !== 0 ||
    history.acceptedPlans?.length || history.outcomes.length || history.team.reviews.length)) return null;
  // A staged snapshot is invisible until the binding switches. Legacy histories
  // and owner-bound reviews retain the consecutive-version guard.
  if (!snapshot) {
    try {
      await stat(historyPath(root, mapping, version + 1));
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return strategyView(history, mapping);
}

type Target = Omit<Scope, "owner">;
export type DashboardStrategy = (ReturnType<typeof strategyView> & { refresh?: MarketingRefresh }) |
  { scope: Target; planRevision: 0; items: []; questions: []; status: "unreviewed" | "failed"; refresh: MarketingRefresh };

async function readAttempt(root: string, target: Target, siteRef: string) {
  const digest = mappingDigest({ ...target, siteRef });
  try {
    const record = attemptRecord.parse(JSON.parse(await readFile(join(root, attemptFile(digest)), "utf8")));
    if (record.mappingDigest === digest && compareAttemptTimes(record.refresh.attemptedAt, new Date(Date.now()).toISOString()) <= 0) {
      return record.refresh;
    }
  } catch {
    // Auxiliary status never makes an independently validated review unavailable.
  }
}

/** Only a trusted, read-only dashboard mount may supply mappings and histories.
 * Never discover a scope from a replay, an incoming request or a directory scan. */
export async function dashboardHistory(target: Target, siteRef: string): Promise<DashboardStrategy | null> {
  const root = process.env.MARKETING_DASHBOARD_ROOT;
  if (!root || !isAbsolute(root)) return null;
  const resolve = async () => {
    const rows = mappings.parse(JSON.parse(await readFile(join(root, "bindings.json"), "utf8")));
    return rows.filter(r => r.project === target.project && r.site === target.site);
  };
  const matching = await resolve();
  const [binding] = matching;
  if (matching.length > 1 || (binding && binding.business !== target.business)) return null;
  const view = binding ? await readBoundReview(root, binding) : null;
  if (binding && !view) return null; // An invalid bound history is not an absent binding.
  const refresh = (!binding || (binding.owner === null && (view?.status === "reviewed" || view?.status === "unreviewed")))
    ? await readAttempt(root, target, siteRef) : undefined;
  if (!isDeepStrictEqual(await resolve(), matching)) return null;
  if (refresh) {
    if (!view || (view.status === "unreviewed" && !view.cutoff)) {
      return { scope: target, planRevision: 0, items: [], questions: [],
        status: refresh.state === "failed" ? "failed" : "unreviewed", refresh };
    }
    if (view.status === "reviewed" && view.cutoff && compareAttemptTimes(refresh.cutoff, view.cutoff) > 0)
      return { ...view, refresh };
  }
  return view;
}
