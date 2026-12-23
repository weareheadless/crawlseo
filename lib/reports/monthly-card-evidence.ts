/**
 * Structured, bounded evidence for every open card the monthly analyst sees.
 *
 * The monthly review used to hand the analyst a title and a one-line summary
 * per open card, which meant it had to place work whose recommendation, query,
 * demand measurement, critique and delivery history it could not read. This
 * module projects those facts from the card rows the run already loads:
 *
 * - every field is read from the stored card (using the existing contract
 *   readers `decisionView`, `opportunityAnchor`, `parseOpportunityProposal`
 *   and the audit's legacy identity for the composed `<type>:<query>:<url>`
 *   dedup keys); nothing is inferred and no provider or model call is made;
 * - the output is compact because the monthly prompt holds a large stored pack
 *   and must stay under `ANALYST_PROMPT_CHAR_LIMIT` (700k). Absent values are
 *   omitted rather than written as null, duplicated provenance/dates and
 *   repeated assessment caveats are removed, and only facts relevant to this
 *   review are carried (demand, business value, impact/provenance/dates and
 *   execution history; rationale is kept because it states why the work is
 *   worth doing);
 * - every list and long text has a named bound. A shortened field records
 *   `{ what, unit, kept, dropped }` on the card itself, so the truncation is in
 *   the same JSON the analyst reads. Assessment limitations are encoded with
 *   short self-describing tokens (their existing template is deterministic);
 *   an unrecognised caveat is kept as text and clipped with a disclosure.
 *
 * The cards keep the analyst's `OpenCard` base fields and `critique` (including
 * when `decisionView` withholds action/success for a revise/drop verdict), so
 * they serialize into the existing prompt input and placement validation works
 * unchanged.
 */
import { opportunityAnchor } from "@/lib/connectors/opportunity-anchor";
import { parseOpportunityProposal } from "@/lib/funnel/proposal";
import { decisionView } from "@/lib/opportunities/decision-view";
import {
  legacyIdentity,
  normalizeAuditPage,
  normalizeAuditQuery,
} from "@/lib/reports/monthly-action-audit";
import type { StoryLabel } from "@/lib/brandscript/story";

export const MONTHLY_CARD_EVIDENCE_SCHEMA_VERSION = 2;
/** Matches the query list `opportunityAnchor` already bounds; kept here so the drop is reported. */
export const MONTHLY_CARD_QUERY_LIMIT = 12;
/** Matches the board's per-row delivery history bound. */
export const MONTHLY_CARD_EXECUTION_LIMIT = 5;
export const MONTHLY_CARD_LIMITATION_LIMIT = 10;
/** Unrecognised caveat text is clipped at this length; known templates use short tokens. */
export const MONTHLY_CARD_LIMITATION_CHARS = 240;
/** Generous prose bound: card fields and notes are facts, not prompts to summarise. */
export const MONTHLY_CARD_TEXT_LIMIT = 4_000;
/** Same filter `opportunityAnchor` applies to a query string before counting it. */
const QUERY_TEXT_LIMIT = 300;

export type CardEvidenceTruncation = {
  what: string;
  unit: "items" | "characters";
  kept: number;
  dropped: number;
};

/** Same object under the name the review runner imports. */
export type MonthlyCardEvidenceTruncation = CardEvidenceTruncation;

export type CardCritiqueVerdict = "keep" | "revise" | "drop";
const CRITIQUE_VERDICTS = new Set<string>(["keep", "revise", "drop"]);

export type MonthlyCardExecutionRow = {
  id: string;
  executorKind: string;
  executorId: string;
  workKind: string;
  commitSha?: string | null;
  pullRequestUrl?: string | null;
  deployedUrl?: string | null;
  note?: string | null;
  resultingStatus: string;
  createdAt: Date | string;
};

export type MonthlyCardTaskRow = {
  id: string;
  status: string;
  updatedAt: Date | string;
  humanConfirmedAt?: Date | string | null;
};

