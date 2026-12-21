/**
 * How an accepted monthly initiative reaches the platform.
 *
 * The platform reads one board (`/api/internal/platform/.../opportunities`) and
 * one brief per row. An initiative is one accepted outcome across several
 * pages, so it is projected as one board row carrying the outcome, pages,
 * done-when, success measure, review date and editorial rules, with its
 * attached cards referenced on the row instead of appearing as N separate
 * cards. The row's id is the initiative id; its brief is read from the same
 * table.
 *
 * This is a projection, not a second proposal: accepting changes only
 * `MonthlyInitiative.decision`, and the platform sees the decision on its next
 * read. Nothing here guesses a score or a page the review did not name.
 */
import type { PrismaClient } from "@prisma/client";

import { projectEditorialRules } from "@/lib/agent-tasks/initiative-brief";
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
  Partial<Pick<PrismaClient, "site" | "keyword">>;

export type AttachedCardRef = {
  id: string;
  title: string;
  status: string;
  type: string | null;
};

export type InitiativeProjection = {
  /** One board row per accepted monthly initiative. */
  rows: BoardRow[];
  /** Cards attached to those initiatives: excluded from the row list. */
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

/** Read the accepted initiatives of one site's latest valid reviews as board rows. */
export async function readPlatformInitiativeProjection(
  db: InitiativeProjectionDb,
  input: { projectId: string; siteId: string; domain: string },
): Promise<InitiativeProjection> {
  const reader = (db as { monthlyInitiative?: { findMany?: unknown } }).monthlyInitiative;
  if (!reader?.findMany) return { rows: [], excludeIds: [] };

  const initiatives = await db.monthlyInitiative.findMany({
    where: {
      decision: "accepted",
      review: { projectId: input.projectId, siteId: input.siteId, status: "valid" },
    },
    select: {
      id: true,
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
      review: { select: { cutoff: true } },
      opportunities: {
        select: { id: true, title: true, status: true, type: true },
        orderBy: { id: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  if (initiatives.length === 0) return { rows: [], excludeIds: [] };

  const editorialRules = await projectEditorialRules(db, input.projectId);
  const rows: BoardRow[] = [];
  const excludeIds: string[] = [];
  for (const initiative of initiatives) {
    const pages = strings(initiative.pages);
    const pageUrl = firstPageUrl(pages, input.domain);
    const cards = attachedCards(initiative.opportunities);
    excludeIds.push(...cards.map((card) => card.id));
    const firstDetectedAt = (initiative.review?.cutoff ?? initiative.createdAt).toISOString();
    const updatedAt = (initiative.decidedAt ?? initiative.createdAt).toISOString();
    const ready = decisionReady({
      status: "accepted",
      pageUrl,
      newPage: false,
      action: initiative.outcome,
      successMeasure: initiative.successMeasure,
    });
    rows.push({
      id: initiative.id,
      title: initiative.title,
      summary: initiative.outcome,
      status: "accepted",
      type: "monthly_initiative",
      evidenceClass: "measured",
      score: null,
      pageUrl,
      newPage: false,
      queries: [],
      action: initiative.outcome,
      successMeasure: initiative.successMeasure,
      decisionReady: ready,
      evidence: null,
      executions: [],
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

/** One accepted initiative as the brief the platform renders for its decision. */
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
      decision: "accepted",
      review: { projectId, status: "valid" },
    },
    select: {
      id: true,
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
  const targetPages = pages
    .map((page) => absoluteInitiativePage(page, domain))
    .filter((url): url is string => Boolean(url));

  return {
    schemaVersion: "1.0",
    opportunityId: initiative.id,
    title: initiative.title,
    summary: initiative.outcome,
    status: "accepted",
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
    executions: [],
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
