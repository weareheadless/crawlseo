/**
 * One crawl row can hold more than one stored copy of a page.
 *
 * A crawl row is reused when its job is retried, and before `executeCrawl`
 * cleared the crawl's children a retry appended a second copy of every page to
 * the same crawl id. Existing crawls therefore still carry those duplicates,
 * and a run in flight can too. Every reader of one crawl must pick the same
 * copy, or the pack and the judge measure different websites: a page reported
 * as 342 words with no rental content beside a 1,044-word copy is one crawl
 * read two ways, not an analyst invention.
 *
 * The rule: the fullest stored copy wins (longest body text, then the higher
 * word count), the later row breaks a tie, and the URL breaks a tie of rows
 * that look identical. Callers key by whatever identity they compare pages on
 * (path), so the winner is chosen among all stored copies of that page.
 */
export type StoredPageCopy = {
  id?: string | null;
  url: string;
  statusCode?: number | null;
  wordCount?: number | null;
  contentText?: string | null;
};

export function storedTextLength(page: Pick<StoredPageCopy, "contentText">): number {
  return (page.contentText ?? "").length;
}

/**
 * Sort order of two copies of the same page: negative when `a` is the copy to
 * keep. Longer text first, then more words, then the later id, then the URL so
 * the answer never depends on the database's row order.
 */
export function compareStoredCopy(a: StoredPageCopy, b: StoredPageCopy): number {
  const byText = storedTextLength(b) - storedTextLength(a);
  if (byText !== 0) return byText;
  const byWords = (b.wordCount ?? 0) - (a.wordCount ?? 0);
  if (byWords !== 0) return byWords;
  const aId = a.id ?? "";
  const bId = b.id ?? "";
  if (aId !== bId) return bId < aId ? -1 : 1;
  if (a.url === b.url) return 0;
  return a.url < b.url ? -1 : 1;
}

/** The fullest copy in a set of copies of one page. */
export function fullestStoredCopy<T extends StoredPageCopy>(pages: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const page of pages) {
    if (!best || compareStoredCopy(page, best) < 0) best = page;
  }
  return best;
}

/** Whichever of two copies is fuller; `undefined` accepts the next one. */
export function pickStoredCopy<T extends StoredPageCopy>(current: T | undefined, next: T): T {
  if (!current) return next;
  return compareStoredCopy(next, current) < 0 ? next : current;
}

/** The fullest copy per page identity, in one pass over the crawl's rows. */
export function fullestStoredCopyBy<T extends StoredPageCopy>(
  pages: readonly T[],
  identityOf: (page: T) => string | null | undefined
): Map<string, T> {
  const byIdentity = new Map<string, T>();
  for (const page of pages) {
    const identity = identityOf(page);
    if (!identity) continue;
    byIdentity.set(identity, pickStoredCopy(byIdentity.get(identity), page));
  }
  return byIdentity;
}
