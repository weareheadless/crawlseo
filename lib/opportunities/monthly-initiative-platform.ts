/**
 * How a monthly initiative reaches the platform.
 *
 * The platform reads one board (`/api/internal/platform/.../opportunities`) and
 * one brief per row. An initiative is one outcome across several pages, so it is
 * projected as one board row carrying the outcome, pages, done-when, success
 * measure, review date and editorial rules, with its attached cards referenced
 * on the row instead of appearing as N separate cards. The row's id is the
 * initiative id; its brief is read from the same table.
 *
 * Every initiative of the latest valid review is projected: a pending proposal
 * is a row awaiting the owner's decision (status `detected`, decision-ready),
 * an accepted initiative is the accepted outcome. Rejected and parked
 * initiatives are dropped; their attached cards and cards closed by the review
 * never appear as standalone cards. The platform's editor implements the work
 * and reports it back through the existing report-work intake; this projection
 * does not decide acceptance.
 *
 * An initiative row's `score` is the highest score among its attached cards (or
 * null), so the platform's existing evidence-then-score order applies honestly.
 * Nothing here guesses a score or a page the review did not name.
 */
import type { PrismaClient } from "@prisma/client";

import { projectEditorialRules } from "@/lib/agent-tasks/initiative-brief";
import { listExecutionsForOpportunities } from "@/lib/opportunities/external-execution";
import { decisionReady } from "@/lib/platform/decision-ready";
import {
  readPageQueries,
  type BoardRow,
  type PageQuery,
  type WorkBrief,
} from "@/lib/opportunities/board";

export type InitiativeProjectionDb = Pick<
  PrismaClient,
  "monthlyInitiative" | "opportunity" | "businessKnowledgeDocument"
> &
  Partial<Pick<PrismaClient, "site" | "keyword" | "opportunityExecution">>;

export type AttachedCardRef = {
  id: string;
  title: string;
  status: string;
  type: string | null;
};

