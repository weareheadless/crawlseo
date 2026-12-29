import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "@/lib/db";
import { storeEvidenceRecord } from "@/lib/funnel/evidence";
import { decideOpportunityAsExecutor } from "@/lib/opportunities/decide";
import { reportOpportunityWork } from "@/lib/opportunities/external-execution";
import { readWorkBrief } from "@/lib/opportunities/board";
import { decisionView } from "@/lib/opportunities/decision-view";
import {
  OUTCOME_MIN_DAYS,
  previewDeliveredOutcomes,
  sweepDeliveredOutcomes,
  type JudgeFn,
} from "@/lib/funnel/outcome-measurement";
import { saveMonthlyReview } from "@/lib/reports/monthly-review-store";
import type { MonthlyReviewRunResult } from "@/lib/reports/monthly-review-analyst";
import type { MonthlyIntervention } from "@/lib/reports/monthly-interventions";
import { GET as listOpportunities } from "@/app/api/internal/platform/projects/[projectId]/opportunities/route";
import { GET as getWorkBrief } from "@/app/api/internal/platform/projects/[projectId]/opportunities/[opportunityId]/brief/route";

/**
 * Integrated handoff proof for monthly-review interventions on a disposable
 * PostgreSQL database only.
 *
 *   RUN_MONTHLY_INTERVENTION_HANDOFF_DB_TESTS=1 \
 *   DATABASE_URL=postgresql://...@127.0.0.1:5432/crawlseo_monthly_handoff_..._validation \
 *   npx vitest run tests/monthly-intervention-handoff-postgres.integration.test.ts
 *
 * The test asserts the connected database name before any write and refuses
 * anything that is not a local `crawlseo_monthly_handoff_*_validation` database.
 * It makes no paid/model calls.
 */
const enabled = process.env.RUN_MONTHLY_INTERVENTION_HANDOFF_DB_TESTS === "1";

