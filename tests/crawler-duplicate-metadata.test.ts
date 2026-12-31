import { describe, expect, it } from "vitest";
import { buildDuplicateMetadataIssues, compactLegacyDuplicateDetails } from "@/lib/crawler/duplicate-metadata";
import { REMEDIATION } from "@/lib/crawler/remediation";

const title = "Éclairage – sur mesure";
const description = "Same copy, exact punctuation.";

function pages(count: number, prefix = "page") {
  return Array.from({ length: count }, (_, i) => ({
    url: `https://example.test/${prefix}/${String(i).padStart(4, "0")}`,
    title,
    titles: [title],
    description,
  }));
}

describe("duplicate crawl metadata evidence", () => {
  it("keeps one complete list per group and all the exact per-page evidence", () => {
    const primary = pages(1500);
    const secondary = pages(3, "secondary").map((page) => ({
      ...page,
      title: `${title} B`,
      titles: [`${title} B`],
      description: `${description} B`,
    }));
    const multipleTitles = { ...pages(1, "multiple")[0], titles: [title, "Second"], description: "Unique" };
    const issues = buildDuplicateMetadataIssues([...primary, ...secondary, multipleTitles]);
    expect(issues).toHaveLength(2 * (primary.length + secondary.length));
    expect(issues.filter((issue) => "urls" in issue.details)).toHaveLength(4);

    for (const group of [primary, secondary]) {
      const urls = group.map((page) => page.url);
      for (const type of ["DUPLICATE_TITLE", "DUPLICATE_DESCRIPTION"] as const) {
        const field = type === "DUPLICATE_TITLE" ? "title" : "description";
        const rows = issues.filter((issue) => issue.type === type && issue.details[field] === group[0][field]);
        expect(rows.map((row) => row.url)).toEqual(urls);
        const details = { [field]: group[0][field], howToFix: REMEDIATION[type].howToFix };
        const message = field === "title"
          ? `Duplicate title shared by ${urls.length} pages`
          : `Duplicate meta description on ${urls.length} pages`;
        expect(rows[0].details).toEqual({ ...details, urls });
        expect(rows.slice(1).every((row) =>
          !("urls" in row.details) &&
          "groupFirstUrl" in row.details &&
          row.details.groupFirstUrl === urls[0] &&
          row.details.groupSize === urls.length &&
          row.details.howToFix === details.howToFix &&
          row.message === message,
        )).toBe(true);
        expect(rows[0].message).toBe(message);
      }
    }
  });

  it("serializes new issue details linearly and leaves them unchanged on read", () => {
    const smaller = buildDuplicateMetadataIssues(pages(1250));
    const larger = buildDuplicateMetadataIssues(pages(2500));
    const size = (issues: typeof smaller) => Buffer.byteLength(JSON.stringify(issues));
    expect(size(larger)).toBeLessThan(size(smaller) * 2.01);
    expect(larger.every((row) =>
      compactLegacyDuplicateDetails(row.type, row.url, row.details) === row.details,
    )).toBe(true);
  });
});