export type MonthlyCardEvidenceRow = {
  id: string;
  title: string;
  summary: string;
  type: string;
  dimension: string;
  status: string;
  scoreValue: number | null;
  detectedBy: string;
  firstDetectedAt: Date | string;
  dedupKey: string;
  evidenceClass: string;
  evidenceCompleteness?: string | null;
  assessmentVersion?: number | null;
  scoreInputs?: unknown;
  recommendationDecision?: unknown;
  lastScoredAt?: Date | string | null;
  decidedBy?: string | null;
  decidedAt?: Date | string | null;
  parkReason?: string | null;
  clusterId?: string | null;
  initiativeId?: string | null;
  updatedAt?: Date | string | null;
  /** Newest first; the run selects at most MONTHLY_CARD_EXECUTION_LIMIT. */
  opportunityExecutions?: MonthlyCardExecutionRow[];
  /** Newest first; only the latest status is carried. */
  tasks?: MonthlyCardTaskRow[];
  /** Filtered relation counts, so a truncated list still reports its full total. */
  _count?: { opportunityExecutions?: number; tasks?: number };
};

/** Compact demand/market measurements. Absent keys were not stored — never zero-filled. */
export type MonthlyCardMeasurement = {
  demand?: {
    vol?: number;
    volSrc?: string;
    win?: number;
    imp?: number;
    ctr?: number;
    pos?: number;
    tgt?: number;
    serp?: boolean;
    res?: string;
    meas?: string;
    unmeas?: boolean;
    tech?: boolean;
    /** Stored business value (0..1) and where it came from, when declared. */
    bv?: number;
    bvSrc?: string;
  };
  impact?: {
    basis?: string;
    clicks?: number;
    /** Compact caveat tokens from `impact.limitations`; unknown text kept and clipped. */
    limits?: string[];
  };
  clickValue?: {
    basis: string;
    note?: string;
    offer?: string;
    perConversion?: number;
    currency?: string;
    conversionRate?: number;
    confidence?: string;
  };
  provenance?: {
    model?: string;
    prompt?: string;
    recModel?: string;
    recPrompt?: string;
    recPolicy?: string;
  };
  dates?: {
    scored?: string;
    assessed?: string;
    recAssessed?: string;
  };
};

export type MonthlyCardCompactExecution = {
  id: string;
  executorKind: string;
  executorId: string;
  workKind: string;
  resultingStatus: string;
  createdAt: string;
  commitSha?: string;
  pullRequestUrl?: string;
  deployedUrl?: string;
  note?: string;
};

export type MonthlyCardEvidenceCard = {
  // The fields the analyst's OpenCard already had.
  id: string;
  title: string;
  summary: string;
  type: string;
  dimension: string;
  status: string;
  scoreValue: number | null;
  detectedBy: string;
  firstDetectedAt: string;
  // Compact structured evidence. Absent keys mean not stored / not applicable.
  /** Canonical target path+search identity, matching the audit's `targetPath`. */
  target?: string;
  /** Present when a producer stated it; absent when the decision did not say. */
  newPage?: boolean;
  action?: string;
  successMeasure?: string;
  rationale?: string;
  queries?: string[];
  critique?: { verdict: CardCritiqueVerdict; reason: string };
  evidenceClass: string;
  evidence?: MonthlyCardMeasurement;
  priorExecution?: {
    decidedBy?: string;
    decidedAt?: string;
    parkReason?: string;
    latestTask?: { id: string; status: string; updatedAt?: string; humanConfirmedAt?: string };
    executions?: MonthlyCardCompactExecution[];
    executionsTotal?: number;
  };
  truncations?: CardEvidenceTruncation[];
  /** Deterministic brandscript segment/stage label; information only, never a gate. */
  story?: StoryLabel | null;
};