function handoffDatabaseName(urlValue = process.env.DATABASE_URL ?? ""): string | null {
  try {
    const url = new URL(urlValue);
    const local =
      url.protocol.startsWith("postgres") &&
      new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(url.hostname);
    const name = url.pathname.replace(/^\//, "");
    if (!local) return null;
    if (!/^crawlseo_monthly_handoff_[a-z0-9_]+_validation$/i.test(name)) return null;
    return name;
  } catch {
    return null;
  }
}

const expectedDatabase = handoffDatabaseName();
if (enabled && !expectedDatabase) {
  throw new Error(
    "RUN_MONTHLY_INTERVENTION_HANDOFF_DB_TESTS requires a disposable local crawlseo_monthly_handoff_*_validation database",
  );
}
const dbDescribe = enabled ? describe : describe.skip;

const TOKEN = "handoff-platform-token";
const originalToken = process.env.PLATFORM_INTERNAL_TOKEN;

const MEASURE = "Clicks to /guides/safety over the 28 days after delivery.";
const BASELINE_WINDOW = "2026-11-13..2026-12-10";
const BASELINE_OBSERVED_AT = new Date("2026-12-10T00:00:00Z");
const DAY_MS = 86_400_000;

/** Realistic Search Console page aggregate stored as evidence. */
async function seedPageEvidence(input: {
  projectId: string;
  siteId: string;
  url: string;
  observedAt: Date;
  position: number;
  impressions: number;
  clicks: number;
}) {
  return storeEvidenceRecord(db, {
    projectId: input.projectId,
    siteId: input.siteId,
    kind: "gsc_page",
    observedAt: input.observedAt,
    producer: "search_console",
    dimensions: {
      url: input.url,
      windowDays: 28,
      windowEnd: input.observedAt.toISOString(),
      scope: "all",
    },
    metrics: {
      "first_party:position": { value: input.position, unit: "rank", source: "first_party" },
      "first_party:impressions": { value: input.impressions, unit: "count", source: "first_party" },
      "first_party:clicks": { value: input.clicks, unit: "count", source: "first_party" },
      "first_party:ctr": {
        value: Number((input.clicks / input.impressions).toFixed(4)),
        unit: "ratio",
        source: "first_party",
      },
    },
  });
}

function platformRequest(projectId: string, path = ""): Request {
  return new Request(
    `https://crawlseo.test/api/internal/platform/projects/${projectId}/opportunities${path}`,
    { headers: { authorization: `Bearer ${TOKEN}` } },
  );
}

function intervention(overrides: Partial<MonthlyIntervention> = {}): MonthlyIntervention {
  return {
    initiative_key: "recover-safety",
    target_page: "/guides/safety",
    card_ids: [],
    disposition: "implement",
    change: "Rewrite the opening to answer the safety question with a dated source.",
    title: "Rewrite the safety guide opening",
    type: "O1_winnable_rank",
    dimension: "seo",
    evidence_class: "measured",
    rationale: {
      statement: "The safety guide earned 4 clicks in the 28-day window.",
      cite: "movers.losers[url=https://example.test/guides/safety].current_clicks",
      value: 4,
    },
    done_when: "The first screen answers the safety question and cites a dated source.",
    measure: MEASURE,
    baseline: {
      cite: "movers.losers[url=https://example.test/guides/safety].current_clicks",
      value: 4,
      window: BASELINE_WINDOW,
    },
    missing_facts: [],
    ...overrides,
  };
}

function reviewRun(
  domain: string,
  interventions: MonthlyIntervention[],
  pages = ["/guides/safety", "/guides/other", "/guides/archive"],
): MonthlyReviewRunResult {
  return {
    status: "valid",
    review: {
      diagnosis: {
        happened: "Safety guide clicks fell.",
        year: "The year held 22 clicks.",
        cause: "Unconfirmed.",
        attribution: "Unknown.",
        claims: [{ statement: "The safety guide earned 4 clicks in the 28-day window.", cite: "trends.site.1.clicks", value: 4 }],
      },
      initiatives: [
        {
          key: "recover-safety",
          title: "Recover the safety guides",
          outcome: "Every safety guide answers its own question.",
          pages,
          evidence: [{ statement: "The safety guide earned 4 clicks in the 28-day window.", cite: "trends.site.1.clicks", value: 4 }],
          priority: "It lost the most clicks.",
          done_when: "Each guide answers its question in the first screen.",
          success_measure: "Clicks to the guides rise over 28 days.",
          review_date: "2027-01-15",
          size: "medium",
        },
      ],
      interventions,
      not_now: [],
      last_month_verdict: "There is no earlier review.",
      quality_findings: [],
      card_placements: [],
    },
    raw: null,
    issues: [],
    spend: { toolCalls: 0, paidCalls: 0, costMicros: 0 },
    usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
    promptChars: 0,
    turns: 1,
    model: "fixture-model",
    provider: null,
  } as unknown as MonthlyReviewRunResult;
}

dbDescribe("monthly intervention integrated handoff on a disposable PostgreSQL database", () => {
  beforeAll(async () => {
    // --- Assert database identity before any write -------------------------
    const identity = await db.$queryRawUnsafe<Array<{ db: string; user: string }>>(
      'select current_database() as db, current_user as "user"',
    );
    expect(identity).toEqual([{ db: expectedDatabase, user: expect.any(String) }]);
    expect(identity[0]!.db).not.toBe("crawlseo");
    expect(await db.workspace.count()).toBe(0);
    expect(await db.project.count()).toBe(0);
    expect(await db.opportunity.count()).toBe(0);
    expect(await db.evidenceRecord.count()).toBe(0);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("proves save -> platform open list/brief -> human accept -> delivery repeat -> measured outcome", async () => {

    const syntax = "synthetic";
    const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
    const workspace = await db.workspace.create({
      data: { externalOrganizationId: `handoff:${suffix}`, name: `${syntax} handoff ${suffix}` },
    });
    const project = await db.project.create({
      data: {
        workspaceId: workspace.id,
        externalProjectId: `handoff:${suffix}`,
        name: `${syntax} project ${suffix}`,
      },
    });
    const site = await db.site.create({
      data: { projectId: project.id, domain: `alpha-${suffix}.example` },
    });

    // A second tenant proves isolation: its own card, review list and brief.
    const otherProject = await db.project.create({
      data: {
        workspaceId: workspace.id,
        externalProjectId: `handoff-other:${suffix}`,
        name: `${syntax} other project ${suffix}`,
      },
    });
    const otherSite = await db.site.create({
      data: { projectId: otherProject.id, domain: `bravo-${suffix}.example` },
    });
    const otherCard = await db.opportunity.create({
      data: {
        projectId: otherProject.id,
        siteId: otherSite.id,
        type: "O7_technical_defect",
        dimension: "technical",
        title: "Other project raw signal",
        summary: "This belongs to the other project only.",
        dedupKey: `O7:https://${otherSite.domain}/private:RAW_OTHER`,
        scoreInputs: {},
        evidenceClass: "technical",
        detectedBy: "crawl-detector",
      },
    });

    // Raw detector signals for the target page. They are open detected cards
    // attached to the initiative, and are superseded by the implement work.
    const rawA = await db.opportunity.create({
      data: {
        projectId: project.id,
        siteId: site.id,
        type: "O7_technical_defect",
        dimension: "technical",
        title: "Raw duplicate-title signal",
        summary: "A detector finding on the safety guide.",
        dedupKey: `O7:https://${site.domain}/guides/safety:DUPLICATE_TITLE`,
        scoreInputs: {},
        evidenceClass: "technical",
        detectedBy: "crawl-detector",
      },
    });
    const rawB = await db.opportunity.create({
      data: {
        projectId: project.id,
        siteId: site.id,
        type: "O3_content_gap",
        dimension: "content",
        title: "Raw content-gap signal",
        summary: "Another detector finding on the safety guide.",
        dedupKey: `O3:https://${site.domain}/guides/safety:CONTENT_GAP`,
        scoreInputs: {},
        evidenceClass: "hypothesis",
        detectedBy: "funnel-detector",
      },
    });

    const pageUrl = `https://${site.domain}/guides/safety`;
    const distractorUrl = `https://${site.domain}/guides/safety-old`;

    // Realistic Search Console page evidence seeded before acceptance: the
    // target page, a newer/larger distractor URL in the same project, and the
    // same URL in another project. The baseline must name only the target
    // project's target URL and its own metrics.
    await seedPageEvidence({
      projectId: project.id,
      siteId: site.id,
      url: pageUrl,
      observedAt: BASELINE_OBSERVED_AT,
      position: 18,
      impressions: 900,
      clicks: 4,
    });
    await seedPageEvidence({
      projectId: project.id,
      siteId: site.id,
      url: distractorUrl,
      observedAt: new Date("2026-12-12T00:00:00Z"),
      position: 2,
      impressions: 50_000,
      clicks: 3_000,
    });
    await seedPageEvidence({
      projectId: otherProject.id,
      siteId: otherSite.id,
      url: pageUrl,
      observedAt: new Date("2026-12-13T00:00:00Z"),
      position: 1,
      impressions: 80_000,
      clicks: 5_000,
    });
    expect(
      await db.evidenceRecord.count({ where: { projectId: project.id, kind: "gsc_page" } }),
    ).toBe(2);
    expect(
      await db.evidenceRecord.count({ where: { projectId: otherProject.id, kind: "gsc_page" } }),
    ).toBe(1);

    const implemented = intervention({
      card_ids: [rawA.id, rawB.id],
      rationale: {
        statement: "The safety guide earned 4 clicks in the 28-day window.",
        cite: `movers.losers[url=${pageUrl}].current_clicks`,
        value: 4,
      },
      baseline: {
        cite: `movers.losers[url=${pageUrl}].current_clicks`,
        value: 4,
        window: BASELINE_WINDOW,
      },
    });
    const investigating: MonthlyIntervention = {
      initiative_key: "recover-safety",
      target_page: "/guides/other",
      card_ids: [],
      disposition: "investigate",
      question: "Does /guides/other still contain the old year?",
      rationale: {
        statement: "The site earned 270 impressions in the last month.",
        cite: "trends.site.1.impressions",
        value: 270,
      },
      done_when: "The stored copy is checked for the stale year.",
      measure: "Days until the verification answer is recorded.",
      baseline: { cite: "trends.site.1.impressions", value: 270, window: "2026-11-01..2026-12-17" },
      missing_facts: ["current stored copy of /guides/other"],
    };
    const monitoring: MonthlyIntervention = {
      initiative_key: "recover-safety",
      target_page: "/guides/archive",
      card_ids: [],
      disposition: "monitor",
      question: "Does /guides/archive regain clicks next month?",
      rationale: {
        statement: "The month had 21 clicks.",
        cite: "trends.site.1.clicks",
        value: 21,
      },
      done_when: "A second measurement window is available.",
      measure: "Clicks to /guides/archive in the next window.",
      baseline: { cite: "trends.site.1.clicks", value: 21, window: "2026-11-01..2026-11-30" },
      missing_facts: [],
    };
    const run = reviewRun(site.domain, [implemented, investigating, monitoring]);
    const review = run.review!;
    review.card_placements = [
      { card_id: rawA.id, placement: "attached", initiative_key: "recover-safety", reason: "Same safety page." },
      { card_id: rawB.id, placement: "attached", initiative_key: "recover-safety", reason: "Same safety page." },
    ];
    // Validation fixtures: the review's citations stay explicit and deterministic.
    const pack = {
      site: { id: site.id, domain: site.domain },
      period: { start: "2026-12-01" },
      totals: { clicks: 21, impressions: 270 },
    };
    const cutoff = new Date("2026-12-17T23:59:59.999Z");
    const periodStart = new Date("2026-12-01T00:00:00.000Z");

    // --- saveMonthlyReview --------------------------------------------------
    const stored = await saveMonthlyReview({
      db: db as never,
      projectId: project.id,
      siteId: site.id,
      cutoff,
      periodStart,
      pack,
      run,
    });
    expect((stored as unknown as { interventions: unknown }).interventions).toMatchObject({
      created: 1,
      updated: 0,
      unchanged: 0,
      parked: 2,
      reviewOnly: 2,
      skipped: 0,
    });
    const projectCards = await db.opportunity.findMany({
      where: { projectId: project.id },
      orderBy: { createdAt: "asc" },
    });
    expect(projectCards).toHaveLength(3);
    const persisted = projectCards.filter((row) => row.detectedBy === "monthly-review");
    expect(persisted).toHaveLength(1);
    const card = persisted[0]!;
    expect(card).toMatchObject({
      status: "detected",
      type: "O1_winnable_rank",
      dimension: "seo",
      evidenceClass: "measured",
      title: "Rewrite the safety guide opening",
      summary: "The safety guide earned 4 clicks in the 28-day window.",
      scoreValue: null,
      detectedBy: "monthly-review",
    });
    const decision = decisionView(card.recommendationDecision);
    expect(decision).toEqual({
      action: "Rewrite the opening to answer the safety question with a dated source.",
      successMeasure: MEASURE,
      rationale: "The safety guide earned 4 clicks in the 28-day window.",
      pageUrl,
      newPage: false,
    });
    expect(card.dedupKey).toContain(`:${site.id}:`);
    expect(card.dedupKey).toContain("/guides/safety");
    expect(card.dedupKey).not.toContain("#");

    const rawAfter = await db.opportunity.findMany({
      where: { id: { in: [rawA.id, rawB.id] } },
      orderBy: { id: "asc" },
    });
    expect(rawAfter.map((row) => row.status)).toEqual(["parked", "parked"]);
    for (const raw of rawAfter) {
      expect(raw.parkReason).toContain("superseded_by_monthly_intervention");
      expect(raw.parkReason).toContain(card.id);
      expect(raw.parkReason).toContain(card.dedupKey);
      expect(raw.parkReason).toContain(String(stored.id));
      expect(raw.decidedBy).toBe("monthly-review");
      expect(raw.initiativeId).toBe(card.initiativeId);
    }
    expect(
      await db.opportunity.count({
        where: { projectId: project.id, title: { in: ["Raw duplicate-title signal", "Raw content-gap signal"] }, status: { not: "parked" } },
      }),
    ).toBe(0);
    // No cross-site / cross-project leakage in persistence.
    expect(await db.opportunity.count({ where: { projectId: otherProject.id } })).toBe(1);
    expect((await db.opportunity.findUniqueOrThrow({ where: { id: otherCard.id } })).status).toBe("detected");

    // --- Platform open list + readWorkBrief --------------------------------
    process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
    try {
      const listResponse = await listOpportunities(platformRequest(project.id, "?open=1&limit=25"), {
        params: Promise.resolve({ projectId: project.id }),
      });
      expect(listResponse.status).toBe(200);
      const listBody = (await listResponse.json()) as {
        total: number;
        counts: Record<string, unknown>;
        items: Array<Record<string, unknown>>;
      };
      expect(listBody.total).toBe(1);
      expect(listBody.items).toHaveLength(1);
      expect(listBody.items[0]).toMatchObject({
        id: card.id,
        title: "Rewrite the safety guide opening",
        status: "detected",
        type: "O1_winnable_rank",
        pageUrl,
        action: decision.action,
        successMeasure: decision.successMeasure,
        evidenceClass: "measured",
        score: null,
        decisionReady: true,
        rank: 1,
      });
      expect(listBody.counts).toEqual({
        total: 3,
        ready: 1,
        byStatus: { detected: 1, parked: 2 },
        byClass: { measured: 1, hypothesis: 1, technical: 1 },
        byType: { O1_winnable_rank: 1, O3_content_gap: 1, O7_technical_defect: 1 },
      });

      const brief = await readWorkBrief(db, project.id, site.id, card.id);
      expect(brief).toMatchObject({
        opportunityId: card.id,
        status: "detected",
        pageUrl,
        action: decision.action,
        successMeasure: decision.successMeasure,
        rationale: decision.rationale,
        targetPages: [pageUrl],
        queries: [],
        executions: [],
      });
      const briefResponse = await getWorkBrief(platformRequest(project.id, `/${card.id}/brief`), {
        params: Promise.resolve({ projectId: project.id, opportunityId: card.id }),
      });
      expect(briefResponse.status).toBe(200);
      expect(await briefResponse.json()).toMatchObject({
        opportunityId: card.id,
        pageUrl,
        action: decision.action,
        successMeasure: decision.successMeasure,
      });

      // Other project's open list sees only its own card, and its brief 404s.
      const otherList = await listOpportunities(platformRequest(otherProject.id, "?open=1&limit=25"), {
        params: Promise.resolve({ projectId: otherProject.id }),
      });
      expect(otherList.status).toBe(200);
      const otherListBody = (await otherList.json()) as { total: number; items: Array<{ id: string }> };
      expect(otherListBody.total).toBe(1);
      expect(otherListBody.items.map((row) => row.id)).toEqual([otherCard.id]);
      await expect(readWorkBrief(db, otherProject.id, otherSite.id, card.id)).rejects.toMatchObject({ status: 404 });
    } finally {
      if (originalToken === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
      else process.env.PLATFORM_INTERNAL_TOKEN = originalToken;
    }

    // A delivery reported against another project cannot touch this card.
    await expect(
      reportOpportunityWork(db, otherProject.id, {
        siteId: otherSite.id,
        opportunityId: card.id,
        executorId: "synthetic-executor",
        workKind: "content",
        note: "Cross-project delivery must be refused.",
        deployedUrl: pageUrl,
        idempotencyKey: "cross-project-delivery",
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      await db.opportunityExecution.count({ where: { id: "cross-project-delivery" } }),
    ).toBe(0);

    // --- Human decision: accept into the task gate --------------------------
    const accepted = await decideOpportunityAsExecutor(db, project.id, {
      siteId: site.id,
      opportunityId: card.id,
      decision: "accept",
      decidedBy: "synthetic-owner",
    });
    expect(accepted).toMatchObject({
      projectId: project.id,
      siteId: site.id,
      opportunityId: card.id,
      decision: "accept",
      status: "accepted",
      decidedBy: "synthetic-owner",
    });
    expect(accepted.taskId).toBeTruthy();
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: card.id } })).toMatchObject({
      status: "accepted",
      decidedBy: "synthetic-owner",
    });
    const task = await db.task.findUniqueOrThrow({ where: { id: accepted.taskId! } });
    expect(task).toMatchObject({
      opportunityId: card.id,
      assignedTo: "synthetic-owner",
      status: "todo",
    });
    expect(task.plan).toMatchObject({
      kind: "implementation",
      readiness: "actionable",
      change: implemented.change,
      success: { measure: implemented.measure },
      targets: [{ pageUrl, role: "update" }],
    });
    const baselines = await db.baseline.findMany({ where: { taskId: task.id } });
    expect(baselines).toHaveLength(1);
    expect(baselines[0]!.observedAt.toISOString()).toBe(BASELINE_OBSERVED_AT.toISOString());
    expect(baselines[0]!.metrics).toMatchObject({
      unobserved: false,
      reason: null,
      query: null,
      position: 18,
      impressions: 900,
      clicks: 4,
      scope: "page",
      url: pageUrl,
      competitorDomain: null,
      competitorPosition: null,
    });

    // --- Delivery and exact repeat ------------------------------------------
    const delivery = {
      siteId: site.id,
      opportunityId: card.id,
      executorId: "synthetic-executor",
      workKind: "content" as const,
      status: "delivered" as const,
      note: "Rewrote the safety guide opening and linked a dated source.",
      deployedUrl: pageUrl,
      idempotencyKey: "handoff-delivery-1",
    };
    const firstDelivery = await reportOpportunityWork(db, project.id, delivery);
    expect(firstDelivery).toMatchObject({
      projectId: project.id,
      siteId: site.id,
      opportunityId: card.id,
      status: "delivered",
      executionId: "handoff-delivery-1",
      recorded: {
        executorKind: "external_agent",
        executorId: "synthetic-executor",
        workKind: "content",
        deployedUrl: pageUrl,
        note: delivery.note,
      },
    });
    const repeatDelivery = await reportOpportunityWork(db, project.id, delivery);
    expect(repeatDelivery).toEqual(firstDelivery);

    expect(
      await db.opportunityExecution.count({ where: { opportunityId: card.id, projectId: project.id } }),
    ).toBe(1);
    const executions = await db.opportunityExecution.findMany({
      where: { opportunityId: card.id, projectId: project.id },
    });
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({
      id: "handoff-delivery-1",
      executorKind: "external_agent",
      executorId: "synthetic-executor",
      workKind: "content",
      resultingStatus: "delivered",
      siteId: site.id,
      projectId: project.id,
    });
    expect(await db.opportunity.findUniqueOrThrow({ where: { id: card.id } })).toMatchObject({
      status: "delivered",
      decidedBy: "synthetic-owner",
    });
    const deliveredTask = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(deliveredTask.status).toBe("delivered");

    // --- Seeded post-delivery page evidence ---------------------------------
    const deliveredAt = deliveredTask.updatedAt;
    const dueAt = new Date(deliveredAt.getTime() + (OUTCOME_MIN_DAYS + 1) * DAY_MS);
    // All post-delivery samples were observed after the 28-day floor and
    // before the day-29 sweep. The distractor URL and the other project carry
    // bigger, better numbers so a wrong filter changes the observation.
    const afterObservedAt = new Date(deliveredAt.getTime() + 29 * DAY_MS - 12 * 3_600_000);
    const distractorAfterAt = new Date(deliveredAt.getTime() + 29 * DAY_MS - 6 * 3_600_000);
    const otherAfterAt = new Date(deliveredAt.getTime() + 29 * DAY_MS - 3 * 3_600_000);
    await seedPageEvidence({
      projectId: project.id,
      siteId: site.id,
      url: pageUrl,
      observedAt: afterObservedAt,
      position: 7,
      impressions: 1_200,
      clicks: 25,
    });
    await seedPageEvidence({
      projectId: project.id,
      siteId: site.id,
      url: distractorUrl,
      observedAt: distractorAfterAt,
      position: 1,
      impressions: 40_000,
      clicks: 4_000,
    });
    await seedPageEvidence({
      projectId: otherProject.id,
      siteId: otherSite.id,
      url: pageUrl,
      observedAt: otherAfterAt,
      position: 1,
      impressions: 90_000,
      clicks: 9_000,
    });
    expect(
      await db.evidenceRecord.count({ where: { projectId: project.id, kind: "gsc_page" } }),
    ).toBe(4);
    expect(
      await db.evidenceRecord.count({ where: { projectId: otherProject.id, kind: "gsc_page" } }),
    ).toBe(2);

    // --- Outcome eligibility: day 10 stays waiting ---------------------------
    const day10 = new Date(deliveredAt.getTime() + 10 * DAY_MS);
    const owner = { projectId: project.id, siteId: site.id };
    const inside = await previewDeliveredOutcomes(db, { ...owner, now: day10 });
    expect(inside).toEqual({ delivered: 1, alreadyMeasured: 0, withinWindow: 1, due: [] });

    const judgeCalls: Array<Parameters<JudgeFn>[0]> = [];
    const deterministicJudge: JudgeFn = async (input) => {
      judgeCalls.push(input);
      return {
        verdict: "improved",
        confidence: "high",
        reasoning:
          "Page clicks rose from 4 to 25 and position moved from 18 to 7 on comparable traffic.",
        whatWouldSettleIt: null,
      };
    };
    const waitingSweep = await sweepDeliveredOutcomes(db, {
      ...owner,
      now: day10,
      judge: deterministicJudge,
    });
    expect(waitingSweep).toMatchObject({
      measured: 0,
      waiting: 1,
      unmeasurable: 0,
      unbaselined: 0,
      alreadyMeasured: 0,
      inconclusive: 0,
      unjudged: 0,
      followUps: 0,
    });
    expect(waitingSweep.tasks).toEqual([
      {
        taskId: task.id,
        verdict: "waiting",
        reason: expect.stringContaining("10 days since delivery"),
      },
    ]);
    expect(judgeCalls).toHaveLength(0);
    expect(await db.outcomeObservation.count({ where: { taskId: task.id } })).toBe(0);

    // --- Outcome eligibility: day 29 actually measures through the judge -----
    const sibling = await db.site.create({
      data: { projectId: project.id, domain: "sibling.example" },
    });
    const siblingOwner = { projectId: project.id, siteId: sibling.id };
    await seedPageEvidence({
      ...siblingOwner, url: pageUrl, observedAt: dueAt, position: 1, impressions: 80_000, clicks: 7_000,
    });
    expect(await previewDeliveredOutcomes(db, { ...siblingOwner, now: dueAt })).toMatchObject({ delivered: 0, due: [] });
    expect(await sweepDeliveredOutcomes(db, { ...siblingOwner, now: dueAt, judge: deterministicJudge }))
      .toMatchObject({ measured: 0, tasks: [] });
    const due = await previewDeliveredOutcomes(db, { ...owner, now: dueAt });
    expect(due).toEqual({
      delivered: 1,
      alreadyMeasured: 0,
      withinWindow: 0,
      due: [
        {
          taskId: task.id,
          title: "Rewrite the safety guide opening",
          daysSinceDelivery: OUTCOME_MIN_DAYS + 1,
        },
      ],
    });

    const sweep = await sweepDeliveredOutcomes(db, {
      ...owner,
      now: dueAt,
      judge: deterministicJudge,
    });
    expect(sweep).toMatchObject({
      measured: 1,
      waiting: 0,
      unmeasurable: 0,
      unbaselined: 0,
      alreadyMeasured: 0,
      inconclusive: 0,
      unjudged: 0,
      followUps: 0,
    });
    expect(sweep.tasks).toEqual([
      {
        taskId: task.id,
        verdict: "improved",
        reason: expect.stringContaining("11 places better over 29 days"),
      },
    ]);
    expect(judgeCalls).toHaveLength(1);
    expect(judgeCalls[0]!.evidence).toMatchObject({
      siteDomain: site.domain,
      title: "Rewrite the safety guide opening",
      action: implemented.change,
      successMeasure: MEASURE,
      query: null,
      url: pageUrl,
      measuredOn: "page",
      daysSinceDelivery: 29,
      positionDelta: 11,
      retrospectiveBaseline: false,
      baseline: {
        position: 18,
        impressions: 900,
        clicks: 4,
        observedAt: BASELINE_OBSERVED_AT,
      },
      after: {
        position: 7,
        impressions: 1_200,
        clicks: 25,
        observedAt: afterObservedAt,
      },
      competitor: { domain: null, positionBefore: null, positionAfter: null, delta: null },
    });

    const observations = await db.outcomeObservation.findMany({ where: { taskId: task.id } });
    expect(observations).toHaveLength(1);
    const observation = observations[0]!;
    expect(observation.verdict).toBe("improved");
    expect(observation.measuredBy).toMatch(/^judge:/);
    expect(observation.baselineObservedAt.toISOString()).toBe(BASELINE_OBSERVED_AT.toISOString());
    expect(observation.afterObservedAt.toISOString()).toBe(afterObservedAt.toISOString());
    expect(observation.baselineMetrics).toMatchObject({
      position: 18,
      impressions: 900,
      clicks: 4,
      query: null,
      url: pageUrl,
      scope: "page",
      observedAt: BASELINE_OBSERVED_AT.toISOString(),
      limitation: expect.stringContaining("not proof this work caused it"),
    });
    expect(observation.afterMetrics).toMatchObject({
      position: 7,
      impressions: 1_200,
      clicks: 25,
      positionDelta: 11,
      verdict: "improved",
      scope: "page",
      passedCompetitor: null,
      competitorPosition: null,
      competitorDelta: null,
      reason: expect.stringContaining("11 places better over 29 days"),
      limitation: expect.stringContaining("not proof this work caused it"),
      judgement: {
        verdict: "improved",
        confidence: "high",
        reasoning:
          "Page clicks rose from 4 to 25 and position moved from 18 to 7 on comparable traffic.",
        whatWouldSettleIt: null,
        unjudged: false,
        arithmeticVerdict: "improved",
      },
    });

    // --- Retry is idempotent ------------------------------------------------
    expect(await previewDeliveredOutcomes(db, { ...owner, now: dueAt })).toEqual({
      delivered: 1,
      alreadyMeasured: 1,
      withinWindow: 0,
      due: [],
    });
    const retry = await sweepDeliveredOutcomes(db, {
      ...owner,
      now: dueAt,
      judge: deterministicJudge,
    });
    expect(retry).toMatchObject({
      measured: 0,
      waiting: 0,
      unmeasurable: 0,
      unbaselined: 0,
      alreadyMeasured: 1,
      inconclusive: 0,
      unjudged: 0,
      followUps: 0,
    });
    expect(retry.tasks).toEqual([]);
    expect(judgeCalls).toHaveLength(1);
    const afterRetry = await db.outcomeObservation.findMany({ where: { taskId: task.id } });
    expect(afterRetry).toHaveLength(1);
    expect(afterRetry[0]!.id).toBe(observation.id);

    // The other project is unchanged throughout.
    expect(
      await db.opportunity.findUniqueOrThrow({ where: { id: otherCard.id } }),
    ).toMatchObject({ status: "detected" });
    expect(await db.opportunityExecution.count({ where: { projectId: otherProject.id } })).toBe(0);
    expect(
      await db.task.count({ where: { opportunity: { projectId: otherProject.id } } }),
    ).toBe(0);
  }, 120_000);

  it("keeps a page with no seeded Search Console evidence unbaselined and unmeasured", async () => {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
    const workspace = await db.workspace.create({
      data: {
        externalOrganizationId: `handoff-nodata:${suffix}`,
        name: `synthetic nodata ${suffix}`,
      },
    });
    const project = await db.project.create({
      data: {
        workspaceId: workspace.id,
        externalProjectId: `handoff-nodata:${suffix}`,
        name: `synthetic nodata project ${suffix}`,
      },
    });
    const site = await db.site.create({
      data: { projectId: project.id, domain: `nodata-${suffix}.example` },
    });
    const pagePath = "/guides/no-samples";
    const pageUrl = `https://${site.domain}${pagePath}`;
    const measure = `Clicks to ${pagePath} over the 28 days after delivery.`;
    const implemented = intervention({
      target_page: pagePath,
      title: "Rewrite the no-samples guide opening",
      measure,
      rationale: {
        statement: "The no-samples guide earned 0 clicks in the 28-day window.",
        cite: `movers.losers[url=${pageUrl}].current_clicks`,
        value: 0,
      },
      baseline: {
        cite: `movers.losers[url=${pageUrl}].current_clicks`,
        value: 0,
        window: BASELINE_WINDOW,
      },
    });
    const run = reviewRun(site.domain, [implemented], [pagePath]);
    const pack = {
      site: { id: site.id, domain: site.domain },
      period: { start: "2026-12-01" },
      totals: { clicks: 0, impressions: 0 },
    };
    await saveMonthlyReview({
      db: db as never,
      projectId: project.id,
      siteId: site.id,
      cutoff: new Date("2026-12-17T23:59:59.999Z"),
      periodStart: new Date("2026-12-01T00:00:00.000Z"),
      pack,
      run,
    });
    const card = await db.opportunity.findFirstOrThrow({
      where: { projectId: project.id, detectedBy: "monthly-review" },
    });
    const accepted = await decideOpportunityAsExecutor(db, project.id, {
      siteId: site.id,
      opportunityId: card.id,
      decision: "accept",
      decidedBy: "synthetic-owner",
    });
    const task = await db.task.findUniqueOrThrow({ where: { id: accepted.taskId! } });
    const baselines = await db.baseline.findMany({ where: { taskId: task.id } });
    expect(baselines).toHaveLength(1);
    expect(baselines[0]!.metrics).toMatchObject({
      unobserved: true,
      reason: "No Search Console page sample names this page, so there is nothing to measure against.",
      query: null,
      position: null,
      impressions: null,
      clicks: null,
      scope: null,
      url: pageUrl,
    });

    const delivery = await reportOpportunityWork(db, project.id, {
      siteId: site.id,
      opportunityId: card.id,
      executorId: "synthetic-executor",
      workKind: "content",
      status: "delivered",
      note: "Rewrote the no-samples guide opening.",
      deployedUrl: pageUrl,
      idempotencyKey: "nodata-delivery-1",
    });
    expect(delivery.status).toBe("delivered");
    const deliveredTask = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    let judgeCalls = 0;
    const sweep = await sweepDeliveredOutcomes(db, {
      projectId: project.id,
      siteId: site.id,
      now: new Date(deliveredTask.updatedAt.getTime() + (OUTCOME_MIN_DAYS + 1) * DAY_MS),
      judge: async () => {
        judgeCalls += 1;
        throw new Error("paid judge must not be called for unbaselined work");
      },
    });
    expect(sweep).toMatchObject({
      measured: 0,
      waiting: 0,
      unmeasurable: 0,
      unbaselined: 1,
      alreadyMeasured: 0,
      inconclusive: 0,
      unjudged: 0,
      followUps: 0,
    });
    expect(sweep.tasks).toEqual([
      {
        taskId: task.id,
        verdict: "unbaselined",
        reason: expect.stringContaining("No Search Console page sample names this page"),
      },
    ]);
    expect(judgeCalls).toBe(0);
    expect(await db.outcomeObservation.count({ where: { taskId: task.id } })).toBe(0);
  }, 120_000);
});
