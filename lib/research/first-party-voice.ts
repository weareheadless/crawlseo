import type { PrismaClient } from "@prisma/client";

/**
 * First-party voice: the site's own customer words, taken from its last crawl.
 *
 * The best buyer-voice corpus a business owns is usually already on its own
 * site: reviews, testimonials, case studies, "what our clients say". The plan
 * receives a few short passages of that text with the page they came from, so a
 * question can be grounded in the owners' customers' own words instead of a
 * generic persona.
 *
 * Extraction is deterministic and makes no model call: a sentence is a passage
 * when it is quoted, or when it carries a review/testimonial/client/customer
 * marker and a first-person pronoun. Nothing here decides what a sentence means;
 * it selects text that is already written and bounded.
 *
 * When no passage is found the result says so. It never falls back to ordinary
 * service copy, because a plan that receives invented testimony is worse than a
 * plan that knows it has none.
 */

/** Pages whose text is read from one crawl. Bounded, and counted in the notes. */
export const FIRST_PARTY_VOICE_PAGE_LIMIT = 300;
/** Passages handed to the plan. Named, and the count left out is reported. */
export const FIRST_PARTY_VOICE_PASSAGE_LIMIT = 5;
/** A passage is a sentence a reader can use, not a paragraph and not a fragment. */
export const FIRST_PARTY_VOICE_MIN_CHARS = 80;
export const FIRST_PARTY_VOICE_MAX_CHARS = 400;

/**
 * Pages that usually carry customer words are read first. That is a selection by
 * relevance, not a truncation: the rest of the crawl is read if fewer than the
 * page limit matched, and the count read is reported.
 */
const PREFERRED_URL_TERMS = ["review", "testimonial", "stories", "case-stud", "customer", "client", "about"];

const REVIEW_MARKER = /\b(review|reviewed|testimonial|client|customer|recommend|recommended|recommends)\b/i;
/** `I` is matched case-sensitively: a lowercase `i` is rarely the pronoun. */
const FIRST_PERSON = /(?:\bI\b|\bwe\b|\bmy\b|\bour\b|\bus\b|\bme\b|\bWe\b|\bMy\b|\bOur\b|\bUs\b|\bMe\b)/;
const QUOTE_MARK = /["“”]/;

export type FirstPartyVoicePassage = { text: string; url: string };

export type FirstPartyVoice = {
  passages: FirstPartyVoicePassage[];
  /** Crawled pages whose text was read. */
  pagesScanned: number;
  pagesOmitted?: number;
  passagesOmitted?: number;
  notes: string[];
};

type FirstPartyVoiceDb = Pick<PrismaClient, "crawl" | "auditPage">;

type Page = { url: string; contentText: string | null };

function normalizeText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 160) : "unknown error";
}

/**
 * The sentence a passage is made of. Split on sentence punctuation, then keep the
 * ones that are the right size; a very long sentence is dropped rather than cut,
 * because a cut quote is not what the customer wrote.
 */
function sentences(contentText: string): string[] {
  const text = contentText.replace(/\s+/g, " ").trim();
  if (!text) return [];
  return text
    .split(/(?<=[.!?…])\s+/)
    .map((sentence) => sentence.replace(/^[\s\-–—•·]+/, "").trim())
    .filter(Boolean);
}

function isPassage(sentence: string): boolean {
  if (sentence.length < FIRST_PARTY_VOICE_MIN_CHARS || sentence.length > FIRST_PARTY_VOICE_MAX_CHARS) return false;
  if (QUOTE_MARK.test(sentence)) return true;
  return REVIEW_MARKER.test(sentence) && FIRST_PERSON.test(sentence);
}

function preferredUrlWhere() {
  return {
    OR: PREFERRED_URL_TERMS.map((term) => ({ url: { contains: term, mode: "insensitive" as const } })),
  };
}

export async function readFirstPartyVoice(
  db: FirstPartyVoiceDb,
  input: { siteId: string; limit?: number },
): Promise<FirstPartyVoice> {
  const limit = Math.max(1, input.limit ?? FIRST_PARTY_VOICE_PASSAGE_LIMIT);

  let crawl: { id: string; pagesFound: number } | null;
  try {
    crawl = await db.crawl.findFirst({
      where: { siteId: input.siteId, status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { id: true, pagesFound: true },
    });
  } catch (error) {
    return {
      passages: [],
      pagesScanned: 0,
      notes: [
        `First-party voice: the crawl could not be read (${errorMessage(error)}). No passage is shown, and none may be invented.`,
      ],
    };
  }

  if (!crawl) {
    return {
      passages: [],
      pagesScanned: 0,
      notes: [
        "First-party voice: there is no completed crawl, so there is no site text to quote. No testimonial or review passage was found.",
      ],
    };
  }

  let pages: Page[];
  try {
    const pageLimit = FIRST_PARTY_VOICE_PAGE_LIMIT;
    const preferred = await db.auditPage.findMany({
      where: { crawlId: crawl.id, contentText: { not: null }, ...preferredUrlWhere() },
      orderBy: { url: "asc" },
      take: pageLimit,
      select: { url: true, contentText: true },
    });
    pages = preferred;
    if (preferred.length < pageLimit) {
      const rest = await db.auditPage.findMany({
        where: { crawlId: crawl.id, contentText: { not: null }, NOT: preferredUrlWhere() },
        orderBy: { url: "asc" },
        take: pageLimit - preferred.length,
        select: { url: true, contentText: true },
      });
      pages = [...preferred, ...rest];
    }
  } catch (error) {
    return {
      passages: [],
      pagesScanned: 0,
      notes: [
        `First-party voice: the crawled pages could not be read (${errorMessage(error)}). No passage is shown, and none may be invented.`,
      ],
    };
  }

  const notes: string[] = [];
  if (crawl.pagesFound > pages.length) {
    notes.push(
      `First-party voice: read ${pages.length} of ${crawl.pagesFound} crawled page(s); pages whose URL suggests reviews, testimonials, stories, case studies, customers, clients or an about page were read first.`,
    );
  }

  const seen = new Set<string>();
  const candidates: FirstPartyVoicePassage[] = [];
  for (const page of pages) {
    for (const sentence of sentences(page.contentText ?? "")) {
      if (!isPassage(sentence)) continue;
      const key = normalizeText(sentence);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      candidates.push({ text: sentence, url: page.url });
    }
  }

  const passages = candidates.slice(0, limit);
  if (candidates.length > passages.length) {
    notes.push(`First-party voice: kept ${passages.length} of ${candidates.length} passage(s).`);
  }
  if (passages.length === 0) {
    notes.push(
      "First-party voice: no testimonial or review passage was found in the site's own pages. Do not invent one.",
    );
  }

  return {
    passages, pagesScanned: pages.length, notes,
    pagesOmitted: Math.max(0, crawl.pagesFound - pages.length),
    passagesOmitted: candidates.length - passages.length,
  };
}
