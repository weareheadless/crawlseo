import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CompetitorLeaderboardPanel } from "@/components/funnel/competitor-leaderboard-panel";

describe("competitor leaderboard statistic labels", () => {
  it("identifies the average as best-observed per query, not time-matched", () => {
    const html = renderToStaticMarkup(
      createElement(CompetitorLeaderboardPanel, {
        board: {
          cluster: "cluster",
          competitors: [
            {
              domain: "rival.example",
              queries: 1,
              averagePosition: 3,
              bestPosition: 3,
              at1to3: 1,
              at4to10: 0,
              at11to20: 0,
              queriesWeDoNotRank: [],
              declared: false,
            },
          ],
          samples: 2,
          queriesWithoutSample: 0,
          reason: null,
        },
      } as never),
    );

    expect(html).toContain("Avg. best rank");
    expect(html).toContain("best observed position per query");
    expect(html).toContain("not a time-matched comparison");
  });
});
