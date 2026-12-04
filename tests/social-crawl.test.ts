import { describe, expect, it } from "vitest";
import { decode, languageOf } from "@/lib/social/crawl";

describe("crawl text helpers", () => {
  it("decodes known entities and preserves unknown ones", () => {
    expect(decode("&#x27; &#39; &amp; &eacute; &bogus;")).toBe("' ' & é &bogus;");
  });

  it("resolves language from a URL prefix or hreflang", () => {
    expect(languageOf("https://x.com/fr/about")).toBe("fr");
    expect(languageOf("https://x.com/about", ["en-US"])).toBe("en-us");
    expect(languageOf("https://x.com/about", ["x-default"])).toBe("");
    expect(languageOf("https://x.com/about")).toBe("");
  });
});
