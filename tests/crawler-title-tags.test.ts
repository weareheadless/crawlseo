import { describe, expect, it } from "vitest";

import { issuesFromPage, parseHtml } from "@/lib/crawler/engine";

function parse(html: string) {
  return parseHtml(
    "https://example.test/listing",
    html,
    200,
    120,
    html.length,
    null,
    "https://example.test/",
  );
}

describe("multiple title tags", () => {
  it("keeps every title, not only the first", () => {
    const page = parse(
      "<html><head><title>Namaste Bacalar | 2-3 BR Condo</title>" +
        '<title wix-seo-tag="true">Real-estate-listings | Example</title></head><body></body></html>',
    );

    expect(page.title).toBe("Namaste Bacalar | 2-3 BR Condo");
    expect(page.titles).toEqual([
      "Namaste Bacalar | 2-3 BR Condo",
      "Real-estate-listings | Example",
    ]);
  });

  it("reports a page with two titles once, with both values", () => {
    const page = parse(
      "<html><head><title>First</title><title>Second</title></head><body></body></html>",
    );

    const duplicate = issuesFromPage(page).filter(
      (issue) => issue.type === "DUPLICATE_TITLE",
    );
    expect(duplicate).toHaveLength(1);
    expect(duplicate[0]).toMatchObject({
      type: "DUPLICATE_TITLE",
      severity: "WARNING",
      message: "2 <title> tags on this page",
      details: { titleCount: 2, titles: ["First", "Second"] },
    });
  });

  it("does not flag a page with one title", () => {
    const page = parse(
      "<html><head><title>Only title</title></head><body></body></html>",
    );

    expect(
      issuesFromPage(page).some((issue) => issue.type === "DUPLICATE_TITLE"),
    ).toBe(false);
  });

  it("does not mistake a longer element name for a title", () => {
    const page = parse(
      "<html><head><titlebar>Not a title</titlebar><title>Only title</title></head><body></body></html>",
    );

    expect(page.titles).toEqual(["Only title"]);
  });
});
