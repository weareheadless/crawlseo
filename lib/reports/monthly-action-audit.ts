/**
 * Read-only audit of one stored monthly review against the actual page actions.
 *
 * The review names initiatives and the pages each initiative changes. The
 * actual work is the open Opportunity cards attached to those initiatives.
 * This module compares the two and reports facts only:
 *
 *   - which cards target each initiative page (matched through the canonical
 *     target helpers, then the one legacy identity contract that still names a
 *     page unambiguously);
 *   - the unique queries those cards cite;
 *   - cards missing an action or a success measure;
 *   - pages with several cards targeting the same page;
 *   - cards whose stored critique said revise or drop;
 *   - initiative pages with no actionable card;
 *   - open cards that are not assigned to an initiative/page.
 *
 * Nothing here guesses meaning from a title, a summary or a query: a page
 * match is the canonical target's pathname, normalized for case, trailing
 * slash, query string and fragment. A card with no provable target is
 * reported as such, not matched by resemblance.
 */
import { opportunityAnchor } from "@/lib/connectors/opportunity-anchor";
import { decisionView } from "@/lib/opportunities/decision-view";
import { pageHostScope, pageIdentity } from "@/lib/opportunities/page-identity";

export const OPEN_CARD_STATUSES = ["detected", "accepted", "in_progress"] as const;
const OPEN_STATUS_SET = new Set<string>(OPEN_CARD_STATUSES);

type UnknownRecord = Record<string, unknown>;

export type AuditCardInput = {
  id: string;
  title: string;
  type: string;
  status: string;
  dedupKey: string;
  initiativeId: string | null;
  recommendationDecision: unknown;
  scoreInputs: unknown;
};

export type AuditInitiativeInput = {
  id: string;
  key: string;
  title?: string;
  decision?: string;
  pages: unknown;
};

export type AuditPlacement = {
  card_id: string;
  placement: "attached" | "kept" | "closed" | string;
  initiative_key?: string | null;
  reason?: string | null;
};

export type MonthlyActionAuditInput = {
  site?: { id: string; domain: string } | null;
  review: {
    id: string;
    cutoff: Date | string | null;
    status: string;
    review: unknown;
  };
  initiatives: AuditInitiativeInput[];
  /** Any opportunities may be passed; only open statuses are audited. */
  cards: AuditCardInput[];
  /**
   * Exact queries already resolved from a card's cited evidence records. The
   * script reads them from `EvidenceRecord.dimensions.query`; tests can pass
   * them directly. They are included with the card's own stored queries.
   */
  evidenceQueriesByCard?: Map<string, string[]> | Record<string, string[]>;
};

export type AuditTargetSource = "canonical-helper" | "dedup-identity" | null;

export type AuditCardSignal = {
  cardId: string;
  title: string;
  type: string;
  status: string;
  initiativeKey: string | null;
  placement: string | null;
  placementInitiativeKey: string | null;
  targetUrl: string | null;
  targetPath: string | null;
  targetSource: AuditTargetSource;
  newPage: boolean | null;
  queries: string[];
  hasAction: boolean;
  hasSuccessMeasure: boolean;
  actionReady: boolean;
  critique: { verdict: "keep" | "revise" | "drop"; reason: string } | null;
};

export type AuditPageReport = {
  page: string;
  pageKey: string | null;
  matchingSignals: {
    cards: number;
    attachedToInitiative: number;
    attachedElsewhere: number;
    placedToInitiative: number;
    cardTypes: Record<string, number>;
    targetSources: Record<string, number>;
    uniqueQueries: number;
    actionReady: number;
    critiqueConflicts: number;
    duplicateTarget: boolean;
  };
  uniqueQueries: string[];
  cards: AuditCardSignal[];
  actionGaps: Array<{ cardId: string; title: string; type: string }>;
  measureGaps: Array<{ cardId: string; title: string; type: string }>;
  duplicateTargets: Array<{ cardId: string; title: string; type: string }>;
  critiqueConflicts: Array<{ cardId: string; title: string; verdict: "revise" | "drop"; reason: string }>;
  noMatchingSignals: boolean;
  /** True when no card targeting this page carries an action. */
  missingActions: boolean;
};

export type AuditInitiativeReport = {
  id: string;
  key: string;
  title: string;
  decision: string | null;
  pages: AuditPageReport[];
  cardsOutsideListedPages: Array<{
    cardId: string;
    title: string;
    type: string;
    targetPath: string | null;
    targetSource: AuditTargetSource;
  }>;
};