export type InitiativeProjection = {
  /** One board row per pending or accepted monthly initiative. */
  rows: BoardRow[];
  /** Cards attached to latest-review initiatives or closed by the review: excluded from standalone rows. */
  excludeIds: string[];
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

/** The highest card score behind an initiative, or null when no card has one. */
function highestCardScore(rows: unknown): number | null {
  if (!Array.isArray(rows)) return null;
  return rows.reduce<number | null>((highest, entry) => {
    if (!isRecord(entry) || typeof entry.scoreValue !== "number" || !Number.isFinite(entry.scoreValue)) {
      return highest;
    }
    return highest == null ? entry.scoreValue : Math.max(highest, entry.scoreValue);
  }, null);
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

/** Read the pending and accepted initiatives of one site's latest valid review as board rows. */
export async function readPlatformInitiativeProjection(
  db: InitiativeProjectionDb,
  input: { projectId: string; siteId: string; domain: string },
): Promise<InitiativeProjection> {
  const reader = (db as { monthlyInitiative?: { findMany?: unknown } }).monthlyInitiative;
  if (!reader?.findMany) return { rows: [], excludeIds: [] };

  const initiatives = await db.monthlyInitiative.findMany({
    where: {
      review: { projectId: input.projectId, siteId: input.siteId, status: "valid" },
    },
    select: {
      id: true,
      key: true,
      decision: true,
      title: true,
      outcome: true,
      pages: true,
      priority: true,
      doneWhen: true,
      successMeasure: true,
      reviewDate: true,
      size: true,
      decidedAt: true,
      createdAt: true,
      review: { select: { cutoff: true, review: true } },
      opportunities: {
        select: { id: true, title: true, status: true, type: true, scoreValue: true },
        orderBy: { id: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  if (initiatives.length === 0) return { rows: [], excludeIds: [] };

  // The latest valid review is the one with the newest cutoff. Older reviews
  // still have rows, and projecting them would show a plan the review withdrew.
  const latestCutoff = Math.max(...initiatives.map((initiative) => initiative.review.cutoff.getTime()));
  const latestReview = initiatives.find((initiative) => initiative.review.cutoff.getTime() === latestCutoff);
  const document = latestReview?.review.review;
  const closed = reviewCardIds(document, ["closed"]);
  const hidden = reviewCardIds(document, ["closed", "attached"]);
  const allLatest = initiatives.filter((initiative) => initiative.review.cutoff.getTime() === latestCutoff);
  // A card attached to any latest-review initiative (including one the owner
  // has since parked or rejected) never leaks as a standalone card.
  const excludeIds = [
    ...new Set([
      ...hidden,
      ...allLatest.flatMap((initiative) => initiative.opportunities.map((card) => card.id)),
    ]),
  ];
  const latest = allLatest.filter(
    (initiative) => initiative.decision === "pending" || initiative.decision === "accepted",
  );
  if (latest.length === 0) return { rows: [], excludeIds };

  const order = reviewInitiativeOrder(document);
  const ordered = latest
    .map((initiative, index) => ({
      initiative,
      position: order.get(initiative.key) ?? Number.MAX_SAFE_INTEGER - 1e6 + index,
    }))
    .sort(
      (left, right) =>
        left.position - right.position ||
        left.initiative.createdAt.getTime() - right.initiative.createdAt.getTime() ||
        left.initiative.id.localeCompare(right.initiative.id),
    )
    .map((entry) => entry.initiative);

  const editorialRules = await projectEditorialRules(db, input.projectId);
  const rows: BoardRow[] = [];
  for (const initiative of ordered) {
    const pages = strings(initiative.pages);
    const pageUrl = firstPageUrl(pages, input.domain);
    const cards = attachedCards(initiative.opportunities).filter((card) => !closed.has(card.id));
    const pending = initiative.decision === "pending";
    const status = pending ? "detected" : "accepted";
    const firstDetectedAt = initiative.review.cutoff.toISOString();
    const updatedAt = (pending ? initiative.createdAt : initiative.decidedAt ?? initiative.createdAt).toISOString();
    const ready = decisionReady({
      status,
      pageUrl,
      newPage: false,
      action: initiative.outcome,
      successMeasure: initiative.successMeasure,
    });
    const executions =
      db.opportunityExecution?.findMany
        ? await listExecutionsForOpportunities(
            { opportunityExecution: db.opportunityExecution },
            input.projectId,
            initiative.opportunities.map((card) => card.id),
          )
        : [];
    rows.push({
      id: initiative.id,
      title: initiative.title,
      summary: initiative.outcome,
      status,
      type: "monthly_initiative",
      evidenceClass: "measured",
      // An initiative's score is the highest score among its attached cards
      // (null when none has one), so the platform's existing order applies
      // without a score this projection invented.
      score: highestCardScore(initiative.opportunities),
      pageUrl,
      newPage: false,
      queries: [],
      action: initiative.outcome,
      successMeasure: initiative.successMeasure,
      decisionReady: ready,
      evidence: null,
      executions,
      firstDetectedAt,
      updatedAt,
      initiativeId: initiative.id,
      outcome: initiative.outcome,
      pages,
      doneWhen: initiative.doneWhen,
      reviewDate: initiative.reviewDate.toISOString(),
      editorialRules,
      attachedCards: cards,
      size: initiative.size,
      priority: initiative.priority,
    });
  }
  return { rows, excludeIds };
}

/**
 * One monthly initiative as the brief the platform renders for its decision.
 * A pending proposal is readable too (status `detected`), so its fields render
 * before the owner accepts it; acceptance changes only the stored decision.
 */
export async function readInitiativeWorkBrief(
  db: InitiativeProjectionDb,
  projectId: string,
  initiativeId: string,
): Promise<WorkBrief | null> {
  const reader = (db as { monthlyInitiative?: { findFirst?: unknown } }).monthlyInitiative;
  if (!reader?.findFirst) return null;
  const initiative = await db.monthlyInitiative.findFirst({
    where: {
      id: initiativeId,
      decision: { in: ["pending", "accepted"] },
      review: { projectId, status: "valid" },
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
        select: { id: true, title: true, status: true, type: true },
        orderBy: { id: "asc" },
      },
    },
  });
  if (!initiative) return null;

  const site = db.site?.findFirst
    ? await db.site.findFirst({
        where: { projectId, id: initiative.review.siteId },
        select: { id: true, domain: true },
      })
    : null;
  const domain = site?.domain ?? "";
  const pages = strings(initiative.pages);
  const pageUrl = firstPageUrl(pages, domain);
  const measured =
    site && pageUrl && db.keyword?.findMany
      ? await readPageQueries(db as never, site.id, pageUrl)
      : { queries: [] as PageQuery[], windowDays: 28, totalQueries: 0 };
  const editorialRules = await projectEditorialRules(db, projectId);
  const cards = attachedCards(initiative.opportunities);
  const executions =
    db.opportunityExecution?.findMany
      ? await listExecutionsForOpportunities(
          { opportunityExecution: db.opportunityExecution },
          projectId,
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
    action: initiative.outcome,
    successMeasure: initiative.successMeasure,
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
  };
}
