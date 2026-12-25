import { describe, expect, it } from "vitest";

import { cleanQuery, cleanQueryKey, isFunnelLabeledQuery } from "@/lib/funnel/query-hygiene";
import { cleanQueryPageRows } from "@/lib/funnel/gsc-performance";

describe("query hygiene", () => {
  it("strips funnel-stage annotations in either language and keeps the buyer query", () => {
    expect(cleanQuery("riviera maya real estate investment informacional - tofu")).toBe(
      "riviera maya real estate investment"
    );
    expect(cleanQuery("beachfront condo for sale puerto morelos 2025 transaccional - bofu")).toBe(
      "beachfront condo for sale puerto morelos 2025"
    );
    expect(cleanQuery("boutique condos puerto morelos comercial - mofu")).toBe(
      "boutique condos puerto morelos"
    );
    expect(cleanQuery("real estate guide navegacional - mofu")).toBe("real estate guide");
    expect(cleanQuery("roof repair (TOFU)")).toBe("roof repair");
    expect(cleanQuery("local comercial")).toBe("local comercial");
    expect(isFunnelLabeledQuery("condos for sale comercial - mofu")).toBe(true);
  });

  it("leaves a real query unchanged and rejects a label-only query", () => {
    expect(cleanQuery("local comercial")).toBe("local comercial");
    expect(cleanQuery("Abat  Jour  Sur Mesure")).toBe("Abat  Jour  Sur Mesure");
    expect(cleanQuery("tofu - bofu")).toBe("");
    expect(cleanQueryKey("Boutique Condos Puerto Morelos comercial - mofu")).toBe(
      "boutique condos puerto morelos"
    );
  });

  it("merges a poisoned legacy Search Console row into the real query", () => {
    const rows = cleanQueryPageRows([
      {
        query: "condos for sale playa comercial - mofu",
        page: "https://example.test/condos",
        clicks: 2,
        impressions: 20,
        weighted_position: 100,
        observations: 3,
        segments: 1,
        first_date: new Date("2026-11-01"),
        last_date: new Date("2026-11-03"),
      },
      {
        query: "condos for sale playa",
        page: "https://example.test/condos",
        clicks: 1,
        impressions: 10,
        weighted_position: 40,
        observations: 1,
        segments: 2,
        first_date: new Date("2026-11-02"),
        last_date: new Date("2026-11-05"),
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      query: "condos for sale playa",
      clicks: 3,
      impressions: 30,
      weighted_position: 140,
      observations: 4,
      segments: 2,
    });
  });
});
