import { describe, expect, it } from "vitest";
import { canCarry, extractFacts } from "@/lib/social/facts";

const page = "In 2023 studios started from $99,000. Playa sales fell 48% that year. The building has 120 condos and a fee of $350 a month.";

describe("facts a post can state", () => {
  it("keeps the number, the unit, the date and the source", () => {
    const facts = extractFacts(page, "https://x.com/a");
    const money = facts.find((f) => f.value.includes("99,000"));
    expect(money?.unit).toBe("money");
    expect(money?.asOf).toBe("2023-01-01");
    expect(money?.sourceUrl).toBe("https://x.com/a");
    expect(facts.some((f) => f.unit === "percent")).toBe(true);
  });

  it("says a figure post cannot stand on undated prose", () => {
    const undated = extractFacts("Prices have risen and fees vary by building.", "https://x.com/b");
    const verdict = canCarry("figure", undated);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("dated fact");
  });

  it("lets a shape be made when the numbers are there", () => {
    expect(canCarry("figure", extractFacts(page, "https://x.com/a")).ok).toBe(true);
  });
});
