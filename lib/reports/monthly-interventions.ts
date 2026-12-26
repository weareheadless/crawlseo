/**
 * Structured, page-level interventions on a monthly review.
 *
 * An initiative says what outcome matters and which pages it covers. An
 * intervention says, for one explicit page of that initiative, what exact change
 * to make, what question to investigate, or what to monitor — with verified
 * evidence, a completion check and a dated baseline. Code checks only facts:
 * ids exist, a card is attached to the same initiative, every initiative page is
 * covered, citations match the pack, and a stale citation or an unresolved
 * critique cannot be marked executable. It never judges the prose.
 *
 * Old stored reviews have no `interventions` field; the validator accepts them
 * unless the caller says the field is required (new runs).
 */
import { EvidenceClass, OpportunityDimension, OpportunityType } from "@prisma/client";

import { pageIdentity } from "@/lib/opportunities/page-identity";
import { citationUrlIdentity, readCitation } from "@/lib/reports/monthly-site-review-pack";
import type { CitationValue } from "@/lib/reports/monthly-site-review-pack";
import { SB7_ELEMENT_KEYS, isSb7Element, type Sb7Element } from "@/lib/brandscript/story";

export const INTERVENTION_DISPOSITIONS = ["implement", "investigate", "monitor"] as const;
export type InterventionDisposition = (typeof INTERVENTION_DISPOSITIONS)[number];

export const OPPORTUNITY_TYPES = Object.values(OpportunityType) as OpportunityType[];
export const OPPORTUNITY_DIMENSIONS = Object.values(OpportunityDimension) as OpportunityDimension[];
export const EVIDENCE_CLASSES = Object.values(EvidenceClass) as EvidenceClass[];

export type InterventionClaim = {
  statement: string;
  cite: string;
  value: CitationValue;
};

export type InterventionBaseline = {
  /** Dotted path into the pack that holds the baseline number/string/boolean. */
  cite: string;
  /** The value at `cite`, exactly as the pack stores it. */
  value: CitationValue;
  /** Dated window the baseline was measured over. */
  window: string;
};

export type MonthlyIntervention = {
  initiative_key: string;
  /** Explicit page path on our own site, as written in the initiative's pages. */
  target_page: string;
  /** Which brandscript customer segment this page serves. */
  segment_key?: string;
  /** Which row of the 7-row SB7 checklist this intervention fixes. */
  sb7_element?: Sb7Element;
  /** Open cards attached to the same initiative that support this work; empty when no card exists. */
  card_ids: string[];
  disposition: InterventionDisposition;
  target_check?: { operation: "update"; owner: string; quote: string; gap: string };
  /** Precise change for an `implement` intervention. */
  change?: string;
  /** Precise question to answer for `investigate` or `monitor`. */
  question?: string;
  /** Ordinary opportunity fields, required on `implement` so persistence never guesses. */
  title?: string;
  type?: OpportunityType;
  dimension?: OpportunityDimension;
  evidence_class?: EvidenceClass;
  /** Evidence claim verified against the pack citation index. */
  rationale: InterventionClaim;
  done_when: string;
  measure: string;
  baseline: InterventionBaseline;
  missing_facts: string[];
};

export type InterventionIssue = { path: string; message: string };

export type InterventionEvidenceContext = {
  initiative_key: string;
  target_page: string;
  card_ids: string[];
};

export type StaleEvidenceCheck = (
  cite: string,
  value: CitationValue,
  context?: InterventionEvidenceContext,
) => boolean;

export type InterventionValidationInput = {
  interventions: unknown;
  initiatives: Array<{ key: string; pages: string[] }>;
  openCardIds: string[];
  /** Current status of each open card; accepted/in-progress work must not be reissued. */
  cardStatuses?: Record<string, string>;
  placements?: Array<{ card_id: string; placement: string; initiative_key?: string }>;
  citations: Record<string, CitationValue>;
  citationLabels?: Record<string, string>;
  /**
   * Critique verdict by open card id. A card with `revise` or `drop` cannot be
   * executed by an `implement` intervention until that critique is resolved.
   */
  cardCritiques?: Record<string, string | { verdict?: string }>;
  /** True when a rationale citation rests on stale evidence and must be verified first. */
  staleEvidence?: StaleEvidenceCheck;
  /** New analyst runs require the field; old stored reviews omit it. */
  required?: boolean;
  /** New analyst runs must name a segment key and SB7 element on every intervention. */
  storyRequired?: boolean;
  /** Segment keys declared by the pack's brandscript; when present a key must exist there. */
  segmentKeys?: string[];
};

