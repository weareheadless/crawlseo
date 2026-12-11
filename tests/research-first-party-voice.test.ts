import { describe, expect, it, vi } from "vitest";

import {
  FIRST_PARTY_VOICE_MAX_CHARS,
  FIRST_PARTY_VOICE_PASSAGE_LIMIT,
  readFirstPartyVoice,
} from "@/lib/research/first-party-voice";

/**
 * First-party voice is selected text, not generated text: the site's own review
 * and testimonial sentences, bounded and attributed. A site without them gets an
 * empty list and a note, never a quote the model could reuse as if it were real.
 */

const TESTIMONIAL =
  "We booked the winter service after a burst pipe flooded the basement. \"They fixed the burst pipe in two hours, explained every step and did not charge for the second visit,\" Marie said, \"and we have used them twice since.\"";

const SERVICE_COPY =
  "We install boilers and repair pipes across the city, with a fixed call-out price and a written quote before any work starts on your property.";

type Page = { url: string; contentText: string | null };

function crawlDb(pages: Page[], pagesFound = pages.length) {
  return {
    crawl: { findFirst: vi.fn(async () => ({ id: "crawl-1", pagesFound })) },
    auditPage: {
      findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
        "NOT" in args.where ? pages.filter((page) => !/review|testimonial/i.test(page.url)) : pages.filter((page) => /review|testimonial/i.test(page.url))),
    },
  } as never;
}

describe("first-party voice from the site's own crawl", () => {
  it("returns a bounded passage from a testimonial page with its URL", async () => {
    const db = crawlDb([
      { url: "https://example.com/reviews", contentText: TESTIMONIAL },
      { url: "https://example.com/services", contentText: SERVICE_COPY },
    ]);

    const voice = await readFirstPartyVoice(db, { siteId: "site-1" });

    expect(voice.pagesScanned).toBe(2);
    expect(voice.passages).toHaveLength(1);
    expect(voice.passages[0].url).toBe("https://example.com/reviews");
    expect(voice.passages[0].text).toContain("burst pipe");
    expect(voice.passages[0].text.length).toBeLessThanOrEqual(FIRST_PARTY_VOICE_MAX_CHARS);
    expect(voice.notes.join(" ")).not.toMatch(/no testimonial or review passage/i);
  });

  it("invents no quote from ordinary service copy", async () => {
    const db = crawlDb([{ url: "https://example.com/services", contentText: SERVICE_COPY }]);

    const voice = await readFirstPartyVoice(db, { siteId: "site-1" });

    expect(voice.passages).toEqual([]);
    expect(voice.notes.join(" ")).toMatch(/no testimonial or review passage/i);
  });

  it("says so when the site has no completed crawl", async () => {
    const db = {
      crawl: { findFirst: vi.fn(async () => null) },
      auditPage: { findMany: vi.fn() },
    } as never;

    const voice = await readFirstPartyVoice(db, { siteId: "site-1" });

    expect(voice.passages).toEqual([]);
    expect(voice.pagesScanned).toBe(0);
    expect(voice.notes.join(" ")).toMatch(/no testimonial or review passage/i);
  });

  it("keeps a named number of passages and counts the rest", async () => {
    const quoted = Array.from({ length: 7 }, (_, index) =>
      `"The crew arrived on time, fixed the boiler the same day and left the kitchen cleaner than they found it, visit ${index + 1}," the customer wrote in a review.`);
    const db = crawlDb([{ url: "https://example.com/testimonials", contentText: quoted.join(" ") }]);

    const voice = await readFirstPartyVoice(db, { siteId: "site-1" });

    expect(voice.passages).toHaveLength(FIRST_PARTY_VOICE_PASSAGE_LIMIT);
    expect(voice.notes.join(" ")).toContain(`kept ${FIRST_PARTY_VOICE_PASSAGE_LIMIT} of 7`);
  });

  it("reports the pages it did not read", async () => {
    const db = crawlDb([{ url: "https://example.com/about", contentText: SERVICE_COPY }], 40);

    const voice = await readFirstPartyVoice(db, { siteId: "site-1" });

    expect(voice.notes.join(" ")).toContain("read 1 of 40 crawled page(s)");
  });
});
