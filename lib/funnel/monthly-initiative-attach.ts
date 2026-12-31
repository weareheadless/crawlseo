/**
 * A weekly card can join an initiative between two reviews.
 *
 * The monthly review reads the whole board and places every open card. A card
 * that is detected afterwards has no placement yet, and if it is about a page
 * the owner already accepted an initiative for, waiting a month to show it
 * would either lose the fact or ask the owner to accept the same work twice.
 *
 * So the weekly sweep attaches what it can prove: a card that names a page, and
 * a page named by exactly one open initiative of the latest valid review. Two
 * things are deliberately left alone:
 *
 *  - a card the review kept standalone. `card_placements` with `kept` is the
 *    review's recorded decision about that card; a later sweep is not allowed
 *    to overturn it, and the next review can.
 *  - a page named by more than one open initiative. Which one it belongs to is
 *    a judgement, not a fact, so the card stays standalone and the next review
 *    places it.
 *
 * The page is read through `opportunityAnchor`, never parsed out of a title or
 * dedup key: the detector that made the card is the only thing that knows what
 * page it is about.
 */
import type { PrismaClient } from "@prisma/client";

import { opportunityAnchor } from "@/lib/connectors/opportunity-anchor";

export type MonthlyInitiativeAttachDb = Pick<
  PrismaClient,
  "monthlySiteReview" | "opportunity"
>;

export type MonthlyInitiativeAttachResult = {
  /** Cards that joined an initiative in this pass. */
  attached: number;
  /** Undecided cards read for a page. */
  scanned: number;
  /** Cards whose page two open initiatives both name; left for the review. */
  ambiguous: number;
  /** Open initiatives that could take a card. */
  initiatives: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * The comparison key for a page: its pathname, without a trailing slash, in one
 * case. The review stores paths from the crawl (`/post/name`); a card's anchor
 * is an absolute URL. Both reduce to the same path, and nothing else is
 * normalized — two pages that differ in more than case are different pages.
 */
export function pagePathKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const pathname = (() => {
    try {
      return new URL(text).pathname;
    } catch {
      // A stored path is not a URL; its path ends where the query or fragment
      // starts, so the two spellings of one page compare equal.
      const bare = text.startsWith("/") ? text : `/${text}`;
      const cut = bare.search(/[?#]/);
      return cut >= 0 ? bare.slice(0, cut) : bare;
    }
  })();
  const normalized = pathname.replace(/\/+$/, "").toLowerCase();
  return normalized || "/";
}

/** Card ids the stored review kept on their own, as a fact of that review. */
function keptCardIds(document: unknown): Set<string> {
  const placements = isRecord(document) ? document.card_placements : null;
  if (!Array.isArray(placements)) return new Set();
  const ids = placements.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    return entry.placement === "kept" && typeof entry.card_id === "string" ? [entry.card_id] : [];
  });
  return new Set(ids);
}

export async function attachDetectedCardsToInitiatives(
  db: MonthlyInitiativeAttachDb,
  input: { siteId: string; projectId: string },
): Promise<MonthlyInitiativeAttachResult> {
  const empty: MonthlyInitiativeAttachResult = { attached: 0, scanned: 0, ambiguous: 0, initiatives: 0 };

  const review = await db.monthlySiteReview.findFirst({
    where: { siteId: input.siteId, projectId: input.projectId, status: "valid" },
    orderBy: { cutoff: "desc" },
    select: {
      id: true,
      review: true,
      initiatives: { where: { decision: "pending" }, select: { id: true, pages: true } },
    },
  });
  const initiatives = review?.initiatives ?? [];
  if (!review || initiatives.length === 0) return empty;

  // One page, one open initiative. A page named twice is ambiguous, not a tie
  // to be broken here: which outcome it belongs to is a judgement.
  const byPage = new Map<string, string>();
  const ambiguousPages = new Set<string>();
  for (const initiative of initiatives) {
    for (const page of strings(initiative.pages)) {
      const key = pagePathKey(page);
      if (!key) continue;
      if (byPage.has(key) && byPage.get(key) !== initiative.id) ambiguousPages.add(key);
      else if (!byPage.has(key)) byPage.set(key, initiative.id);
    }
  }
  if (byPage.size === 0) return { ...empty, initiatives: initiatives.length };

  const kept = keptCardIds(review.review);
  const cards = await db.opportunity.findMany({
    where: { projectId: input.projectId, siteId: input.siteId, status: "detected", initiativeId: null },
    select: {
      id: true,
      type: true,
      dedupKey: true,
      scoreInputs: true,
      recommendationDecision: true,
    },
  });

  let attached = 0;
  let ambiguous = 0;
  for (const card of cards) {
    if (kept.has(card.id)) continue;
    const key = pagePathKey(opportunityAnchor(card).pageUrl);
    if (!key) continue;
    if (ambiguousPages.has(key)) {
      ambiguous += 1;
      continue;
    }
    const initiativeId = byPage.get(key);
    if (!initiativeId) continue;
    const written = await db.opportunity.updateMany({
      where: {
        id: card.id,
        projectId: input.projectId,
        siteId: input.siteId,
        status: "detected",
        initiativeId: null,
      },
      data: { initiativeId },
    });
    attached += written.count;
  }

  return { attached, scanned: cards.length, ambiguous, initiatives: initiatives.length };
}