export type AuditUnassignedCard = {
  cardId: string;
  title: string;
  type: string;
  status: string;
  initiativeKey: string | null;
  placement: string | null;
  targetPath: string | null;
  targetSource: AuditTargetSource;
  reasons: string[];
};

export type AuditDuplicateTargetGroup = {
  targetPath: string;
  cards: number;
  cardIds: string[];
  actionableCards: number;
  cardTypes: Record<string, number>;
  initiativeKeys: string[];
};

export type MonthlyActionAudit = {
  schemaVersion: "monthly-action-audit/1";
  readOnly: true;
  site: { id: string; domain: string } | null;
  review: {
    id: string;
    cutoff: string | null;
    status: string;
    placementCount: number;
  };
  summary: {
    openCards: number;
    initiatives: number;
    pages: number;
    pagesWithMatchingSignals: number;
    pagesMissingActions: number;
    pagesWithoutMatchingSignals: number;
    actionGapCards: number;
    measureGapCards: number;
    actionReadyCards: number;
    uniqueQueries: number;
    duplicateTargetGroups: number;
    duplicateTargetCards: number;
    critiqueConflicts: number;
    unassignedCards: number;
    identityFallbackCards: number;
  };
  initiatives: AuditInitiativeReport[];
  duplicateTargets: AuditDuplicateTargetGroup[];
  critiqueConflicts: Array<{
    cardId: string;
    title: string;
    type: string;
    verdict: "revise" | "drop";
    reason: string;
    targetPath: string | null;
  }>;
  unassignedCards: {
    total: number;
    byReason: Record<string, number>;
    cards: AuditUnassignedCard[];
  };
};

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

