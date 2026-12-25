import { storyMapPathKey } from "@/lib/research/job-map";
import { foldLocalePath } from "@/lib/research/story-pages";

/**
 * The plan's comparison key for a URL or path: the crawl's canonical target
 * (when one was recorded), query and fragment dropped, locale translation
 * folded to its source page, path normalized like the story map.
 *
 * `pageIdentity` keeps the query on purpose for monthly-review evidence; the
 * plan is about pages, so every spelling of one page must land on one key.
 */
export type PlanIdentityContext = {
  canonicalPaths?: ReadonlyMap<string, string>;
  localeCodes?: readonly string[];
};

export function resolvePlanPathKey(value: string, ctx?: PlanIdentityContext): string {
  const raw = storyMapPathKey(value);
  if (!raw) return "";
  const mapped = ctx?.canonicalPaths?.get(raw);
  if (mapped) return mapped;
  return foldLocalePath(raw, ctx?.localeCodes);
}

export function planKeyForUrl(ctx: PlanIdentityContext | undefined, value: string): string {
  return resolvePlanPathKey(value, ctx);
}
