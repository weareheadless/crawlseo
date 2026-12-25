import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { OpportunityRow } from "@/lib/funnel/views";
import type {
  BoardInitiative,
  BoardIntervention,
  MonthlyReviewBoard,
} from "@/lib/reports/monthly-review-board";
import { MonthlyReviewBoardSection } from "@/components/funnel/monthly-review-board";

vi.mock("@/components/funnel/monthly-initiative-decision-bar", async () => {
  const React = await import("react");
  return {
    MonthlyInitiativeDecisionBar: ({ decision }: { decision: string }) =>
      decision === "pending"
        ? React.createElement("button", null, "Accept the initiative")
        : React.createElement("p", null, `Decision: ${decision}`),
  };
});

function cardRow(overrides: Partial<OpportunityRow> = {}): OpportunityRow {
  return {
    id: "opp-impl",
    type: "O1_winnable_rank",
    status: "detected",
    dimension: "content",
    title: "Rewrite the safety guide opening",
    summary: "The guide answers a different question.",
    score: null,
    evidenceClass: "measured",
    demandResolution: "unrecorded",
    completeness: "partial",
    detectedBy: "monthly-review",
    firstDetectedAt: new Date("2026-12-21T00:00:00Z"),
    clusterSlug: null,
    reason: null,
    evidenceCount: 0,
    readiness: "actionable",
    measurement: "unquantified",
    winnability: { measured: 0, measurable: 4, lowConfidence: true },
    lane: "content_business",
    proposal: null,
    initiativeId: "init-1",
    ...overrides,
  } as OpportunityRow;
}

function intervention(overrides: Partial<BoardIntervention> = {}): BoardIntervention {
  return {
    initiativeKey: "recover-pages",
    targetPage: "/guides/puerto-aventuras",
    disposition: "investigate",
    executable: false,
    cardIds: [],
    change: null,
    question: "Does the current copy still mention last year's prices?",
    title: null,
    type: null,
    dimension: null,
    evidenceClass: null,
    rationale: {
      statement: "The page earned 5 clicks in the current window.",
      cite: "movers.losers[url=https://example.test/guides/puerto-aventuras].current_clicks",
      value: 5,
    },
    doneWhen: "The current stored copy is checked for the stale price.",
    measure: "Days until the verification answer is recorded.",
    baseline: {
      cite: "movers.losers[url=https://example.test/guides/puerto-aventuras].current_clicks",
      value: 5,
      window: "2026-09-18..2026-12-17",
    },
    missingFacts: ["current stored copy of the page"],
    opportunityId: null,
    opportunityStatus: null,
    supportingSignals: [],
    ...overrides,
  };
}

function initiative(overrides: Partial<BoardInitiative> = {}): BoardInitiative {
  return {
    id: "init-1",
    key: "recover-pages",
    title: "Recover the buying pages",
    outcome: "Every buyer page answers its own query.",
    pages: ["/guides/puerto-aventuras"],
    evidence: [],
    priority: "high",
    doneWhen: "The guide answers the query in its first two paragraphs.",
    successMeasure: "Non-brand clicks to the guide rise.",
    reviewDate: new Date("2027-01-15T00:00:00Z"),
    size: "medium",
    decision: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionReason: null,
    agentTaskId: null,
    interventions: [],
    legacy: false,
    ...overrides,
  };
}

function board(overrides: Partial<MonthlyReviewBoard> = {}): MonthlyReviewBoard {
  return {
    reviewId: "review-1",
    cutoff: new Date("2026-12-17T00:00:00Z"),
    periodStart: new Date("2026-11-01T00:00:00Z"),
    periodEnd: new Date("2026-11-30T00:00:00Z"),
    diagnosis: null,
    notNow: [],
    lastMonthVerdict: null,
    initiatives: [],
    closed: [],
    legacy: false,
    ...overrides,
  };
}

