import { describe, expect, it } from "vitest";

import { isCdnReservedUrl, parseHtml, queueableUrl } from "@/lib/crawler/engine";

function parse(html: string, url = "https://example.test/source") {
  return parseHtml(url, html, 200, 100, html.length, null, "https://example.test/");
}

describe("what the crawl follows from a page", () => {
  it("follows internal links without rel=nofollow and still stores every link", () => {
    const page = parse(
      [
        '<a href="/a">A</a>',
        '<a href="/b" rel="nofollow">B</a>',
        '<a href="/c" rel="noopener nofollow">C</a>',
        '<a href="https://other.test/x">External</a>',
      ].join("")
    );
    expect(page.followLinks).toEqual(["https://example.test/a"]);
    expect(page.internalOutlinks).toEqual([
      "https://example.test/a",
      "https://example.test/b",
      "https://example.test/c",
    ]);
    expect(page.links.map((link) => link.targetUrl)).toEqual([
      "https://example.test/a",
      "https://example.test/b",
      "https://example.test/c",
      "https://other.test/x",
    ]);
  });

  it("follows the page's hreflang alternates on the same site, whoever links to them", () => {
    const page = parse(
      [
        '<link rel="alternate" hreflang="en" href="https://example.test/source">',
        '<link rel="alternate" hreflang="es" href="/es/source">',
        '<link href="https://www.example.test/fr/source" hreflang="fr" rel="alternate">',
        '<link rel="alternate" hreflang="de" href="https://other.test/de/source">',
      ].join("")
    );
    expect(page.followLinks).toEqual([
      "https://example.test/source",
      "https://example.test/es/source",
      "https://www.example.test/fr/source",
    ]);
  });

  it("follows nothing from a page whose robots meta says nofollow or none", () => {
    const links = '<a href="/a">A</a><link rel="alternate" hreflang="es" href="/es/source">';
    for (const robots of ["noindex, nofollow", "noindex,nofollow", "NOFOLLOW", "none"]) {
      const page = parse(`<meta name="robots" content="${robots}">${links}`);
      expect(page.followLinks).toEqual([]);
      // The links themselves are still evidence.
      expect(page.internalOutlinks).toEqual(["https://example.test/a"]);
      expect(page.links).toHaveLength(1);
    }
    const followed = parse(`<meta name="robots" content="noindex, follow">${links}`);
    expect(followed.followLinks).toEqual(["https://example.test/a", "https://example.test/es/source"]);
  });
});

describe("what the crawl queues", () => {
  const origin = "https://example.test";
  const seed = "https://example.test/";

  it("queues a same-site URL in its normalized form", () => {
    expect(queueableUrl("/a/", origin, seed)).toBe("https://example.test/a");
    expect(queueableUrl("https://www.example.test/b#top", origin, seed)).toBe("https://www.example.test/b");
    expect(queueableUrl("/archive?entity=1", origin, seed)).toBe("https://example.test/archive?entity=1");
  });

  it("never queues another site, a non-web scheme or the CDN's reserved path", () => {
    expect(queueableUrl("https://other.test/a", origin, seed)).toBeNull();
    expect(queueableUrl("mailto:hello@example.test", origin, seed)).toBeNull();
    expect(queueableUrl("/cdn-cgi/l/email-protection#abc", origin, seed)).toBeNull();
    expect(queueableUrl("https://example.test/cdn-cgi/content?id=42", origin, seed)).toBeNull();
  });

  it("recognises the CDN's reserved path only at the root", () => {
    expect(isCdnReservedUrl("https://example.test/cdn-cgi/challenge-platform/x")).toBe(true);
    expect(isCdnReservedUrl("https://example.test/blog/cdn-cgi-explained")).toBe(false);
    expect(isCdnReservedUrl("not a url")).toBe(false);
  });
});
