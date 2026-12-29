/**
 * How a monthly review reaches the platform and the boards.
 *
 * The review is stored as initiatives plus card placements, and its cards are
 * already page-level actions (page, action, success measure) — exactly what the
 * platform's site editor implements one page at a time. So the board lists the
 * cards, not the initiatives; the review supplies the order and the context:
 * initiative order first, then the card's existing evidence/score order, with
 * unattached cards after. Each card row carries its initiative's key, title and
 * "why first" text so the consumer can show which piece of work it belongs to.
 *
 * The initiative id is still a valid work-brief id: report-work on it updates
 * its attached cards. That is kept working, but nothing new depends on it.
 */
import type { PrismaClient } from "@prisma/client";

import { projectEditorialRules } from "@/lib/agent-tasks/initiative-brief";
import { brandscriptStoryFromSplit, buildStorySlice } from "@/lib/brandscript/story";
import { loadJobMap, type JobMap } from "@/lib/research/job-map";
import { readBusinessKnowledgeSplit } from "@/lib/site/context";
import {
  emptyReviewCardOrder,
  type ReviewCardContext,
  type ReviewCardOrder,
} from "@/lib/opportunities/card-order";
import { listExecutionsForOpportunities } from "@/lib/opportunities/external-execution";
import { monthlyCardPosition, monthlyInterventionOrder } from "@/lib/reports/monthly-intervention-store";
import { readPageQueries, type PageQuery, type WorkBrief } from "@/lib/opportunities/board";

export type InitiativeProjectionDb = Pick<
  PrismaClient,
  "monthlyInitiative" | "opportunity" | "businessKnowledgeDocument"
> &
  Partial<Pick<PrismaClient, "site" | "keyword" | "siteProfile" | "opportunityExecution">>;

export type AttachedCardRef = {
  id: string;
  title: string;
  status: string;
  type: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
    : [];
}

/** A path the review names on our own site, resolved against the site's domain. */
export function absoluteInitiativePage(page: string, domain: string): string | null {
  const value = page.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  const host = domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!host) return null;
  return `https://${host}${value.startsWith("/") ? value : `/${value}`}`;
}

function firstPageUrl(pages: string[], domain: string): string | null {
  for (const page of pages) {
    const url = absoluteInitiativePage(page, domain);
    if (url) return url;
  }
  return null;
}

function attachedCards(rows: unknown): AttachedCardRef[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.title !== "string") return [];
    return [
      {
        id: entry.id,
        title: entry.title,
        status: typeof entry.status === "string" ? entry.status : "unknown",
        type: typeof entry.type === "string" ? entry.type : null,
      },
    ];
  });
}

/** The order the review wrote its initiatives in, keyed by the stable `key`. */
function reviewInitiativeOrder(document: unknown): Map<string, number> {
  const order = new Map<string, number>();
  const initiatives = isRecord(document) && Array.isArray(document.initiatives) ? document.initiatives : [];
  initiatives.forEach((entry, index) => {
    if (isRecord(entry) && typeof entry.key === "string") order.set(entry.key, index);
  });
  return order;
}

/** Card ids the review marked with one of the given placements. */
function reviewCardIds(document: unknown, placements: string[]): Set<string> {
  const entries = isRecord(document) && Array.isArray(document.card_placements) ? document.card_placements : [];
  return new Set(
    entries.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.card_id !== "string") return [];
      return typeof entry.placement === "string" && placements.includes(entry.placement) ? [entry.card_id] : [];
    }),
  );
}

/**
 * The latest valid review's card order and initiative context.
 *
 * A card attached to a pending or accepted initiative of the latest review is
 * ordered by its initiative's place in the review, and carries that
 * initiative's key, title and priority. Cards attached to a parked or rejected
 * initiative, and cards the review closed, stay out (as before). Without a
 * valid review this is empty and the board keeps its own order.
 */
