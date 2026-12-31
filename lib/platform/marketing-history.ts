import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { historyPath, type History } from "@/lib/research/marketing-cycle";
import { strategyView } from "@/lib/research/marketing-runtime";
import type { Scope } from "@/lib/research/marketing-team";

const id = z.string().min(1).refine(value => value === value.trim());
const mappings = z.array(z.object({ business: id, project: id, site: id, owner: id.nullable(),
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1) }).strict());

/** Only a trusted, read-only dashboard mount may supply mappings and histories.
 * Never discover a scope from a replay, an incoming request or a directory scan. */
export async function dashboardHistory(target: Omit<Scope, "owner">) {
  const root = process.env.MARKETING_DASHBOARD_ROOT;
  if (!root || !isAbsolute(root)) return null;
  const resolve = async () => {
    const rows = mappings.parse(JSON.parse(await readFile(join(root, "bindings.json"), "utf8")));
    const matching = rows.filter(r => r.project === target.project && r.site === target.site);
    return matching.length === 1 && matching[0].business === target.business ? matching[0] : null;
  };
  const binding = await resolve();
  if (!binding) return null;
  const { version, ...mapping } = binding;
  const history: History = JSON.parse(await readFile(historyPath(root, mapping, version), "utf8"));
  if (mapping.owner === null && (history.team.events.length || history.team.planRevision !== 0 ||
    history.acceptedPlans?.length || history.outcomes.length || history.team.reviews.length)) return null;
  // Never fall back to a prior proposal during a review or binding change.
  try {
    await stat(historyPath(root, mapping, version + 1));
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const current = await resolve();
  if (current?.owner !== mapping.owner || current.version !== version) return null;
  return strategyView(history, mapping);
}
