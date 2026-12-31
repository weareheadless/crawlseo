import { describe, expect, it, vi } from "vitest";

import {
  attachDetectedCardsToInitiatives,
  pagePathKey,
} from "@/lib/funnel/monthly-initiative-attach";

const PROJECT = "proj-1";
const SITE = "site-1";

// Stored payloads are read loosely in these fixtures: the shapes are built
// dynamically, and every field the test depends on is asserted by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const GUIDE = "https://example.com/guides/puerto-aventuras";


/**
 * Cards carry a page only through the fields the producing detector wrote, so
 * the fakes use those: `scoreInputs.worth.targetPages` here, which is what the
 * crawl detectors record for the score.
 */
function card(overrides: Row = {}): Row {
  return {
    id: "card-1",
    projectId: PROJECT,
    siteId: SITE,
    status: "detected",
    initiativeId: null,
    type: "O7_technical_defect",
    dedupKey: "O7:villa:DUPLICATE_TITLE",
    scoreInputs: { worth: { targetPages: [GUIDE] } },
    recommendationDecision: null,
    ...overrides,
  };
}

function review(overrides: Row = {}): Row {
  return {
    id: "review-1",
    status: "valid",
    cutoff: new Date("2026-12-17T00:00:00Z"),
    review: { card_placements: [] },
    initiatives: [
      { id: "init-1", pages: ["/guides/puerto-aventuras", "/buy/villa"], decision: "pending" },
    ],
    ...overrides,
  };
}

/**
 * The attach pass reads one review and one card list, then writes the cards it
 * could prove. The fake answers those queries by their `where`, so a write that
 * would re-attach an accepted card or a parked one is visible rather than
 * silently accepted.
 */
function makeDb(options: { review?: Row | null; cards?: Row[] } = {}) {
  const cards = new Map((options.cards ?? []).map((row) => [row.id, { ...row }]));
  const updates: Row[] = [];
  const db: Row = {
    monthlySiteReview: {
      findFirst: vi.fn(async (args: Row) => {
        const base = options.review === null ? null : options.review ?? review();
        if (!base) return null;
        const where = args.select?.initiatives?.where ?? {};
        const initiatives = (base.initiatives ?? []).filter((row: Row) =>
          where.decision ? row.decision === where.decision : true,
        );
        return { ...base, initiatives };
      }),
    },
    opportunity: {
      findMany: vi.fn(async (args: Row) => {
        const where = args.where ?? {};
        return [...cards.values()]
          .filter((row) => (where.projectId ? row.projectId === where.projectId : true))
          .filter((row) => (where.siteId ? row.siteId === where.siteId : true))
          .filter((row) => (where.status ? row.status === where.status : true))
          .filter((row) => ("initiativeId" in where ? row.initiativeId === where.initiativeId : true))
          .map((row) => ({ ...row }));
      }),
      updateMany: vi.fn(async (args: Row) => {
        updates.push(args);
        const where = args.where ?? {};
        const row = cards.get(where.id);
        if (!row) return { count: 0 };
        if (where.projectId && row.projectId !== where.projectId) return { count: 0 };
        if (where.siteId && row.siteId !== where.siteId) return { count: 0 };
        if (where.status && row.status !== where.status) return { count: 0 };
        if ("initiativeId" in where && row.initiativeId !== where.initiativeId) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      }),
    },
  };
  return { db, cards, updates };
}