/** Normalize a query for uniqueness only: case and whitespace are facts. */
export function normalizeAuditQuery(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Normalize a page target for comparison: preserve path case, fold a fragment and a
 * trailing path slash, plus the shared percent-encoding/NFC equivalence. Locale
 * paths (`/es/...`) and meaningful query parameters (`?lang=es`) are preserved;
 * they identify a different page, so they must never match the bare path.
 */
export function normalizeAuditPage(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return pageIdentity(trimmed) || null;
}

/**
 * Match a target against the site's own scope: a URL on a different host is not
 * one of our pages, while a stored path is implicitly on-site.
 */
function sitePageKey(value: string | null | undefined, siteDomain: string | null | undefined): string | null {
  const key = normalizeAuditPage(value);
  if (!key) return null;
  const host = typeof value === "string" ? pageHostScope(value) : null;
  if (!host || !siteDomain?.trim()) return key;
  const domain = siteDomain.trim();
  const siteHost = pageHostScope(/^https?:\/\//i.test(domain) ? domain : `https://${domain}`);
  if (siteHost && host !== siteHost) return null;
  return key;
}

/**
 * The legacy `O1`/`O2` identity is `<type>:<query>:<url>`. That is a composed
 * identity, not prose: the URL after `:http` is the page the detector measured.
 * This is only a fallback when the canonical helpers cannot prove a target.
 */
export function legacyIdentity(card: Pick<AuditCardInput, "type" | "dedupKey">): {
  query: string | null;
  url: string | null;
} {
  const key = card.dedupKey;
  if (typeof key !== "string" || key.length === 0) return { query: null, url: null };
  if (
    (card.type === "O1_winnable_rank" || card.type === "O2_striking_distance") &&
    (key.startsWith("O1:") || key.startsWith("O2:"))
  ) {
    const prefixEnd = key.indexOf(":");
    if (prefixEnd < 0) return { query: null, url: null };
    const rest = key.slice(prefixEnd + 1);
    const urlStart = rest.indexOf(":http");
    if (urlStart < 0) {
      const query = rest.trim();
      return { query: query || null, url: null };
    }
    const query = rest.slice(0, urlStart).trim();
    const url = rest.slice(urlStart + 1).trim();
    return { query: query || null, url: /^https?:\/\//i.test(url) ? url : null };
  }
  if (card.type === "O10_cannibalization" && key.startsWith("O10:")) {
    const query = key.slice(4).trim();
    return { query: query || null, url: null };
  }
  // O13 topic labels are not exact queries and phase3 keys are opaque hashes;
  // neither is treated as a query or target.
  return { query: null, url: null };
}

function readCritique(recommendationDecision: unknown): { verdict: "keep" | "revise" | "drop"; reason: string } | null {
  if (!isRecord(recommendationDecision)) return null;
  const critique = recommendationDecision.critique;
  if (!isRecord(critique)) return null;
  const verdict = critique.verdict;
  if (verdict !== "keep" && verdict !== "revise" && verdict !== "drop") return null;
  return { verdict, reason: typeof critique.reason === "string" ? critique.reason : "" };
}

function readPlacements(reviewDocument: unknown): Map<string, AuditPlacement> {
  const map = new Map<string, AuditPlacement>();
  if (!isRecord(reviewDocument) || !Array.isArray(reviewDocument.card_placements)) return map;
  for (const entry of reviewDocument.card_placements) {
    if (!isRecord(entry) || typeof entry.card_id !== "string" || typeof entry.placement !== "string") continue;
    map.set(entry.card_id, {
      card_id: entry.card_id,
      placement: entry.placement,
      initiative_key: typeof entry.initiative_key === "string" ? entry.initiative_key : null,
      reason: typeof entry.reason === "string" ? entry.reason : null,
    });
  }
  return map;
}

function evidenceQueriesFor(
  input: MonthlyActionAuditInput,
  cardId: string,
): string[] {
  const source = input.evidenceQueriesByCard;
  if (!source) return [];
  if (source instanceof Map) return source.get(cardId) ?? [];
  return source[cardId] ?? [];
}

function buildSignal(input: {
  card: AuditCardInput;
  initiativeById: Map<string, AuditInitiativeInput>;
  placements: Map<string, AuditPlacement>;
  evidenceQueries: string[];
}): AuditCardSignal {
  const { card } = input;
  const anchor = opportunityAnchor({
    type: card.type,
    dedupKey: card.dedupKey,
    scoreInputs: card.scoreInputs,
    recommendationDecision: card.recommendationDecision,
  });
  const identity = legacyIdentity(card);

  let targetUrl = anchor.pageUrl;
  let targetSource: AuditTargetSource = targetUrl ? "canonical-helper" : null;
  if (!targetUrl && identity.url) {
    targetUrl = identity.url;
    targetSource = "dedup-identity";
  }
  const targetPath = normalizeAuditPage(targetUrl);

  const view = decisionView(card.recommendationDecision);
  const worth = isRecord(card.scoreInputs) && isRecord(card.scoreInputs.worth) ? card.scoreInputs.worth : {};
  const action = text(view.action);
  const successMeasure = text(view.successMeasure) ?? text(worth.successMeasure);
  const critique = readCritique(card.recommendationDecision);
  const attachedInitiativeKey = card.initiativeId
    ? input.initiativeById.get(card.initiativeId)?.key ?? null
    : null;
  const placement = input.placements.get(card.id) ?? null;
  const placementInitiativeKey =
    placement?.placement === "attached" && typeof placement.initiative_key === "string"
      ? placement.initiative_key
      : null;

  const rawQueries = [
    ...anchor.queries,
    ...(identity.query ? [identity.query] : []),
    ...input.evidenceQueries,
  ];
  const queries = [...new Set(rawQueries.map(normalizeAuditQuery).filter(Boolean))].sort();

  const hasAction = Boolean(action);
  const hasSuccessMeasure = Boolean(successMeasure);
  const newPage = anchor.newPage ?? view.newPage;
  const actionReady = hasAction && hasSuccessMeasure && (Boolean(targetPath) || newPage === true);

  return {
    cardId: card.id,
    title: card.title,
    type: card.type,
    status: card.status,
    initiativeKey: attachedInitiativeKey,
    placement: placement?.placement ?? null,
    placementInitiativeKey,
    targetUrl,
    targetPath,
    targetSource,
    newPage,
    queries,
    hasAction,
    hasSuccessMeasure,
    actionReady,
    critique,
  };
}

function countBy(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function critiqueConflictOf(signal: AuditCardSignal) {
  return signal.critique && (signal.critique.verdict === "revise" || signal.critique.verdict === "drop")
    ? { verdict: signal.critique.verdict, reason: signal.critique.reason }
    : null;
}

export function auditMonthlyActions(input: MonthlyActionAuditInput): MonthlyActionAudit {
  const openCards = input.cards.filter((card) => OPEN_STATUS_SET.has(card.status));
  const placements = readPlacements(input.review.review);
  const initiativeById = new Map(input.initiatives.map((initiative) => [initiative.id, initiative]));

  const siteDomain = input.site?.domain ?? null;
  const signals: AuditCardSignal[] = openCards.map((card) =>
    buildSignal({
      card,
      initiativeById,
      placements,
      evidenceQueries: evidenceQueriesFor(input, card.id),
    }),
  );
  const signalKeys = new Map<string, string | null>();
  for (const signal of signals) signalKeys.set(signal.cardId, sitePageKey(signal.targetUrl, siteDomain));

  const listedPageKeys = new Set<string>();
  const pageOwners = new Map<string, string[]>();
  for (const initiative of input.initiatives) {
    for (const page of strings(initiative.pages)) {
      const key = sitePageKey(page, siteDomain);
      if (!key) continue;
      listedPageKeys.add(key);
      const owners = pageOwners.get(key) ?? [];
      if (!owners.includes(initiative.key)) owners.push(initiative.key);
      pageOwners.set(key, owners);
    }
  }

  const signalsByPath = new Map<string, AuditCardSignal[]>();
  for (const signal of signals) {
    const key = signalKeys.get(signal.cardId) ?? null;
    if (!key) continue;
    const list = signalsByPath.get(key) ?? [];
    list.push(signal);
    signalsByPath.set(key, list);
  }

  const initiatives: AuditInitiativeReport[] = input.initiatives.map((initiative) => {
    const initiativePages = strings(initiative.pages);
    const pageKeys = new Set(
      initiativePages.map((page) => sitePageKey(page, siteDomain)).filter((key): key is string => Boolean(key)),
    );
    const pages: AuditPageReport[] = initiativePages.map((page) => {
      const pageKey = normalizeAuditPage(page);
      const matchKey = sitePageKey(page, siteDomain);
      const matched = matchKey ? signalsByPath.get(matchKey) ?? [] : [];
      const uniqueQueries = [...new Set(matched.flatMap((signal) => signal.queries))].sort();
      const critiqueConflicts = matched.flatMap((signal) => {
        const conflict = critiqueConflictOf(signal);
        return conflict
          ? [{
              cardId: signal.cardId,
              title: signal.title,
              verdict: conflict.verdict as "revise" | "drop",
              reason: conflict.reason,
            }]
          : [];
      });
      const actionGaps = matched
        .filter((signal) => !signal.hasAction)
        .map((signal) => ({ cardId: signal.cardId, title: signal.title, type: signal.type }));
      const measureGaps = matched
        .filter((signal) => !signal.hasSuccessMeasure)
        .map((signal) => ({ cardId: signal.cardId, title: signal.title, type: signal.type }));
      const duplicateTargets = matched.length > 1
        ? matched.map((signal) => ({ cardId: signal.cardId, title: signal.title, type: signal.type }))
        : [];
      const matchingSignals = {
        cards: matched.length,
        attachedToInitiative: matched.filter((signal) => signal.initiativeKey === initiative.key).length,
        attachedElsewhere: matched.filter((signal) => signal.initiativeKey !== null && signal.initiativeKey !== initiative.key).length,
        placedToInitiative: matched.filter((signal) => signal.placementInitiativeKey === initiative.key).length,
        cardTypes: countBy(matched.map((signal) => signal.type)),
        targetSources: countBy(
          matched.map((signal) => signal.targetSource ?? "none"),
        ),
        uniqueQueries: uniqueQueries.length,
        actionReady: matched.filter((signal) => signal.actionReady).length,
        critiqueConflicts: critiqueConflicts.length,
        duplicateTarget: matched.length > 1,
      };
      return {
        page,
        pageKey,
        matchingSignals,
        uniqueQueries,
        cards: matched,
        actionGaps,
        measureGaps,
        duplicateTargets,
        critiqueConflicts,
        noMatchingSignals: matched.length === 0,
        missingActions: !matched.some((signal) => signal.hasAction),
      };
    });

    const outside = signals
      .filter((signal) => signal.initiativeKey === initiative.key)
      .filter((signal) => {
        const key = signalKeys.get(signal.cardId) ?? null;
        return !key || !pageKeys.has(key);
      })
      .map((signal) => ({
        cardId: signal.cardId,
        title: signal.title,
        type: signal.type,
        targetPath: signal.targetPath,
        targetSource: signal.targetSource,
      }));

    return {
      id: initiative.id,
      key: initiative.key,
      title: initiative.title ?? initiative.key,
      decision: initiative.decision ?? null,
      pages,
      cardsOutsideListedPages: outside,
    };
  });

  const duplicateTargetGroups: AuditDuplicateTargetGroup[] = [...signalsByPath.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([targetPath, list]) => ({
      targetPath,
      cards: list.length,
      cardIds: list.map((signal) => signal.cardId),
      actionableCards: list.filter((signal) => signal.hasAction).length,
      cardTypes: countBy(list.map((signal) => signal.type)),
      initiativeKeys: [...new Set(list.flatMap((signal) => (signal.initiativeKey ? [signal.initiativeKey] : [])))].sort(),
    }))
    .sort((left, right) => right.cards - left.cards || left.targetPath.localeCompare(right.targetPath));

  const critiqueConflicts = signals.flatMap((signal) => {
    const conflict = critiqueConflictOf(signal);
    return conflict
      ? [{
          cardId: signal.cardId,
          title: signal.title,
          type: signal.type,
          verdict: conflict.verdict as "revise" | "drop",
          reason: conflict.reason,
          targetPath: signal.targetPath,
        }]
      : [];
  });

  const unassigned: AuditUnassignedCard[] = [];
  const reasonCounts: Record<string, number> = {};
  for (const signal of signals) {
    const card = openCards.find((row) => row.id === signal.cardId)!;
    const reasons: string[] = [];
    if (!card.initiativeId || !initiativeById.has(card.initiativeId)) {
      reasons.push("noInitiative");
    }
    const placement = placements.get(card.id);
    if (!placement) {
      reasons.push("noPlacement");
    } else {
      const placedKey = placement.placement === "attached" ? placement.initiative_key ?? null : null;
      if (placedKey !== signal.initiativeKey) reasons.push("placementMismatch");
    }
    if (!signal.targetPath) {
      reasons.push("noTarget");
    } else {
      const key = signalKeys.get(signal.cardId) ?? null;
      if (!key || !listedPageKeys.has(key)) {
        reasons.push("targetNotListed");
      }
      const owners = key ? pageOwners.get(key) ?? [] : [];
      if (owners.length > 0 && signal.initiativeKey && !owners.includes(signal.initiativeKey)) {
        reasons.push("targetListedInAnotherInitiative");
      }
    }
    if (reasons.length === 0) continue;
    for (const reason of reasons) reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    unassigned.push({
      cardId: signal.cardId,
      title: signal.title,
      type: card.type,
      status: card.status,
      initiativeKey: signal.initiativeKey,
      placement: placement?.placement ?? null,
      targetPath: signal.targetPath,
      targetSource: signal.targetSource,
      reasons,
    });
  }

  const allPages = initiatives.flatMap((initiative) => initiative.pages);
  const allUniqueQueries = new Set<string>();
  for (const page of allPages) for (const query of page.uniqueQueries) allUniqueQueries.add(query);

  return {
    schemaVersion: "monthly-action-audit/1",
    readOnly: true,
    site: input.site ?? null,
    review: {
      id: input.review.id,
      cutoff: input.review.cutoff instanceof Date
        ? input.review.cutoff.toISOString()
        : input.review.cutoff ?? null,
      status: input.review.status,
      placementCount: placements.size,
    },
    summary: {
      openCards: openCards.length,
      initiatives: initiatives.length,
      pages: allPages.length,
      pagesWithMatchingSignals: allPages.filter((page) => !page.noMatchingSignals).length,
      pagesMissingActions: allPages.filter((page) => page.missingActions).length,
      pagesWithoutMatchingSignals: allPages.filter((page) => page.noMatchingSignals).length,
      actionGapCards: signals.filter((signal) => !signal.hasAction).length,
      measureGapCards: signals.filter((signal) => !signal.hasSuccessMeasure).length,
      actionReadyCards: signals.filter((signal) => signal.actionReady).length,
      uniqueQueries: allUniqueQueries.size,
      duplicateTargetGroups: duplicateTargetGroups.length,
      duplicateTargetCards: duplicateTargetGroups.reduce((sum, group) => sum + group.cards, 0),
      critiqueConflicts: critiqueConflicts.length,
      unassignedCards: unassigned.length,
      identityFallbackCards: signals.filter((signal) => signal.targetSource === "dedup-identity").length,
    },
    initiatives,
    duplicateTargets: duplicateTargetGroups,
    critiqueConflicts,
    unassignedCards: {
      total: unassigned.length,
      byReason: reasonCounts,
      cards: unassigned,
    },
  };
}

/**
 * The stored review's card placements, for callers that need to compare the
 * review document with the initiative rows. Kept here so the script does not
 * invent a second parser.
 */
export function reviewPlacements(reviewDocument: unknown): AuditPlacement[] {
  return [...readPlacements(reviewDocument).values()];
}
