/**
 * What a business knows, from the pages it wrote.
 *
 * The crawl already reads each page and stores what it teaches: the one thing a
 * reader is meant to learn, the method in order, and the conditions under which it
 * works. That is the business's own expertise, written down by the people who do the
 * work — and it is what the desk needs to write as one of them instead of as a
 * copywriter paraphrasing a meta description.
 *
 * Nothing here invents knowledge. It selects, from what the crawl stored, the page
 * closest to the post being written and returns it whole.
 */
import { db } from "@/lib/db";

export type Method = {
  /** The one thing a reader is meant to learn on that page. */
  teaches: string;
  /** The method, in the order it happens. */
  steps: string[];
  /** The conditions under which it works, and the traps. */
  rules: string[];
  /** The page this came from, so a claim can be traced. */
  sourceUrl: string;
};

const words = (value: string): Set<string> =>
  new Set(
    value
      .toLowerCase()
      .replace(/[^a-z0-9áéíóúñüàâçèéêëîïôûù ]+/gi, " ")
      .split(/\s+/)
      .filter((word) => word.length > 3),
  );

/** How much of `subject` a stored page is actually about. */
function overlap(subject: string, row: { teaches: string | null; sourceUrl: string }): number {
  const want = words(subject);
  if (want.size === 0) return 0;
  const has = words(`${row.teaches ?? ""} ${row.sourceUrl.replace(/[-/_]/g, " ")}`);
  let score = 0;
  for (const word of want) if (has.has(word)) score += 1;
  return score / want.size;
}

/**
 * The method this post should be written from.
 *
 * `sourceUrls` are the pages the editor chose to post from, so those are preferred:
 * the post is about that page, and that page's method is the one it should argue.
 * With nothing chosen, the closest stored page by subject is used.
 */
export async function methodFor(input: {
  projectId: string;
  subject: string;
  sourceUrls: string[];
}): Promise<Method | null> {
  const rows = await db.pageProcedure.findMany({
    where: {
      sourceUrl: { contains: "http" },
      OR: [{ teaches: { not: null } }, { steps: { not: null } }, { rules: { not: null } }],
    },
    orderBy: { createdAt: "desc" },
    take: 400,
    select: { sourceUrl: true, teaches: true, steps: true, rules: true },
  });
  if (rows.length === 0) return null;

  const wanted = new Set(
    input.sourceUrls.map((url) => url.replace(/\/+$/, "").toLowerCase()).filter(Boolean),
  );
  const chosen =
    // The page the post promotes, when the crawl read it.
    rows.find((row) => wanted.has(row.sourceUrl.replace(/\/+$/, "").toLowerCase())) ??
    // Otherwise the stored page that is most about the same thing.
    [...rows].sort((a, b) => overlap(input.subject, b) - overlap(input.subject, a))[0];

  const teaches = String(chosen.teaches ?? "").trim();
  const steps = (Array.isArray(chosen.steps) ? chosen.steps : [])
    .map((step) => String(step).trim())
    .filter(Boolean);
  const rules = (Array.isArray(chosen.rules) ? chosen.rules : [])
    .map((rule) => String(rule).trim())
    .filter(Boolean);
  if (!teaches && steps.length === 0 && rules.length === 0) return null;
  return { teaches, steps, rules, sourceUrl: chosen.sourceUrl };
}
