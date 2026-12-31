import { describe, expect, it, vi } from "vitest";

import { retireLegacyOpportunitiesForTopicMap, TYPES_THE_TOPIC_MAP_PRODUCES } from "@/lib/funnel/backfill";
import { ALL_CAPABILITIES, activeTopicMapTypes, detectorTypes } from "@/lib/funnel/capabilities";
import { opportunityTypesTheTopicMapCanProduce } from "@/lib/research/opportunity-generation";

/**
 * Retirement must not delete a capability the replacement cannot express.
 *
 * ## What went wrong
 *
 * `retireLegacyOpportunitiesForTopicMap` parked every legacy row regardless of type, on the
 * assumption that the topic map replaced the detectors wholesale. It does not: the map's
 * producer emits five of the fourteen declared types.
 *
 * Measured 2026-11-25: 352 rows were retired as "superseded by the topic-map pipeline", and
 * **109 of them were types the map cannot emit at all**:
 *
 * ```
 *  31  O2_striking_distance      (the map has no equivalent)
 *  30  O13_user_pain_point
 *  28  O1_winnable_rank
 *  15  O8_structured_data_gap
 *   4  O10_cannibalization
 *   1  O9_backlink_gap
 * ```
 *
 * That is why cannibalisation looked like it did not exist. The detector runs, writes its
 * rows, and the retirement immediately parks them — a step forward on one feature and two
 * steps back on five others, with the run reporting success.
 *
 * ## The rule this test enforces
 *
 * The retirement list is the *coverage* claim. It must be derived from what the producer can
 * actually emit, and the two must not drift silently in the direction that loses work. A new
 * proposal type added to the producer fails this test until someone decides, explicitly,
 * whether the legacy detector for the same capability should now retire.
 */

describe("the topic map's coverage is a checked claim, not an assumption", () => {
  it("lists exactly the types the producer can emit", () => {
    const produced = opportunityTypesTheTopicMapCanProduce();
    expect([...TYPES_THE_TOPIC_MAP_PRODUCES].sort()).toEqual([...produced].sort());
  });

  it("does not claim to replace a capability it cannot express", () => {
    // The specific losses that were measured. Each is a real analysis with no replacement,
    // so retiring it is a regression dressed as a migration.
    const unreplaceable = [
      "O10_cannibalization",
      "O2_striking_distance",
      "O13_user_pain_point",
      "O1_winnable_rank",
      "O8_structured_data_gap",
      "O9_backlink_gap",
    ] as const;
    for (const type of unreplaceable) {
      expect(TYPES_THE_TOPIC_MAP_PRODUCES).not.toContain(type);
    }
  });

  it("is not empty, so the retirement still does its job for the overlapping types", () => {
    // The guard must not be satisfied by claiming nothing is replaced: then two producers
    // would write the same findings and the board would show each one twice.
    expect(TYPES_THE_TOPIC_MAP_PRODUCES.length).toBeGreaterThan(0);
    expect(TYPES_THE_TOPIC_MAP_PRODUCES).toContain("O3_content_gap");
  });
});

describe("topic-map ownership requires active site drafts, not clusters", () => {
  it("does not retire detector types when the site has clusters but no phase-3 draft", async () => {
    const opportunity = {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async () => ({ count: 0 })),
    };
    const result = await retireLegacyOpportunitiesForTopicMap({
      demandMapCluster: { count: async () => 20 },
      opportunity,
    } as never, "project", "site-one");
    expect(result).toEqual({ modelled: 0, parked: 0, unreplaced: 0, topicMapTypes: [] });
    expect(detectorTypes(result.topicMapTypes)).toEqual(ALL_CAPABILITIES);
  });

  it("transfers and parks only the active detected type for the exact project/site", async () => {
    const findMany = vi.fn(async (args: { where: Record<string, unknown> }) =>
      args.where.siteId === "site-one" ? [{ type: "O3_content_gap" as const }] : []);
    const updateMany = vi.fn(async () => ({ count: 2 }));
    const count = vi.fn(async () => 13);
    const result = await retireLegacyOpportunitiesForTopicMap({
      demandMapCluster: { count: async () => 20 },
      opportunity: { findMany, count, updateMany },
    } as never, "project", "site-one");
    expect(result.modelled).toBe(1);
    expect(result.topicMapTypes).toEqual(["O3_content_gap"]);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        projectId: "project",
        siteId: "site-one",
        detectedBy: "phase3:topic-map",
        status: "detected",
        type: { in: [...TYPES_THE_TOPIC_MAP_PRODUCES] },
      },
      select: { type: true },
      distinct: ["type"],
    });
    expect(result.parked).toBe(2);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        projectId: "project",
        siteId: "site-one",
        detectedBy: { notIn: ["phase3:topic-map", "phase5:weekly", "monthly-review", "outcome-review"] },
        type: { in: ["O3_content_gap"] },
      }),
    }));
    expect(detectorTypes(result.topicMapTypes)).toEqual(ALL_CAPABILITIES.filter((type) => type !== "O3_content_gap"));
    expect(await activeTopicMapTypes({ opportunity: { findMany } } as never, "project", "site-two")).toEqual([]);
    expect(count).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ type: { notIn: ["O3_content_gap"] } }),
    }));
  });

  it("does not suppress unrepresented overlap detectors after a partial nonempty draft", async () => {
    // A partial run can persist a valid proposal while leaving other map types undecided.
    const findMany = vi.fn(async () => [{ type: "O3_content_gap" as const }]);
    const active = await activeTopicMapTypes({ opportunity: { findMany } } as never, "project", "site-one");
    const detectorOwned = detectorTypes(active);
    expect(active).toEqual(["O3_content_gap"]);
    expect(detectorOwned).toContain("O4_aeo_citation_gap");
    expect(detectorOwned).toContain("O7_technical_defect");
    expect(detectorOwned).toContain("O11_freshness_decay");
    expect(detectorOwned).toContain("O14_offer_positioning_gap");
    expect(detectorOwned).not.toContain("O3_content_gap");
  });

  it("keeps all nine detector capabilities when all five map types are active", async () => {
    const findMany = vi.fn(async () => TYPES_THE_TOPIC_MAP_PRODUCES.map((type) => ({ type })));
    const updateMany = vi.fn(async () => ({ count: 5 }));
    const result = await retireLegacyOpportunitiesForTopicMap({
      demandMapCluster: { count: async () => 0 },
      opportunity: { findMany, count: vi.fn(async () => 9), updateMany },
    } as never, "project", "site-one");
    expect(result.topicMapTypes).toEqual(TYPES_THE_TOPIC_MAP_PRODUCES);
    expect(detectorTypes(result.topicMapTypes)).toEqual(
      ALL_CAPABILITIES.filter((type) => !TYPES_THE_TOPIC_MAP_PRODUCES.includes(type))
    );
    expect(detectorTypes(result.topicMapTypes)).toHaveLength(9);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ type: { in: TYPES_THE_TOPIC_MAP_PRODUCES } }),
    }));
  });
});