export type InterventionValidationResult = {
  ok: boolean;
  issues: InterventionIssue[];
  interventions: MonthlyIntervention[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isText(value: unknown, min = 1): value is string {
  return typeof value === "string" && value.trim().length >= min;
}

function isValue(value: unknown): value is CitationValue {
  return typeof value === "number" || typeof value === "string" || typeof value === "boolean";
}

/**
 * The comparison key of an explicit target page: shared page identity with
 * only a trailing slash, fragment, percent-encoding differences and Unicode
 * normalization folded; case, locale, host scope and query parameters stay
 * distinct because joining must not merge different pages.
 */
export function interventionPageKey(value: string): string {
  return pageIdentity(value);
}

function citationHint(cite: string, labels: Record<string, string> | undefined): string | null {
  if (!labels) return null;
  const match = /^(.*)\[([A-Za-z_]+)=/.exec(cite);
  if (!match) return null;
  const [, arrayPath, field] = match;
  if (!arrayPath || !field) return null;
  const names = labels[arrayPath];
  if (!names || names === field) return null;
  return `this pack names ${arrayPath} rows by \`${names}\`, not \`${field}\` (see citation_labels), so the address is \`${arrayPath}[${names}=…]\``;
}

function checkCitedValue(
  rawCite: unknown,
  rawValue: unknown,
  path: string,
  citations: Record<string, CitationValue>,
  citationLabels: Record<string, string> | undefined,
  issues: InterventionIssue[],
): void {
  if (!isText(rawCite, 1)) {
    issues.push({ path: `${path}.cite`, message: "cite must be a dotted path into the pack" });
    return;
  }
  if (!isValue(rawValue)) {
    issues.push({ path: `${path}.value`, message: "value must be a number, string or boolean from the pack" });
    return;
  }
  const found = readCitation(citations, rawCite);
  if (found === undefined) {
    const hint = citationHint(rawCite, citationLabels);
    issues.push({
      path: `${path}.cite`,
      message: `"${rawCite}" is not a path in the pack${hint ? `; ${hint}` : ""}`,
    });
    return;
  }
  if (found !== rawValue) {
    issues.push({
      path: `${path}.value`,
      message: `the pack has ${JSON.stringify(found)} at ${rawCite}, not ${JSON.stringify(rawValue)}`,
    });
  }
}

function normalizeCritique(value: unknown): string | null {
  if (typeof value === "string") return value.trim().toLowerCase() || null;
  if (isRecord(value) && typeof value.verdict === "string") return value.verdict.trim().toLowerCase() || null;
  return null;
}

/**
 * Validate structured interventions against the review's initiatives, cards and
 * pack citation index. Returns every issue, not only the first.
 */
export function validateMonthlyInterventions(input: InterventionValidationInput): InterventionValidationResult {
  const issues: InterventionIssue[] = [];
  const out: MonthlyIntervention[] = [];
  const raw = input.interventions;

  if (raw === undefined) {
    if (input.required) {
      issues.push({
        path: "interventions",
        message: "structured interventions are required: one for every page of every initiative",
      });
      return { ok: false, issues, interventions: [] };
    }
    return { ok: true, issues: [], interventions: [] };
  }
  if (!Array.isArray(raw)) {
    issues.push({ path: "interventions", message: "interventions must be an array" });
    return { ok: false, issues, interventions: [] };
  }

  const initiativeByKey = new Map(input.initiatives.map((initiative) => [initiative.key, initiative]));
  const openCardSet = new Set(input.openCardIds);
  const placementByCard = new Map<string, { placement: string; initiative_key?: string }>();
  for (const placement of input.placements ?? []) {
    if (!placementByCard.has(placement.card_id)) placementByCard.set(placement.card_id, placement);
  }
  const critiqueByCard = new Map<string, string>();
  for (const [cardId, critique] of Object.entries(input.cardCritiques ?? {})) {
    const verdict = normalizeCritique(critique);
    if (verdict) critiqueByCard.set(cardId, verdict);
  }

  const usedCardIds = new Map<string, string>();
  const collected: Array<{ path: string; initiativeKey: string; pageKey: string; disposition: string }> = [];

  raw.forEach((entry, index) => {
    const path = `interventions.${index}`;
    if (!isRecord(entry)) {
      issues.push({ path, message: "intervention must be an object" });
      return;
    }

    const initiativeKey = typeof entry.initiative_key === "string" ? entry.initiative_key.trim() : "";
    const initiative = initiativeKey ? initiativeByKey.get(initiativeKey) : undefined;
    if (!initiativeKey) {
      issues.push({ path: `${path}.initiative_key`, message: "initiative_key is required" });
    } else if (!initiative) {
      issues.push({ path: `${path}.initiative_key`, message: `"${initiativeKey}" is not an initiative key` });
    }

    const targetRaw = typeof entry.target_page === "string" ? entry.target_page.trim() : "";
    const targetPage = targetRaw;
    if (!targetRaw) {
      issues.push({ path: `${path}.target_page`, message: "an explicit target_page path is required" });
    } else if (!targetRaw.startsWith("/")) {
      issues.push({ path: `${path}.target_page`, message: "target_page must be a path on our own site, starting with /" });
    } else if (initiative) {
      const targetKey = interventionPageKey(targetRaw);
      const known = initiative.pages.map((page) => interventionPageKey(page));
      if (!known.includes(targetKey)) {
        issues.push({
          path: `${path}.target_page`,
          message: `"${targetRaw}" is not one of the pages of initiative "${initiativeKey}"`,
        });
      }
    }

    const segmentKey = typeof entry.segment_key === "string" ? entry.segment_key.trim() : "";
    const sb7Raw = typeof entry.sb7_element === "string" ? entry.sb7_element.trim() : "";
    const sb7Element = isSb7Element(sb7Raw) ? sb7Raw : null;
    const storyRequired = input.storyRequired === true;
    if (storyRequired && !segmentKey) {
      issues.push({ path: `${path}.segment_key`, message: "segment_key is required: name the brandscript segment this page serves" });
    } else if (segmentKey && !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(segmentKey)) {
      issues.push({ path: `${path}.segment_key`, message: "segment_key must be a stable id matching the brandscript segment key" });
    } else if (segmentKey && input.segmentKeys && input.segmentKeys.length > 0 && !input.segmentKeys.includes(segmentKey)) {
      issues.push({
        path: `${path}.segment_key`,
        message: `segment_key "${segmentKey}" is not one of the brandscript segment keys (${input.segmentKeys.join(", ")})`,
      });
    }
    if (storyRequired && !sb7Element) {
      issues.push({
        path: `${path}.sb7_element`,
        message: `sb7_element is required and must be one of: ${SB7_ELEMENT_KEYS.join(", ")}`,
      });
    } else if (sb7Raw && !sb7Element) {
      issues.push({
        path: `${path}.sb7_element`,
        message: `sb7_element must be one of: ${SB7_ELEMENT_KEYS.join(", ")}`,
      });
    }

    const dispositionRaw = typeof entry.disposition === "string" ? entry.disposition : "";
    const dispositionValid =
      typeof dispositionRaw === "string" && (INTERVENTION_DISPOSITIONS as readonly string[]).includes(dispositionRaw);
    if (!dispositionValid) {
      issues.push({
        path: `${path}.disposition`,
        message: "disposition must be implement, investigate or monitor",
      });
    }

    const change = typeof entry.change === "string" ? entry.change.trim() : "";
    const question = typeof entry.question === "string" ? entry.question.trim() : "";
    if (dispositionValid && dispositionRaw === "implement" && change.length < 3) {
      issues.push({ path: `${path}.change`, message: "a precise change is required for an implement intervention" });
    }
    if (dispositionValid && (dispositionRaw === "investigate" || dispositionRaw === "monitor") && question.length < 3) {
      issues.push({
        path: `${path}.question`,
        message: `a precise question is required for ${dispositionRaw === "investigate" ? "an" : "a"} ${dispositionRaw} intervention`,
      });
    }

    // --- Supporting cards ---------------------------------------------------
    const cardIds: string[] = [];
    if (!Array.isArray(entry.card_ids)) {
      issues.push({ path: `${path}.card_ids`, message: "card_ids must be an array (empty when no card supports the work)" });
    } else {
      const seenInEntry = new Set<string>();
      entry.card_ids.forEach((rawCard, cardIndex) => {
        const cardPath = `${path}.card_ids.${cardIndex}`;
        if (typeof rawCard !== "string" || !rawCard.trim()) {
          issues.push({ path: cardPath, message: "card_id is required" });
          return;
        }
        const cardId = rawCard.trim();
        if (!openCardSet.has(cardId)) {
          issues.push({ path: cardPath, message: `"${cardId}" is not an open card` });
          return;
        }
        if (seenInEntry.has(cardId)) {
          issues.push({ path: cardPath, message: `card "${cardId}" is listed more than once in card_ids` });
          return;
        }
        seenInEntry.add(cardId);
        if (usedCardIds.has(cardId)) {
          issues.push({
            path: cardPath,
            message: `card "${cardId}" is already executed by ${usedCardIds.get(cardId)}; a card can support only one intervention`,
          });
          return;
        }
        usedCardIds.set(cardId, path);

        const placement = placementByCard.get(cardId);
        if (!placement) {
          issues.push({
            path: cardPath,
            message: `card "${cardId}" has no attached placement for initiative "${initiativeKey}"`,
          });
        } else if (placement.placement !== "attached" || placement.initiative_key !== initiativeKey) {
          issues.push({
            path: cardPath,
            message:
              placement.placement === "attached"
                ? `card "${cardId}" is attached to "${placement.initiative_key ?? ""}", not "${initiativeKey}"`
                : `card "${cardId}" is placed "${placement.placement}" and cannot support an intervention`,
          });
        }

        if (dispositionValid && dispositionRaw === "implement") {
          const verdict = critiqueByCard.get(cardId);
          if (verdict === "revise" || verdict === "drop") {
            issues.push({
              path: cardPath,
              message: `card "${cardId}" has an unresolved critique verdict "${verdict}"; it cannot be executed as implement until the critique is resolved`,
            });
          }
          const status = (input.cardStatuses?.[cardId] ?? "").trim().toLowerCase();
          if (status === "accepted" || status === "in_progress") {
            issues.push({
              path: cardPath,
              message: `card "${cardId}" is already ${status}; it must not be reissued as implement (use monitor or investigate)`,
            });
          }
        }

        cardIds.push(cardId);
      });
    }

    // --- Rationale: a citation verified against the pack --------------------
    let rationale: InterventionClaim | null = null;
    if (!isRecord(entry.rationale)) {
      issues.push({ path: `${path}.rationale`, message: "rationale must be a verified claim with statement, cite and value" });
    } else {
      const rawRationale = entry.rationale;
      if (!isText(rawRationale.statement, 3)) {
        issues.push({ path: `${path}.rationale.statement`, message: "statement is required" });
      }
      checkCitedValue(
        rawRationale.cite,
        rawRationale.value,
        `${path}.rationale`,
        input.citations,
        input.citationLabels,
        issues,
      );
      if (isText(rawRationale.statement, 3) && isText(rawRationale.cite, 1) && isValue(rawRationale.value)) {
        rationale = { statement: rawRationale.statement, cite: rawRationale.cite, value: rawRationale.value };
      }
    }

    if (
      rationale &&
      dispositionValid &&
      dispositionRaw !== "investigate" &&
      input.staleEvidence?.(rationale.cite, rationale.value, {
        initiative_key: initiativeKey,
        target_page: targetPage,
        card_ids: cardIds,
      })
    ) {
      issues.push({
        path: `${path}.disposition`,
        message: `evidence at "${rationale.cite}" is stale relative to the latest known change or delivery; verify the current state first with disposition "investigate"`,
      });
    }

    // --- Ordinary opportunity fields for executable work --------------------
    const title = typeof entry.title === "string" ? entry.title.trim() : "";
    const type = typeof entry.type === "string" ? entry.type : "";
    const dimension = typeof entry.dimension === "string" ? entry.dimension : "";
    const evidenceClass = typeof entry.evidence_class === "string" ? entry.evidence_class : "";
    const typeValid = (OPPORTUNITY_TYPES as string[]).includes(type);
    const dimensionValid = (OPPORTUNITY_DIMENSIONS as string[]).includes(dimension);
    const evidenceClassValid = (EVIDENCE_CLASSES as string[]).includes(evidenceClass);
    if (dispositionValid && dispositionRaw === "implement") {
      if (title.length < 3) {
        issues.push({ path: `${path}.title`, message: "title is required for an implement intervention" });
      }
      if (!typeValid) {
        issues.push({
          path: `${path}.type`,
          message: `type must be an OpportunityType value (${OPPORTUNITY_TYPES.join(", ")})`,
        });
      }
      if (!dimensionValid) {
        issues.push({
          path: `${path}.dimension`,
          message: `dimension must be an OpportunityDimension value (${OPPORTUNITY_DIMENSIONS.join(", ")})`,
        });
      }
      if (!evidenceClassValid) {
        issues.push({
          path: `${path}.evidence_class`,
          message: `evidence_class must be an EvidenceClass value (${EVIDENCE_CLASSES.join(", ")})`,
        });
      }
    } else {
      if (type && !typeValid) {
        issues.push({
          path: `${path}.type`,
          message: `type must be an OpportunityType value (${OPPORTUNITY_TYPES.join(", ")})`,
        });
      }
      if (dimension && !dimensionValid) {
        issues.push({
          path: `${path}.dimension`,
          message: `dimension must be an OpportunityDimension value (${OPPORTUNITY_DIMENSIONS.join(", ")})`,
        });
      }
      if (evidenceClass && !evidenceClassValid) {
        issues.push({
          path: `${path}.evidence_class`,
          message: `evidence_class must be an EvidenceClass value (${EVIDENCE_CLASSES.join(", ")})`,
        });
      }
    }

    // --- Completion check and measurement ----------------------------------
    const doneWhen = typeof entry.done_when === "string" ? entry.done_when.trim() : "";
    if (doneWhen.length < 3) issues.push({ path: `${path}.done_when`, message: "done_when is required" });
    const measure = typeof entry.measure === "string" ? entry.measure.trim() : "";
    if (measure.length < 3) issues.push({ path: `${path}.measure`, message: "measure is required" });

    let baseline: InterventionBaseline | null = null;
    if (!isRecord(entry.baseline)) {
      issues.push({
        path: `${path}.baseline`,
        message: "baseline must name a cited value and the dated window it was measured over",
      });
    } else {
      const rawBaseline = entry.baseline;
      checkCitedValue(
        rawBaseline.cite,
        rawBaseline.value,
        `${path}.baseline`,
        input.citations,
        input.citationLabels,
        issues,
      );
      const window = typeof rawBaseline.window === "string" ? rawBaseline.window.trim() : "";
      if (window.length < 3) {
        issues.push({ path: `${path}.baseline.window`, message: "baseline.window must name the dated measurement window" });
      }
      if (isText(rawBaseline.cite, 1) && isValue(rawBaseline.value) && window.length >= 3) {
        baseline = { cite: rawBaseline.cite, value: rawBaseline.value, window };
      }
    }

    const missingFacts: string[] = [];
    if (!Array.isArray(entry.missing_facts)) {
      issues.push({
        path: `${path}.missing_facts`,
        message: "missing_facts must be an array (empty when nothing is missing)",
      });
    } else {
      entry.missing_facts.forEach((rawFact, factIndex) => {
        if (typeof rawFact !== "string" || !rawFact.trim()) {
          issues.push({ path: `${path}.missing_facts.${factIndex}`, message: "missing fact must be a non-empty string" });
          return;
        }
        missingFacts.push(rawFact.trim());
      });
      if (dispositionValid && dispositionRaw === "implement" && entry.missing_facts.length > 0) {
        issues.push({
          path: `${path}.missing_facts`,
          message: "an implement intervention cannot carry missing_facts; investigate the missing facts first",
        });
      }
    }

    collected.push({
      path,
      initiativeKey,
      pageKey: targetPage.startsWith("/") ? interventionPageKey(targetPage) : "",
      disposition: dispositionRaw,
    });

    const check = entry.target_check;
    const verifiedShape = isRecord(check) && check.operation === "update" &&
      typeof check.owner === "string" && typeof check.quote === "string" && typeof check.gap === "string"
      ? { operation: "update" as const, owner: check.owner.trim(), quote: check.quote.trim(), gap: check.gap.trim() }
      : undefined;
    out.push({
      initiative_key: initiativeKey,
      ...(verifiedShape && dispositionRaw === "implement" ? { target_check: verifiedShape } : {}),
      target_page: targetPage,
      ...(segmentKey ? { segment_key: segmentKey } : {}),
      ...(sb7Element ? { sb7_element: sb7Element } : {}),
      card_ids: cardIds,
      disposition: (dispositionValid ? dispositionRaw : "monitor") as InterventionDisposition,
      ...(change ? { change } : {}),
      ...(question ? { question } : {}),
      ...(title ? { title } : {}),
      ...(typeValid ? { type: type as OpportunityType } : {}),
      ...(dimensionValid ? { dimension: dimension as OpportunityDimension } : {}),
      ...(evidenceClassValid ? { evidence_class: evidenceClass as EvidenceClass } : {}),
      rationale: rationale ?? { statement: "", cite: "", value: "" },
      done_when: doneWhen,
      measure,
      baseline: baseline ?? { cite: "", value: "", window: "" },
      missing_facts: missingFacts,
    });
  });

  // --- Every page of every initiative is covered by an intervention ---------
  for (const initiative of input.initiatives) {
    for (const page of initiative.pages) {
      const pageKey = interventionPageKey(page);
      const covered = collected.some(
        (entry) => entry.initiativeKey === initiative.key && entry.pageKey === pageKey
      );
      if (!covered) {
        issues.push({
          path: "interventions",
          message: `initiative "${initiative.key}" page "${page}" is not covered by an intervention`,
        });
      }
    }
  }

  // --- One target cannot carry conflicting dispositions ---------------------
  const dispositionsByPage = new Map<string, Set<string>>();
  for (const entry of collected) {
    if (!entry.pageKey || !entry.disposition) continue;
    const set = dispositionsByPage.get(entry.pageKey) ?? new Set<string>();
    set.add(entry.disposition);
    dispositionsByPage.set(entry.pageKey, set);
  }
  for (const [page, set] of dispositionsByPage) {
    if (set.size > 1) {
      issues.push({
        path: "interventions",
        message: `target page "${page}" has conflicting dispositions: ${[...set].sort().join(", ")}`,
      });
    }
  }

  // --- No duplicate implement decision for one initiative/target -----------
  const implementKeys = new Map<string, string>();
  for (const entry of collected) {
    if (entry.disposition !== "implement" || !entry.pageKey) continue;
    const key = `${entry.initiativeKey}\u0000${entry.pageKey}`;
    if (implementKeys.has(key)) {
      issues.push({
        path: entry.path,
        message: `duplicate implement intervention for initiative "${entry.initiativeKey}" target page "${entry.pageKey}"`,
      });
    } else {
      implementKeys.set(key, entry.path);
    }
  }

  return { ok: issues.length === 0, issues, interventions: out };
}

function dayOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  if (!match) return null;
  const day = match[1]!;
  return Number.isNaN(Date.parse(`${day}T00:00:00.000Z`)) ? null : day;
}

function latestDay(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return left >= right ? left : right;
}

function monthEnd(month: string, cutoff: string): string {
  const [year, monthNumber] = month.split("-").map(Number);
  if (!year || !monthNumber) return cutoff;
  const end = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  return end > cutoff ? cutoff : end;
}

function moverEvidenceDay(root: Record<string, unknown>, cite: string, cutoff: string): string {
  const movers = isRecord(root.movers) ? root.movers : null;
  const rows = cite.startsWith("movers.losers")
    ? Array.isArray(movers?.losers)
      ? movers.losers
      : []
    : cite.startsWith("movers.winners")
      ? Array.isArray(movers?.winners)
        ? movers.winners
        : []
      : [];
  let row: Record<string, unknown> | null = null;
  const named = /^movers\.(?:losers|winners)\[([A-Za-z_]+)=([^\]]*)\]/.exec(cite);
  if (named) {
    const [, field, rawLabel] = named;
    const exact = rows.find((entry) => isRecord(entry) && String(entry[field!]) === rawLabel);
    let match = isRecord(exact) ? exact : null;
    if (!match && field === "url") {
      const wanted = citationUrlIdentity(rawLabel!);
      if (wanted) {
        const candidates = rows.filter(
          (entry) =>
            isRecord(entry) &&
            typeof entry.url === "string" &&
            citationUrlIdentity(entry.url) === wanted
        );
        if (candidates.length === 1 && isRecord(candidates[0])) match = candidates[0];
      }
    }
    row = match;
  } else {
    const positional = /^movers\.(?:losers|winners)\.(\d+)/.exec(cite);
    if (positional) {
      const candidate = rows[Number(positional[1])];
      row = isRecord(candidate) ? candidate : null;
    }
  }
  if (!row) return cutoff;
  const baseline =
    cite.includes(".baseline_") || cite.includes(".position_then") || cite.includes(".top_queries_then");
  if (baseline) {
    const window = isRecord(row.baseline_window) ? row.baseline_window : null;
    return dayOf(window?.end) ?? cutoff;
  }
  const window = isRecord(row.current_window) ? row.current_window : null;
  return dayOf(window?.end) ?? cutoff;
}

function trendEvidenceDay(root: Record<string, unknown>, cite: string, cutoff: string): string {
  let month: string | null = /\[month=(\d{4}-\d{2})\]/.exec(cite)?.[1] ?? null;
  if (!month) {
    const trends = isRecord(root.trends) ? root.trends : null;
    const months = Array.isArray(trends?.months)
      ? trends.months.filter((entry): entry is string => typeof entry === "string")
      : [];
    const positional = /\.months\.(\d+)\./.exec(cite) ?? /^trends\.site\.(\d+)\./.exec(cite);
    if (positional) month = months[Number(positional[1])] ?? null;
  }
  return month && /^\d{4}-\d{2}$/.test(month) ? monthEnd(month, cutoff) : cutoff;
}

/** The date the cited pack evidence was observed, or null when it cannot be known. */
function evidenceDay(root: Record<string, unknown>, cite: string): string | null {
  const period = isRecord(root.period) ? root.period : null;
  const cutoff = dayOf(root.cutoff) ?? dayOf(period?.end) ?? new Date().toISOString().slice(0, 10);
  if (cite === "page_text" || cite.startsWith("page_text.")) {
    const pageText = isRecord(root.page_text) ? root.page_text : null;
    return dayOf(pageText?.crawl_finished_at);
  }
  if (cite === "site_changes" || cite.startsWith("site_changes.")) {
    const siteChanges = isRecord(root.site_changes) ? root.site_changes : null;
    const pairIndex = /^site_changes\.pairs\.(\d+)/.exec(cite);
    if (pairIndex && Array.isArray(siteChanges?.pairs)) {
      const pair = siteChanges.pairs[Number(pairIndex[1])];
      if (isRecord(pair)) {
        const from = isRecord(pair.from) ? dayOf(pair.from.date) : null;
        const to = isRecord(pair.to) ? dayOf(pair.to.date) : null;
        return cite.includes(".from") ? from : to ?? from;
      }
    }
    if (cite.includes("first_crawl")) {
      const first = isRecord(siteChanges?.first_crawl) ? siteChanges.first_crawl : null;
      return dayOf(first?.date);
    }
    if (cite.includes("last_crawl")) {
      const last = isRecord(siteChanges?.last_crawl) ? siteChanges.last_crawl : null;
      return dayOf(last?.date) ?? cutoff;
    }
    return cutoff;
  }
  if (cite.startsWith("movers.")) return moverEvidenceDay(root, cite, cutoff);
  if (cite.startsWith("trends.")) return trendEvidenceDay(root, cite, cutoff);
  if (cite.startsWith("market_evidence.")) {
    // Use the same positional or named address as the validated claim. Pack
    // cutoff, refresh time and the date an old report was re-read are not proof.
    const index = isRecord(root.citations) ? root.citations : {};
    const finding = /^(market_evidence\.weekly\.\d+\.findings\.\d+)\./.exec(cite);
    if (finding) return dayOf(index[`${finding[1]}.supported_at`]);
    const row = /^(market_evidence\.(?:keyword_metrics|serp_snapshots|competitor_rank|research_findings|demand_trends\.(?:rising|falling|flat))(?:\.\d+|\[.+\]))\./.exec(cite);
    if (!row) return null;
    const prefix = row[1]!;
    if (!prefix.startsWith("market_evidence.demand_trends.")) return dayOf(index[`${prefix}.observed_at`]);
    const observed = dayOf(index[`${prefix}.observedAt`]);
    if (!observed) return null;
    const monthly = /^monthly\.(\d+)\./.exec(cite.slice(prefix.length + 1));
    const field = cite.slice(prefix.length + 1);
    const period = index[`${prefix}.${monthly ? `monthly.${monthly[1]}.month` :
      field.startsWith("yearAgo.") ? "yearAgo.period" : field.startsWith("prior") ? "priorPeriod" : "period"}`];
    if (typeof period !== "string") return null;
    const end = period.split("..").pop()!;
    return /^\d{4}-\d{2}$/.test(end) ? monthEnd(end, observed) : dayOf(end);
  }
  if (cite.startsWith("ga4.")) {
    const ga4 = isRecord(root.ga4) ? root.ga4 : null;
    const window = isRecord(ga4?.window) ? ga4.window : null;
    return dayOf(window?.end) ?? cutoff;
  }
  if (cite.startsWith("aeo.")) {
    const aeo = isRecord(root.aeo) ? root.aeo : null;
    const window = isRecord(aeo?.window) ? aeo.window : null;
    return dayOf(window?.end) ?? cutoff;
  }
  if (cite.startsWith("last_month.")) {
    const lastMonth = isRecord(root.last_month) ? root.last_month : null;
    const initiativeIndex = /^last_month\.initiatives\.(\d+)/.exec(cite);
    if (initiativeIndex && Array.isArray(lastMonth?.initiatives)) {
      const initiative = lastMonth.initiatives[Number(initiativeIndex[1])];
      if (isRecord(initiative)) {
        return dayOf(initiative.decided_at) ?? dayOf(lastMonth?.review_cutoff) ?? cutoff;
      }
    }
    return dayOf(lastMonth?.review_cutoff) ?? cutoff;
  }
  return cutoff;
}

function latestPageChangeDays(root: Record<string, unknown>): Map<string, string> {
  const latest = new Map<string, string>();
  const siteChanges = isRecord(root.site_changes) ? root.site_changes : null;
  const pairs = Array.isArray(siteChanges?.pairs) ? siteChanges.pairs : [];
  for (const rawPair of pairs) {
    if (!isRecord(rawPair)) continue;
    const to = isRecord(rawPair.to) ? rawPair.to : null;
    const toDate = dayOf(to?.date);
    if (!toDate) continue;
    const paths = new Set<string>();
    for (const field of ["content_changed_sample", "added_sample", "removed_sample"]) {
      const sample = rawPair[field];
      if (!Array.isArray(sample)) continue;
      for (const path of sample) {
        if (typeof path === "string" && path.startsWith("/")) paths.add(interventionPageKey(path));
      }
    }
    for (const field of ["status_changed_sample", "redirect_sample"]) {
      const sample = rawPair[field];
      if (!Array.isArray(sample)) continue;
      for (const entry of sample) {
        if (isRecord(entry) && typeof entry.path === "string" && entry.path.startsWith("/")) {
          paths.add(interventionPageKey(entry.path));
        }
      }
    }
    for (const key of paths) latest.set(key, latestDay(latest.get(key) ?? null, toDate) ?? toDate);
  }
  return latest;
}

function latestDeliveryDays(
  root: Record<string, unknown>,
  cards: unknown[],
): { byInitiative: Map<string, string>; byCard: Map<string, string> } {
  const byInitiative = new Map<string, string>();
  const byCard = new Map<string, string>();
  const lastMonth = isRecord(root.last_month) ? root.last_month : null;
  const previousInitiatives = Array.isArray(lastMonth?.initiatives) ? lastMonth.initiatives : [];
  for (const initiative of previousInitiatives) {
    if (!isRecord(initiative) || typeof initiative.key !== "string") continue;
    if (initiative.decision !== "accepted") continue;
    const decided = dayOf(initiative.decided_at);
    if (decided) byInitiative.set(initiative.key, latestDay(byInitiative.get(initiative.key) ?? null, decided) ?? decided);
  }
  for (const rawCard of cards) {
    if (!isRecord(rawCard) || typeof rawCard.id !== "string") continue;
    let latest = dayOf(rawCard.decidedAt);
    const prior = isRecord(rawCard.priorExecution) ? rawCard.priorExecution : null;
    if (prior) {
      latest = latestDay(latest, dayOf(prior.decidedAt));
      const latestExecution = isRecord(prior.latestExecution) ? prior.latestExecution : null;
      latest = latestDay(latest, dayOf(latestExecution?.createdAt));
      const latestTask = isRecord(prior.latestTask) ? prior.latestTask : null;
      latest = latestDay(latest, dayOf(latestTask?.humanConfirmedAt));
      const executions = Array.isArray(prior.executions) ? prior.executions : [];
      for (const execution of executions) {
        if (isRecord(execution)) latest = latestDay(latest, dayOf(execution.createdAt));
      }
    }
    if (latest) byCard.set(rawCard.id, latest);
  }
  return { byInitiative, byCard };
}

/**
 * Deterministic staleness for intervention rationale evidence.
 *
 * Evidence is stale when:
 * - it cites stored `page_text` from a crawl before the review period start, or
 *   with no crawl date at all (the old period-start check, still required); or
 * - its observation date predates the latest known page change for the target
 *   page (from `site_changes` samples) or the latest known delivery/acceptance
 *   (card `priorExecution` dates or an accepted prior initiative with the same
 *   key in `last_month`).
 *
 * All of these are facts from stored dates; no content or prose is classified.
 */
export function staleEvidenceFromPack(
  pack: unknown,
  options: { cards?: unknown[] } = {},
): StaleEvidenceCheck {
  const root = isRecord(pack) ? pack : {};
  const period = isRecord(root.period) ? root.period : null;
  const periodStart = dayOf(period?.start);
  const latestByPage = latestPageChangeDays(root);
  const deliveries = latestDeliveryDays(root, Array.isArray(options.cards) ? options.cards : []);
  return (cite: string, _value: CitationValue, context?: InterventionEvidenceContext) => {
    const evidenceDate = evidenceDay(root, cite);
    if (cite === "page_text" || cite.startsWith("page_text.")) {
      if (evidenceDate === null) return true;
      if (periodStart !== null && evidenceDate < periodStart) return true;
    }
    if (evidenceDate === null) return true;
    if (!context) return false;
    let latest: string | null = latestByPage.get(interventionPageKey(context.target_page)) ?? null;
    latest = latestDay(latest, deliveries.byInitiative.get(context.initiative_key) ?? null);
    for (const cardId of context.card_ids) latest = latestDay(latest, deliveries.byCard.get(cardId) ?? null);
    return latest !== null && evidenceDate < latest;
  };
}