describe("monthly review board with validated interventions", () => {
  it("renders an implementable proposal once and keeps investigate/monitor details separate from actions", () => {
    const implement = intervention({
      disposition: "implement",
      executable: true,
      change: "Rewrite the opening to answer the safety question with a dated source.",
      question: null,
      title: "Rewrite the safety guide opening",
      type: "O1_winnable_rank",
      cardIds: ["card-support"],
      missingFacts: [],
      opportunityId: "opp-impl",
      opportunityStatus: "detected",
      supportingSignals: [{ id: "card-support", title: "Old rank detector card", status: "parked" }],
    });
    const investigate = intervention({
      targetPage: "/guides/puerto-aventuras#safety",
      cardIds: ["card-support-2"],
      supportingSignals: [{ id: "card-support-2", title: "Freshness detector card", status: "detected" }],
    });
    const monitor = intervention({
      targetPage: "/guides/monitor-only",
      disposition: "monitor",
      executable: false,
      question: "Do clicks recover once the update is recrawled?",
      missingFacts: [],
      baseline: { cite: "trends.site.14.clicks", value: 21, window: "2026-11-01..2026-12-17" },
    });
    const reviewBoard = board({
      initiatives: [
        initiative({
          interventions: [implement, investigate, monitor],
          pages: [implement.targetPage, investigate.targetPage, monitor.targetPage],
        }),
      ],
    });
    const cards = new Map<string, OpportunityRow[]>([
      [
        "init-1",
        [
          cardRow({ id: "opp-impl", title: implement.title! }),
          cardRow({ id: "card-support", title: "Old rank detector card", status: "parked", detectedBy: "weekly" }),
          cardRow({ id: "card-support-2", title: "Freshness detector card", detectedBy: "weekly" }),
        ],
      ],
    ]);

    const html = renderToStaticMarkup(
      <MonthlyReviewBoardSection siteId="site-1" board={reviewBoard} cardsByInitiative={cards} />
    );

    // The implementable proposal is one actionable row: its title appears once
    // and only its materialised opportunity is linked.
    expect(html.split("Rewrite the safety guide opening")).toHaveLength(2);
    expect(html).toContain('href="/sites/site-1/opportunities/opp-impl"');
    expect(html).not.toContain('href="/sites/site-1/opportunities/card-support"');
    expect(html).not.toContain('href="/sites/site-1/opportunities/card-support-2"');
    expect(html).toContain("Implementable proposals");
    expect(html).toContain("Accept the initiative");

    // Supporting signals are named as evidence, not shown as separate actions.
    expect(html).toContain("Supporting signals — evidence only, not separate actions");
    expect(html).toContain("Old rank detector card");
    expect(html).toContain("Freshness detector card");
    expect(html).not.toContain("Other attached signals");

    // Non-executable work carries target, rationale, question, missing facts
    // and the dated measure, and is labelled separately from executable work.
    expect(html).toContain("Investigations and monitoring — separate from executable proposals");
    expect(html).toContain("/guides/puerto-aventuras#safety");
    expect(html).toContain("/guides/monitor-only");
    expect(html).toContain("Does the current copy still mention last year&#x27;s prices?");
    expect(html).toContain("Do clicks recover once the update is recrawled?");
    expect(html).toContain("The page earned 5 clicks in the current window.");
    expect(html).toContain("current stored copy of the page");
    expect(html).toContain("Days until the verification answer is recorded.");
    expect(html).toContain("2026-09-18..2026-12-17");
    expect(html).toContain("2026-11-01..2026-12-17");
    expect(html).toContain("not executable · review-only");
  });

  it("offers no accept for an investigation-only initiative", () => {
    const reviewBoard = board({
      initiatives: [
        initiative({
          legacy: false,
          interventions: [
            intervention({ cardIds: ["card-2"] }),
            intervention({
              targetPage: "/guides/monitor-only",
              disposition: "monitor",
              question: "Do clicks recover in the next window?",
              missingFacts: [],
            }),
          ],
        }),
      ],
    });
    const cards = new Map<string, OpportunityRow[]>([
      ["init-1", [cardRow({ id: "card-2", title: "Source signal card", detectedBy: "weekly" })]],
    ]);

    const html = renderToStaticMarkup(
      <MonthlyReviewBoardSection siteId="site-1" board={reviewBoard} cardsByInitiative={cards} />
    );

    expect(html).not.toContain("Accept the initiative");
    expect(html).not.toContain("awaiting your decision");
    expect(html).toContain("Investigation and monitoring only");
    expect(html).toContain("nothing executable to accept");
    expect(html).toContain("Source signal card");
    expect(html).not.toContain('href="/sites/site-1/opportunities/card-2"');
  });

  it("keeps a legacy review as history and never offers its group for acceptance", () => {
    const reviewBoard = board({
      legacy: true,
      initiatives: [
        initiative({
          legacy: true,
          interventions: [],
          decision: "pending",
        }),
      ],
    });
    const cards = new Map<string, OpportunityRow[]>([
      ["init-1", [cardRow({ id: "legacy-card", title: "Legacy attached card", detectedBy: "weekly" })]],
    ]);

    const html = renderToStaticMarkup(
      <MonthlyReviewBoardSection siteId="site-1" board={reviewBoard} cardsByInitiative={cards} />
    );

    expect(html).toContain("Legacy review");
    expect(html).toContain("legacy record");
    expect(html).toContain("cannot be accepted as an executable group");
    expect(html).toContain("Legacy attached card");
    expect(html).not.toContain("Accept the initiative");
    expect(html).not.toContain("awaiting your decision");
  });

  it("renders the intervention's segment, SB7 element and checklist score compactly", () => {
    const implement = intervention({
      disposition: "implement",
      executable: true,
      change: "Rewrite the opening to name the internal problem.",
      question: null,
      title: "Rewrite the opening",
      type: "O1_winnable_rank",
      segmentKey: "families",
      sb7Element: "internal_problem_named",
      checklistScore: 3,
      missingFacts: [],
      opportunityId: "opp-impl",
      opportunityStatus: "detected",
    });
    const investigate = intervention({
      targetPage: "/guides/monitor-only",
      disposition: "investigate",
      segmentKey: "investors",
      sb7Element: "stakes",
      checklistScore: 5,
      missingFacts: [],
    });
    const reviewBoard = board({
      initiatives: [
        initiative({
          interventions: [implement, investigate],
          pages: [implement.targetPage, investigate.targetPage],
        }),
      ],
    });
    const cards = new Map<string, OpportunityRow[]>([
      ["init-1", [cardRow({ id: "opp-impl", title: implement.title! })]],
    ]);
    const html = renderToStaticMarkup(
      <MonthlyReviewBoardSection siteId="site-1" board={reviewBoard} cardsByInitiative={cards} />
    );
    expect(html).toContain("segment");
    expect(html).toContain("families");
    expect(html).toContain("SB7: Internal problem named");
    expect(html).toContain("checklist 3/7");
    expect(html).toContain("investors");
    expect(html).toContain("SB7: Stakes");
    expect(html).toContain("checklist 5/7");
  });

  it("shows analyst stop advice on accepted work as a proposal with accept and dismiss", () => {
    const advice = [
      {
        id: "advice-1",
        targetType: "card" as const,
        targetId: "opp-flight",
        action: "stop" as const,
        reason: "The Christmas season has ended and the page is not indexed.",
        recommendedChange: null,
        status: "pending" as const,
        decidedBy: null,
        decidedAt: null,
        reviewId: "review-1",
      },
    ];
    const reviewBoard = board({
      initiatives: [
        initiative({
          decision: "accepted",
          advice: [
            {
              ...advice[0]!,
              id: "advice-init",
              targetType: "initiative",
              targetId: "init-1",
              reason: "The accepted outcome is no longer wanted.",
            },
          ],
        }),
      ],
    });
    const cards = new Map<string, OpportunityRow[]>([
      [
        "init-1",
        [
          cardRow({
            id: "opp-flight",
            title: "Noël artisanal en Normandie 2026",
            status: "accepted",
            advice,
          }),
        ],
      ],
    ]);
    const html = renderToStaticMarkup(
      <MonthlyReviewBoardSection siteId="site-1" board={reviewBoard} cardsByInitiative={cards} />,
    );
    expect(html).toContain("Analyst suggests stopping: The Christmas season has ended and the page is not indexed.");
    expect(html).toContain("Analyst suggests stopping: The accepted outcome is no longer wanted.");
    expect(html).toContain("Accept advice");
    expect(html).toContain("Dismiss");
    expect(html).toContain("Proposal only");
  });
});
