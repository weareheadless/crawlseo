import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const page = readFileSync("app/(dashboard)/sites/[siteId]/opportunities/page.tsx", "utf8");

describe("opportunity board gap detector evidence", () => {
  it("filters out superseded gap findings before deciding whether O13/O14 are enabled", () => {
    const countQuery = page.match(/db\.evidenceRecord\.count\(\{\s*where:\s*\{([\s\S]*?)\n\s*\},\s*\}\)/)?.[1];
    expect(countQuery).toBeTruthy();
    expect(countQuery).toContain("kind: \"research_finding\"");
    expect(countQuery).toContain("supersededById: null");
    expect(countQuery).toContain("siteId");
    expect(countQuery).toContain("painPoint");
    expect(countQuery).toContain("positioningGap");
  });
});