export async function readReviewCardOrder(
  db: InitiativeProjectionDb,
  input: { projectId: string; siteId: string },
): Promise<ReviewCardOrder> {
  const reader = (db as { monthlyInitiative?: { findMany?: unknown } }).monthlyInitiative;
  if (!input.siteId || !reader?.findMany) return emptyReviewCardOrder();

  const initiatives = await db.monthlyInitiative.findMany({
    where: {
      review: {
        projectId: input.projectId,
        siteId: input.siteId,
        status: "valid",
      },
    },
    select: {
      id: true,
      key: true,
      decision: true,
      title: true,
      priority: true,
      createdAt: true,
      review: { select: { id: true, cutoff: true, review: true } },
      opportunities: {
        where: { projectId: input.projectId, siteId: input.siteId },
        select: { id: true, type: true, recommendationDecision: true },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  if (initiatives.length === 0) return emptyReviewCardOrder();

  // The latest valid review is the one with the newest cutoff. Older reviews
  // still have rows, and projecting them would show a plan the review withdrew.
  const latestCutoff = Math.max(...initiatives.map((initiative) => initiative.review.cutoff.getTime()));
  const allLatest = initiatives.filter((initiative) => initiative.review.cutoff.getTime() === latestCutoff);
  const document = allLatest[0]?.review.review;
  const order = reviewInitiativeOrder(document);
  const closed = reviewCardIds(document, ["closed"]);
  const interventionOrder = monthlyInterventionOrder(document);

  const ordered = allLatest
    .map((initiative, index) => ({
      initiative,
      position: order.get(initiative.key) ?? Number.MAX_SAFE_INTEGER - 1e6 + index,
    }))
    .sort(
      (left, right) =>
        left.position - right.position ||
        left.initiative.createdAt.getTime() - right.initiative.createdAt.getTime() ||
        left.initiative.id.localeCompare(right.initiative.id),
    );

  const cards = new Map<string, ReviewCardContext>();
  const excludeIds = new Set<string>(closed);
  for (const { initiative, position } of ordered) {
    if (initiative.decision === "parked" || initiative.decision === "rejected") {
      for (const card of initiative.opportunities) excludeIds.add(card.id);
      continue;
    }
    if (initiative.decision !== "pending" && initiative.decision !== "accepted") continue;
    for (const card of initiative.opportunities) {
      if (closed.has(card.id)) continue;
      cards.set(card.id, {
        initiativeId: initiative.id,
        initiativeKey: initiative.key,
        initiativeTitle: initiative.title,
        initiativePriority: initiative.priority,
        initiativePosition: position,
        interventionPosition: monthlyCardPosition(interventionOrder, card, initiative.key),
      });
    }
  }

  return { reviewId: allLatest[0]?.review.id ?? null, cards, excludeIds: [...excludeIds] };
}

/**
 * One monthly initiative as the brief the platform renders for its decision.
 * A pending proposal is readable too (status `detected`), so its fields render
 * before the owner accepts it; acceptance changes only the stored decision.
 */
export async function readInitiativeWorkBrief(
  db: InitiativeProjectionDb,
  projectId: string,
  siteId: string,
  initiativeId: string,
): Promise<WorkBrief | null> {
  const reader = (db as { monthlyInitiative?: { findFirst?: unknown } }).monthlyInitiative;
  if (!siteId || !reader?.findFirst) return null;
  const initiative = await db.monthlyInitiative.findFirst({
    where: {
      id: initiativeId,
      decision: { in: ["pending", "accepted"] },
      review: { projectId, siteId, status: "valid" },
    },
    select: {
      id: true,
      decision: true,
      title: true,
      outcome: true,
      pages: true,
      priority: true,
      doneWhen: true,
      successMeasure: true,
      reviewDate: true,
      size: true,
      createdAt: true,
      review: { select: { siteId: true } },
      opportunities: {
        where: { projectId, siteId },
        select: { id: true, title: true, status: true, type: true },
        orderBy: { id: "asc" },
      },
    },
  });
  if (!initiative || initiative.review.siteId !== siteId) return null;

  const site = db.site?.findFirst
    ? await db.site.findFirst({
        where: { projectId, id: siteId, retiredAt: null },
        select: { id: true, domain: true },
      })
    : null;
  if (!site) return null;
  const domain = site.domain;
  const pages = strings(initiative.pages);
  const pageUrl = firstPageUrl(pages, domain);
  const measured =
    site && pageUrl && db.keyword?.findMany
      ? await readPageQueries(db as never, site.id, pageUrl)
      : { queries: [] as PageQuery[], windowDays: 28, totalQueries: 0 };
  const editorialRules = await projectEditorialRules(db, projectId);
  const knowledgeSplit = await readBusinessKnowledgeSplit(db as never, projectId);
  const story = brandscriptStoryFromSplit(knowledgeSplit);
  let jobMap: JobMap | null = null;
  if (site && db.siteProfile?.findUnique) {
    try {
      jobMap = await loadJobMap(db as never, site.id);
    } catch {
      // The story map is optional context for the brief.
    }
  }
  const brandscript =
    story.status === "none"
      ? null
      : buildStorySlice({
          story,
          trustedFields: knowledgeSplit?.trustedFields ?? {},
          jobMap,
          pageUrl,
        });
  const cards = attachedCards(initiative.opportunities);
  const executions =
    db.opportunityExecution?.findMany
      ? await listExecutionsForOpportunities(
          { opportunityExecution: db.opportunityExecution },
          projectId,
          siteId,
          initiative.opportunities.map((card) => card.id),
        )
      : [];
  const targetPages = pages
    .map((page) => absoluteInitiativePage(page, domain))
    .filter((url): url is string => Boolean(url));

  return {
    schemaVersion: "1.0",
    opportunityId: initiative.id,
    title: initiative.title,
    summary: initiative.outcome,
    status: initiative.decision === "pending" ? "detected" : "accepted",
    pageUrl,
    newPage: false,
    queries: [],
    // A grouped initiative is an outcome spanning pages, never an executable
    // single-page action. Structured reviews execute their materialised page
    // cards and legacy groups stay history; both keep the outcome as context.
    action: null,
    successMeasure: null,
    decisionReady: false,
    rationale: initiative.priority || null,
    targetPages,
    pageQueries: measured.queries,
    pageQueryCount: measured.totalQueries,
    pageQueryWindowDays: measured.windowDays,
    executions,
    initiativeId: initiative.id,
    outcome: initiative.outcome,
    pages,
    doneWhen: initiative.doneWhen,
    reviewDate: initiative.reviewDate.toISOString(),
    editorialRules,
    attachedCards: cards,
    size: initiative.size,
    priority: initiative.priority,
    brandscript,
  };
}
