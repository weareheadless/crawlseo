import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/social/crawl", () => ({
  decode: (value: string) => value.replace(/&#x27;/g, "'").replace(/&#39;/g, "'"),
  pageText: vi.fn(async () => ({ text: "This week a student sent me a month of static apnea logs. I've hit my ceiling.", url: "https://source.test", title: "", images: [] })),
}));

import { CHECK_SYSTEM, checkQuotes, htmlToText, visibleText } from "@/lib/social/factcheck";

describe("fact checking text", () => {
  it("extracts visible HTML words and decodes entities", () => {
    expect(htmlToText("<style>hidden</style><!--gone--><p>Hello &amp; world&nbsp;&#39;</p><script>bad</script><b>Next</b>"))
      .toBe("Hello & world '\nNext");
  });

  it("includes caption, labelled frames and voice-over", () => {
    const text = visibleText({ caption: "Caption", frames: ["<p>Frame words</p>"], size: "x", voiceover: ["Spoken line"], alt: "", facts: [], link: "" });
    expect(text).toContain("Caption");
    expect(text).toContain("Frame 1:\nFrame words");
    expect(text).toContain("Voice-over:\nSpoken line");
  });

  it("describes unsupported claims and checks quotes against crawl text", async () => {
    expect(CHECK_SYSTEM).toContain("unsupported");
    const invented = await checkQuotes({ siteId: "s", projectId: "p", facts: [
      { statement: "Student logs", url: "https://source.test", quote: "This week a student sent me a month of static apnea logs." },
      { statement: "made up", url: "https://source.test", quote: "The moon is made of cheese and everyone knows it." },
      { statement: "missing url", url: "", quote: "Some quote here." },
      { statement: "apostrophe", url: "https://source.test", quote: "I’ve hit my ceiling." },
    ] });
    expect(invented).toHaveLength(2);
    expect(invented[0].why).toContain("not found");
    expect(invented[1].why).toBe("no source or no quote");
  });
});