export type MonthlyCardEvidenceResult = {
  schemaVersion: typeof MONTHLY_CARD_EVIDENCE_SCHEMA_VERSION;
  cards: MonthlyCardEvidenceCard[];
  /** The same per-card truncations with card ids in `what`, for logs and tests. */
  truncations: CardEvidenceTruncation[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function dateValue(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function dayText(value: unknown): string {
  const raw = dateValue(value);
  return raw && /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : raw ?? "";
}

function timeOf(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(typeof value === "string" ? value : "");
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Omit absent/empty values so the prompt does not spend bytes on null metadata. */
function compact<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined) continue;
    if (Array.isArray(entry) && entry.length === 0) continue;
    if (isRecord(entry) && Object.keys(entry).length === 0) continue;
    out[key] = entry;
  }
  return out as T;
}

function clipText(value: unknown, field: string, truncations: CardEvidenceTruncation[]): string | null {
  const candidate = text(value);
  if (candidate === null) return null;
  if (candidate.length <= MONTHLY_CARD_TEXT_LIMIT) return candidate;
  truncations.push({
    what: field,
    unit: "characters",
    kept: MONTHLY_CARD_TEXT_LIMIT,
    dropped: candidate.length - MONTHLY_CARD_TEXT_LIMIT,
  });
  return candidate.slice(0, MONTHLY_CARD_TEXT_LIMIT);
}

/**
 * Encode the deterministic caveat templates `assessImpact` writes, preserving
 * every number and the meaning in a short token. Anything unrecognised stays
 * as text (clipped with a disclosure), so a new prose limitation is not lost.
 */
export function compactLimitation(value: string): string {
  let match: RegExpMatchArray | null;
  if ((match = value.match(/^only (\d+) impressions? in the window: too little visibility to estimate a win$/))) {
    return `thin:${match[1]}`;
  }
  if ((match = value.match(/^a provider estimates (\d+) searches\/month, but that is market size, not reachable demand$/))) {
    return `marketOnly:${match[1]}`;
  }
  if (value === "no demand evidence: neither a provider volume nor first-party impressions") return "noDemand";
  if (value === "validate the query before treating this as a priority") return "validateQuery";
  if ((match = value.match(/^the market is the provider's (\d+) searches\/month, minus the clicks this page already earns$/))) {
    return `marketNet:${match[1]}`;
  }
  if (value === "a ranking change does not guarantee the CTR curve: snippets, AI answers and ads change it") return "ctrCurve";
  if ((match = value.match(/^the site ranks (\d+) today; reaching the target assumes it can outrank everything between$/))) {
    return `ranks:${match[1]}`;
  }
  if (value === "the demand value is a declared proxy, not a measurement") return "proxy";
  return value;
}

function limitationsOf(
  value: unknown,
  field: string,
  truncations: CardEvidenceTruncation[]
): string[] {
  if (!Array.isArray(value)) return [];
  const all = value.flatMap((entry) => {
    const candidate = text(entry);
    return candidate === null ? [] : [candidate];
  });
  const kept = all.slice(0, MONTHLY_CARD_LIMITATION_LIMIT);
  if (all.length > MONTHLY_CARD_LIMITATION_LIMIT) {
    truncations.push({
      what: field,
      unit: "items",
      kept: kept.length,
      dropped: all.length - MONTHLY_CARD_LIMITATION_LIMIT,
    });
  }
  return kept.map((entry, index) => {
    const encoded = compactLimitation(entry);
    if (encoded.length <= MONTHLY_CARD_LIMITATION_CHARS) return encoded;
    truncations.push({
      what: `${field}.${index}`,
      unit: "characters",
      kept: MONTHLY_CARD_LIMITATION_CHARS,
      dropped: encoded.length - MONTHLY_CARD_LIMITATION_CHARS,
    });
    return encoded.slice(0, MONTHLY_CARD_LIMITATION_CHARS);
  });
}

function queryTexts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const candidate = entry.trim();
    if (!candidate || candidate.length > QUERY_TEXT_LIMIT || candidate.includes("\n") || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

/** Declared queries before the display bound; mirrors `opportunityAnchor`'s reader. */
function declaredQueryCandidates(row: MonthlyCardEvidenceRow): string[] {
  const decision = record(row.recommendationDecision);
  const worth = record(record(row.scoreInputs).worth);
  const candidates = [...queryTexts(decision.queries), ...queryTexts(worth.queries)];
  if (row.type === "O5_aeo_presence_gap" && typeof row.dedupKey === "string") {
    const separator = row.dedupKey.indexOf(":");
    if (separator >= 0) {
      const suffix = row.dedupKey.slice(separator + 1).trim();
      if (suffix) candidates.push(...queryTexts([suffix]));
    }
  }
  return candidates;
}

function critiqueOf(row: MonthlyCardEvidenceRow, truncations: CardEvidenceTruncation[]) {
  const proposal = parseOpportunityProposal(row.recommendationDecision);
  const raw = proposal?.critique ?? (() => {
    const candidate = record(record(row.recommendationDecision).critique);
    const verdict = text(candidate.verdict);
    if (!verdict || !CRITIQUE_VERDICTS.has(verdict)) return null;
    return { verdict: verdict as CardCritiqueVerdict, reason: typeof candidate.reason === "string" ? candidate.reason : "" };
  })();
  if (!raw) return null;
  return {
    verdict: raw.verdict,
    reason: clipText(raw.reason, "critique.reason", truncations) ?? "",
  };
}

function evidenceOf(
  row: MonthlyCardEvidenceRow,
  truncations: CardEvidenceTruncation[]
): MonthlyCardMeasurement {
  const scoreInputs = record(row.scoreInputs);
  const worth = record(scoreInputs.worth);
  const decision = record(row.recommendationDecision);
  const assessment = record(scoreInputs.assessment);

  const demand = compact({
    vol: numberOrNull(worth.volume),
    volSrc: text(worth.volumeSource),
    win: numberOrNull(worth.windowDays),
    imp: numberOrNull(worth.observedImpressions),
    ctr: numberOrNull(worth.observedCtr),
    pos: numberOrNull(worth.currentPosition),
    tgt: numberOrNull(worth.targetPosition),
    serp: boolOrNull(worth.hasSerp),
    res: text(worth.demandResolution),
    meas: text(worth.measurement),
    unmeas: boolOrNull(worth.unmeasured),
    tech: boolOrNull(worth.technical),
    bv: numberOrNull(worth.businessValue),
    bvSrc: text(worth.businessValueSource),
  });

  const impactRaw = compact({
    basis: text(assessment.basis),
    clicks: numberOrNull(assessment.incrementalClicksPerMonth),
    limits: limitationsOf(assessment.limitations, "evidence.impact.limits", truncations),
  });

  let clickValue: MonthlyCardMeasurement["clickValue"];
  if (isRecord(worth.clickValue)) {
    const raw = worth.clickValue;
    const basis = text(raw.basis);
    // An "unknown" click value is an absence of a fact; only a declared/estimated
    // value is evidence worth the prompt bytes.
    if (basis && basis !== "unknown") {
      clickValue = compact({
        basis,
        note: clipText(raw.basisNote, "evidence.clickValue.note", truncations),
        offer: clipText(raw.offer, "evidence.clickValue.offer", truncations),
        perConversion: numberOrNull(raw.perConversion),
        currency: text(raw.currency),
        conversionRate: numberOrNull(raw.conversionRate),
        confidence: text(raw.confidence),
      }) as NonNullable<MonthlyCardMeasurement["clickValue"]>;
    }
  }

  const provenance = compact({
    model: text(worth.assessmentModel),
    prompt: text(worth.assessmentPromptVersion),
    recModel: text(decision.model),
    recPrompt: text(decision.promptVersion),
    recPolicy: text(decision.policyVersion),
  });

  const dates = compact({
    scored: dateValue(row.lastScoredAt),
    assessed: dateValue(worth.assessedAt),
    recAssessed: dateValue(decision.assessedAt),
  });

  const evidence = compact({
    demand,
    impact: impactRaw,
    clickValue,
    provenance,
    dates,
  });
  return evidence as MonthlyCardMeasurement;
}

function compactExecution(
  row: MonthlyCardExecutionRow,
  field: string,
  truncations: CardEvidenceTruncation[]
): MonthlyCardCompactExecution {
  return compact({
    id: row.id,
    executorKind: row.executorKind,
    executorId: row.executorId,
    workKind: row.workKind,
    resultingStatus: row.resultingStatus,
    createdAt: dateValue(row.createdAt) ?? "",
    commitSha: text(row.commitSha),
    pullRequestUrl: text(row.pullRequestUrl),
    deployedUrl: text(row.deployedUrl),
    note: clipText(row.note, field, truncations),
  }) as MonthlyCardCompactExecution;
}

function priorExecutionOf(
  row: MonthlyCardEvidenceRow,
  truncations: CardEvidenceTruncation[]
): MonthlyCardEvidenceCard["priorExecution"] {
  const rawExecutions = Array.isArray(row.opportunityExecutions) ? row.opportunityExecutions : [];
  const ordered = [...rawExecutions].sort((left, right) => {
    const delta = timeOf(right.createdAt) - timeOf(left.createdAt);
    return delta !== 0 ? delta : left.id.localeCompare(right.id);
  });
  const kept = ordered.slice(0, MONTHLY_CARD_EXECUTION_LIMIT);
  const executions = kept.map((entry, index) =>
    compactExecution(entry, `priorExecution.executions.${index}.note`, truncations)
  );
  const total =
    typeof row._count?.opportunityExecutions === "number"
      ? row._count.opportunityExecutions
      : ordered.length;
  if (total > executions.length) {
    truncations.push({
      what: "priorExecution.executions",
      unit: "items",
      kept: executions.length,
      dropped: total - executions.length,
    });
  }
  const rawTasks = Array.isArray(row.tasks) ? row.tasks : [];
  // Only the newest task status is carried: selection of the latest, not a cap on the list.
  const latestTaskRow = [...rawTasks].sort((left, right) => {
    const delta = timeOf(right.updatedAt) - timeOf(left.updatedAt);
    return delta !== 0 ? delta : left.id.localeCompare(right.id);
  })[0];
  const latestTask = latestTaskRow
    ? compact({
        id: latestTaskRow.id,
        status: latestTaskRow.status,
        updatedAt: dateValue(latestTaskRow.updatedAt),
        humanConfirmedAt: dateValue(latestTaskRow.humanConfirmedAt),
      })
    : undefined;
  const prior = compact({
    decidedBy: text(row.decidedBy),
    decidedAt: dateValue(row.decidedAt),
    parkReason: clipText(row.parkReason, "priorExecution.parkReason", truncations),
    latestTask,
    executions,
    executionsTotal: total > 0 ? total : undefined,
  });
  return Object.keys(prior).length > 0 ? (prior as NonNullable<MonthlyCardEvidenceCard["priorExecution"]>) : undefined;
}

export function buildMonthlyCardEvidence(
  rows: readonly MonthlyCardEvidenceRow[]
): MonthlyCardEvidenceResult {
  const truncations: CardEvidenceTruncation[] = [];
  const cards = rows.map((row): MonthlyCardEvidenceCard => {
    const cardTruncations: CardEvidenceTruncation[] = [];
    const worth = record(record(row.scoreInputs).worth);
    const view = decisionView(row.recommendationDecision);
    const anchored = opportunityAnchor({
      type: row.type,
      dedupKey: row.dedupKey ?? "",
      scoreInputs: row.scoreInputs,
      recommendationDecision: row.recommendationDecision,
    });
    const identity = legacyIdentity({ type: row.type, dedupKey: row.dedupKey ?? "" });

    // Same target identity as the audit: canonical helper first, then the one
    // legacy composed dedup-key contract; comparison strips only a fragment and
    // path case/trailing slash while keeping locale and query parameters.
    const targetUrl = anchored.pageUrl ?? identity.url ?? null;
    const target = normalizeAuditPage(targetUrl);
    const newPage = anchored.newPage ?? view.newPage;

    // Same query identity as the audit: declared queries + legacy identity
    // query, normalized (case/whitespace) and sorted; capped with disclosure.
    const queryCandidates = [...new Set(
      [...declaredQueryCandidates(row), ...(identity.query ? [identity.query] : [])]
        .map(normalizeAuditQuery)
        .filter(Boolean)
    )].sort();
    const queries = queryCandidates.slice(0, MONTHLY_CARD_QUERY_LIMIT);
    if (queryCandidates.length > queries.length) {
      cardTruncations.push({
        what: "queries",
        unit: "items",
        kept: queries.length,
        dropped: queryCandidates.length - queries.length,
      });
    }

    const action = clipText(view.action, "action", cardTruncations);
    const successMeasure = clipText(view.successMeasure ?? text(worth.successMeasure), "successMeasure", cardTruncations);
    const rationale = clipText(view.rationale, "rationale", cardTruncations);
    const critique = critiqueOf(row, cardTruncations);
    const evidenceValue = evidenceOf(row, cardTruncations);
    const priorExecution = priorExecutionOf(row, cardTruncations);
    for (const entry of cardTruncations) {
      truncations.push({ ...entry, what: `openCards[${row.id}].${entry.what}` });
    }
    const card = compact({
      id: row.id,
      title: row.title,
      summary: row.summary,
      type: row.type,
      dimension: row.dimension,
      status: row.status,
      scoreValue: row.scoreValue,
      detectedBy: row.detectedBy,
      firstDetectedAt: dayText(row.firstDetectedAt),
      target,
      newPage: typeof newPage === "boolean" ? newPage : undefined,
      action,
      successMeasure,
      rationale,
      queries,
      critique: critique ?? undefined,
      evidenceClass: row.evidenceClass,
      evidence: evidenceValue,
      priorExecution,
      truncations: cardTruncations,
    }) as MonthlyCardEvidenceCard;
    return card;
  });
  return { schemaVersion: MONTHLY_CARD_EVIDENCE_SCHEMA_VERSION, cards, truncations };
}
