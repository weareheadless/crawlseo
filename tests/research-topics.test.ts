import { describe, expect, it } from "vitest";

import { researchSeeds } from "@/lib/tenants/analysis";

describe("research brief seeds", () => {
  it("preserves wording, punctuation, numbers and word order across languages", () => {
    const phrases = ["12 Rue des Fleurs", "Playa del Carmen, Quintana Roo", "手作りの器", "lampe artisanale", "lampes artisanales"];
    expect(researchSeeds(phrases)).toEqual({ topics: phrases, omitted: 0 });
  });

  it("deduplicates case and whitespace, retaining the first spelling", () => {
    expect(researchSeeds(["", "  Café   Noir ", "café noir", "Noir café", "\t"])).toEqual({
      topics: ["Café Noir", "Noir café"], omitted: 0,
    });
  });

  it("counts unique phrases omitted by both brief limits without cutting a phrase", () => {
    const limit = "a".repeat(120);
    const tooLong = "b".repeat(121);
    const rest = Array.from({ length: 13 }, (_, index) => `query ${index}`);
    expect(researchSeeds([tooLong, tooLong, limit, ...rest])).toEqual({
      topics: [limit, ...rest.slice(0, 11)], omitted: 3,
    });
  });
});