describe("attaching a weekly card to an initiative", () => {
  it("joins a detected card to the one open initiative that names its page", async () => {
    const { db, cards } = makeDb({
      cards: [card({ id: "card-guide" }), card({ id: "card-buy" })],
    });

    const result = await attachDetectedCardsToInitiatives(db as never, { siteId: SITE, projectId: PROJECT });

    expect(result).toEqual({ attached: 2, scanned: 2, ambiguous: 0, initiatives: 1 });
    expect(db.opportunity.findMany.mock.calls[0][0].where).toMatchObject({
      projectId: PROJECT,
      siteId: SITE,
      status: "detected",
      initiativeId: null,
    });
    expect(cards.get("card-guide")).toMatchObject({ initiativeId: "init-1" });
    expect(cards.get("card-buy")).toMatchObject({ initiativeId: "init-1" });
  });

  it("matches a stored path against an absolute URL, ignoring case and a trailing slash", async () => {
    const { db, cards } = makeDb({
      cards: [card({ scoreInputs: { worth: { targetPages: ["https://example.com/Guides/Puerto-Aventuras/"] } } })],
    });

    const result = await attachDetectedCardsToInitiatives(db as never, { siteId: SITE, projectId: PROJECT });

    expect(result.attached).toBe(1);
    expect(cards.get("card-1")).toMatchObject({ initiativeId: "init-1" });
  });

  it("leaves a card the review kept standalone alone", async () => {
    const { db, cards } = makeDb({
      review: review({
        review: {
          card_placements: [
            { card_id: "card-1", placement: "kept", reason: "Worth doing on its own." },
          ],
        },
      }),
      cards: [card({ id: "card-1" })],
    });

    const result = await attachDetectedCardsToInitiatives(db as never, { siteId: SITE, projectId: PROJECT });

    // The review's own decision stands until the next review. Only a later
    // review may overturn it.
    expect(result.attached).toBe(0);
    expect(cards.get("card-1")).toMatchObject({ initiativeId: null });
  });

  it("leaves a card standalone when two open initiatives name its page", async () => {
    const { db, cards } = makeDb({
      review: review({
        initiatives: [
          { id: "init-1", pages: ["/guides/puerto-aventuras"], decision: "pending" },
          { id: "init-2", pages: ["https://example.com/guides/puerto-aventuras/"], decision: "pending" },
        ],
      }),
      cards: [card({ id: "card-1" }), card({ id: "card-2", scoreInputs: { worth: { targetPages: [] } } })],
    });

    const result = await attachDetectedCardsToInitiatives(db as never, { siteId: SITE, projectId: PROJECT });

    // Which outcome the page belongs to is a judgement, so the card waits for
    // the review that can make it.
    expect(result).toMatchObject({ attached: 0, ambiguous: 1, initiatives: 2 });
    expect(cards.get("card-1")).toMatchObject({ initiativeId: null });
  });

  it("does nothing when the latest review has no open initiative", async () => {
    const { db, updates } = makeDb({
      review: review({ initiatives: [{ id: "init-1", pages: [], decision: "accepted" }] }),
      cards: [card()],
    });

    const result = await attachDetectedCardsToInitiatives(db as never, { siteId: SITE, projectId: PROJECT });

    expect(result).toEqual({ attached: 0, scanned: 0, ambiguous: 0, initiatives: 0 });
    expect(updates).toHaveLength(0);
  });

  it("does nothing when there is no valid review", async () => {
    const { db, updates } = makeDb({ review: null, cards: [card()] });

    const result = await attachDetectedCardsToInitiatives(db as never, { siteId: SITE, projectId: PROJECT });

    expect(result.attached).toBe(0);
    expect(updates).toHaveLength(0);
  });

  it("skips a card with no page it can prove", async () => {
    const { db, updates } = makeDb({
      cards: [card({ dedupKey: "O3:cluster:essential-oils", scoreInputs: {}, recommendationDecision: null })],
    });

    const result = await attachDetectedCardsToInitiatives(db as never, { siteId: SITE, projectId: PROJECT });

    expect(result).toMatchObject({ attached: 0, scanned: 1 });
    expect(updates).toHaveLength(0);
  });
});

describe("pagePathKey", () => {
  it("reduces a URL, a stored path and a bare page name to the same key", () => {
    expect(pagePathKey("https://example.com/guides/puerto-aventuras")).toBe("/guides/puerto-aventuras");
    expect(pagePathKey("/guides/puerto-aventuras/")).toBe("/guides/puerto-aventuras");
    expect(pagePathKey("/Guides/Puerto-Aventuras")).toBe("/guides/puerto-aventuras");
    expect(pagePathKey("guides/puerto-aventuras")).toBe("/guides/puerto-aventuras");
  });

  it("keeps the root page distinct and drops nothing else", () => {
    expect(pagePathKey("https://example.com/")).toBe("/");
    expect(pagePathKey("/")).toBe("/");
    // A query string is not part of the page's path; two pages that differ
    // beyond case, a trailing slash or a query are still two pages.
    expect(pagePathKey("/guides/puerto-aventuras?ref=newsletter")).toBe("/guides/puerto-aventuras");
    expect(pagePathKey("/guides/puerto-aventura")).toBe("/guides/puerto-aventura");
  });

  it("returns nothing when there is no page", () => {
    expect(pagePathKey(null)).toBeNull();
    expect(pagePathKey(undefined)).toBeNull();
    expect(pagePathKey("   ")).toBeNull();
    expect(pagePathKey(42)).toBeNull();
  });
});
